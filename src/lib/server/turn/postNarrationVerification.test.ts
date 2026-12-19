import { afterEach, expect, it, vi } from 'vitest';
import { generateServerTextWithMetrics, withServerProviderHooks } from './provider';
import { verifyPostNarration } from './postNarrationVerification';
import { resolveDecisionService } from './decisionService';
import { recordApiCallLog } from '$lib/server/engine/apiCallLogs';
import { evaluateSecretLeaks, renderSecretSurfacingNote } from './secretLeaks';
import { secretNoteDigest } from './secretWire';

it('binds inclusion to the serialized GM user message, including Pi messages without appended prompt', async () => {
	const prompt = '<secrets_surfacing>\nmarker\n</secrets_surfacing>';
	const opts = { profile: { providerType: 'openai', apiKey: 'test', customModels: [], fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [] }, model: 'test', system: prompt, prompt };
	vi.stubGlobal('fetch', vi.fn(async () => Response.json({ choices: [{ message: { content: 'Done.' } }] })));
	const direct = await generateServerTextWithMetrics(opts);
	expect(direct.secretNoteHash).toMatch(/^[a-f0-9]{64}$/);
	const pi = await generateServerTextWithMetrics({ ...opts, appendPrompt: false, messages: [{ role: 'user', content: prompt }] });
	expect(pi.secretNoteHash).toBe(direct.secretNoteHash);
	const clipped = await generateServerTextWithMetrics({ ...opts, prompt: prompt.slice(0, -8) });
	expect(clipped.secretNoteHash).toBeUndefined();
});

const claims = new Set<string>();
vi.mock('$lib/server/db/client', () => ({ getDb: () => ({ insert: () => ({ values: ({ id }: { id: string }) => ({
	onConflictDoNothing: () => ({ returning: () => claims.has(id) ? [] : [claims.add(id)] }),
}) }) }) }));
vi.mock('$lib/server/engine/apiCallLogs', () => ({ recordApiCallLog: vi.fn() }));
vi.mock('./decisionService', () => ({ resolveDecisionService: vi.fn(async () => ({
	profile: { providerType: 'openrouter', apiKey: 'test' }, model: 'typesafe/jev-1.13',
})) }));
afterEach(() => { claims.clear(); vi.clearAllMocks(); vi.unstubAllGlobals(); });
const world = { id: 'w_0', instructions: 'Which?', criteria: { established: 'Yes', unsupported: 'No' }, evidence: ['1. Wait.'] };
const conversation = [{ ...world, id: 'c_0' }];
const turn = { storyId: 'story', clientTurnId: 'turn', narration: 'Wait.' };
const answer = (choice: string, confidence = 0.95) => ({ type: 'choice', choice, confidence, probabilities: { [choice]: confidence } });

