import { describe, expect, it } from 'vitest';
import { applyChanges } from './changes';
import { potionFromText } from './potions';
import { createCharacter } from './rules';
import { sampleState } from './fixtures.test-utils';

function party() {
  const s = sampleState();
  s.characters.push(createCharacter({ id: 'pj_bram', name: 'Bram', concept: 'Guerrier', background: '', abilities: { force: 3, agilite: 0, endurance: 2, intelligence: 0, perception: 1, charisme: 0 } }));
  return s;
}

describe('potions de soin', () => {
  it('soigne le compagnon nommé, le réveille et retire la potion', () => {
    const s = party();
    s.characters[1].hp = 0;
    s.characters[1].conditions = ['inconscient'];
    const use = potionFromText(s, 'pj_lyra', 'Je verse ma potion de soin entre les lèvres de Bram', () => 0.5);
    expect(use).not.toBeNull();
    expect(use!.changes[0]).toMatchObject({ op: 'hp', target: 'pj_bram', delta: 7 }); // 1d8 → 5, +2
    const r = applyChanges(s, use!.changes);
    expect(r.rejected).toEqual([]);
    expect(r.state.characters[1].hp).toBe(7);
    expect(r.state.characters[1].conditions).not.toContain('inconscient');
    expect(r.state.characters[0].inventory.some((i) => i.name === 'Potion de soin')).toBe(false);
  });

  it('soigne soi-même quand aucun allié n’est nommé', () => {
    const s = party();
    s.characters[0].hp = 3;
    expect(potionFromText(s, 'pj_lyra', 'Je bois ma potion', () => 0)?.changes[0]).toMatchObject({ target: 'pj_lyra', delta: 3 });
  });

  it('annonce les PV réellement rendus quand le jet dépasse les PV manquants', () => {
    const s = party();
    s.characters[1].hp = s.characters[1].maxHp - 3;
    const use = potionFromText(s, 'pj_lyra', 'Je tends ma potion de soin à Bram', () => 0.5)!;
    expect(use.changes[0]).toMatchObject({ delta: 3 });
    expect(use.text).toContain('= 7, 3 PV rendus (PV au maximum)');
  });

  it('ne fait rien sans potion, sans geste d’usage ou si la cible a tous ses PV', () => {
    const s = party();
    s.characters[0].hp = 3;
    expect(potionFromText(s, 'pj_lyra', 'Je regarde ma potion de soin', () => 0.5)).toBeNull();
    expect(potionFromText(s, 'pj_lyra', 'Je fais boire ma potion à Bram', () => 0.5)).toBeNull(); // Bram a tous ses PV
    s.characters[0].inventory = s.characters[0].inventory.filter((i) => !i.name.includes('Potion'));
    expect(potionFromText(s, 'pj_lyra', 'Je bois ma potion de soin', () => 0.5)).toBeNull();
  });
});
