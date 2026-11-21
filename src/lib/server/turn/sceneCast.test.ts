import { describe, expect, it } from 'vitest';
import { detectSceneCast, distinctiveNameParts, namePartUsedAsName, recordedLocationName, sameScenePlace, type SceneCastCharacter } from './sceneCast';

// Record dates are written as the database returns them, which a plain Date cannot read.
const character = (id: string, name: string, state: Record<string, unknown> = {}, extra: Partial<SceneCastCharacter> = {}): SceneCastCharacter =>
	({ id, name, status: 'active', state, metadata: {}, updatedAt: '2026-11-15 22:33:00.594+00', ...extra });

const HALL = 'The Palace of the Triarchs - The Hall of the Three Thrones, the dais';
const locationNames = new Map([
	['loc_hall', 'The Hall of the Three Thrones'],
	['loc_hall_dais', HALL],
	['loc_stair', "The Palace of the Triarchs - The Triarchs' Stair, the upper flight"],
	['loc_dragonstone_hall', 'Dragonstone - The Stone Drum, The Great Hall'],
]);

describe('sameScenePlace', () => {
	it('treats a header spot as the known place it stands in', () => {
		expect(sameScenePlace('The Hall of the Three Thrones', HALL)).toBe(true);
		expect(sameScenePlace("The Palace of the Triarchs - The Triarchs' Stair, the upper flight", "The Palace of the Triarchs - The Triarchs' Stair, the last flight")).toBe(true);
		expect(sameScenePlace('The North - Barrowton, the Royal Camp below the Great Barrow', 'The North - Barrowton, the Great Barrow and the Royal Camp below it')).toBe(true);
	});

	it('keeps different rooms, same-named rooms in different regions, and bare regions apart', () => {
		expect(sameScenePlace("King's Landing - The Red Keep, the small council chamber", "King's Landing - The Red Keep, the throne room")).toBe(false);
		expect(sameScenePlace('Winterfell - The Great Hall', 'Dragonstone - The Stone Drum, The Great Hall')).toBe(false);
		expect(sameScenePlace('Dragonstone', 'Dragonstone - The Stone Drum, The Great Hall')).toBe(false);
		expect(sameScenePlace("The Palace of the Triarchs - The Triarchs' Stair, the upper flight", HALL)).toBe(false);
		expect(sameScenePlace('', HALL)).toBe(false);
	});
});

describe('names in the prose', () => {
	const cast = [character('malaquo', 'Malaquo Maegyr'), character('maelaro', 'Maelaro Maegyr'), character('nyessos', 'Nyessos Vhassar'),
		character('jon', 'Jon Snow'), character('dustin', 'Barbrey Dustin'), character('harys', 'Ser Harys Rollingford')];

	it('finds the name parts only one character carries', () => {
		const parts = distinctiveNameParts(cast);
		expect(parts.get('malaquo')).toEqual(['malaquo']);
		expect(parts.get('maelaro')).toEqual(['maelaro']);
		expect(parts.get('dustin')).toEqual(['barbrey', 'dustin']);
		expect(parts.get('harys')).toEqual(['harys', 'rollingford']);
		expect(parts.get('jon')).toEqual(['snow']);
	});

	it('tells a name from the same word used as an ordinary word', () => {
		expect(namePartUsedAsName('The steward bows. Malaquo turns his head.', 'malaquo')).toBe(true);
		expect(namePartUsedAsName('Lady Dustin raises one gloved hand.', 'dustin')).toBe(true);
		expect(namePartUsedAsName('Snow hisses where it lands on his back, and the snow keeps falling.', 'snow')).toBe(false);
		expect(namePartUsedAsName('He nods to Snow across the fire.', 'snow')).toBe(true);
		expect(namePartUsedAsName("Doran's letter lies unopened on the board.", 'doran')).toBe(false);
		expect(namePartUsedAsName('Nothing here.', 'malaquo')).toBe(false);
	});
});

