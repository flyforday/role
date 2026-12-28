import { describe, expect, it } from 'vitest';
import { enterScene, gameFromScenario } from '@veillee/engine';
import { findScenario } from './scenarios';
import { STALL_TURNS, scenarioExtract } from './context';
import { SCENARIO_INSTRUCTIONS } from './gm-prompt';
import { exportSave, importSave } from './savefile';

const safety = { lines: [], veils: [] };

function towerInLibrary() {
  const sc = findScenario('tour-mage-absent');
  if (!sc) throw new Error('scénario introuvable');
  const state = gameFromScenario(sc, safety);
  state.turn = 5;
  enterScene(state, 'bibliotheque');
  return state;
}

describe('groupe enlisé dans une scène', () => {
  it('note le tour d’entrée dans la scène', () => {
    const state = towerInLibrary();
    expect(state.scenario?.sceneSinceTurn).toBe(5);
    // rentrer dans la même scène ne remet pas le compteur à zéro
    state.turn = 8;
    enterScene(state, 'bibliotheque');
    expect(state.scenario?.sceneSinceTurn).toBe(5);
  });

  it('dit au MJ que les sorties sont toujours praticables', () => {
    const text = scenarioExtract(towerInLibrary()) ?? '';
    expect(text).toMatch(/passages toujours praticables/);
    expect(SCENARIO_INSTRUCTIONS).toMatch(/n'invente jamais de porte verrouillée/);
  });

  it('ne relance pas le MJ avant le seuil', () => {
    const state = towerInLibrary();
    state.turn = 5 + STALL_TURNS - 1;
    expect(scenarioExtract(state)).not.toMatch(/ENLISEMENT/);
  });

  it('relance le MJ après le seuil, en nommant les sorties et en levant les obstacles inventés', () => {
    const state = towerInLibrary();
    state.turn = 5 + STALL_TURNS;
    const text = scenarioExtract(state) ?? '';
    expect(text).toMatch(/ENLISEMENT : le groupe est dans cette scène depuis 6 tours/);
    expect(text).toMatch(/\[sommet\]/);
    expect(text).toMatch(/\[atelier\]/);
    expect(text).toMatch(/n'existent pas dans le scénario/);
  });

  it('ne relance pas pendant un combat ni dans une scène finale', () => {
    const state = towerInLibrary();
    state.turn = 30;
    state.combat = { round: 1, order: [], enemies: [], turnIndex: 0 } as never;
    expect(scenarioExtract(state)).not.toMatch(/ENLISEMENT/);
    state.combat = null;
    enterScene(state, 'epilogue_tour');
    state.turn = 60;
    expect(scenarioExtract(state)).not.toMatch(/ENLISEMENT/);
  });

  it('une ancienne sauvegarde sans compteur repart du tour en cours', () => {
    const state = towerInLibrary();
    state.turn = 40;
    delete state.scenario!.sceneSinceTurn;
    const back = importSave(exportSave(state));
    expect(back.scenario?.sceneSinceTurn).toBe(40);
    expect(scenarioExtract(back)).not.toMatch(/ENLISEMENT/);
  });
});
