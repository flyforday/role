import { describe, expect, it } from 'vitest';
import { createCharacter, enterScene, gameFromScenario } from '@veillee/engine';
import { findScenario } from './scenarios';
import { runTurn, type LlmCall } from './orchestrator';
import { implicitSceneExit } from './implicit-scene';

const safety = { lines: [], veils: [] };

function game(scenarioId: string, sceneId: string) {
  const sc = findScenario(scenarioId);
  if (!sc) throw new Error('scénario introuvable');
  const state = gameFromScenario(sc, safety);
  state.characters.push(createCharacter({ id: 'pj-1', name: 'Kaela', concept: 'Guerrière', background: '', abilities: { force: 3, agilite: 0, endurance: 2, intelligence: 0, perception: 1, charisme: 0 } }));
  state.turn = 8;
  enterScene(state, sceneId);
  return state;
}

const reply = (narration: string, state_changes: unknown[] = []): LlmCall => async () => JSON.stringify({ narration, roll_request: null, state_changes });
const act = [{ characterId: 'pj-1', kind: 'action' as const, text: 'Je reprends la route des mines.' }];

describe('entrée implicite dans la scène suivante', () => {
  // Vu en partie simulée (Gobelins, tour 11) : le MJ recopie la réplique de Canif (scène « Sous la montagne ») sans changer de scène.
  const canif = 'Leur chef, coiffé d’un casque trop grand, ricane : « Yah ah ah ! Voici nos nouveaux frères, mes frères ! Du sang neuf pour le maître nécromant ! »';

  it('reconnaît le texte d’ouverture d’une sortie repris dans la narration', () => {
    expect(implicitSceneExit(game('gobelins-claymores', 'fee'), canif)).toBe('mine');
  });

  it('ignore une narration qui ne reprend que quelques mots', () => {
    expect(implicitSceneExit(game('gobelins-claymores', 'fee'), 'Des gobelins ricanent dans le noir, mes frères.')).toBeNull();
  });

  it('le code fait le changement de scène que le MJ a oublié', async () => {
    const r = await runTurn({ state: game('gobelins-claymores', 'fee'), actions: act, llm: reply(canif) });
    expect(r.state.scenario?.currentSceneId).toBe('mine');
  });

  it('ne change rien si le MJ a lui-même changé de scène', async () => {
    const r = await runTurn({ state: game('gobelins-claymores', 'fee'), actions: act, llm: reply(canif, [{ op: 'scene', scene_id: 'mine' }]) });
    expect(r.state.scenario?.currentSceneId).toBe('mine');
    expect(r.state.log.filter((l) => l.text === 'Scène : Sous la montagne')).toHaveLength(1);
  });

  it('garde le verrou de l’objet exigé', async () => {
    const sc = findScenario('cloche-sous-le-lac')!;
    const epilogue = sc.scenes.find((s) => s.id === 'epilogue')!;
    const r = await runTurn({ state: game('cloche-sous-le-lac', 'chapelle'), actions: act, llm: reply(epilogue.readAloud) });
    expect(r.state.scenario?.currentSceneId).toBe('chapelle');
  });
});
