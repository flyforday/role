import { describe, expect, it } from 'vitest';
import { applyChanges, enterScene, gameFromScenario } from '@veillee/engine';
import { findScenario } from './scenarios';

describe('reddition du meunier (Cloche sous le lac)', () => {
  it('le combat contre Gaspard reprend le seuil de 6 PV du scénario, même si le MJ l’oublie', () => {
    const sc = findScenario('cloche-sous-le-lac')!;
    const state = gameFromScenario(sc, { lines: [], veils: [] });
    const gaspardScene = sc.scenes.find((s) => s.encounter?.enemies.some((e) => /Gaspard/.test(e.name)))!;
    enterScene(state, gaspardScene.id);
    const r = applyChanges(state, [{ op: 'start_combat', enemies: [{ name: 'Gaspard Morel', hp: 12, attack: 3, defense: 11, damage: '1d6+1' }] }]);
    expect(r.state.combat?.enemies[0].surrenderAt).toBe(6);
  });

  it('un ennemi qui ne figure pas dans la scène n’a pas de seuil', () => {
    const sc = findScenario('cloche-sous-le-lac')!;
    const state = gameFromScenario(sc, { lines: [], veils: [] });
    const r = applyChanges(state, [{ op: 'start_combat', enemies: [{ name: 'Loup', hp: 6 }] }]);
    expect(r.state.combat?.enemies[0].surrenderAt).toBeUndefined();
  });
});
