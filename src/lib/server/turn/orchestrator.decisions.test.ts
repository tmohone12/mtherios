import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ reserve: vi.fn(), resolve: vi.fn(), view: vi.fn(), fetch: vi.fn() }));
vi.mock('$lib/server/engine/agentRunGuard', () => ({ assertNoPendingAgentRun: vi.fn(), assertAgentRunCanCommit: vi.fn() }));
vi.mock('./turnRecovery', async original => ({ ...await original<typeof import('./turnRecovery')>(), existingTurn: vi.fn().mockResolvedValue(null), reserveTurnCommand: mocks.reserve }));
vi.mock('$env/dynamic/private', () => ({ env: process.env }));
vi.mock('$lib/server/engine/llmSettings', async original => ({ ...await original<typeof import('$lib/server/engine/llmSettings')>(), resolveServiceGeneration: mocks.resolve }));
vi.mock('$lib/server/engine/gmTools', async original => ({ ...await original<typeof import('$lib/server/engine/gmTools')>(), getActorDecisionView: mocks.view }));

vi.mock('./turnContext', async original => ({ ...await original<typeof import('./turnContext')>(), assertAuthoredContextFresh: vi.fn() }));
vi.mock('./turnDiagnostics', async original => ({ ...await original<typeof import('./turnDiagnostics')>(), logGenerationCall: vi.fn() }));

import { projectFloorPortrayals } from './sceneProjection';
import { narrateTurn } from './turnNarration';
import { withActionCheckMarker } from './actionCheck';
import { emptyServerGenerationUsage } from './provider';
import { cardedFloorActorIds, resolveTurnCheck } from './turnDecisions';
import type { SceneFloor, SceneFloorActor } from './sceneFloor';
import type { TurnContext } from './context';
import { createHash } from 'node:crypto';
import { processTurn, agentJevEvidenceHash, decideTurnActorResponses, renderNarrationSpecialistContext, type NarrationSpecialists } from './orchestrator';
import { existingTurn } from './turnRecovery';
import { createTimingRecorder } from '$lib/server/performance/timing';

const profile = { id: 'decisions', name: 'Decisions', providerType: 'openrouter', apiKey: 'test-key', customModels: [], fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [] };
const provenance = (enabled: boolean, maxRequests = 4) => ({ taskId: 'actorDecision', role: 'decisions', source: 'role', profileId: 'p', profileRevision: 1, providerType: 'openrouter',
	model: 'typesafe/jev-1.13', enabled, enabledSource: 'task_override', overriddenParameters: [], fallbackProfileIds: [],
	limits: { maxTokens: 700, contextWindowTokens: 32000, maxRequests }, settingsRevision: 'r', status: enabled ? 'ready' : 'disabled', reason: null });
const service = (enabled: boolean, metadata: Record<string, unknown> = {}, maxRequests = 4) => ({ setting: { metadata }, profile: enabled ? profile : null,
	generation: { model: 'typesafe/jev-1.13' }, systemPromptOverride: null, missingReason: enabled ? null : 'Decisions is disabled.', provenance: provenance(enabled, maxRequests) });
const view = (actorId: string) => ({ data: { actor: { id: actorId }, personalKnowledge: { knownFacts: ['The gate is shut.'] } }, sourceIds: [actorId, `${actorId}_fact`], warnings: [], unresolved: [], truncated: false });
const reaction = (choice: string, confidence = 0.95) => ({ model: 'typesafe/jev-1.13', answers: { reaction: { type: 'choice', choice, confidence, probabilities: { [choice]: confidence } } } });
const request = { storyId: 'story_d', clientTurnId: 'turn_1', playerText: 'Mira, open the gate for me.', actionType: 'say' } as never;
const decide = (candidates: Array<{ id: string; name: string }>, options: Record<string, unknown> = {}) => decideTurnActorResponses({
	request, actorCandidates: candidates, options, recorder: createTimingRecorder({ pipeline: 'test' }), warnings: [], generationTimings: [] });

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal('fetch', mocks.fetch);
	mocks.view.mockImplementation(async (_storyId: string, args: { actorId: string }) => view(args.actorId));
});

