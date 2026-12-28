import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildFloorCandidates, floorAdherence, floorModeFrom, floorQuestions, interpretFloorAnswers, interpretReactions, reactionQuestions, renderFloorNote, renderReactionNote, selectFloorCast, turnsSinceSpoke, type FloorCandidate } from './sceneFloor';

const mocks = vi.hoisted(() => ({ resolveServiceGeneration: vi.fn(), requestSceneFloorDecision: vi.fn() }));
vi.mock('$lib/server/engine/llmSettings', async original => ({ ...await original<typeof import('$lib/server/engine/llmSettings')>(), resolveServiceGeneration: mocks.resolveServiceGeneration }));
vi.mock('./jev', async original => ({ ...await original<typeof import('./jev')>(), requestSceneFloorDecision: mocks.requestSceneFloorDecision }));
import { decideTurnSceneFloor, gmLedReactionsActive } from './orchestrator';

const character = (id: string, name: string, state: Record<string, unknown> = {}) => ({ id, name, type: 'character', state, metadata: {} });
const daenerys = character('dany', 'Daenerys', { personality: 'Proud and just.', motivations: ['Hold the city'], knownFacts: ['The fleet sails at dawn'], relationship: { status: 'ally' } });
const barristan = character('barristan', 'Barristan', { motivations: ['Keep the queen safe'], currentGoal: 'Find the assassin' });
const missandei = character('missandei', 'Missandei', {});
const entities = [daenerys, barristan, missandei];
const cast = entities.map(({ id, name }) => ({ id, name }));
const narration = (content: string, id = `n_${content.length}`) => ({ id, type: 'narration', content });
const choice = (choice: string, confidence = 0.9, others: Record<string, number> = {}) => ({ type: 'choice' as const, choice, confidence, probabilities: { [choice]: confidence, ...others } });

