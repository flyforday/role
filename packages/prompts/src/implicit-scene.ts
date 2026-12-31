import type { GameState } from '@veillee/engine';

/** Nombre de mots consécutifs repris du texte d'ouverture d'une scène à partir duquel le récit est considéré comme y être entré. */
export const IMPLICIT_SCENE_WORDS = 8;

const words = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);

/**
 * Le MJ raconte parfois l'arrivée dans la scène suivante (il en recopie le texte d'ouverture) sans proposer { "op": "scene" } :
 * la partie reste alors bloquée dans l'ancienne scène, avec ses notes, et le MJ improvise hors du scénario.
 * Renvoie la sortie de la scène en cours dont le texte d'ouverture est repris mot pour mot dans la narration, s'il y en a une.
 */
export function implicitSceneExit(state: GameState, narration: string): string | null {
  const sc = state.scenario;
  if (!sc) return null;
  const current = sc.scenario.scenes.find((s) => s.id === sc.currentSceneId);
  if (!current || current.ending) return null;
  const told = ` ${words(narration).join(' ')} `;
  for (const exit of current.exits) {
    const target = sc.scenario.scenes.find((s) => s.id === exit.to);
    if (!target) continue;
    const w = words(target.readAloud);
    for (let i = 0; i + IMPLICIT_SCENE_WORDS <= w.length; i++) {
      if (told.includes(` ${w.slice(i, i + IMPLICIT_SCENE_WORDS).join(' ')} `)) return target.id;
    }
  }
  return null;
}
