import { describe, expect, it } from 'vitest';
import { exportSave, importSave } from './savefile';
import { sampleState } from './fixtures.test-utils';

describe('sauvegardes', () => {
  it('répare un personnage resté « inconscient » alors qu’il a des PV', () => {
    const s = sampleState();
    s.characters[0].hp = 7;
    s.characters[0].conditions = ['inconscient', 'empoisonné'];
    expect(importSave(exportSave(s)).characters[0].conditions).toEqual(['empoisonné']);
  });

  it('garde « inconscient » à 0 PV', () => {
    const s = sampleState();
    s.characters[0].hp = 0;
    s.characters[0].conditions = ['inconscient'];
    expect(importSave(exportSave(s)).characters[0].conditions).toEqual(['inconscient']);
  });
});