describe('GM commit contract', () => {
	it('rejects direct gameplay and missing or malformed updates before reserving the turn', async () => {
		const generateNarration = vi.fn();
		await expect(processTurn(request)).rejects.toThrow(/GM-led agent run/);
		await expect(processTurn(request, { gmLed: true, generateNarration, gmWorldUpdate: null })).rejects.toThrow(/invalid GameMaster update/);
		await expect(processTurn(request, { gmLed: true, generateNarration, gmWorldUpdate: {
			update: { unknown: true } as never, dueEventFeedback: [], warnings: [], summaries: [], operationCount: 0,
		} })).rejects.toThrow(/unknown/);
		expect(mocks.reserve).not.toHaveBeenCalled();
		expect(generateNarration).not.toHaveBeenCalled();
	});

	it('rejects a cached GM-led turn whose state update was not applied', async () => {
		vi.mocked(existingTurn).mockResolvedValueOnce({
			narration: 'The gate opens.',
			entries: [
				{ id: 'entry_turn_1', type: 'user_action', content: 'Open the gate.' },
				{ id: 'narration_turn_1', type: 'narration', content: 'The gate opens.', metadata: {
					stateExtraction: { mode: 'sync', source: 'gm_update' },
					gmLed: { used: false },
				} },
			],
			playerEntryId: 'entry_turn_1', assistantEntryId: 'narration_turn_1', serverVersion: 1,
			statePatchIds: [], eventIds: [], retrievedMemoryIds: [], memoryNodeIds: [], syncChanges: [], warnings: [],
			generationTimings: [], performance: null, contextReceipt: null, gmTurnReceipt: null,
		} as never);
		await expect(processTurn(request)).rejects.toThrow(/incomplete|state update was not applied/i);
		expect(mocks.reserve).not.toHaveBeenCalled();
	});

	it('rejects a cached GM-led turn whose receipt reports a failed or deferred extraction', async () => {
		vi.mocked(existingTurn).mockResolvedValueOnce({
			narration: 'The gate opens.',
			entries: [
				{ id: 'entry_turn_1', type: 'user_action', content: 'Open the gate.' },
				{ id: 'narration_turn_1', type: 'narration', content: 'The gate opens.', metadata: {
					stateExtraction: { mode: 'sync', source: 'gm_update' },
					gmLed: { used: true },
					gmTurnReceipt: { stateExtractionMode: 'sync', stateExtractionStatus: 'failed' },
				} },
			],
			playerEntryId: 'entry_turn_1', assistantEntryId: 'narration_turn_1', serverVersion: 1,
			statePatchIds: [], eventIds: [], retrievedMemoryIds: [], memoryNodeIds: [], syncChanges: [], warnings: [],
			generationTimings: [], performance: null, contextReceipt: null, gmTurnReceipt: { stateExtractionStatus: 'failed' },
		} as never);
		await expect(processTurn(request)).rejects.toThrow(/incomplete|state update was not applied/i);
		expect(mocks.reserve).not.toHaveBeenCalled();
	});

	it('returns a verified cached GM-led turn without reserving or generating', async () => {
		const cached = {
			narration: 'The gate opens.',
			entries: [
				{ id: 'entry_turn_1', type: 'user_action', content: 'Open the gate.' },
				{ id: 'narration_turn_1', type: 'narration', content: 'The gate opens.', metadata: {
					stateExtraction: { mode: 'sync', source: 'gm_update' },
					gmLed: { used: true },
				} },
			],
			playerEntryId: 'entry_turn_1', assistantEntryId: 'narration_turn_1', serverVersion: 1,
			statePatchIds: [], eventIds: [], retrievedMemoryIds: [], memoryNodeIds: [], syncChanges: [], warnings: [],
			generationTimings: [], performance: null, contextReceipt: null, gmTurnReceipt: null,
		};
		vi.mocked(existingTurn).mockResolvedValueOnce(cached as never);
		await expect(processTurn(request)).resolves.toBe(cached);
		expect(mocks.reserve).not.toHaveBeenCalled();
	});

	it('keeps historical and OOC/POV cached turns readable', async () => {
		const historical = {
			narration: 'Old narration.', entries: [
				{ id: 'entry_turn_1', type: 'user_action', content: 'Act.' },
				{ id: 'narration_turn_1', type: 'narration', content: 'Old narration.', metadata: { stateExtraction: { mode: 'sync' } } },
			],
			playerEntryId: 'entry_turn_1', assistantEntryId: 'narration_turn_1', serverVersion: 1,
			statePatchIds: [], eventIds: [], retrievedMemoryIds: [], memoryNodeIds: [], syncChanges: [], warnings: [],
			generationTimings: [], performance: null, contextReceipt: null, gmTurnReceipt: null,
		};
		vi.mocked(existingTurn).mockResolvedValueOnce(historical as never);
		await expect(processTurn(request)).resolves.toBe(historical);
		const oocRequest = { storyId: 'story_d', clientTurnId: 'turn_1', playerText: 'Mira, open the gate for me.', actionType: 'ooc' } as never;
		const ooc = { ...historical, narration: 'OOC answer.' };
		vi.mocked(existingTurn).mockResolvedValueOnce(ooc as never);
		await expect(processTurn(oocRequest)).resolves.toBe(ooc);
	});
});