describe('detectSceneCast', () => {
	const sceneStartedAt = '2026-11-15 22:20:00.843+00';
	const base = { locationNames, scenePlace: HALL, sceneStartedAt };

	it('casts everyone the records place in the room, whichever record of the room they point at', () => {
		const cast = detectSceneCast({ ...base, sceneTexts: ['Ser Harys Rollingford stands at the foot of the dais, holding his letters.'], characters: [
			character('malaquo', 'Malaquo Maegyr', { currentLocation: 'loc_hall_dais' }),
			character('doniphos', 'Doniphos Paenymion', { currentLocation: 'loc_hall' }),
			character('draqo', 'Draqo', { currentLocation: 'The Hall of the Three Thrones' }),
			character('harys', 'Ser Harys Rollingford', { currentLocation: 'loc_hall' }),
		] });
		expect([...cast.named]).toEqual(['harys']);
		expect([...cast.colocated].sort()).toEqual(['doniphos', 'draqo', 'malaquo']);
		expect(cast.elsewhere.size).toBe(0);
	});

	it('casts a character named by a short name and leaves out one only spoken of', () => {
		const cast = detectSceneCast({ ...base, sceneStartedAt: null, characters: [
			character('malaquo', 'Malaquo Maegyr'), character('nyessos', 'Nyessos Vhassar'), character('tywin', 'Tywin Lannister'),
			character('doran', 'Doran Martell'),
		], sceneTexts: ["Malaquo turns his head a finger's width. Nyessos leans forward on the ivory throne and smiles. “Tywin would pay,” he says. Doran's letter lies unopened."] });
		expect([...cast.named].sort()).toEqual(['malaquo', 'nyessos']);
	});

	it('marks a party member recorded elsewhere, and ignores stale, absent and dead records', () => {
		const cast = detectSceneCast({ ...base, sceneTexts: ['The hall is quiet.'], characters: [
			character('maekar', 'Maekar', { currentLocation: 'loc_dragonstone_hall', partyMember: true }),
			character('old', 'Vhaela Maegyr', { currentLocation: 'loc_hall' }, { updatedAt: '2026-11-10T10:00:00.000Z' }),
			character('dead', 'Qorvo Taelarys', { currentLocation: 'loc_hall' }, { status: 'deceased' }),
		] });
		expect([...cast.elsewhere]).toEqual(['maekar']);
		expect(cast.colocated.size).toBe(0);
		expect(cast.named.size).toBe(0);
	});

	it('does not cast people a letter speaks of, or a word that belongs to another proper noun', () => {
		const cast = detectSceneCast({ ...base, sceneStartedAt: null, characters: [
			character('jon', 'Jon Snow'), character('sansa', 'Sansa Stark', { aliases: ['Lady Sansa'] }),
			character('vhaegon', 'Vhaegon', { aliases: ['the blind white dragon'] }), character('walder', 'Black Walder Frey'),
			character('gerold', 'Gerold Dayne', { aliases: ['Ser Gerold'] }),
		], sceneTexts: ["You read by the fire. *Lady Sansa is with the queen, I am told. Jon Snow, Lord Commander of the Night's Watch, and only that.*\n\nWhite Harbor crossbows stand along the palisade. Ser Gerold turns from the fire before the sentence is finished."] });
		expect([...cast.named]).toEqual(['gerold']);
		expect(namePartUsedAsName('White Harbor crossbows stand along the palisade.', 'white')).toBe(false);
		expect(namePartUsedAsName('Then Malaquo Maegyr rises.', 'malaquo', new Set(['malaquo', 'maegyr']))).toBe(true);
	});

	it('trusts a record written this scene over a name in the prose, and the prose over an older record', () => {
		const texts = ['Sansa watches the gate from the rampart. Gerold stands at the fire.'];
		const cast = detectSceneCast({ ...base, sceneTexts: texts, characters: [
			// Written during this scene: she is on Dragonstone, so the prose is speaking of her.
			character('sansa', 'Sansa Stark', { currentLocation: 'loc_dragonstone_hall' }),
			// Last written days ago: out of date, so the prose decides.
			character('gerold', 'Gerold Dayne', { currentLocation: 'High Hermitage' }, { updatedAt: '2026-11-12T15:00:00.000Z' }),
		] });
		expect([...cast.named]).toEqual(['gerold']);
		expect([...cast.elsewhere]).toEqual(['sansa']);
	});

	it('resolves a recorded place id to its name and keeps a plain name', () => {
		expect(recordedLocationName(character('a', 'A', { currentLocation: 'loc_hall' }), locationNames)).toBe('The Hall of the Three Thrones');
		expect(recordedLocationName(character('b', 'B', { location: 'High Hermitage' }), locationNames)).toBe('High Hermitage');
		expect(recordedLocationName(character('c', 'C'), locationNames)).toBe('');
		// The current location wins over an older id field left on the record.
		expect(recordedLocationName(character('d', 'D', { currentLocationId: 'The Westerlands', currentLocation: 'loc_hall' }), locationNames)).toBe('The Hall of the Three Thrones');
	});
});