describe('scene floor', () => {
	it('builds candidates with their own stakes and how long since they spoke', () => {
		const recent = [narration('Barristan says, "Your Grace, the walls are watched."', 'n1'), narration('The hall is quiet.', 'n2'), narration('Daenerys says, "Then we wait."', 'n3')];
		expect(Object.fromEntries(turnsSinceSpoke(recent, cast))).toEqual({ dany: 0, barristan: 2, missandei: null });
		const [dany, ser] = buildFloorCandidates({ cast, entities, recentEntries: recent,
			beliefs: [{ believerEntityId: 'barristan', belief: 'The cupbearer is a spy.', updatedAt: '2026-10-12' }] });
		expect(dany).toMatchObject({ key: 'a0', turnsSinceSpoke: 0, stakes: [{ id: 's0', kind: 'goal', text: 'Hold the city' }, { id: 's1', kind: 'knowledge', text: 'The fleet sails at dawn' }] });
		expect(ser.stakes.map(stake => stake.kind)).toEqual(['goal', 'goal', 'belief']);
		expect(ser.evidence).toMatchObject({ id: 'a1', name: 'Barristan', turnsSinceSpoke: 2 });
		// Only characters are candidates.
		expect(buildFloorCandidates({ cast: [{ id: 'loc', name: 'Hall' }], entities: [{ id: 'loc', name: 'Hall', type: 'location' }], beliefs: [], recentEntries: [] })).toEqual([]);
	});

	it('asks one addressee question and, per character, what they do and why', () => {
		const candidates = buildFloorCandidates({ cast, entities, beliefs: [], recentEntries: [] });
		const questions = floorQuestions(candidates) as Record<string, { criteria: Record<string, string> }>;
		expect(Object.keys(questions)).toEqual(['addressee', 'floor_a0', 'reason_a0', 'floor_a1', 'reason_a1', 'floor_a2']);
		expect(Object.keys(questions.addressee.criteria)).toEqual(['a0', 'a1', 'a2', 'room', 'none']);
		expect(Object.keys(questions.floor_a1.criteria)).toEqual(['answer', 'speak', 'gesture', 'silent']);
		expect(questions.reason_a0.criteria).toMatchObject({ none: expect.any(String), s0: 'goal: Hold the city' });
	});

	it('limits the floor: two answers, one interjection, the quiet character favoured, unsure answers left to the narrator', () => {
		const people = ['a', 'b', 'c', 'd'].map((key, index) => ({ key: `a${index}`, id: key, name: key.toUpperCase(), turnsSinceSpoke: key === 'd' ? null : 0,
			stakes: [{ id: 's0', kind: 'goal', text: `goal of ${key}` }], evidence: {} })) as FloorCandidate[];
		const floor = interpretFloorAnswers(people, { model: 'jev', answers: {
			addressee: choice('a0'), floor_a0: choice('answer'), reason_a0: choice('s0'),
			floor_a1: choice('speak', 0.82), floor_a2: choice('speak', 0.8), floor_a3: choice('speak', 0.78), reason_a3: choice('s0'),
		} }, 'on');
		expect(floor).toMatchObject({ status: 'decided', addresseeId: 'a', addressesRoom: false });
		expect(floor.actors.map(actor => [actor.id, actor.role, actor.heldBack])).toEqual([
			['a', 'answer', false], ['b', 'gesture', true], ['c', 'gesture', true], ['d', 'speak', false]]);
		expect(floor.actors[0].reason).toBe('goal: goal of a');
		const unsure = interpretFloorAnswers(people.slice(0, 1), { model: 'jev', answers: { addressee: choice('none'), floor_a0: choice('speak', 0.6) } }, 'on');
		expect(unsure).toMatchObject({ status: 'abstained', actors: [{ role: 'undecided', confidence: null }] });
	});

	it('tells the narrator who speaks, and checks who actually did', () => {
		const people = buildFloorCandidates({ cast, entities, beliefs: [], recentEntries: [] });
		const floor = interpretFloorAnswers(people, { model: 'jev', answers: {
			addressee: choice('a0'), floor_a0: choice('answer'), reason_a0: choice('s1'), floor_a1: choice('speak'), floor_a2: choice('silent') } }, 'on');
		const note = renderFloorNote(floor);
		expect(note).toContain('Addressed: Daenerys.');
		expect(note).toContain('Speaks: Daenerys answers the player (their knowledge: The fleet sails at dawn); Barristan may interject.');
		expect(note).toContain('Stays silent: Missandei.');
		const prose = 'Daenerys says, "We sail at dawn." Missandei whispers, "As you command." Barristan only nods.';
		expect(floorAdherence(floor, prose, 'I ask when we sail.')).toEqual({ spoke: ['dany', 'missandei'], unexpected: ['missandei'], missing: [] });
		expect(renderFloorNote({ ...floor, status: 'abstained' })).toBe('');
		expect(floorModeFrom({ floorMode: 'shadow' })).toBe('shadow');
		expect(floorModeFrom({})).toBe('on');
	});
});

