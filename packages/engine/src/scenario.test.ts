import { describe, expect, it } from 'vitest';
import { applyChanges } from './changes';
import { createCharacter } from './rules';
import { currentScene, gameFromScenario, type Scenario } from './scenario';
import { sampleState } from './fixtures.test-utils';

const scenario: Scenario = {
  id: 'test',
  title: 'Le puits',
  credits: { author: 'Test', license: 'CC0' },
  genre: 'Fantasy',
  tone: 'Mystère',
  blurb: 'Un puits étrange.',
  players: '1',
  minPlayers: 1,
  duration: '1 h',
  setting: 'Un hameau.',
  pitch: 'Le puits chante.',
  secretPlot: 'Une sirène vit au fond.',
  gmAdvice: 'Soyez gentil.',
  locations: [
    { id: 'hameau', name: 'Le hameau' },
    { id: 'puits', name: 'Le fond du puits' },
  ],
  npcs: [
    { id: 'jeanne', name: 'Jeanne', description: 'Fermière', attitude: 'inquiète', motivation: 'Retrouver son seau.', locationId: 'hameau' },
    { id: 'sirene', name: 'La sirène', description: 'Écailles', attitude: 'triste', motivation: 'Sortir.', secret: 'Elle est la fille de Jeanne.', hp: 10 },
  ],
  quest: { id: 'puits', title: 'Le puits qui chante', objective: 'Comprendre le chant.' },
  lore: [{ keywords: ['puits'], text: 'Le puits a trois cents ans.' }],
  startSceneId: 'debut',
  scenes: [
    { id: 'debut', title: 'Le hameau', locationId: 'hameau', readAloud: 'Le puits chante.', gmNotes: '…', npcIds: ['jeanne'], exits: [{ to: 'fond', when: 'descente' }] },
    { id: 'fond', title: 'Le fond', locationId: 'puits', readAloud: 'Il fait noir.', gmNotes: '…', npcIds: ['sirene'], exits: [], ending: 'victoire' },
  ],
};

function scenarioGame() {
  const s = gameFromScenario(scenario, { lines: [], veils: [] });
  s.characters.push(
    createCharacter({ id: 'pj_lyra', name: 'Lyra', concept: 'Éclaireuse', background: '', abilities: { force: 0, agilite: 3, endurance: 1, intelligence: 0, perception: 2, charisme: 0 }, weaponId: 'arme-dague' }),
  );
  return s;
}

