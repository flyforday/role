import type { StateChange } from './changes';
import { parseDice, rollDice, type Rng } from './dice';
import { normalize } from './rules';
import type { GameState, Item } from './types';

/** Gestes qui signalent l'usage d'une potion (texte normalisé, sans accents). */
const USE_WORDS = /\b(bo[ia]\w*|avale\w*|ingurgit\w*|siffl\w*|vers\w*|donn\w*|tend\w*|fai[st]? boire|glisse\w*|administr\w*|utilis\w*|debouch\w*|ouvr\w*|sor[st] (?:ma|une|la)|applique\w*|lanc\w*)\b/;
const DEFAULT_HEAL = '1d8+2';

export interface PotionUse {
  changes: StateChange[];
  /** Phrase transmise au MJ et au journal. */
  text: string;
}

function healingPotion(inventory: Item[]): Item | undefined {
  return inventory.find((i) => {
    const n = normalize(i.name);
    return n.includes('potion') && n.includes('soin');
  });
}

/**
 * Reconnaît l'usage d'une potion de soin décrit en texte libre (« je verse ma potion de soin à Lisandre »).
 * Le code lance les dés et propose les changements (PV rendus + potion retirée), appliqués avec les mêmes
 * garde-fous que ceux du MJ. Renvoie null si le texte ne décrit pas cet usage, si le personnage n'a pas de potion
 * ou si la cible a déjà tous ses PV.
 */
export function potionFromText(state: GameState, characterId: string, text: string, rng: Rng): PotionUse | null {
  const user = state.characters.find((c) => c.id === characterId);
  if (!user) return null;
  const t = normalize(text);
  if (!t.includes('potion') || !USE_WORDS.test(t)) return null;
  const potion = healingPotion(user.inventory);
  if (!potion) return null;
  // la cible : un autre personnage nommé dans le texte, sinon soi-même
  const named = state.characters.find(
    (c) => c.id !== user.id && normalize(c.name).split(/[^a-z0-9]+/).some((w) => w.length > 2 && new RegExp(`\\b${w}\\b`).test(t)),
  );
  const target = named ?? user;
  if (target.hp >= target.maxHp) return null;
  const expr = potion.description?.match(/\d+d\d+(?:\s*[+-]\s*\d+)?/)?.[0].replace(/\s+/g, '') ?? DEFAULT_HEAL;
  const roll = rollDice(parseDice(expr) ? expr : DEFAULT_HEAL, rng);
  const heal = Math.min(Math.max(1, roll.total), target.maxHp - target.hp);
  const rolled = roll.total === heal ? `${heal}` : `${roll.total}, ${heal}`;
  const who = target === user ? `${user.name} boit sa ${potion.name.toLowerCase()}` : `${user.name} fait boire sa ${potion.name.toLowerCase()} à ${target.name}`;
  return {
    changes: [
      { op: 'hp', target: target.id, delta: heal, reason: potion.name },
      { op: 'remove_item', target: user.id, item_name: potion.name, quantity: 1 },
    ],
    text: `${who} : ${roll.expr} = ${rolled} PV rendus${heal < roll.total ? ' (PV au maximum)' : ''} (le code a déjà appliqué les PV et retiré la potion).`,
  };
}