describe('turn Decisions', () => {
	it('makes no request when Decisions is disabled, so narration and world updates proceed unchanged', async () => {
		mocks.resolve.mockResolvedValue(service(false));
		const result = await decide([{ id: 'npc_mira', name: 'Mira' }]);
		expect(result.actorDecisions).toEqual([expect.objectContaining({ actorId: 'npc_mira', status: 'disabled' })]);
		expect(mocks.fetch).not.toHaveBeenCalled();
		expect(mocks.view).not.toHaveBeenCalled();
		expect(result.provenance).toMatchObject({ enabled: false });
	});

	it('uses one bounded request per actor and records transport, validation and outcome separately', async () => {
		mocks.resolve.mockResolvedValue(service(true));
		mocks.fetch.mockImplementation(async () => Response.json(reaction('refuse')));
		const result = await decide([{ id: 'npc_mira', name: 'Mira' }]);
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		expect(result.actorDecisions[0]).toMatchObject({ status: 'proposed',
			decision: { mode: 'action', requestCount: 1, transport: 'completed', validation: 'valid', outcome: 'proposed', choice: 'refuse', modelConfidence: 0.95, applied: false } });
	});

	it('stops after unusable psychology without a second request in the explicit psychology mode', async () => {
		mocks.resolve.mockResolvedValue(service(true, { decisionMode: 'psychology_then_action' }));
		const uncertain = { type: 'choice', choice: 'uncertain', confidence: 0.9, probabilities: { uncertain: 0.9 } };
		mocks.fetch.mockImplementation(async () => Response.json({ model: 'typesafe/jev-1.13', answers: { internal_judgment: uncertain, emotional_intensity: uncertain, relationship_delta: uncertain, action_triage: uncertain } }));
		const result = await decide([{ id: 'npc_mira', name: 'Mira' }]);
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		expect(result.actorDecisions[0]).toMatchObject({ status: 'insufficient_evidence', decision: { mode: 'psychology_then_action', requestCount: 1, outcome: 'abstained', applied: false } });
	});

	it('reuses an equivalent planner decision without a request, but not when a cited offer changes the evidence', async () => {
		mocks.resolve.mockResolvedValue(service(true));
		const actorView = view('npc_mira');
		const planned = { status: 'proposed', purpose: 'immediate_response', actorId: 'npc_mira',
			playerActionHash: createHash('sha256').update('Mira, open the gate for me.').digest('hex'),
			evidenceHash: agentJevEvidenceHash(actorView.data, actorView.sourceIds), decisionTaskVersion: 'immediate_response_v1',
			candidateOptions: [{ id: 'open', description: 'Open the gate.' }, { id: 'refuse', description: 'Keep it shut.' }],
			optionId: 'open', selectedDescription: 'Open the gate.', confidence: 0.9, sourceIds: ['npc_mira'], model: 'typesafe/jev-1.13', configuredModel: 'typesafe/jev-1.13' };
		const reused = await decide([{ id: 'npc_mira', name: 'Mira' }], { agentJevDecisions: [planned] });
		expect(mocks.fetch).not.toHaveBeenCalled();
		expect(reused.actorDecisions[0]).toMatchObject({ status: 'proposed', immediateAction: 'Open the gate.',
			decision: { transport: 'reused', requestCount: 0, choice: 'open', applied: false } });

		mocks.fetch.mockImplementation(async () => Response.json(reaction('cooperate')));
		const offered = await decide([{ id: 'npc_mira', name: 'Mira', recentOffer: { sourceEntryId: 'entry_offer', speech: 'I will open it for a coin.' } } as never],
			{ agentJevDecisions: [planned] });
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		expect(offered.actorDecisions[0].decision?.transport).toBe('completed');
	});

	it('enforces a turn-wide request budget across actors', async () => {
		mocks.resolve.mockResolvedValue(service(true, {}, 1));
		mocks.fetch.mockImplementation(async () => Response.json(reaction('defer')));
		const result = await decide([{ id: 'npc_mira', name: 'Mira' }, { id: 'npc_lord', name: 'Lord' }]);
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		expect(result.actorDecisions[1]).toMatchObject({ actorId: 'npc_lord', status: 'unavailable', reason: expect.stringContaining('budget of 1') });
	});

	it('reports a schema-invalid response as transport completed but validation invalid', async () => {
		mocks.resolve.mockResolvedValue(service(true));
		mocks.fetch.mockImplementation(async () => Response.json({ model: 'typesafe/jev-1.13', answers: { reaction: { type: 'choice' } } }));
		const result = await decide([{ id: 'npc_mira', name: 'Mira' }]);
		expect(result.actorDecisions[0]).toMatchObject({ status: 'invalid', decision: { transport: 'completed', validation: 'invalid', outcome: 'unavailable', applied: false } });
	});
});


