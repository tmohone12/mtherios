import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ askJevChoices: vi.fn() }));
vi.mock('./jev', async (original) => ({ ...(await original<typeof import('./jev')>()), askJevChoices: mocks.askJevChoices }));

import { interpretSceneBasics, sceneBasicsCandidates, sceneBasicsFallback, sceneBasicsQuestions } from './sceneBasics';

const characters = [
	{ id: 'aurion', name: 'Aurion Maegyr', present: true },
	{ id: 'draqo', name: 'Draqo', present: true },
	{ id: 'malaquo', name: 'Malaquo Maegyr', aliases: ['the Triarch'], present: true },
	{ id: 'talisa', name: 'Talisa Maegyr', present: false },
	{ id: 'benerro', name: 'Benerro', present: false },
];
const locations = [
	{ id: 'stair', name: "The Triarchs' Stair" },
	{ id: 'hall', name: 'The Hall of the Three Thrones' },
	{ id: 'palace', name: 'The Palace of the Triarchs' },
	{ id: 'temple', name: 'The Temple of the Lord of Light' },
];
const narration = 'The doors of the Hall of the Three Thrones close behind you. The Triarch is carried to the dais and Draqo stays at the foot of the stair. Talisa Maegyr is waiting by the pillars.';
const base = { narration, playerText: 'I follow my uncle in.', characters, locations, currentLocationId: 'stair', playerEntityId: 'aurion' };
const answer = (choice: string, confidence = 0.9) => ({ type: 'choice' as const, choice, confidence, probabilities: { [choice]: confidence } });

describe('scene basics candidates', () => {
	it('asks about those in the scene and those the passage names, never the player or unmentioned people', () => {
		const candidates = sceneBasicsCandidates(base);
		expect(candidates.characters.map(character => character.id)).toEqual(['draqo', 'malaquo', 'talisa']);
		expect(candidates.locations.map(location => location.id)).toEqual(['hall']);
	});
});

describe('interpreting scene basics', () => {
	const candidates = sceneBasicsCandidates(base);
	const questions = sceneBasicsQuestions(candidates, "The Triarchs' Stair");

	it('writes only confident changes', () => {
		const update = interpretSceneBasics(candidates, { location: answer('l0'), who_c0: answer('gone'), who_c1: answer('present'), who_c2: answer('present') }, questions);
		expect(update).toEqual({
			locations: [{ name: 'The Hall of the Three Thrones', entityId: 'hall', current: true }],
			characters: [{ name: 'Draqo', entityId: 'draqo', present: false }, { name: 'Talisa Maegyr', entityId: 'talisa', present: true }],
		});
	});

	it('writes nothing for unsure, unclear or unchanged answers', () => {
		expect(interpretSceneBasics(candidates, { location: answer('same'), who_c0: answer('gone', 0.6), who_c1: answer('unclear'), who_c2: answer('gone') }, questions))
			.toEqual({ locations: [], characters: [] });
	});

	it('records a death only when the model is nearly certain', () => {
		expect(interpretSceneBasics(candidates, { who_c0: answer('dead', 0.85) }, questions).characters).toEqual([]);
		expect(interpretSceneBasics(candidates, { who_c0: answer('dead', 0.97) }, questions).characters)
			.toEqual([{ name: 'Draqo', entityId: 'draqo', present: false, status: 'deceased' }]);
	});
});

describe('the fallback', () => {
	const service = { profile: { providerType: 'openrouter', apiKey: 'key' } as never, model: 'typesafe/jev-1.13' };
	beforeEach(() => { mocks.askJevChoices.mockReset(); });

	it('returns the Classifier\'s own shape so the normal apply path can write it', async () => {
		mocks.askJevChoices.mockResolvedValue({ location: answer('l0'), who_c0: answer('gone'), who_c1: answer('present'), who_c2: answer('unclear') });
		const result = await sceneBasicsFallback({ ...base, service, storyId: 'story' });
		expect(JSON.parse(result!.text)).toEqual({ dueEventFeedback: [], update: {
			locations: [{ name: 'The Hall of the Three Thrones', entityId: 'hall', current: true }],
			characters: [{ name: 'Draqo', entityId: 'draqo', present: false }] } });
		expect(mocks.askJevChoices.mock.calls[0][0]).toMatchObject({ operation: 'turn.state_extraction.jev_scene_basics', storyId: 'story',
			state: { locationBefore: "The Triarchs' Stair", inSceneBefore: ['Draqo', 'Malaquo Maegyr'] } });
	});

	it('is null without Decisions, when nothing changed, and when the request fails', async () => {
		expect(await sceneBasicsFallback({ ...base, service: null })).toBeNull();
		mocks.askJevChoices.mockResolvedValue({ location: answer('same') });
		expect(await sceneBasicsFallback({ ...base, service })).toBeNull();
		mocks.askJevChoices.mockRejectedValue(new Error('Jev provider cooling down'));
		expect(await sceneBasicsFallback({ ...base, service })).toBeNull();
		mocks.askJevChoices.mockClear();
		expect(await sceneBasicsFallback({ ...base, service, narration: 'Rain.', playerText: 'I wait.', characters: [characters[0]] })).toBeNull();
		expect(mocks.askJevChoices).not.toHaveBeenCalled();
	});
});