describe('deciding the floor for a turn', () => {
	const ctx = { entities: entities as never, beliefs: [], recentEntries: [{ id: 'n1', type: 'narration', content: 'The throne room is cold.', parentId: null, metadata: {} }] as never };
	const service = (metadata: Record<string, unknown> = {}) => ({ profile: { id: 'jev', providerType: 'openrouter', apiKey: 'key' },
		generation: { model: 'typesafe/jev-1.13' }, setting: { metadata }, provenance: { enabled: true } });
	beforeEach(() => { vi.resetAllMocks(); });

	it('sends the whole exchange and accepts a speaker beyond eight', async () => {
		const crowd = Array.from({ length: 12 }, (_, i) => character('id' + i, 'Guest ' + i));
		mocks.resolveServiceGeneration.mockResolvedValue({ ...service(), generation: { model: 'liquid/d1' } });
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 10, json: { model: 'liquid/d1', answers: {
			addressee: choice('a11'), floor_a11: choice('answer') } } });
		const result = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I ask the council.' },
			cast: crowd, ctx: { ...ctx, entities: crowd as never }, location: null, warnings: [], reactions: true });
		const questions = Object.assign({}, ...mocks.requestSceneFloorDecision.mock.calls.map(([r]) => r.questions));
		expect(Object.keys(questions)).toEqual(expect.arrayContaining(['floor_a11', 'stance_a11', 'manner_a11']));
		expect(result.floor?.addresseeId).toBe('id11');
	});

	it('makes one Decisions request and returns the interpreted floor', async () => {
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 10, json: { model: 'typesafe/jev-1.13', answers: {
			addressee: choice('a0'), floor_a0: choice('answer'), floor_a1: choice('gesture'), floor_a2: choice('silent') } } });
		const warnings: string[] = [];
		const result = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I ask Daenerys when we sail.' }, cast, ctx, location: 'Throne room', warnings });
		expect(result).toMatchObject({ requestsUsed: 1, floor: { mode: 'on', status: 'decided', addresseeId: 'dany' } });
		const sent = mocks.requestSceneFloorDecision.mock.calls[0][0];
		expect(sent).toMatchObject({ operation: 'turn.scene_floor', state: { playerAction: 'I ask Daenerys when we sail.', location: 'Throne room', latestNarration: 'The throne room is cold.' } });
		expect(sent.state.characters).toHaveLength(3);
	});

	it('is skipped when off or without Decisions, and never fails the turn', async () => {
		mocks.resolveServiceGeneration.mockResolvedValue(service({ floorMode: 'off' }));
		expect(await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'x' }, cast, ctx, location: null, warnings: [] })).toEqual({ floor: null, check: null, requestsUsed: 0 });
		mocks.resolveServiceGeneration.mockResolvedValue({ ...service(), provenance: { enabled: false } });
		expect(await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'x' }, cast, ctx, location: null, warnings: [] })).toEqual({ floor: null, check: null, requestsUsed: 0 });
		mocks.resolveServiceGeneration.mockResolvedValue(service({ floorMode: 'shadow' }));
		mocks.requestSceneFloorDecision.mockRejectedValue(new Error('Jev provider cooling down; retry in 30 seconds.'));
		const warnings: string[] = [];
		const failed = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'x' }, cast, ctx, location: null, warnings });
		expect(failed).toMatchObject({ requestsUsed: 1, floor: { mode: 'shadow', status: 'unavailable', reason: expect.stringContaining('cooling down') } });
		expect(warnings[0]).toContain('Scene floor unavailable');
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 1, json: { answers: 'wrong' } });
		expect((await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'x' }, cast, ctx, location: null, warnings: [] })).floor?.status).toBe('invalid');
	});

	const player = { actor: { name: 'Aurion', record: '[Skills]:\n- Swordsmanship (Expert)', modifier: 5 }, skills: ['Swordsmanship'] };
	const outcome = { type: 'choice', choice: 'success', confidence: 0.6, probabilities: { success: 0.6, success_cost: 0.2, failure: 0.15, failure_complication: 0.05 } };

	it('asks about the player\'s attempt in the same request and draws its outcome', async () => {
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 10, json: { model: 'typesafe/jev-1.13', answers: {
			addressee: choice('none'), floor_a0: choice('gesture'), floor_a1: choice('silent'), floor_a2: choice('silent'),
			action_risk: choice('uncertain'), action_skill: choice('k0'), action_difficulty: choice('hard'), action_outcome: outcome } } });
		const result = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I cut at the raider.' }, cast, ctx, location: 'Throne room', warnings: [], player });
		expect(result.requestsUsed).toBe(1);
		expect(mocks.requestSceneFloorDecision).toHaveBeenCalledTimes(1);
		expect(result.floor?.status).toBe('decided');
		expect(result.check).toMatchObject({ skill: 'Swordsmanship', difficulty: 'hard', attempt: 'I cut at the raider.' });
		const sent = mocks.requestSceneFloorDecision.mock.calls[0][0];
		expect(Object.keys(sent.questions)).toEqual(expect.arrayContaining(['addressee', 'floor_a0', 'action_risk', 'action_skill', 'action_difficulty', 'action_outcome']));
		expect(sent.state.playerCharacter).toEqual({ name: 'Aurion', record: player.actor.record });
	});

	it('tells the check who else the action names, apart from the cast already asked about', async () => {
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 10, json: { model: 'typesafe/jev-1.13', answers: { action_risk: choice('routine'), action_outcome: outcome } } });
		const dragon = { ...character('balerion', 'Balerion'), description: 'A black dragon fifty-five feet long.' };
		const withDragon = { ...ctx, entities: [...entities, dragon, { ...daenerys, description: 'The queen.' }] as never };
		await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I dive on Balerion toward Daenerys.' }, cast: [{ id: 'dany', name: 'Daenerys' }], ctx: withDragon, location: null, warnings: [], player });
		expect(mocks.requestSceneFloorDecision.mock.calls[0][0].state.inPlay).toEqual([{ name: 'Balerion', record: 'A black dragon fifty-five feet long.' }]);
		mocks.requestSceneFloorDecision.mockClear();
		await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I climb the wall.' }, cast: [], ctx, location: null, warnings: [], player });
		expect(mocks.requestSceneFloorDecision.mock.calls[0][0].state).not.toHaveProperty('inPlay');
	});

	it('still checks a solo action when nobody else is present', async () => {
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 10, json: { model: 'typesafe/jev-1.13', answers: {
			action_risk: choice('uncertain'), action_difficulty: choice('moderate'), action_outcome: outcome } } });
		const result = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I climb the wall.' }, cast: [], ctx, location: null, warnings: [], player });
		expect(result.floor).toBeNull();
		expect(result.check?.attempt).toBe('I climb the wall.');
		expect(Object.keys(mocks.requestSceneFloorDecision.mock.calls[0][0].questions)).not.toContain('addressee');
	});

	it('records a positive routine assessment without drawing, unlike shadow or off', async () => {
		const routine = { durationMs: 10, json: { model: 'typesafe/jev-1.13', answers: { addressee: choice('a0'), floor_a0: choice('answer'), floor_a1: choice('silent'), floor_a2: choice('silent'),
			action_risk: choice('routine'), action_outcome: outcome } } };
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockResolvedValue(routine);
		const draw = vi.spyOn(Math, 'random');
		try {
			const result = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I ask her name.' }, cast, ctx, location: null, warnings: [], player });
			expect(result).toMatchObject({ check: null, checkRoutine: true, requestsUsed: 1 });
			expect(result.checkUnavailable).toBeUndefined();
			expect(draw).not.toHaveBeenCalled();
		} finally { draw.mockRestore(); }
		for (const metadata of [{ floorMode: 'shadow' }, { actionCheck: 'off' }]) {
			mocks.requestSceneFloorDecision.mockClear();
			mocks.resolveServiceGeneration.mockResolvedValue(service(metadata));
			const result = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I cut at him.' }, cast, ctx, location: null, warnings: [], player });
			expect(result.check).toBeNull();
			expect(result).not.toHaveProperty('checkRoutine');
			expect(result.checkUnavailable).toBeUndefined();
			expect(Object.keys(mocks.requestSceneFloorDecision.mock.calls[0][0].questions)).not.toContain('action_risk');
		}
	});

	const rules = [
		{ id: 'war', label: 'War', trigger: 'When a battle or a duel is fought', text: 'Battles cost men.' },
		{ id: 'coin', label: 'Coin', trigger: 'When money changes hands', text: 'A dragon is 210 stags.' },
	];

	it('asks which situational rules the turn calls for in the same request', async () => {
		mocks.requestSceneFloorDecision.mockClear();
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 10, json: { model: 'typesafe/jev-1.13', answers: {
			rule_0: choice('applies'), rule_1: choice('not_now') } } });
		const result = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I charge the line.' }, cast: [], ctx, location: null, warnings: [], rules });
		expect(mocks.requestSceneFloorDecision).toHaveBeenCalledTimes(1);
		expect(Object.keys(mocks.requestSceneFloorDecision.mock.calls[0][0].questions)).toEqual(['rule_0', 'rule_1']);
		expect(result).toMatchObject({ floor: null, check: null, requestsUsed: 1, ruleIds: ['war'] });
	});

	it('settles only the player attempt for a GM-led turn, and nothing where the check is off', async () => {
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 10, json: { model: 'typesafe/jev-1.13', answers: {
			action_risk: choice('uncertain'), action_skill: choice('k0'), action_difficulty: choice('hard'), action_outcome: outcome } } });
		const result = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I cut at the raider.' }, cast: [], ctx, location: null, warnings: [], player, rules: [], checkOnly: true });
		expect(result).toMatchObject({ floor: null, requestsUsed: 1, check: { skill: 'Swordsmanship', difficulty: 'hard' } });
		expect(result.ruleIds).toBeUndefined();
		expect(Object.keys(mocks.requestSceneFloorDecision.mock.calls[0][0].questions)).toEqual(['action_risk', 'action_skill', 'action_difficulty', 'action_outcome']);
		mocks.requestSceneFloorDecision.mockClear();
		for (const metadata of [{ actionCheck: 'off' }, { floorMode: 'shadow' }, { floorMode: 'off' }]) {
			mocks.resolveServiceGeneration.mockResolvedValue(service(metadata));
			expect(await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I cut at the raider.' }, cast: [], ctx, location: null, warnings: [], player, rules: [], checkOnly: true }))
				.toEqual({ floor: null, check: null, requestsUsed: 0 });
		}
		expect(mocks.requestSceneFloorDecision).not.toHaveBeenCalled();
		// A request that fails is reported, so the GameMaster is not told the attempt was routine.
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockRejectedValue(new Error('connect ECONNREFUSED'));
		expect(await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I cut at the raider.' }, cast: [], ctx, location: null, warnings: [], player, rules: [], checkOnly: true }))
			.toEqual({ floor: null, check: null, requestsUsed: 1, checkUnavailable: true });
	});

	it('reports a timed-out attempt without treating it as routine', async () => {
		vi.useFakeTimers();
		try {
			mocks.resolveServiceGeneration.mockResolvedValue(service());
			mocks.requestSceneFloorDecision.mockReturnValue(new Promise(() => {}));
			const result = decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I cross the bridge.' }, cast: [], ctx,
				location: null, warnings: [], player, checkOnly: true });
			await vi.runAllTimersAsync();
			expect(await result).toEqual({ floor: null, check: null, requestsUsed: 1, checkUnavailable: true });
			expect(mocks.requestSceneFloorDecision).toHaveBeenCalledTimes(1);
		} finally { vi.useRealTimers(); }
	});

	it.each([{ answers: 'wrong' }, { answers: {} }, { answers: { action_risk: choice('routine', 0.6) } },
		{ answers: { action_risk: choice('uncertain') } }])('reports an unusable attempted check: %j', async payload => {
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 10, json: { model: 'typesafe/jev-1.13', ...payload } });
		const result = await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'I cross the bridge.' }, cast: [], ctx,
			location: null, warnings: [], player, checkOnly: true });
		expect(result).toEqual({ floor: null, check: null, requestsUsed: 1, checkUnavailable: true });
		expect(mocks.requestSceneFloorDecision).toHaveBeenCalledTimes(1);
	});

	it('leaves the rules undecided when the request fails or Decisions is off', async () => {
		mocks.resolveServiceGeneration.mockResolvedValue(service());
		mocks.requestSceneFloorDecision.mockRejectedValue(new Error('provider down'));
		expect((await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'x' }, cast: [], ctx, location: null, warnings: [], rules })).ruleIds).toBeUndefined();
		mocks.resolveServiceGeneration.mockResolvedValue(service({ floorMode: 'off' }));
		expect((await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'x' }, cast: [], ctx, location: null, warnings: [], rules })).ruleIds).toBeUndefined();
		// Shadow mode records the floor but guides nothing, so the rules are not asked about either.
		mocks.requestSceneFloorDecision.mockClear();
		mocks.requestSceneFloorDecision.mockResolvedValue({ durationMs: 10, json: { model: 'typesafe/jev-1.13', answers: { rule_0: choice('not_now'), rule_1: choice('not_now') } } });
		mocks.resolveServiceGeneration.mockResolvedValue(service({ floorMode: 'shadow' }));
		expect((await decideTurnSceneFloor({ request: { storyId: 'story', playerText: 'x' }, cast: [], ctx, location: null, warnings: [], rules })).ruleIds).toBeUndefined();
		expect(mocks.requestSceneFloorDecision).not.toHaveBeenCalled();
	});
});

