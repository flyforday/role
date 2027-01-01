import { describe, expect, it } from 'vitest';
import { addLog, applyChanges, seededRng } from '@veillee/engine';
import { runTurn, type LlmCall, type TurnEvent } from './orchestrator';
import { maybeSummarize, summaryCutoff } from './summary';
import { sampleState } from './fixtures.test-utils';
import type { ChatMessage } from './context';

/** Faux modèle : renvoie les réponses dans l'ordre, en simulant un flux par petits morceaux. */
function scripted(...responses: string[]): LlmCall & { calls: ChatMessage[][] } {
  const calls: ChatMessage[][] = [];
  const fn = (async (messages, options) => {
    calls.push(messages);
    const r = responses[calls.length - 1] ?? responses[responses.length - 1];
    for (let i = 0; i < r.length; i += 7) options.onToken?.(r.slice(i, i + 7));
    return r;
  }) as LlmCall & { calls: ChatMessage[][] };
  fn.calls = calls;
  return fn;
}

const action = (text: string) => [{ characterId: 'pj_lyra', kind: 'action' as const, text }];

describe('runTurn', () => {
  it('le code lance le dé demandé puis rappelle le MJ avec le résultat', async () => {
    const llm = scripted(
      JSON.stringify({
        narration: 'Tu t\'élances vers le mât glissant…',
        roll_request: { character_id: 'pj_lyra', ability: 'agilite', difficulty: 12, reason: 'grimper au mât' },
        state_changes: [],
      }),
      JSON.stringify({
        narration: 'Tu atteins la vigie et trouves une longue-vue.',
        state_changes: [
          { op: 'add_item', target: 'pj_lyra', item: { name: 'Longue-vue' } },
          { op: 'remove_item', target: 'pj_lyra', item_name: 'Épée de feu' },
        ],
        suggested_actions: ['Observer le large'],
      }),
    );
    const events: TurnEvent[] = [];
    const input = sampleState();
    const r = await runTurn({ state: input, actions: action('Je grimpe au mât'), llm, rng: () => 0.7, onEvent: (e) => events.push(e) });
    expect(input.turn).toBe(0);
    expect(r.state.turn).toBe(1);
    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[1].at(-1)!.content).toContain('RÉSULTAT DU JET');
    expect(llm.calls[1].at(-1)!.content).toContain('d20 = 15 +3 = 18 contre 12');
    const roll = events.find((e) => e.type === 'roll');
    expect(roll && roll.type === 'roll' && roll.roll.success).toBe(true);
    expect(r.state.characters[0].inventory.some((i) => i.name === 'Longue-vue')).toBe(true);
    expect(r.rejected.some((x) => x.includes('Épée de feu'))).toBe(true);
    expect(r.state.pendingRejections).toEqual(r.rejected);
    expect(r.state.suggestedActions).toEqual(['Observer le large']);
    expect(r.state.log.map((l) => l.kind)).toEqual(['player', 'gm', 'roll', 'gm']);
    const streamed = events.filter((e) => e.type === 'narration_delta').map((e) => (e as { text: string }).text).join('');
    expect(streamed).toContain('Tu atteins la vigie');
  });

  it("met en attente les gains proposés avec un jet : un échec ne donne pas l'objet", async () => {
    const llm = scripted(
      JSON.stringify({
        narration: 'Tu tends la main vers le gant sous la cloche…',
        roll_request: { character_id: 'pj_lyra', ability: 'agilite', difficulty: 12, reason: 'attraper le gant' },
        state_changes: [
          { op: 'add_item', target: 'pj_lyra', item: { name: 'Gant du temps lent' } },
          { op: 'gold', target: 'pj_lyra', delta: 5 },
          { op: 'condition', target: 'pj_lyra', add: 'essoufflée' },
        ],
      }),
      JSON.stringify({ narration: 'La cloche tombe et se brise.', state_changes: [] }),
    );
    const input = sampleState();
    const r = await runTurn({ state: input, actions: action('J\'attrape le gant'), llm, rng: () => 0 });
    const pc = r.state.characters[0];
    expect(pc.inventory.some((i) => i.name === 'Gant du temps lent')).toBe(false);
    expect(pc.gold).toBe(input.characters[0].gold);
    expect(pc.conditions).toContain('essoufflée');
    expect(llm.calls[1].at(-1)!.content).toContain('mis en attente');
    expect(llm.calls[1].at(-1)!.content).toContain('Gant du temps lent');
  });

  it('applique les gains reproposés après un jet réussi', async () => {
    const gain = { op: 'add_item', target: 'pj_lyra', item: { name: 'Gant du temps lent' } };
    const llm = scripted(
      JSON.stringify({ narration: 'Tu tends la main…', roll_request: { character_id: 'pj_lyra', ability: 'agilite', difficulty: 8, reason: 'attraper le gant' }, state_changes: [gain] }),
      JSON.stringify({ narration: 'Tu le tiens.', state_changes: [gain] }),
    );
    const r = await runTurn({ state: sampleState(), actions: action('J\'attrape le gant'), llm, rng: () => 0.9 });
    expect(r.state.characters[0].inventory.filter((i) => i.name === 'Gant du temps lent')).toHaveLength(1);
  });

  it('le code applique une potion de soin avant le MJ et le lui signale', async () => {
    const llm = scripted('{"narration":"La chaleur de la potion se répand."}');
    const input = sampleState();
    input.characters[0].hp = 2;
    const events: TurnEvent[] = [];
    const r = await runTurn({ state: input, actions: action('Je bois ma potion de soin'), llm, rng: () => 0.5, onEvent: (e) => events.push(e) });
    expect(r.state.characters[0].hp).toBe(9);
    expect(r.state.characters[0].inventory.some((i) => i.name === 'Potion de soin')).toBe(false);
    expect(llm.calls[0].at(-1)!.content).toContain('boit sa potion de soin : 1d8+2 = 7 PV rendus');
    expect(events.some((e) => e.type === 'rules')).toBe(true);
  });

  it('les refus du tour précédent sont transmis au MJ', async () => {
    const llm = scripted('{"narration":"Suite."}');
    const s = sampleState();
    s.pendingRejections = ['Le changement Y a été refusé car Lyra ne possède pas « Épée ».'];
    const r = await runTurn({ state: s, actions: action('Je regarde'), llm });
    expect(llm.calls[0][1].content).toContain('ne possède pas « Épée »');
    expect(r.state.pendingRejections).toEqual([]);
  });

  it('retente une fois sur JSON invalide, puis se replie sur une narration seule', async () => {
    const ok = scripted('oups pas de json', '{"narration":"Corrigé.","state_changes":[{"op":"gold","target":"pj_lyra","delta":3}]}');
    const r1 = await runTurn({ state: sampleState(), actions: action('a'), llm: ok });
    expect(ok.calls).toHaveLength(2);
    expect(ok.calls[1].at(-1)!.content).toMatch(/pas un JSON valide/);
    expect(r1.usedFallback).toBe(false);
    expect(r1.state.characters[0].gold).toBe(13);

    const bad = scripted('{"narration": "Le vent tourne et', 'toujours rien');
    const r2 = await runTurn({ state: sampleState(), actions: action('a'), llm: bad });
    expect(r2.usedFallback).toBe(true);
    expect(r2.state.log.at(-1)!.text).toBe('toujours rien');
    expect(r2.state.characters[0].gold).toBe(10);
  });

  it('ne laisse jamais l\'IA fixer un résultat de dé : un jet fantôme est refusé', async () => {
    const llm = scripted('{"narration":"x","roll_request":{"character_id":"pj_inconnu","ability":"force","difficulty":8,"reason":"r"}}');
    const r = await runTurn({ state: sampleState(), actions: action('a'), llm });
    expect(llm.calls).toHaveLength(1);
    expect(r.rejected[0]).toMatch(/n'existe pas/);
  });

  it('limite le nombre de jets par tour', async () => {
    const req = '{"narration":"x","roll_request":{"character_id":"pj_lyra","ability":"force","difficulty":8,"reason":"encore"}}';
    const llm = scripted(req);
    const r = await runTurn({ state: sampleState(), actions: action('a'), llm, rng: seededRng(1) });
    expect(llm.calls).toHaveLength(3);
    expect(r.state.log.filter((l) => l.kind === 'roll')).toHaveLength(2);
    expect(r.rejected.at(-1)).toMatch(/maximum 2 jets/);
  });

  it('en combat, le code résout l\'attaque et le MJ reçoit les événements', async () => {
    const s = applyChanges(sampleState(), [{ op: 'start_combat', enemies: [{ name: 'Noyé', hp: 30, attack: 0, defense: 10 }] }], { rng: seededRng(5) }).state;
    const enemyId = s.combat!.enemies[0].id;
    const llm = scripted('{"narration":"Ta dague mord la chair froide du noyé."}');
    const r = await runTurn({ state: s, actions: [{ characterId: 'pj_lyra', kind: 'attack', text: '', targetId: enemyId }], llm, rng: seededRng(9) });
    expect(llm.calls[0][1].content).toContain('ÉVÉNEMENTS DE COMBAT');
    expect(r.state.log.some((l) => l.kind === 'combat')).toBe(true);
    expect(r.state.combat?.round ?? 99).not.toBe(1);
  });

  it("en combat, refuse les PV en moins proposés par le MJ : le code a déjà appliqué les dégâts du round", async () => {
    const s = applyChanges(sampleState(), [{ op: 'start_combat', enemies: [{ name: 'Noyé', hp: 30, attack: 0, defense: 10 }] }], { rng: seededRng(5) }).state;
    const enemyId = s.combat!.enemies[0].id;
    const hpBefore = s.characters[0].hp;
    const llm = scripted(JSON.stringify({ narration: 'Le noyé griffe Lyra.', state_changes: [{ op: 'hp', target: 'pj_lyra', delta: -4, reason: 'griffe' }, { op: 'hp', target: 'pj_lyra', delta: 2, reason: 'souffle' }] }));
    const r = await runTurn({ state: s, actions: [{ characterId: 'pj_lyra', kind: 'attack', text: '', targetId: enemyId }], llm, rng: seededRng(9) });
    expect(r.rejected.some((x) => x.includes('dégâts du combat'))).toBe(true);
    const combatDamage = r.state.log
      .filter((l) => l.kind === 'combat' && l.text.includes('touche Lyra'))
      .reduce((sum, l) => sum + Number(l.text.match(/(\d+) dégâts/)?.[1] ?? 0), 0);
    expect(r.state.characters[0].hp).toBe(Math.min(hpBefore - combatDamage + 2, r.state.characters[0].maxHp));
  });

  // Vu en partie simulée (Mystère de Vendras) : l'eau bénite d'Oswin était consommée sans effet, faute de dégâts acceptés.
  it("en combat, accepte les dégâts infligés à un ennemi par un personnage que le code n'a pas fait attaquer", async () => {
    const base = sampleState();
    base.characters.push({ ...structuredClone(base.characters[0]), id: 'pj_oswin', name: 'Oswin', playerId: 'joueur-2' });
    const s = applyChanges(base, [{ op: 'start_combat', enemies: [{ name: 'Noyé', hp: 30, attack: 0, defense: 10 }] }], { rng: seededRng(5) }).state;
    const enemyId = s.combat!.enemies[0].id;
    const llm = scripted(JSON.stringify({
      narration: "L'eau bénite d'Oswin brûle le noyé ; la dague de Lyra aussi.",
      state_changes: [
        { op: 'hp', target: enemyId, delta: -5, reason: "Eau bénite lancée par Oswin" },
        { op: 'hp', target: enemyId, delta: -3, reason: 'dague de Lyra' },
      ],
    }));
    const r = await runTurn({ state: s, actions: [{ characterId: 'pj_lyra', kind: 'attack', text: '', targetId: enemyId }, { characterId: 'pj_oswin', kind: 'action', text: "Je lance ma fiole d'eau bénite" }], llm, rng: seededRng(9) });
    const codeDamage = r.state.log
      .filter((l) => l.kind === 'combat' && l.text.includes('Noyé') && l.text.includes('Lyra'))
      .reduce((sum, l) => sum + Number(l.text.match(/(\d+) dégâts/)?.[1] ?? 0), 0);
    expect(r.state.combat!.enemies[0].hp).toBe(30 - codeDamage - 5);
    expect(r.rejected.some((x) => x.includes('dague de Lyra'))).toBe(true);
  });

  it('la carte X est transmise au MJ', async () => {
    const llm = scripted('{"narration":"La scène change."}');
    await runTurn({ state: sampleState(), actions: [{ characterId: 'pj_lyra', kind: 'xcard', text: '' }], llm });
    expect(llm.calls[0][1].content).toContain('CARTE X');
  });
});