it('does not start a roll continuation for a parallel POV', async () => {
	const resolveService = vi.fn().mockResolvedValue(null);
	const input = { ctx: { entities: [] }, playerText: '/pov Mira: Watch the gate.', storyId: 'story_d', resolveService };
	const narration = 'Mira watches. {{check:Stealth:hard:cross the bridge unseen}}';
	expect(await resolveTurnCheck(narration, input)).toBeNull();
	expect(resolveService).not.toHaveBeenCalled();
	expect(await resolveTurnCheck(narration, { ...input, playerText: 'I cross the bridge unseen.' })).not.toBeNull();
	expect(resolveService).toHaveBeenCalledTimes(1);
});

describe('GM-led check consumption', () => {
	const prose = 'Mira slips across the bridge unseen.';
	const check = '{{check:Stealth:hard:cross the bridge unseen}}';
	const recorded = { skill: 'Stealth', difficulty: 'hard', attempt: 'cross the bridge unseen', tier: 'success',
		odds: { success: 0.85, success_cost: 0.05, failure: 0.05, failure_complication: 0.05 }, confidence: 0.95, model: 'test' } as const;

	it.each(['settled check', 'settled legacy roll', 'accepted player roll', 'routine', 'ordinary', 'unavailable'] as const)('%s uses only the applicable resolution path', async mode => {
		const decisions = mode.startsWith('settled');
		const marker = mode === 'settled legacy roll' ? '{{roll:1d20:DC16:Stealth:cross the bridge unseen}}' : check;
		const passage = `${prose} ${marker}${mode === 'routine' ? ' {{odds:invented}} {{dice:invented}}' : ''}`;
		const response = (text: string) => ({ text, usage: emptyServerGenerationUsage(), model: 'test', endpoint: 'fixture', durationMs: 1, promptChars: 4, responseChars: text.length });
		const chunks: string[] = [];
		const generateNarration = vi.fn<typeof import('./provider').generateServerTextWithMetrics>()
			.mockImplementationOnce(async options => {
				await options.onTextDelta?.(passage.slice(0, prose.length + 5));
				await options.onTextDelta?.(passage.slice(prose.length + 5));
				return response(passage);
			});
		const result = narrateTurn({
			prepared: { narrativeProfile: profile, narrativeGeneration: { model: 'test' }, narrativeSystem: 'GM rules', narrativePromptCacheKey: 'test',
				prompt: { messages: [] }, retrieved: { packet: '', nodes: [] }, ctxWithTimeline: { entities: [] }, contextReceipt: {} } as unknown as Parameters<typeof narrateTurn>[0]['prepared'],
			request: { storyId: 'story_d', clientTurnId: 'turn_1', playerText: 'I cross the bridge unseen.', actionType: 'do', localVersion: 0 },
			options: { generateNarration, onNarrationChunk: chunk => { chunks.push(chunk); } },
			specialists: { gmToolObservations: [], actionCheckUnavailable: mode === 'unavailable' },
			settledPlayerCheck: decisions ? { source: 'decisions', check: recorded }
				: mode === 'accepted player roll' ? { source: 'player_roll' } : mode === 'routine' ? { source: 'routine' } : null,
			narrativeSystemDynamic: '', effectiveNarrativePrompt: 'Act', narrativeDebugPrompt: 'Act', gmObservationText: '', gmLed: true, warnings: [], generationTimings: [],
			recorder: createTimingRecorder({ pipeline: 'test' }),
		});
		if (mode === 'ordinary') {
			await expect(result).rejects.toThrow(/unresolved check/i);
			expect(generateNarration).toHaveBeenCalledTimes(1);
			return;
		}
		const outcome = await result;
		expect(generateNarration).toHaveBeenCalledTimes(1);
		expect(outcome.narration).toBe(prose);
		expect(chunks.join('').trim()).toBe(prose);
		if (decisions) {
			const published = withActionCheckMarker(outcome.narration, recorded, false);
			expect(published.match(/\{\{(?:odds|dice|check|roll):/g)?.length).toBe(1);
			expect(published).toContain('|decisions}}');
		}
	});
});

describe('final narrator floor portrayal', () => {
	const floor: SceneFloor = { mode: 'on', status: 'decided', addresseeId: 'addressed', addressesRoom: false,
		reason: null, model: 'test', adherence: null, actors: ([
			{ id: 'addressed', name: 'Addressee', role: 'gesture' },
			{ id: 'answer', name: 'Answerer', role: 'answer' },
			{ id: 'speak', name: 'Speaker', role: 'speak' },
			{ id: 'bystander', name: 'Bystander', role: 'gesture' },
			{ id: 'hidden', name: 'Hidden', role: 'speak' },
		] satisfies Array<Pick<SceneFloorActor, 'id' | 'name' | 'role'>>).map(actor => ({ ...actor, confidence: 0.9, reason: null, heldBack: false })) };
	const entities: TurnContext['entities'] = floor.actors.map(({ id, name }) => ({ id, name, type: 'character',
		storyId: 'story_d', status: 'active', visibility: id === 'hidden' ? 'secret' : 'player_known', description: null,
		state: { personality: `Trait for ${id}`, speech_style: `Voice for ${id}`, emotionalState: 'MOOD',
			developments: ['DEVELOPMENT'], knownFacts: ['PRIVATE_FACT'], motivations: ['PRIVATE_MOTIVE'], promptTemplate: 'CUSTOM' },
		metadata: {}, sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [], serverVersion: 1, createdAt: '', updatedAt: '' }));

	it('supplements only missing floor actors, once each, without private or transient material', () => {
		const card = 'Character canon blocks:\nCharacter answer / Answerer\n[Voice]: Voice for answer';
		const physical = 'GM physical state (visibility varies): Speaker carries a letter.';
		const full = `${card}\n\n${physical}`;
		const carded = cardedFloorActorIds({ prompt: full, contextRecords: [
			{ kind: 'requiredActors', id: 'answer', start: 0, end: card.length },
			{ kind: 'requiredActors', id: 'speak', start: card.length + 2, end: full.length },
		] });
		expect([...carded]).toEqual(['answer']);
		const result = projectFloorPortrayals(floor, entities, carded);
		expect(result.map(actor => actor.id)).toEqual(['addressed', 'speak']);
		const text = result.map(actor => actor.text).join('\n');
		for (const id of ['addressed', 'speak']) {
			expect(text.split(`[Personality]: Trait for ${id}`)).toHaveLength(2);
			expect(text.split(`[Voice]: Voice for ${id}`)).toHaveLength(2);
		}
		expect(text).not.toMatch(/answer|bystander|hidden|MOOD|DEVELOPMENT|PRIVATE|CUSTOM|\[Play\]/i);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it('sends the portrayal with the floor and preserves the reaction without repeating its voice', () => {
		const specialists: NarrationSpecialists = {
			contextFingerprint: '', playerText: '', floorRequestsUsed: 1, warnings: [], generationTimings: [],
			actorCandidates: [], actorDecisions: [], secretLeaks: null, secretSurfacingNote: null, gmToolObservations: [],
			activeRecall: { status: 'not_requested', reason: null, model: null, searchedSourceIds: [], omissions: [] },
			floor: { ...floor, reactions: [{ id: 'speak', name: 'Speaker', voice: 'Voice for speak', manner: 'warm',
				stance: 'agree', strength: 'settled', alternative: null,
				odds: { agree: 100, condition: 0, deflect: 0, refuse: 0, oppose: 0, none: 0 } }] },
			floorPortrayals: projectFloorPortrayals(floor, entities, new Set(['answer'])),
		};
		const text = renderNarrationSpecialistContext(specialists);
		expect(text).toContain('<floor_portrayal>');
		expect(text).toContain('Manner: warm.');
		expect(text.split('Voice for speak')).toHaveLength(2);
		expect(text).not.toContain('Trait for answer');
	});

	it('does not supplement disabled, shadow or abstained floors', () => {
		for (const disabled of [null, { ...floor, mode: 'shadow' }, { ...floor, status: 'abstained' }] as const) {
			expect(projectFloorPortrayals(disabled, entities, new Set())).toEqual([]);
		}
	});
});