describe('the cast a GM-led turn asks about', () => {
	const person = (id: string, name: string, state: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ id, name, type: 'character', status: 'active', state, ...extra });
	const people = [
		person('jon', 'Jon Snow'), person('val', 'Val'),
		person('mel', 'Melisandre', { aliases: ['the red woman'], currentLocationId: 'solar' }),
		person('aemon', 'Maester Aemon', { currentLocation: 'Castle Black - The Rookery' }),
		person('vorra', 'Vorra', { currentLocation: 'The Wall - Shadow Tower' }),
		person('ghost', 'Old Ghost', { currentLocationId: 'solar' }, { status: 'deceased' }),
		person('spy', 'Rennifer', { currentLocationId: 'solar' }, { visibility: 'secret' }),
		person('aegon', 'Aegon', { currentLocationId: 'solar' }),
		{ id: 'solar', name: 'The Wall - Shadow Tower Command Solar', type: 'location', state: {} },
	];
	const sceneCast = [{ id: 'jon', name: 'Jon Snow' }, { id: 'val', name: 'Val' }];
	const base = { sceneCast, entities: people, protagonistId: 'aegon', sceneLocationId: 'solar', sceneLocationName: 'The Wall - Shadow Tower Command Solar' };

	it('adds a matched character who is in this place, and leaves out one recorded somewhere else', () => {
		const picked = selectFloorCast({ ...base, playerText: 'I ask the red priestess what she sees in the flames.',
			semantic: [{ id: 'vorra', score: 0.4981 }, { id: 'mel', score: 0.42 }, { id: 'aemon', score: 0.41 }] });
		expect(picked.cast.map(actor => actor.name)).toEqual(['Jon Snow', 'Val', 'Vorra', 'Melisandre']);
		expect(picked.semantic).toEqual([{ id: 'vorra', name: 'Vorra', score: 0.498, onFloor: true }, { id: 'mel', name: 'Melisandre', score: 0.42, onFloor: true },
			{ id: 'aemon', name: 'Maester Aemon', score: 0.41, onFloor: false }]);
	});

	it('puts whoever the player names first, wherever the records place them, and never the dead, the secret or the player', () => {
		const picked = selectFloorCast({ ...base, playerText: 'I turn to Val, then ask Maester Aemon about my father.',
			semantic: [{ id: 'aemon', score: 0.53 }, { id: 'ghost', score: 0.5 }, { id: 'spy', score: 0.5 }, { id: 'aegon', score: 0.5 }, { id: 'gone', score: 0.9 }] });
		expect(picked.cast.map(actor => actor.id)).toEqual(['aemon', 'jon', 'val']);
		expect(picked.semantic.map(row => row.id)).toEqual(['aemon']);
	});

	it('keeps the scene cast as it is when nothing matched, and retains candidates beyond eight', () => {
		expect(selectFloorCast({ ...base, playerText: 'I wait.', semantic: [] })).toEqual({ cast: sceneCast, semantic: [] });
		const crowd = Array.from({ length: 12 }, (_, index) => person(`c${index}`, `Soldier${index}`));
		expect(selectFloorCast({ ...base, entities: [...people, ...crowd], sceneCast: crowd.map(({ id, name }) => ({ id, name })), playerText: 'x',
			semantic: [{ id: 'mel', score: 0.5 }] }).cast).toHaveLength(crowd.length + 1);
	});

	it('follows the scene floor switch and its own off switch', () => {
		const service = (metadata: Record<string, unknown> = {}, enabled = true) => ({ profile: { id: 'jev', providerType: 'openrouter', apiKey: 'key' },
			generation: { model: 'typesafe/jev-1.13' }, setting: { metadata }, provenance: { enabled } }) as never;
		expect(gmLedReactionsActive(service())).toBe(true);
		expect(gmLedReactionsActive(service({ gmLedReactions: 'off' }))).toBe(false);
		expect(gmLedReactionsActive(service({ floorMode: 'shadow' }))).toBe(false);
		expect(gmLedReactionsActive(service({}, false))).toBe(false);
	});
});