describe('résumé glissant', () => {
  it('résume les vieux tours en gardant les récents', async () => {
    const s = sampleState();
    for (let t = 1; t <= 26; t++) {
      s.turn = t;
      addLog(s, { kind: 'player', actorName: 'Lyra', text: `action ${t}` });
      addLog(s, { kind: 'gm', text: `narration ${t}` });
    }
    expect(summaryCutoff(s)).toBe(14);
    const llm = scripted('{"summary":"Lyra a exploré le port et promis de l\'aide à Marek."}');
    const r = await maybeSummarize(s, llm);
    expect(r.summarizedThroughTurn).toBe(14);
    expect(r.summary).toContain('Marek');
    expect(llm.calls[0][1].content).toContain('action 14');
    expect(llm.calls[0][1].content).not.toContain('action 15');
  });

  it('ne fait rien si le résumé échoue', async () => {
    const s = sampleState();
    for (let t = 1; t <= 30; t++) addLog(s, { kind: 'gm', text: 'x', turn: t });
    const r = await maybeSummarize(s, scripted('n\'importe quoi'));
    expect(r).toBe(s);
  });
});

describe('runTurn en combat', () => {
  it('une attaque décrite en texte libre est résolue par le code', async () => {
    const start = applyChanges(sampleState(), [{ op: 'start_combat', enemies: [{ name: 'Bodin des Rois', hp: 30, defense: 5 }] }], { rng: seededRng(3) }).state;
    const llm = scripted('{"narration":"Tes dagues sifflent."}');
    const r = await runTurn({ state: start, actions: action('Je frappe Bodin avec mes dagues'), llm, rng: seededRng(5) });
    expect(r.state.log.some((l) => l.kind === 'combat' && l.text.startsWith('Lyra'))).toBe(true);
  });

  it("refuse un jet pour un personnage inconscient", async () => {
    const state = sampleState();
    state.characters[0].hp = 0;
    state.characters[0].conditions.push('inconscient');
    const llm = scripted(JSON.stringify({ narration: 'Bodin te toise.', roll_request: { character_id: 'pj_lyra', ability: 'charisme', difficulty: 8, reason: 'résister au charme' } }));
    const r = await runTurn({ state, actions: action('Je reprends mes esprits'), llm, rng: seededRng(1) });
    expect(llm.calls).toHaveLength(1);
    expect(r.rejected.some((x) => x.includes('inconscient'))).toBe(true);
  });
});