it('never buys a conversation request; shares one guarded transport across replay and filters unasked answers', async () => {
	const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ answers: {
		w_0: answer('unsupported'), c_0: answer('established', 0.6), w_99: answer('unsupported'),
	} }));
	vi.stubGlobal('fetch', fetcher);
	await verifyPostNarration({ ...turn, conversation });
	expect(resolveDecisionService).not.toHaveBeenCalled();
	const input = { ...turn, world: [world, world], conversation };
	const results = await Promise.all([verifyPostNarration(input), verifyPostNarration(input)]);
	expect(fetcher).toHaveBeenCalledTimes(1);
	expect(results.flatMap(r => [...r.choices])).toEqual([['w_0', 'unsupported']]);
	const init = fetcher.mock.calls[0][1];
	expect(init.redirect).toBe('error');
	expect(Object.keys(JSON.parse(String(init.body)).questions)).toEqual(['w_0', 'c_0']);
	expect(recordApiCallLog).toHaveBeenCalledWith(expect.anything(), { id: [...claims][0] });
});
const fact = 'Mara hid the stolen ruby under the oak.';
function secrets(statements = [fact]) {
	const evaluation = evaluateSecretLeaks({ currentTurn: 1, sceneLocationId: null, addresseeId: null, playerAsks: false,
		secrets: statements.map((statement, i) => ({ id: `fact_${i}`, statement, title: 'PRIVATE_TITLE',
			subjectEntityId: null, targetEntityId: null, visibility: 'secret', status: 'active',
			metadata: { secret: { leak: { conditions: [{ kind: 'turn', turn: 1 }], how: 'PRIVATE_HINT' } } },
		})) });
	const note = renderSecretSurfacingNote(evaluation.surfacing, { entity: () => null });
	return { surfacing: evaluation.surfacing, note, wireHash: secretNoteDigest(note) };
}
function respond(verdict = 'revealed', support = 's0', confidence = 0.95) {
	const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ answers: {
		s_0: answer(verdict), source_0: answer(support, confidence), w_0: answer('unsupported'), c_0: answer('established'),
	} }));
	vi.stubGlobal('fetch', fetcher);
	return fetcher;
}
it('shares only complete on-wire facts with final prose and hides them from receipts', async () => {
	const fetcher = respond();
	const batch = secrets([fact, 'CLIPPED'.repeat(100), 'Third fact.', 'Fourth fact.', 'Fifth fact.']);
	await verifyPostNarration({ ...turn, secrets: { ...batch, wireHash: 'different' } });
	expect(fetcher).not.toHaveBeenCalled();
	const beforeRequest = vi.fn(async () => async () => {});
	const result = await withServerProviderHooks({ beforeRequest }, () => verifyPostNarration({ ...turn, secrets: batch,
		narration: `“${fact}”`, world: [world], conversation }));
	expect(result.revealedFactIds).toEqual(['fact_0']);
	expect([...result.choices]).toEqual([['w_0', 'unsupported'], ['c_0', 'established']]);
	const body = String(fetcher.mock.calls[0][1].body);
	expect(body).not.toMatch(/PRIVATE_|CLIPPED|Fifth fact/);
	expect(Object.keys(JSON.parse(body).questions)).toEqual(['s_0','source_0','s_2','source_2','s_3','source_3','w_0','c_0']);
	expect(JSON.stringify([beforeRequest.mock.calls, vi.mocked(recordApiCallLog).mock.calls])).not.toContain(fact);
});
it.each([
	['Rumor has it that ' + fact], ['Perhaps ' + fact], ['Mara hid the stolen ruby.'], ['The oak stood still.'],
	[fact, 'hinted'], [fact, 'absent'], [fact, 'uncertain'], [fact, 'revealed', 's1'], [fact, 'revealed', 's0', 0.5],
] as const)('rejects inadequate support: %s %s %s %s', async (narration: string, verdict?: string, support?: string, confidence?: number) => {
	respond(verdict, support, confidence);
	const r = await verifyPostNarration({ ...turn, narration, secrets: secrets() });
	expect(r.revealedFactIds).toEqual([]);
});
it.each(['timeout', 'malformed', 'unavailable'])('abstains on %s and never retries transport', async failure => {
	if (failure === 'unavailable') vi.mocked(resolveDecisionService).mockResolvedValueOnce(null);
	const fetcher = vi.fn(async () => {
		if (failure === 'timeout') throw Error('timeout');
		return Response.json({ answers: { s_0: { choice: 'revealed' } } });
	});
	vi.stubGlobal('fetch', fetcher);
	const input = { ...turn, narration: fact, secrets: secrets() };
	expect((await verifyPostNarration(input)).revealedFactIds).toEqual([]);
	if (failure !== 'unavailable') await verifyPostNarration(input);
	expect(fetcher).toHaveBeenCalledTimes(failure === 'unavailable' ? 0 : 1);
});
it('drops oversized evidence and overflow without a conversation-only fallback', async () => {
	const fetcher = respond();
	const huge = { ...world, evidence: 'too large '.repeat(5000) };
	await verifyPostNarration({ ...turn, world: [huge], conversation });
	expect(fetcher).not.toHaveBeenCalled();
	await verifyPostNarration({ ...turn, secrets: secrets(), world: Array.from({ length: 20 }, (_, i) => ({ ...world, id: `w_${i}` })), conversation });
	const keys = Object.keys(JSON.parse(String(fetcher.mock.calls[0][1].body)).questions);
	expect(keys).toHaveLength(12);
	expect(keys.at(-1)).toEqual('w_9');
	expect(fetcher).toHaveBeenCalledTimes(1);
});
it('a nearby question must not block a direct confession or a roll continuation', async () => {
	respond('revealed', 's1');
	const narration = `{{dice:d20|15|15|10|pass|wit|search}}\n“Where?”\n“${fact}”`;
	expect((await verifyPostNarration({ ...turn, narration, secrets: secrets() })).revealedFactIds).toEqual(['fact_0']);
});
it.each([
	`People say ${fact}`, `I was told ${fact}`, `The allegation: ${fact}`, `It is only a story that ${fact}`,
	`What if ${fact}`, `The note reads: ${fact.slice(0,-1)} or perhaps somewhere else.`,
	`<update_world>\n${fact}\n</update_world>`, `\`\`\`\n${fact}\n\`\`\``,
])('ignores hearsay, qualified claims and non-prose even with excessive model confidence: %s', async narration => {
	respond();
	expect((await verifyPostNarration({ ...turn, narration, secrets: secrets() })).revealedFactIds).toEqual([]);
});
it.each(['The seal lies beneath the west tower.', 'The prince is not the heir.'])('accepts direct disclosure including literal predicates: %s', async narration => {
	respond();
	expect((await verifyPostNarration({ ...turn, narration, secrets: secrets([narration]) })).revealedFactIds).toEqual(['fact_0']);
});
it.each(['She was lying.', 'He retracted it.', 'She took it back.', 'That was a fabrication.'])('retains adjacent qualification and vetoes a confident verdict: %s', async qualifier => {
	const fetcher = respond();
	const narration = `“${fact}” ${qualifier}`;
	const result = await verifyPostNarration({ ...turn, narration, secrets: secrets() });
	expect(result.revealedFactIds).toEqual([]);
	expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).state.s_0.sentences.s1).toBe(qualifier);
});
it.each(['She was lying.', 'She lied.', 'It was a lie.', 'She recanted.'])('vetoes a distant retraction outside the bounded wire: %s', async correction => {
	const fetcher = respond('revealed', 's0');
	const narration = `“${fact}” She smiled. ${correction}`;
	const result = await verifyPostNarration({ ...turn, narration, secrets: secrets() });
	expect(result.revealedFactIds).toEqual([]);
	expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).state.s_0.sentences).toEqual({ s0: `“${fact}”`, s1: 'She smiled.' });
});
it.each([true, false])('redacts echoed provider failures before attempt logging and propagation (Pi: %s)', async pi => {
	const prompt = `<secrets_surfacing>\n${fact}\n</secrets_surfacing>`;
	const onAttempt = vi.fn();
	vi.stubGlobal('fetch', vi.fn(async () => new Response(`invalid request: ${fact}`, { status: 400 })));
	const error = await generateServerTextWithMetrics({ profile: { providerType: 'openai', apiKey: 'test', customModels: [], fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [] },
		model: 'test', system: 'GM', prompt: pi ? '' : prompt, onAttempt, appendPrompt: !pi,
		messages: pi ? [{ role: 'user', content: prompt }] : [], maxRetries: 0,
	}).catch(e => e);
	expect(error.result.statusCode).toBe(400);
	expect(onAttempt).toHaveBeenCalledTimes(1);
	expect(JSON.stringify([onAttempt.mock.calls, error.message, error.result])).not.toContain(fact);
});
it('honors smaller configured room including the scoped output reserve', async () => {
	const service = (await resolveDecisionService())!;
	vi.mocked(resolveDecisionService).mockResolvedValueOnce({ ...service, profile: { ...service.profile, contextWindowTokens: 1600 } });
	const fetcher = respond();
	await verifyPostNarration({ ...turn, narration: fact, secrets: secrets() });
	expect(fetcher).not.toHaveBeenCalled();
});
