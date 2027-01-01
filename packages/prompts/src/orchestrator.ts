import {
  ABILITY_LABELS,
  DIFFICULTY_LABELS,
  abilityCheck,
  addLog,
  applyChanges,
  attackFromText,
  defaultRng,
  describeAdjustment,
  describeRejection,
  isConscious,
  newBudget,
  potionFromText,
  resolveRound,
  type ChangeLimits,
  type CombatEvent,
  type Difficulty,
  type GameState,
  type RollResult,
  type Rng,
  type StateChange,
} from '@veillee/engine';
import { buildGmMessages, stateExtract, type ChatMessage, type ContextOptions, type PlayerAction } from './context';
import { ROLL_RESULT_INSTRUCTIONS } from './gm-prompt';
import { NarrationExtractor, fallbackNarration, parseGmResponse } from './parse';
import type { GmResponse } from './schema';
import { implicitSceneExit } from './implicit-scene';

export interface LlmCallOptions {
  json: boolean;
  purpose: 'turn' | 'summary' | 'world';
  onToken?: (token: string) => void;
  signal?: AbortSignal;
}

/** Appel au modèle : renvoie le texte complet, en appelant onToken au fil du flux. */
export type LlmCall = (messages: ChatMessage[], options: LlmCallOptions) => Promise<string>;

export type TurnEvent =
  | { type: 'gm_start' }
  | { type: 'narration_delta'; text: string }
  | { type: 'gm_retry'; reason: string }
  | { type: 'gm_done'; narration: string }
  | { type: 'roll'; roll: RollResult; characterName: string }
  | { type: 'combat'; events: CombatEvent[] }
  | { type: 'rules'; events: string[] };

export interface RunTurnInput {
  state: GameState;
  actions: PlayerAction[];
  llm: LlmCall;
  rng?: Rng;
  onEvent?: (event: TurnEvent) => void;
  context?: ContextOptions;
  limits?: Partial<ChangeLimits>;
  signal?: AbortSignal;
  /** Nombre maximal de jets demandés par l'IA dans un même tour. */
  maxRolls?: number;
}

export interface TurnResult {
  state: GameState;
  /** Raisons des refus (aussi stockées dans state.pendingRejections pour le tour suivant). */
  rejected: string[];
  usedFallback: boolean;
}

const FALLBACK_NARRATION = 'Le Maître du Jeu marque une pause, le regard perdu dans ses notes… Que faites-vous ?';

/**
 * Boucle d'un tour : contexte → IA → validation → jets de dés par le code → application des changements.
 * Ne modifie jamais l'état d'entrée ; en cas d'erreur réseau l'exception remonte et l'état reste intact.
 */