describe('how the leading cast responds', () => {
	const candidates = ['a0', 'a1', 'a2', 'a3'].map((key, index) => ({ key, id: `c${index}`, name: ['Grey Worm', 'Jon Snow', 'Mance Rayder', 'Val'][index], turnsSinceSpoke: 0, stakes: [], evidence: {} })) as FloorCandidate[];
	const stance = (probabilities: Record<string, number>) => ({ type: 'choice' as const, choice: Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0], confidence: 0.5, probabilities });

	it('asks the stance and the manner of everyone on the floor', () => {
		const questions = reactionQuestions(candidates) as Record<string, { criteria: Record<string, string> }>;
		expect(Object.keys(questions)).toEqual(['stance_a0', 'stance_a1', 'stance_a2', 'stance_a3', 'manner_a0', 'manner_a1', 'manner_a2', 'manner_a3']);
		expect(Object.keys(questions.stance_a0.criteria)).toEqual(['agree', 'condition', 'deflect', 'refuse', 'oppose', 'none']);
		expect(Object.keys(questions.manner_a0.criteria)).toEqual(['warm', 'guarded', 'curt', 'formal', 'mocking', 'amused', 'angry', 'afraid']);
		const crowd = Array.from({ length: 8 }, (_, index) => ({ ...candidates[0], key: `a${index}`, id: `x${index}` }));
		expect(Object.keys(reactionQuestions(crowd)).filter(key => key.startsWith('stance_'))).toHaveLength(8);
	});

	it('tells the model to judge every response by the rules of the story world, not modern views', () => {
		const questions = reactionQuestions(candidates) as Record<string, { instructions: string }>;
		for (const key of ['stance_a0', 'manner_a0']) expect(questions[key].instructions).toContain('do not hold modern views');
	});

	it('gives each line a manner and the voice from the record, and leaves both out when there is none', () => {
		const voiced = [{ ...candidates[0], voice: 'Clipped soldier Valyrian, no wasted words.' }, candidates[1], candidates[2]];
		const reactions = interpretReactions(voiced, {
			stance_a0: stance({ agree: 0.9 }), manner_a0: stance({ formal: 0.7, curt: 0.2 }),
			stance_a1: stance({ refuse: 0.8 }), manner_a1: stance({ guarded: 0.3, curt: 0.3, angry: 0.3 }),
			stance_a2: stance({ oppose: 0.8 }),
		});
		expect(reactions.map(row => [row.name, row.manner, row.voice])).toEqual([
			['Grey Worm', 'formal', 'Clipped soldier Valyrian, no wasted words.'], ['Jon Snow', null, undefined], ['Mance Rayder', null, undefined]]);
		const lines = renderReactionNote(reactions).split('\n');
		expect(lines[1]).toBe('- Grey Worm: goes along: gives what is asked, answers openly or helps. Manner: formal. Voice: Clipped soldier Valyrian, no wasted words.');
		expect(lines[2]).toBe('- Jon Snow: says no or resists, without acting against the player.');
		const people = [{ id: 'p1', name: 'Hob', type: 'character', state: { speechStyle: 'Slow country drawl.', personality: 'Stubborn.' } },
			{ id: 'p2', name: 'Wren', type: 'character', state: { personality: 'Quick, sly and never still.' } }, { id: 'p3', name: 'Ost', type: 'character', state: {} }];
		const built = buildFloorCandidates({ cast: people.map(({ id, name }) => ({ id, name })), entities: people, beliefs: [], recentEntries: [] });
		expect(built.map(candidate => candidate.voice)).toEqual(['Slow country drawl.', 'Quick, sly and never still.', undefined]);
		expect(built[0].evidence).not.toHaveProperty('voice');
		// A personality is not a way of speaking, and the note says which of the two it gives.
		expect(built.map(candidate => candidate.voiceKind)).toEqual([undefined, 'temperament', undefined]);
		const wren = interpretReactions([built[1]], { [`stance_${built[1].key}`]: { answer: 'agree', probabilities: { agree: 0.9, refuse: 0.1 } } } as never);
		expect(renderReactionNote(wren).split('\n')[1]).toContain('Temperament (no speech on record; give them a voice that fits): Quick, sly and never still.');
	});

	it('reports a settled, a leaning and a torn response, and leaves out whoever has no part', () => {
		const reactions = interpretReactions(candidates, {
			stance_a0: stance({ agree: 0.89, none: 0.09, deflect: 0.02 }),
			stance_a1: stance({ deflect: 0.49, none: 0.37, agree: 0.07 }),
			stance_a2: stance({ none: 0.25, condition: 0.22, oppose: 0.21, agree: 0.12, refuse: 0.1, deflect: 0.1 }),
			stance_a3: stance({ none: 0.9 }),
		});
		expect(reactions.map(row => [row.name, row.stance, row.strength, row.alternative])).toEqual([
			['Grey Worm', 'agree', 'settled', 'deflect'], ['Jon Snow', 'deflect', 'leaning', 'agree'], ['Mance Rayder', 'condition', 'torn', 'oppose']]);
		expect(reactions[0].odds).toMatchObject({ agree: 89, none: 9 });
		expect(interpretReactions(candidates, { stance_a0: stance({ none: 0.73, deflect: 0.12 }) })).toEqual([]);
		const note = renderReactionNote(reactions);
		expect(note).toContain('- Grey Worm: goes along');
		expect(note).toContain('- Jon Snow: most likely avoids it');
		expect(note).toContain('- Mance Rayder: torn between naming a price and acting against the player');
		expect(renderReactionNote([])).toBe('');
	});

	it('keeps the unconfirmed best match behind the present cast', () => {
		const people = [{ id: 'hob', name: 'Hob Willet', type: 'character', status: 'active', state: {} },
			{ id: 'hale', name: 'Hale Brannick', type: 'character', status: 'active', state: { currentLocation: 'The east clearing' } },
			{ id: 'vance', name: 'Corwin Vance', type: 'character', status: 'active', state: { currentLocationId: 'mill' } },
			{ id: 'wren', name: 'Wren', type: 'character', status: 'active', state: {} }];
		const picked = selectFloorCast({ sceneCast: [{ id: 'hob', name: 'Hob Willet' }, { id: 'wren', name: 'Wren' }], entities: people,
			playerText: 'I call out to the grey-bearded woodcutter.', semantic: [{ id: 'hale', score: 0.41 }, { id: 'vance', score: 0.4 }],
			sceneLocationId: 'mill', sceneLocationName: 'Aldermere - Mill-Yard' });
		expect(picked.cast.map(actor => actor.id)).toEqual(['hob', 'wren', 'vance', 'hale']);
		expect(picked.cast.at(-1)).toMatchObject({ id: 'hale', unconfirmed: true });
		expect(picked.semantic.map(row => [row.name, row.onFloor])).toEqual([['Hale Brannick', true], ['Corwin Vance', true]]);
		// A weak closest match is only a shared subject: it does not join.
		expect(selectFloorCast({ sceneCast: [{ id: 'hob', name: 'Hob Willet' }], entities: people, playerText: 'I look into the candle.',
			semantic: [{ id: 'hale', score: 0.356 }] }).cast).toEqual([{ id: 'hob', name: 'Hob Willet' }]);
		const candidates = buildFloorCandidates({ cast: picked.cast, entities: people, beliefs: [], recentEntries: [] });
		const [hob, , , hale] = candidates;
		expect(Object.keys(reactionQuestions(candidates))).toContain(`stance_${hale.key}`);
		expect(hale.evidence.presence).toBe('Unconfirmed: nothing places them in this scene, and their record places them at The east clearing.');
		expect(hob.evidence).not.toHaveProperty('presence');
	});
});