describe('scénarios prêts à jouer', () => {
  it('crée la partie sur la première scène, avec son ouverture et ses seuls PNJ', () => {
    const s = scenarioGame();
    expect(currentScene(s)?.id).toBe('debut');
    expect(s.currentLocationId).toBe('hameau');
    expect(s.log[0].text).toBe('Le puits chante.');
    expect(s.npcs.map((n) => n.id)).toEqual(['jeanne']);
    expect(s.locations.map((l) => l.id)).toEqual(['hameau']);
    expect(s.quests[0].id).toBe('puits');
  });

  it('passe à la scène suivante : lieu, PNJ de la scène, progression', () => {
    const r = applyChanges(scenarioGame(), [{ op: 'scene', scene_id: 'fond' }]);
    expect(r.rejected).toEqual([]);
    expect(currentScene(r.state)?.id).toBe('fond');
    expect(r.state.currentLocationId).toBe('puits');
    expect(r.state.npcs.find((n) => n.id === 'sirene')).toMatchObject({ hp: 10, maxHp: 10, secrets: ['Elle est la fille de Jeanne.'] });
    expect(r.state.scenario?.visitedSceneIds).toEqual(['debut', 'fond']);
    expect(r.events.some((e) => e.includes('touche à sa fin'))).toBe(true);
  });

  it('refuse une scène inconnue ou une partie sans scénario, ignore la scène en cours', () => {
    const s = scenarioGame();
    const r = applyChanges(s, [
      { op: 'scene', scene_id: 'nulle_part' },
      { op: 'scene', scene_id: 'debut' },
    ]);
    expect(r.rejected.map((x) => x.reason)).toEqual([expect.stringMatching(/scène inconnue/)]);
    expect(currentScene(r.state)?.id).toBe('debut');
    const free = applyChanges(sampleState(), [{ op: 'scene', scene_id: 'debut' }]);
    expect(free.rejected[0].reason).toMatch(/ne suit pas de scénario/);
  });

  it("refuse une fin victorieuse qui n'est pas une sortie de la scène en cours", () => {
    const sc: Scenario = {
      ...scenario,
      scenes: [
        { ...scenario.scenes[0], exits: [{ to: 'milieu', when: 'descente' }] },
        { id: 'milieu', title: 'La margelle', locationId: 'hameau', readAloud: '…', gmNotes: '…', exits: [{ to: 'fond', when: 'plongée' }] },
        scenario.scenes[1],
      ],
    };
    const s = gameFromScenario(sc, { lines: [], veils: [] });
    const r = applyChanges(s, [{ op: 'scene', scene_id: 'fond' }]);
    expect(r.rejected[0].reason).toMatch(/n'est pas une sortie.*sorties : milieu/);
    const ok = applyChanges(applyChanges(s, [{ op: 'scene', scene_id: 'milieu' }]).state, [{ op: 'scene', scene_id: 'fond' }]);
    expect(ok.rejected).toEqual([]);
  });

  it("exige l'objet demandé par la sortie, même retiré dans le même tour", () => {
    const sc: Scenario = { ...scenario, scenes: [{ ...scenario.scenes[0], exits: [{ to: 'fond', when: 'la relique est rendue', requiresItem: ['reliquaire', 'relique'] }] }, scenario.scenes[1]] };
    const s = gameFromScenario(sc, { lines: [], veils: [] });
    s.characters.push(createCharacter({ id: 'pj-1', name: 'Ana', concept: 'Voleuse', background: '', abilities: { force: 0, agilite: 3, endurance: 1, intelligence: 0, perception: 2, charisme: 0 }, weaponId: 'arme-dague' }));
    const refused = applyChanges(s, [{ op: 'scene', scene_id: 'fond' }]);
    expect(refused.rejected[0].reason).toMatch(/objet requis \(reliquaire \/ relique\)/);
    const created = applyChanges(s, [
      { op: 'add_item', target: 'pj-1', item: { name: 'relique' } },
      { op: 'scene', scene_id: 'fond' },
    ]);
    expect(created.rejected.map((x) => x.change.op)).toEqual(['scene']);
    const withRelic = applyChanges(s, [{ op: 'add_item', target: 'pj-1', item: { name: 'Reliquaire de Saint-Aubrin' } }]).state;
    const r = applyChanges(withRelic, [
      { op: 'remove_item', target: 'pj-1', item_name: 'Reliquaire de Saint-Aubrin' },
      { op: 'scene', scene_id: 'fond' },
    ]);
    expect(r.rejected).toEqual([]);
    expect(currentScene(r.state)?.id).toBe('fond');
  });

  it("ne crée un objet clé que dans la scène où le scénario permet de le trouver, puis le laisse passer de main en main", () => {
    const sc: Scenario = {
      ...scenario,
      scenes: [
        { ...scenario.scenes[0], exits: [{ to: 'moulin', when: 'enquête' }, { to: 'fond', when: 'la relique est rendue', requiresItem: ['reliquaire', 'relique'] }] },
        { id: 'moulin', title: 'Le moulin', locationId: 'hameau', readAloud: '…', gmNotes: '…', keyItems: ['reliquaire'], exits: [{ to: 'debut', when: 'retour' }] },
        scenario.scenes[1],
      ],
    };
    const s = gameFromScenario(sc, { lines: [], veils: [] });
    for (const id of ['pj-1', 'pj-2']) s.characters.push(createCharacter({ id, name: id, concept: 'Voleuse', background: '', abilities: { force: 0, agilite: 3, endurance: 1, intelligence: 0, perception: 2, charisme: 0 }, weaponId: 'arme-dague' }));
    const bluff = applyChanges(s, [{ op: 'add_item', target: 'pj-1', item: { name: 'Reliquaire de Saint-Aubrin' } }]);
    expect(bluff.rejected[0].reason).toMatch(/objet clé.*« Le moulin »/);
    expect(bluff.rejected[0].reason).toMatch(/Ne le crée pas/);
    const atMill = applyChanges(applyChanges(s, [{ op: 'scene', scene_id: 'moulin' }]).state, [{ op: 'add_item', target: 'pj-1', item: { name: 'Reliquaire de Saint-Aubrin' } }]);
    expect(atMill.rejected).toEqual([]);
    const back = applyChanges(atMill.state, [{ op: 'scene', scene_id: 'debut' }]).state;
    const given = applyChanges(back, [
      { op: 'remove_item', target: 'pj-1', item_name: 'Reliquaire de Saint-Aubrin' },
      { op: 'add_item', target: 'pj-2', item: { name: 'Reliquaire de Saint-Aubrin' } },
    ]);
    expect(given.rejected).toEqual([]);
    expect(applyChanges(s, [{ op: 'add_item', target: 'pj-1', item: { name: 'Corde' } }]).rejected).toEqual([]);
  });

  it('refuse de changer de scène en plein combat', () => {
    const s = applyChanges(scenarioGame(), [{ op: 'start_combat', enemies: [{ name: 'Rat', hp: 3 }] }]).state;
    const r = applyChanges(s, [{ op: 'scene', scene_id: 'fond' }]);
    expect(r.rejected[0].reason).toMatch(/combat/);
  });

  it("fait entrer un PNJ du scénario avec sa fiche complète quand l'IA le cite par son id", () => {
    const r = applyChanges(scenarioGame(), [{ op: 'npc', npc: { id: 'sirene', attitude: 'curieuse' } }]);
    expect(r.rejected).toEqual([]);
    expect(r.state.npcs.find((n) => n.id === 'sirene')).toMatchObject({ name: 'La sirène', attitude: 'curieuse', hp: 10 });
  });

  describe('déplacements dans un scénario', () => {
    const sc: Scenario = {
      ...scenario,
      locations: [...scenario.locations, { id: 'grange', name: "L'atelier de la grange" }],
      scenes: [
        { ...scenario.scenes[0], exits: [{ to: 'grange', when: 'visite de la grange' }, { to: 'fond', when: 'descente' }] },
        { id: 'grange', title: 'La grange', locationId: 'grange', readAloud: 'Du foin.', gmNotes: '…', exits: [{ to: 'debut', when: 'retour' }] },
        scenario.scenes[1],
      ],
    };
    const game = () => gameFromScenario(sc, { lines: [], veils: [] });

    it("reconnaît un lieu du scénario par son nom ou par l'id d'une scène au lieu d'en créer un doublon", () => {
      const byName = applyChanges(game(), [{ op: 'move', location_id: 'hameau', new_location: { name: 'atelier de la grange' } }]);
      expect(byName.rejected).toEqual([]);
      expect(byName.state.currentLocationId).toBe('grange');
      expect(byName.state.locations.map((l) => l.id).sort()).toEqual(['grange', 'hameau']);
      const bySceneId = applyChanges(game(), [{ op: 'move', location_id: 'fond', new_location: { name: 'Le fond' } }]);
      expect(bySceneId.state.currentLocationId).toBe('puits');
      expect(bySceneId.state.locations.map((l) => l.id).sort()).toEqual(['hameau', 'puits']);
      const plain = applyChanges(game(), [{ op: 'move', location_id: 'grange' }]);
      expect(plain.rejected).toEqual([]);
      expect(plain.state.currentLocationId).toBe('grange');
    });

    it('ignore sans refus un déplacement vers le lieu actuel', () => {
      const r = applyChanges(game(), [{ op: 'move', location_id: 'hameau' }]);
      expect(r.rejected).toEqual([]);
      expect(r.state.currentLocationId).toBe('hameau');
    });
  });
});