export async function runTurn(input: RunTurnInput): Promise<TurnResult> {
  const rng = input.rng ?? defaultRng;
  const emit = input.onEvent ?? (() => {});
  const maxRolls = input.maxRolls ?? 2;
  let state = structuredClone(input.state);
  state.turn += 1;

  for (const a of input.actions) {
    const pc = state.characters.find((c) => c.id === a.characterId);
    if (a.kind === 'xcard') addLog(state, { kind: 'system', text: 'Carte X utilisée : la scène change de direction.' });
    else addLog(state, { kind: 'player', actorId: pc?.id, actorName: pc?.name ?? 'Joueur', text: a.kind === 'attack' && !a.text ? 'attaque !' : a.text });
  }

  // 1. Combat : le code résout les attaques et les ripostes avant que le MJ ne raconte.
  const codeEvents: string[] = [];
  let combatResolved = false;
  let codeAttackers: string[] = [];
  if (state.combat) {
    // une attaque décrite en texte libre (« je frappe Bodin ») compte comme une attaque
    const attacks = input.actions.flatMap((a) => {
      if (a.kind === 'attack') return [{ characterId: a.characterId, targetId: a.targetId ?? '' }];
      const target = a.kind === 'action' ? attackFromText(state, a.text) : null;
      return target ? [{ characterId: a.characterId, targetId: target.id }] : [];
    });
    codeAttackers = attacks.map((a) => a.characterId);
    const round = resolveRound(state, attacks, rng);
    state = round.state;
    combatResolved = round.events.some((e) => e.kind === 'attack');
    if (round.events.length) {
      emit({ type: 'combat', events: round.events });
      for (const e of round.events) {
        addLog(state, { kind: 'combat', text: e.text });
        codeEvents.push(e.text);
      }
    }
  }

  // 2. Potions de soin : le code lance les dés et applique les PV, pour que le MJ ne puisse ni les oublier ni les inventer.
  const budget = newBudget();
  for (const a of input.actions) {
    if (a.kind !== 'action') continue;
    const use = potionFromText(state, a.characterId, a.text, rng);
    if (!use) continue;
    const trial = { ...budget, heal: { ...budget.heal }, items: { ...budget.items } };
    const applied = applyChanges(state, use.changes, { limits: input.limits, rng, budget: trial });
    if (applied.rejected.length) continue;
    Object.assign(budget, trial, { changes: budget.changes }); // les changements du code ne réduisent pas ceux du MJ
    state = applied.state;
    const events = [use.text, ...applied.events];
    emit({ type: 'rules', events });
    for (const text of events) {
      addLog(state, { kind: 'system', text });
      codeEvents.push(text);
    }
  }

  const messages = buildGmMessages(state, input.actions, { ...input.context, codeEvents });
  state.pendingRejections = [];

  const rejected: string[] = [];
  let usedFallback = false;
  let rolls = 0;
  let conversation = messages;
  let response: GmResponse | null = null;
  const sceneAtStart = state.scenario?.currentSceneId;
  const narrations: string[] = [];

  while (true) {
    const call = await callGm(conversation, input.llm, emit, input.signal);
    usedFallback ||= call.fallback;
    response = call.response;
    narrations.push(response.narration);
    addLog(state, { kind: 'gm', text: response.narration });
    emit({ type: 'gm_done', narration: response.narration });
    rejected.push(...call.invalid);

    // Le code a déjà infligé les dégâts du round : des PV en moins proposés par le MJ les compteraient deux fois.
    const combatChanges = combatResolved ? response.state_changes.filter((c) => !doubleCountsCombat(state, c, codeAttackers)) : response.state_changes;
    for (const c of response.state_changes) {
      if (!combatChanges.includes(c)) rejected.push(`Le changement ${JSON.stringify(c)} a été refusé car le code a déjà appliqué les dégâts du combat ce tour-ci.`);
    }
    // Un jet va être lancé : ce qu'il peut faire gagner (objet, scène, quête…) attend son résultat, sinon un échec ne défait rien.
    const pending = response.roll_request;
    const pendingPc = pending ? state.characters.find((c) => c.id === pending.character_id) : undefined;
    const willRoll = !!pending && rolls < maxRolls && !!pendingPc && isConscious(pendingPc);
    const held = willRoll ? combatChanges.filter(dependsOnRoll) : [];
    const changes = combatChanges.filter((c) => !held.includes(c));
    const applied = applyChanges(state, changes, { limits: input.limits, rng, budget });
    state = applied.state;
    rejected.push(...applied.rejected.map(describeRejection), ...applied.adjusted.map(describeAdjustment));
    if (applied.events.length) {
      emit({ type: 'rules', events: applied.events });
      for (const text of applied.events) addLog(state, { kind: 'system', text });
    }
    for (const note of response.memory_notes) if (!state.memoryNotes.includes(note)) state.memoryNotes.push(note);

    const req = response.roll_request;
    if (!req) break;
    if (rolls >= maxRolls) {
      rejected.push(`Le jet demandé (${req.reason}) a été ignoré : maximum ${maxRolls} jets par tour.`);
      break;
    }
    const pc = state.characters.find((c) => c.id === req.character_id);
    if (!pc) {
      rejected.push(`Le jet demandé pour « ${req.character_id} » a été refusé car ce personnage n'existe pas.`);
      break;
    }
    if (!isConscious(pc)) {
      rejected.push(`Le jet demandé pour ${pc.name} (${req.reason}) a été refusé : ce personnage est inconscient.`);
      break;
    }
    rolls++;
    const roll = abilityCheck({ characterId: pc.id, ability: req.ability, modifier: pc.abilities[req.ability], difficulty: req.difficulty, reason: req.reason }, rng);
    emit({ type: 'roll', roll, characterName: pc.name });
    addLog(state, { kind: 'roll', actorId: pc.id, actorName: pc.name, text: describeRoll(roll, pc.name), roll });

    conversation = [
      ...conversation,
      { role: 'assistant', content: JSON.stringify(response) },
      {
        role: 'user',
        content: [
          `RÉSULTAT DU JET (lancé par le code) : ${describeRoll(roll, pc.name)}`,
          held.length
            ? `Changements mis en attente car ils dépendent de ce jet (non appliqués) : ${held.map((c) => JSON.stringify(c)).join(' ')}. Repropose dans state_changes uniquement ceux que le résultat permet.`
            : '',
          rejected.length ? `Changements refusés : ${rejected.join(' ')}` : '',
          stateExtract(state),
          ROLL_RESULT_INSTRUCTIONS,
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ];
  }

  // Le récit est entré dans la scène suivante (texte d'ouverture repris) sans changement de scène : le code le fait,
  // avec les mêmes contrôles que s'il avait été proposé (objet exigé, fin de partie…).
  if (state.scenario && state.scenario.currentSceneId === sceneAtStart) {
    const target = implicitSceneExit(state, narrations.join('\n'));
    if (target) {
      const applied = applyChanges(state, [{ op: 'scene', scene_id: target }], { limits: input.limits, rng, budget: newBudget() });
      if (!applied.rejected.length) {
        state = applied.state;
        if (applied.events.length) {
          emit({ type: 'rules', events: applied.events });
          for (const text of applied.events) addLog(state, { kind: 'system', text });
        }
      }
    }
  }

  state.suggestedActions = response?.suggested_actions ?? [];
  state.memoryNotes = state.memoryNotes.slice(-40);
  state.pendingRejections = rejected.slice(-10);
  state.updatedAt = new Date().toISOString();
  return { state, rejected, usedFallback };
}

/**
 * Des PV en moins proposés par le MJ après un round résolu par le code compteraient deux fois les coups déjà portés.
 * Exceptions : les dégâts infligés à un ennemi par un personnage dont le code n'a pas résolu d'attaque ce round
 * (eau bénite lancée, sort, attaque que le code n'a pas reconnue dans le texte), tant que la raison ne nomme
 * aucun personnage dont le code a déjà résolu l'attaque.
 */
function doubleCountsCombat(state: GameState, c: StateChange, codeAttackers: string[]): boolean {
  if (c.op !== 'hp' || c.delta >= 0) return false;
  if (!state.combat?.enemies.some((e) => e.id === c.target)) return true; // les coups des ennemis sont tous résolus par le code
  const others = state.characters.filter((pc) => !codeAttackers.includes(pc.id) && isConscious(pc));
  if (!others.length) return true;
  const reason = normalizeName(c.reason ?? '');
  const namesAttacker = state.characters
    .filter((pc) => codeAttackers.includes(pc.id))
    .some((pc) => normalizeName(pc.name).split(/[^a-z0-9]+/).some((w) => w.length > 2 && new RegExp(`\\b${w}\\b`).test(reason)));
  return namesAttacker;
}

const normalizeName = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Gains et progrès que l'issue d'un jet décide : appliqués seulement après son résultat. */
function dependsOnRoll(c: StateChange): boolean {
  switch (c.op) {
    case 'add_item':
    case 'scene':
    case 'quest':
    case 'xp':
      return true;
    case 'gold':
      return c.delta > 0;
    default:
      return false;
  }
}

export function describeRoll(roll: RollResult, name: string): string {
  const diff = DIFFICULTY_LABELS[roll.difficulty as Difficulty] ?? String(roll.difficulty);
  const mod = roll.modifier >= 0 ? `+${roll.modifier}` : `${roll.modifier}`;
  const verdict = roll.critical === 'réussite' ? 'RÉUSSITE CRITIQUE' : roll.critical === 'échec' ? 'ÉCHEC CRITIQUE' : roll.success ? 'réussite' : 'échec';
  return `${name} — ${ABILITY_LABELS[roll.ability]} (${roll.reason}) : d20 = ${roll.natural} ${mod} = ${roll.total} contre ${roll.difficulty} (${diff}) → ${verdict}`;
}

interface GmCall {
  response: GmResponse;
  fallback: boolean;
  invalid: string[];
}

/** Appelle le MJ ; en cas de JSON invalide, une nouvelle tentative avec l'erreur, puis repli sur une narration seule. */
async function callGm(messages: ChatMessage[], llm: LlmCall, emit: (e: TurnEvent) => void, signal?: AbortSignal): Promise<GmCall> {
  const stream = async (msgs: ChatMessage[]) => {
    emit({ type: 'gm_start' });
    const extractor = new NarrationExtractor();
    return llm(msgs, {
      json: true,
      purpose: 'turn',
      signal,
      onToken: (t) => {
        const delta = extractor.push(t);
        if (delta) emit({ type: 'narration_delta', text: delta });
      },
    });
  };

  const raw = await stream(messages);
  let parsed = parseGmResponse(raw);
  let lastRaw = raw;
  if (!parsed.ok) {
    emit({ type: 'gm_retry', reason: parsed.error });
    lastRaw = await stream([
      ...messages,
      { role: 'assistant', content: raw.slice(0, 4000) },
      {
        role: 'user',
        content: `Ta réponse n'est pas un JSON valide conforme au schéma (${parsed.error}). Renvoie uniquement l'objet JSON corrigé, sans texte autour.`,
      },
    ]);
    parsed = parseGmResponse(lastRaw);
  }
  if (!parsed.ok) {
    const narration = fallbackNarration(lastRaw) || fallbackNarration(raw) || FALLBACK_NARRATION;
    return {
      response: { narration, roll_request: null, state_changes: [], memory_notes: [], suggested_actions: [] },
      fallback: true,
      invalid: ['La réponse précédente était illisible : aucun changement d\'état n\'a été appliqué.'],
    };
  }
  const invalid = parsed.invalidChanges.map((c) => `Le changement ${JSON.stringify(c.raw)} a été refusé car il est mal formé (${c.reason}).`);
  if (parsed.invalidRoll) invalid.push(`La demande de jet a été refusée car elle est mal formée (${parsed.invalidRoll}).`);
  return { response: parsed.value, fallback: false, invalid };
}
