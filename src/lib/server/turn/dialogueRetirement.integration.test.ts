import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

vi.mock('$env/dynamic/private', () => ({ env: process.env }));

import { closeDb, getDb } from '$lib/server/db/client';
import * as schema from '$lib/server/db/schema';
import { resolveModelTask } from '$lib/server/engine/modelSettings';
import { decideNarrationSpecialists, prepareTurnContext, processTurn } from '$lib/server/turn/orchestrator';
import { getAgentRun, respondAgentRun, startAgentRun } from '$lib/server/engine/agentRuns';
import { createAgentRuntimeBudget } from '$lib/server/engine/agentRuntime';
import { gmTurnReceiptSchema, turnRequestSchema } from '$lib/contracts/memory';

const databaseUrl = process.env.MYTHENGINE_DIALOGUE_TEST_DATABASE_URL;
const integration = databaseUrl && /(?:test|lifecycle)/i.test(new URL(databaseUrl).pathname) ? describe : describe.skip;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const testEnvRoot = mkdtempSync(resolve(process.cwd(), '.codex-run', 'dialogue-retirement-'));
const configPath = join(testEnvRoot, 'config.json');
writeFileSync(configPath, '{}');
Object.assign(process.env, {
	MTHERIOS_CONFIG: configPath,
	MTHERIOS_DATA_ROOT: join(testEnvRoot, 'data'),
	MTHERIOS_VAULT_ROOT: join(testEnvRoot, 'vaults'),
	MTHERIOS_DEFAULT_VAULT: join(testEnvRoot, 'vaults', 'default'),
	MTHERIOS_TURN_JOBS: 'false',
	MTHERIOS_WIKI_AUTO_INDEX: 'false',
	MTHERIOS_WIKI_AUTO_LINT: 'false',
	MTHERIOS_GENERATION_TIMING: 'off',
	WIKI_EMBED_PROVIDER: 'local-hash',
	REPLAY_API_KEY: 'synthetic-only',
});

let settingsLock: ReturnType<typeof postgres> | null = null;
beforeAll(async () => {
	if (!databaseUrl) return;
	settingsLock = postgres(databaseUrl, { max: 1, onnotice: () => {} });
	await settingsLock`select pg_advisory_lock(hashtext('mythengine-global-settings-tests'))`;
});
afterAll(async () => {
	if (settingsLock) {
		await settingsLock`select pg_advisory_unlock(hashtext('mythengine-global-settings-tests'))`;
		await settingsLock.end();
	}
	if (databaseUrl) await closeDb();
	rmSync(testEnvRoot, { recursive: true, force: true });
});

type RequestRecord = { model: string; body: Record<string, any>; serialized: string };
type EntryMetadata = { dialoguePass?: unknown; gmTurnReceipt?: { steps?: Array<{ id: string }> } } & Record<string, unknown>;
type AgentTurnResult = { turn?: { assistantEntryId?: string; narration?: string } };

function turnOf(run: { result?: unknown }): AgentTurnResult['turn'] {
	return (run.result as AgentTurnResult | null | undefined)?.turn;
}

function jsonResponse(value: unknown): Response {
	return Response.json({
	id: 'fixture', model: 'fixture-model',
	choices: [{ message: { role: 'assistant', content: typeof value === 'string' ? value : JSON.stringify(value) }, finish_reason: 'stop' }],
	usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, cost: 0.0001 },
});
}

function usage() {
	return { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, cost: 0.0001 };
}

function plainResponse(body: Record<string, any>, content: string, finishReason = 'stop') {
	if (body.stream === true) {
		const chunks = content.length > 60
			? [content.slice(0, Math.floor(content.length / 3)), content.slice(Math.floor(content.length / 3), Math.floor(content.length * 2 / 3)), content.slice(Math.floor(content.length * 2 / 3))]
			: [content];
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }] })}\n\n`));
				}
				controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: usage() })}\n\n`));
				controller.enqueue(encoder.encode('data: [DONE]\n\n'));
				controller.close();
			},
		});
		return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
	}
	return Response.json({
		id: 'fixture', model: body.model,
		choices: [{ message: { role: 'assistant', content }, finish_reason: finishReason }],
		usage: usage(),
	});
}

function dialogueResponse(body: Record<string, any>) {
	const prompt = [...(body.messages ?? [])].reverse().find((message: any) => typeof message.content === 'string' && message.content.includes('"utterances"'))?.content ?? '{}';
	const packet = JSON.parse(prompt) as { utterances?: Array<{ index: number; speakerName?: string }> };
	return Response.json({
		id: 'dialogue_fake', model: body.model,
		choices: [{ message: { role: 'assistant', content: JSON.stringify({ lines: (packet.utterances ?? []).map(utterance => ({
			index: utterance.index, text: `DIALOGUE_REWRITE_${utterance.speakerName ?? utterance.index}`,
		})) }) }, finish_reason: 'stop' }],
		usage: usage(),
	});
}

async function resetModels(withLegacyDialogue: boolean) {
	const db = getDb();
	await db.delete(schema.modelTaskOverrides);
	await db.delete(schema.modelRoles);
	await db.delete(schema.modelProfiles);
	await db.insert(schema.modelProfiles).values([
		{ id: 'gm', name: 'Fixture GM', providerType: 'openai', baseUrl: 'http://replay.invalid/v1', apiKeyRef: 'env:REPLAY_API_KEY',
			model: 'replay-gm', contextWindowTokens: 128000, generation: { temperature: 0, maxTokens: 2048 } },
		{ id: 'cls', name: 'Fixture Classifier', providerType: 'openai', baseUrl: 'http://replay.invalid/v1', apiKeyRef: 'env:REPLAY_API_KEY',
			model: 'replay-classifier', contextWindowTokens: 128000, generation: { temperature: 0, maxTokens: 1024 } },
		...(withLegacyDialogue ? [{ id: 'legacy-dialogue', name: 'Old dialogue model', providerType: 'openai', baseUrl: 'http://replay.invalid/v1',
			apiKeyRef: 'env:REPLAY_API_KEY', model: 'replay-dialogue', contextWindowTokens: 128000,
			generation: { temperature: 0.7, maxTokens: 2048 } }] : []),
	]);
	await db.insert(schema.modelRoles).values([
		{ role: 'gameMaster', profileId: 'gm' },
		{ role: 'classifier', profileId: 'cls' },
		{ role: 'summaries', profileId: 'cls' },
	]);
	if (withLegacyDialogue) {
		await db.insert(schema.modelTaskOverrides).values({
			taskId: 'dialogue', profileId: 'legacy-dialogue', enabled: true,
			parameters: { temperature: 0.7, maxTokens: 2048 }, systemPromptOverride: 'OLD_DIALOGUE_PROMPT',
			metadata: { source: 'frontend_settings', dialogueMode: 'important' },
		});
	}
}

async function createStory(storyId: string, input: { gmLed?: boolean; opening?: string; openingMetadata?: Record<string, unknown>; beliefs?: boolean } = {}) {
	const db = getDb();
	const shelfId = `${storyId}_shelf`;
	const hall = `${storyId}_hall`;
	const elsewhere = `${storyId}_elsewhere`;
	const ids = { shelfId, hall, player: `${storyId}_player`, mara: `${storyId}_mara`, serra: `${storyId}_serra`, orven: `${storyId}_orven`, opening: `${storyId}_opening` };
	await db.insert(schema.shelves).values({ id: shelfId, name: `Fixture ${storyId}`, slug: shelfId,
		settings: { agentTools: { schemaVersion: 1, revision: 1, overrides: { gmLed: input.gmLed === true, gmInvestigation: false, gmResearch: false, gmQuestions: false, gmNames: false } } } });
	await db.insert(schema.stories).values({ id: storyId, shelfId, title: `Synthetic ${storyId}`, currentTurn: 1, currentLocationId: hall, settings: {} });
	await db.insert(schema.entities).values([
		{ id: hall, storyId, type: 'location', name: 'Great Hall', description: 'A quiet hall.' },
		{ id: elsewhere, storyId, type: 'location', name: 'North Tower', description: 'A distant tower.' },
		{ id: ids.player, storyId, type: 'character', name: 'Ilan', state: { relationship: 'self', present: true } },
		{ id: ids.mara, storyId, type: 'character', name: 'Mara', description: 'A gate warden.', state: { present: true, currentLocationId: hall, speechStyle: 'VOICE_Mara', personality: 'Guarded and direct.' } },
		{ id: ids.serra, storyId, type: 'character', name: 'Serra', description: 'A north-wall scout.', state: { present: true, currentLocationId: hall, speechStyle: 'VOICE_Serra', personality: 'Brisk.' } },
		{ id: ids.orven, storyId, type: 'character', name: 'Orven', description: 'An absent captain.', state: { present: false, currentLocationId: elsewhere, speechStyle: 'VOICE_Orven' } },
	]);
	if (input.beliefs !== false) {
		await db.insert(schema.npcBeliefs).values({ id: `${storyId}_orven_secret`, storyId, believerEntityId: ids.orven,
			belief: 'PRIVATE_ORVEN_SECRET', confidence: 1, visibility: 'secret' });
	}
	await db.insert(schema.storyEntries).values({ id: ids.opening, storyId, type: 'narration', position: 1,
		content: input.opening ?? '[Great Hall]\nMara stands at the gate while Serra checks the north wall.', metadata: input.openingMetadata ?? {} });
	return ids;
}

function turnRequest(storyId: string, clientTurnId: string, playerText: string, input: { actionType?: string; presentNpcIds?: string[] } = {}) {
	return {
		storyId, clientTurnId, playerText, actionType: input.actionType ?? 'do', localVersion: 0,
		clientContext: { deferStateExtraction: true, contextBudget: 12000, chapterThreshold: 200, postChapterBuffer: 100,
			...(input.presentNpcIds ? { presentNpcIds: input.presentNpcIds } : {}) },
	};
}

async function withFakeProvider<T>(handler: (body: Record<string, any>, record: RequestRecord, index: number, signal?: AbortSignal | null) => Response | Promise<Response>,
	run: (requests: RequestRecord[], dialogueCalls: () => number) => Promise<T>): Promise<T> {
	const requests: RequestRecord[] = [];
	let dialogueCalls = 0;
	const previous = globalThis.fetch;
	globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url !== 'http://replay.invalid/v1/chat/completions') throw new Error(`Synthetic dialogue replay forbids external request: ${url}`);
		const serialized = String(init?.body ?? '');
		const body = JSON.parse(serialized) as Record<string, any>;
		const record = { model: String(body.model ?? ''), body, serialized };
		requests.push(record);
		if (record.model === 'replay-dialogue') {
			dialogueCalls += 1;
			return dialogueResponse(body);
		}
		return handler(body, record, requests.length - 1, init?.signal);
	};
	try {
		return await run(requests, () => dialogueCalls);
	} finally {
		globalThis.fetch = previous;
	}
}

async function narrationEntry(id: string) {
	const [row] = await getDb().select().from(schema.storyEntries).where(eq(schema.storyEntries.id, id));
	return row ? { ...row, metadata: (row.metadata ?? {}) as EntryMetadata } : undefined;
}

const SPEECH = {
	mara: 'We hold the gate.',
	serra: 'I will watch the north wall.',
};

integration('immediate classifier after narration', () => {
	it.each([
		['first', 1, 'succeeded'], ['repair', 2, 'succeeded'], ['invalid', 2, 'failed'],
		['provider', 1, 'failed'], ['repair400', 2, 'failed'], ['repair500', 2, 'failed'], ['abortRepair', 2, 'failed'], ['abort', 1, 'failed'], ['deferred', 0, 'queued'],
	] as const)('%s preserves the saved passage and accounts for each request', async (kind, count, status) => {
		const id = `sync_${kind}`;
		await resetModels(false);
		await createStory(id);
		const controller = new AbortController();
		const req = turnRequest(id, `${id}_first`, 'I take the key and unlock the gate.');
		req.clientContext.deferStateExtraction = kind === 'deferred';
		const passage = '[Great Hall]\nIlan takes the brass key and unlocks the gate.';
		const calls: RequestRecord[] = [];
		const action = 'Guarding the open gate with a lantern.';
		await withFakeProvider((body, record, _index, signal) => {
			if (record.model === 'replay-gm') return plainResponse(body, passage);
			calls.push(record);
			if (kind === 'abort' || (kind === 'abortRepair' && calls.length === 2)) {
				controller.abort();
				if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
				return plainResponse(body, '{"update":{}}');
			}
			if (kind === 'repair500' && calls.length === 2) return Response.json({ error: { message: 'temporary outage' } }, { status: 500 });
			if (kind === 'provider' || (kind === 'repair400' && calls.length === 2)) return Response.json({ error: { message: 'fixture failure' } }, { status: 400 });
			if (kind === 'first') return plainResponse(body, JSON.stringify({ update: { characters: [{ name: 'Mara', currentAction: action }] } }));
			return plainResponse(body, kind === 'repair' && calls.length === 2 ? '{"update":{}}' : 'broken fixture');
		}, async requests => {
			const result = await processTurn(req, { signal: controller.signal });
			expect(calls).toHaveLength(count);
			if (!result.assistantEntryId) throw new Error(`Missing saved narration: ${kind}`);
			const saved = await narrationEntry(result.assistantEntryId);
			expect(saved?.content).toContain('brass key');
			expect(saved?.metadata.gmTurnReceipt).toMatchObject({ stateExtractionStatus: status });
			if (count === 2) {
				expect(calls[1].serialized).toContain('Repair invalid extraction JSON.');
				expect(calls[1].serialized).toContain('Prior output:');
				expect(calls[1].serialized).toContain('Validation error:');
				expect(calls[1].body.temperature).toBe(0);
			}
			expect(result.warnings.some(w => w.startsWith('State extraction failed:'))).toBe(status === 'failed');
			expect(result.warnings.includes('State extraction recovered with one compact repair pass.')).toBe(kind === 'repair');
			const sql = settingsLock!;
			const receipt = gmTurnReceiptSchema.parse(saved?.metadata.gmTurnReceipt);
			if (kind === 'deferred') {
				const jobs = await sql`select id from backend_jobs where story_id=${id} and type='extract_turn_state'`;
				expect(jobs).toHaveLength(1);
				expect(receipt).toMatchObject({ stateExtractionMode: 'deferred', stateExtractionJobId: jobs[0].id,
					stateExtractionError: null, modelTasks: [], promptPreset: null });
			} else {
				expect(receipt.stateExtractionMode).toBe('sync');
				expect(receipt.modelTasks).toHaveLength(2);
				expect(receipt.changes.statePatches).toBe(kind === 'first' ? 1 : 0);
			}
			if (kind === 'first' || kind === 'repair') {
				const rows = await sql`select operation, metadata->>'applyOutcome' as outcome, metadata->>'appliedPatchCount' as patches, metadata->>'debugSnapshot' as snapshot
					from api_call_logs where story_id=${id} and service_id='classifier' and metadata->>'parseOutcome'='valid'`;
				expect(rows[0]?.snapshot).toEqual(expect.any(String));
				expect(rows.map(({ operation, outcome, patches }) => ({ operation, outcome, patches }))).toEqual([kind === 'first'
					? { operation: 'turn.state_extraction', outcome: 'applied', patches: '1' }
					: { operation: 'turn.state_extraction.repair', outcome: 'no_changes', patches: '0' }]);
			}
			if (kind === 'repair400' || kind === 'repair500') {
				const rows = await sql`select metadata->>'parseOutcome' as parsed, metadata->>'debugSnapshot' as snapshot from api_call_logs where story_id=${id} and operation='turn.state_extraction.repair'`;
				expect(rows).toHaveLength(1);
				expect(rows[0].parsed).toBe('not_started');
				expect(JSON.parse(rows[0].snapshot)).toMatchObject({
					system: expect.stringContaining('You extract canonical state changes'),
					prompt: expect.stringContaining('Return a JSON object with keys'),
				});
				expect(rows[0].snapshot).not.toContain('Repair invalid extraction JSON');
			}
			if (kind === 'first') {
				const [mara] = await sql`select state->>'currentAction' as action from entities where id=${`${id}_mara`}`;
				expect(mara.action).toBe(action);
				const before = requests.length;
				await processTurn(turnRequest(id, `${id}_next`, 'I look at Mara.'));
				expect(requests.slice(before).find(r => r.model === 'replay-gm')?.serialized).toContain(action);
				expect(calls).toHaveLength(1);
			}
			if (kind === 'repair' || kind === 'invalid') {
				const rows = await sql`select operation, metadata->>'parseOutcome' as parsed from api_call_logs where story_id=${id} and operation like 'turn.state_extraction%' order by operation`;
				expect(rows.map(row => [row.operation, row.parsed])).toEqual([['turn.state_extraction', 'error'], ['turn.state_extraction.repair', kind === 'repair' ? 'valid' : 'error']]);
				await processTurn(turnRequest(id, `${id}_next`, 'I wait.'));
				expect(requests.filter(r => r.model === 'replay-gm').at(-1)?.serialized).toContain('brass key');
				expect(calls).toHaveLength(2);
			}
		});
	}, 30000);
});

integration('deferred receipt ownership', () => {
	it.each(['missing', 'bad', 'retry', 'reclaimed', 'exhausted', 'lost', 'lostApply', 'merge', 'success'])('%s follows the durable job', async kind => {
		const sql = settingsLock!;
		const { runBackendJobNow } = await import('$lib/server/jobs/processor');
		const id = `receipt_${kind}`;
		await resetModels(false);
		await createStory(id);
		let calls = 0;
		let entryId = '';
		let jobId = '';
		let concurrent: Promise<unknown> | undefined;
		await withFakeProvider(async body => {
			if (body.model === 'replay-gm') return plainResponse(body, '[Great Hall]\nIlan unlocks the gate. Mara guards it.');
			calls++;
			if (kind === 'bad' || kind === 'retry' || kind === 'reclaimed' || kind === 'exhausted') {
				return Response.json({ error: { message: 'fixture failure' } }, { status: kind === 'bad' ? 400 : 500 });
			}
			if (kind.startsWith('lost')) {
				await sql`update backend_jobs set locked_by='other_worker', locked_at=now() where id=${jobId}`;
				await sql`update story_entries set metadata=jsonb_set(metadata,'{gmTurnReceipt,stateExtractionError}','"other worker"') where id=${entryId}`;
			}
			if (kind === 'merge') {
				const ready = Promise.withResolvers<void>();
				concurrent = sql.begin(async tx => {
					await tx`select id from story_entries where id=${entryId} for update`;
					ready.resolve();
					for (let i = 0; i < 150; i++) {
						const [row] = await tx`select exists(select 1 from pg_locks where not granted and locktype='transactionid' and transactionid=pg_current_xact_id()::text::xid) as blocked`;
						if (row.blocked) {
							await tx`update story_entries set metadata=metadata || '{"concurrentMarker":1}'::jsonb where id=${entryId}`;
							return;
						}
						await new Promise(resolve => setTimeout(resolve, 20));
					}
					throw new Error('Worker never reached locked narration');
				});
				concurrent.catch(ready.reject);
				await ready.promise;
			}
			return plainResponse(body, kind === 'lostApply' ? '{"update":{"characters":[{"name":"Mara","currentAction":"Guarding the gate."}]}}' : '{"update":{}}');
		}, async () => {
			const turn = await processTurn(turnRequest(id, `${id}_turn`, 'I unlock the gate.'));
			entryId = turn.assistantEntryId!;
			jobId = turn.gmTurnReceipt!.stateExtractionJobId!;
			expect(jobId).toBeTruthy();
			if (kind === 'missing') await getDb().update(schema.modelProfiles).set({ apiKeyRef: 'env:MYTHENGINE_FIXTURE_UNSET' }).where(eq(schema.modelProfiles.id, 'cls'));
			if (kind === 'exhausted') await sql`update backend_jobs set max_attempts=1 where id=${jobId}`;
			if (kind === 'reclaimed') {
				// Force a new claim after settlement but before the old worker publishes its receipt.
				await sql`create function fixture_reclaim_retry() returns trigger language plpgsql as $$
					begin
						update backend_jobs set status='running', attempt_count=new.attempt_count+1,
							locked_by='new_holder', locked_at=now() where id=new.id;
						return null;
					end $$`;
				try {
					await sql`create trigger fixture_reclaim after update on backend_jobs for each row
						when (old.status='running' and new.status='retry' and new.story_id='receipt_reclaimed')
						execute function fixture_reclaim_retry()`;
					const outcome = await runBackendJobNow(jobId);
					expect(outcome.completed).toBe(false);
					expect(calls).toBeGreaterThan(0);
					const [job] = await sql`select status,locked_by,attempt_count from backend_jobs where id=${jobId}`;
					expect(job).toMatchObject({ status: 'running', locked_by: 'new_holder', attempt_count: 2 });
					const receipt = gmTurnReceiptSchema.parse((await narrationEntry(entryId))?.metadata.gmTurnReceipt);
					expect(receipt.stateExtractionStatus).toBe('running');
					expect(receipt.stateExtractionError).toBeFalsy();
				} finally {
					await sql`drop trigger if exists fixture_reclaim on backend_jobs`;
					await sql`drop function fixture_reclaim_retry()`;
				}
				return;
			}
			const outcome = await runBackendJobNow(jobId);
			await concurrent;
			const [job] = await sql`select status,locked_by,attempt_count,metadata from backend_jobs where id=${jobId}`;
			const entry = await narrationEntry(entryId);
			const receipt = gmTurnReceiptSchema.parse(entry?.metadata.gmTurnReceipt);
			expect(job.attempt_count).toBe(1);
			if (kind.startsWith('lost')) {
				expect(job).toMatchObject({ status: 'running', locked_by: 'other_worker' });
				const patches = await sql`select id from state_patches where story_id=${id}`;
				expect(patches).toHaveLength(0);
				expect(receipt).toMatchObject({ stateExtractionStatus: 'running', stateExtractionError: 'other worker' });
				return;
			}
			if (kind === 'merge' || kind === 'success') {
				expect(job.status).toBe('complete');
				expect(receipt.stateExtractionStatus).toBe('succeeded');
				if (kind === 'merge') expect(entry?.metadata).toHaveProperty('concurrentMarker', 1);
				return;
			}
			if (kind === 'missing') { expect(outcome.error).toContain('Model configuration needed'); expect(calls).toBe(0); }
			else expect(calls).toBeGreaterThan(0);
			const retry = kind === 'retry';
			expect(job.status).toBe(retry ? 'retry' : 'failed');
			expect(job.metadata.lastFailure.kind).toBe(retry ? 'retry_scheduled' : kind === 'exhausted' ? 'attempts_exhausted' : 'non_retryable');
			expect(receipt.stateExtractionStatus).toBe(retry ? 'queued' : 'failed');
			expect(receipt.steps.find(step => step.id === 'canon')?.status).toBe(retry ? 'running' : 'failed');
		});
	}, 30000);
});

integration('post-commit boundaries', () => {
	it.each(['successLog', 'errorLog', 'gmFallback', 'gmFallbackFail', 'gmDeferred', 'gmFeedback', 'claimed', 'inline', 'deferredFault', 'worker'])('%s keeps the right receipt and authority', async kind => {
		const id = `post_${kind}`;
		const sql = settingsLock!;
		const gm = kind.startsWith('gm');
		await resetModels(false);
		await createStory(id, { gmLed: gm });
		const req = turnRequest(id, `${id}_turn`, 'I take the key and unlock the gate.');
		req.clientContext.deferStateExtraction = !kind.endsWith('Log');
		const validator = await import('./patchValidator');
		const diagnostics = await import('./turnDiagnostics');
		const jobs = await import('$lib/server/jobs/outbox');
		const vault = await import('$lib/server/engine/campaignVault');
		const feedback = await import('$lib/server/events/dueEventFeedback');
		const context = await import('./turnContext');
		const narrator = await import('./turnNarration');
		const { worldStateUpdateSchema } = await import('$lib/services/ai/tools/schemas');
		const cue = { cardId: 'bell', sourceKey: 'watch', sceneKey: 'gate', title: 'Watch', logline: 'Bell rings' };
		const evidenceSpan = 'The gate bell rings.';
		try {
			const apply = vi.spyOn(validator, 'applyValidatedTurnUpdate');
			const dueFeedback = vi.spyOn(feedback, 'applyDueEventFeedback');
			const cueFeedback = vi.spyOn(feedback, 'applyFactionCueFeedback');
			const enqueue = vi.spyOn(jobs, 'enqueueTurnStateExtractionJob');
			if (['errorLog', 'gmFallback', 'gmFallbackFail', 'deferredFault'].includes(kind)) apply.mockRejectedValueOnce(new Error('apply fault'));
			if (kind === 'gmFallbackFail') apply.mockRejectedValueOnce(new Error('fallback fault'));
			if (kind.endsWith('Log')) {
				const log = diagnostics.logGenerationCall;
				vi.spyOn(diagnostics, 'logGenerationCall').mockImplementation(async input => {
					if (input.metadata?.parseOutcome === 'valid') throw new Error('ledger fault');
					return log(input);
				});
			}
			if (gm) {
				await getDb().insert(schema.storyEvents).values({ id: `${id}_due`, storyId: id, type: 'timeline', status: 'due', title: 'Gate bell', body: evidenceSpan, scheduledTurn: 1, createdTurn: 0, visibility: 'player_known' });
				const prepare = context.prepareTurnContext;
				vi.spyOn(context, 'prepareTurnContext').mockImplementationOnce(async (...args) => {
					const prepared = await prepare(...args);
					const start = prepared.retainedMappings[0].sourceStart;
					Object.assign(prepared.prompt, { factionCueSelection: cue });
					prepared.narrativeContextRecords = [...prepared.narrativeContextRecords, { kind: 'factionCue', id: cue.cardId, start, end: start + 1 }];
					return prepared;
				});
			}
			if (kind === 'inline') {
				const narrate = narrator.narrateTurn;
				vi.spyOn(narrator, 'narrateTurn').mockImplementationOnce(async input => ({ ...await narrate(input), inlineMemoryAccepted: true, inlineMemoryEnvelope: { version: 1, changes: [] } }));
				vi.spyOn(jobs, 'recordCompletedInlineTurnMemory').mockRejectedValueOnce(new Error('inline fault'));
			}
			if (kind === 'claimed') {
				const release = jobs.releaseTurnStateExtractionJob;
				vi.spyOn(jobs, 'releaseTurnStateExtractionJob').mockImplementationOnce(async (...args) => {
					await sql`update backend_jobs set status='running', attempt_count=1 where story_id=${id} and type='extract_turn_state'`;
					return release(...args);
				});
			}
			if (kind === 'worker' || kind.startsWith('gmFallback')) {
				vi.spyOn(vault, 'appendTurnEvidence').mockImplementationOnce(async () => {
					if (kind === 'worker') await sql`update story_entries set metadata=jsonb_set(metadata,'{gmTurnReceipt,stateExtractionStatus}','"succeeded"') where story_id=${id} and metadata ? 'gmTurnReceipt'`;
					throw new Error('late vault warning');
				});
			}
			await withFakeProvider(body => plainResponse(body, body.model === 'replay-gm' ? `[Great Hall]\nIlan takes the key. ${evidenceSpan}` : '{"update":{}}'), async () => {
				const result = await processTurn(req, kind === 'gmDeferred' ? { gmLed: true } : gm ? { gmLed: true, gmWorldUpdate: { update: worldStateUpdateSchema.parse({}), summaries: [], warnings: [], operationCount: 0,
					dueEventFeedback: [{ id: `${id}_due`, outcome: 'realized', evidenceSpan }, { id: feedback.factionCueCandidate(cue).id, outcome: 'signal', evidenceSpan }] } } : {});
				const warnings = result.warnings.join(' ');
				if (kind === 'errorLog') { expect(warnings).toContain('some post-turn updates did not finish'); return; }
				if (!result.assistantEntryId) throw new Error('No saved narration');
				const entry = await narrationEntry(result.assistantEntryId);
				const receipt = gmTurnReceiptSchema.parse(entry?.metadata.gmTurnReceipt);
				if (kind === 'successLog') {
					expect(warnings).toContain('logging was unavailable');
					expect(receipt.stateExtractionStatus).toBe('succeeded');
					return;
				}
				if (gm) {
					const ok = kind === 'gmFeedback';
					expect(dueFeedback).toHaveBeenCalledTimes(ok ? 1 : 0);
					expect(cueFeedback).toHaveBeenCalledTimes(ok ? 1 : 0);
					if (kind !== 'gmDeferred') expect(apply.mock.calls[0][0].authoredByGm).toBe(true);
					expect(entry?.metadata.factionCueReceipt).toMatchObject({ status: ok ? 'surfaced' : 'selected' });
					const [event] = await sql`select status from story_events where id=${`${id}_due`}`;
					expect(event.status).toBe(ok ? 'committed' : 'due');
					if (ok) return;
				}
				if (kind.startsWith('gmFallback')) {
					expect(apply).toHaveBeenCalledTimes(2);
					expect(apply.mock.calls[1][0]).not.toHaveProperty('authoredByGm');
					expect(apply.mock.calls[1][0]).not.toHaveProperty('sceneHints');
					expect(warnings).toContain('late vault warning');
					if (kind === 'gmFallbackFail') {
						expect(warnings).toContain('fallback fault');
						expect(receipt).toMatchObject({ stateExtractionStatus: 'failed', stateExtractionMode: 'sync', warningCount: result.warnings.length });
						expect(enqueue).not.toHaveBeenCalled();
						return;
					}
					expect(receipt.warningCount).toBe(result.warnings.findIndex(w => w.includes('late vault warning')));
				}
				if (kind === 'inline') expect(warnings).toContain('inline fault');
				if (kind === 'deferredFault') expect(warnings).toContain('apply fault');
				const pending = await sql`select id, status, attempt_count, payload from backend_jobs where story_id=${id} and type='extract_turn_state'`;
				expect(pending).toHaveLength(1);
				if (gm) {
					expect(receipt.stateExtractionMode).toBe('deferred');
					expect(pending[0].payload).toHaveProperty('dueEventCandidates.0.id', `${id}_due`);
					expect(pending[0].payload).toHaveProperty('factionCue.cardId', cue.cardId);
				}
				if (kind === 'claimed' || kind === 'gmFallback') expect(enqueue.mock.calls.at(-1)?.[0].keepExisting).toBe(true);
				if (kind === 'claimed') expect(pending[0]).toMatchObject({ status: 'running', attempt_count: 1 });
				expect(result.gmTurnReceipt).toMatchObject({ stateExtractionJobId: pending[0].id, stateExtractionStatus: 'queued', stateExtractionError: null, modelTasks: [], effects: [] });
				if (kind === 'worker') expect(receipt.stateExtractionStatus).toBe('succeeded');
				else expect(entry?.metadata.gmTurnReceipt).toEqual(result.gmTurnReceipt);
			});
		} finally { vi.restoreAllMocks(); }
	}, 30000);
});

integration('post-commit apply failure', () => {
	it('accounts for a valid repaired proposal without publishing its rolled-back character action', async () => {
		const sql = settingsLock!;
		const id = 'apply_fault';
		await resetModels(false);
		await createStory(id);
		const req = turnRequest(id, 'apply_fault_turn', 'I take the key and unlock the gate.');
		req.clientContext.deferStateExtraction = false;
		const action = 'Guarding the open gate with a lantern.';
		let calls = 0;
		await sql`create function reject_apply_patch() returns trigger language plpgsql as $$
		begin
		 if new.story_id='apply_fault' then raise exception 'synthetic apply fault'; end if;
		 return new;
		end $$`;
		try {
			await sql`create trigger reject_apply_test before insert on state_patches for each row execute function reject_apply_patch()`;
			await withFakeProvider(body => {
				if (body.model === 'replay-gm') return plainResponse(body, '[Great Hall]\nIlan takes the brass key and unlocks the gate.');
				return plainResponse(body, ++calls === 1 ? 'invalid' : JSON.stringify({ update: { characters: [{ name: 'Mara', currentAction: action }] } }));
			}, async requests => {
				const result = await processTurn(req);
				if (!result.assistantEntryId) throw new Error('Saved narration missing');
				const entry = await narrationEntry(result.assistantEntryId);
				expect(entry?.content).toContain('brass key');
				expect(entry?.metadata.gmTurnReceipt).toMatchObject({ stateExtractionStatus: 'failed', changes: { statePatches: 0 } });
				const logs = await sql`select metadata->>'parseOutcome' as parsed, metadata->>'applyOutcome' as applied, metadata->>'debugSnapshot' as snapshot from api_call_logs where story_id=${id} and operation='turn.state_extraction.repair'`;
				expect([...logs]).toEqual([{ parsed: 'valid', applied: 'error', snapshot: expect.any(String) }]);
				const [mara] = await sql`select state->>'currentAction' as action from entities where id='apply_fault_mara'`;
				expect(mara.action).toBeNull();
				const before = requests.length;
				await processTurn(turnRequest(id, 'apply_fault_next', 'I look at Mara.'));
				const next = requests.slice(before).find(r => r.model === 'replay-gm')?.serialized;
				expect(next).toContain('brass key');
				expect(next).not.toContain(action);
				expect(calls).toBe(2);
			});
		} finally {
			await sql`drop trigger if exists reject_apply_test on state_patches`;
			await sql`drop function reject_apply_patch()`;
		}
	}, 30000);
});

integration('atomic turn persistence', () => {
	it('rolls back a late outbox failure, preserves undo and distinguishes failed from completed retries', async () => {
		const sql = settingsLock!;
		const id = 'atomic_gate';
		await resetModels(false);
		await createStory(id);
		const snapshot = async () => ({
			story: await sql`select server_version, metadata->'factionPresentation' as cue from stories where id=${id}`,
			entries: await sql`select id, position, server_version from story_entries where story_id=${id} order by position`,
			jobs: await sql`select id,type,status,attempt_count,run_after > now()+interval '1 minute' as held from backend_jobs where story_id=${id} order by id`,
			undo: await sql`select scope,(select count(*)::int from turn_undo_log where story_id=${id}) as changes from turn_undo_scopes where story_id=${id}`,
		});
		const request = (key: string) => turnRequest(id, key, 'I take the key and unlock the gate.');
		let prose = 'The brass key catches in the lock.';
		await withFakeProvider(body => plainResponse(body, `[Great Hall]\n${prose}\n\n<state_changes>none</state_changes>`), async requests => {
			await processTurn(request('atomic_first'));
			const before = await snapshot();
			expect(before.undo[0]?.scope).toBe('narration_atomic_first');
			await sql`create function atomic_gate_fault() returns trigger language plpgsql as $$
			begin
			 if new.story_id='atomic_gate' and new.type='extract_turn_state' and new.payload->>'clientTurnId'='atomic_fault' then
			  raise exception 'atomic gate entries=% scenes=%',
			   (select count(*) from story_entries where story_id=new.story_id and id in ('entry_atomic_fault','narration_atomic_fault')),
			   (select count(*) from backend_jobs where story_id=new.story_id and type='refresh_scene_checkpoint' and strpos(id,'scene_narration_atomic_fault')>0);
			 end if;
			 return new;
			end $$`;
			try {
				await sql`create trigger atomic_gate_test before insert on backend_jobs for each row execute function atomic_gate_fault()`;
				prose = 'DISCARDED_PROSE';
				const failure = await processTurn(request('atomic_fault')).catch((error: Error) => error);
				expect(failure).toBeInstanceOf(Error);
				expect(String((failure as Error).cause ?? failure)).toContain('atomic gate entries=2 scenes=1');
			} finally {
				await sql`drop trigger if exists atomic_gate_test on backend_jobs`;
				await sql`drop function atomic_gate_fault()`;
			}
			expect(await snapshot()).toEqual(before);
			expect((await sql`select status from sync_ops where id='turn_atomic_fault'`)[0].status).toBe('failed');
			const calls = requests.length;
			await expect(processTurn(request('atomic_fault'))).rejects.toThrow(/already reserved or running/);
			expect(requests).toHaveLength(calls);
			prose = 'The key turns.';
			await processTurn(request('atomic_ok'));
			expect(requests[calls].serialized).toContain('brass key catches');
			expect(requests[calls].serialized).not.toContain('DISCARDED_PROSE');
			const after = await snapshot();
			expect(after.story[0].server_version).toBe(before.story[0].server_version + 1);
			expect(after.entries.slice(-2).map(row => row.id)).toEqual(['entry_atomic_ok','narration_atomic_ok']);
			expect(after.undo[0].scope).toBe('narration_atomic_ok');
			expect(after.jobs.filter(j => j.type === 'extract_turn_state' && !j.held)).toHaveLength(2);
			const count = requests.length;
			await processTurn(request('atomic_ok'));
			expect(await snapshot()).toEqual(after);
			expect(requests).toHaveLength(count);
		});
	}, 30000);
});

integration('retired secondary NPC dialogue rewrite in the production turn pipeline', () => {
	it('old enabled profile and disabled control both keep the original multi-speaker prose once with no dialogue request, stream metadata or persisted rewrite', async () => {
		// Control: dialogue override disabled/absent.
		await resetModels(false);
		const control = await createStory('dialogue_control');
		const prose = `[Great Hall]\nMara says “${SPEECH.mara}” Serra says “${SPEECH.serra}”`;
		const content = `${prose}\n\n<state_changes>none</state_changes>`;
		const controlChunks: string[] = [];
		await withFakeProvider((body) => plainResponse(body, content), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_control', 'control_1', 'I ask Mara and Serra about the gate.', { presentNpcIds: [control.mara, control.serra] }), {
				onNarrationChunk: chunk => { controlChunks.push(chunk); },
			});
			expect(response.narration).toBe(prose);
			expect(dialogueCalls()).toBe(0);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(prose);
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
			expect(controlChunks.join('').trim()).toBe(prose);
			expect(controlChunks.join('')).not.toContain('<state_changes>');
			expect(controlChunks.length).toBeGreaterThanOrEqual(2);
		});

		// Old enabled profile, same ordinary non-GM-led multi-speaker case.
		await resetModels(true);
		expect((await resolveModelTask('dialogue')).profile).toBeNull();
		const story = await createStory('dialogue_legacy_enabled');
		const chunks: string[] = [];
		let firstNarration = '';
		await withFakeProvider((body) => plainResponse(body, content), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_legacy_enabled', 'legacy_1', 'I ask Mara and Serra about the gate.', { presentNpcIds: [story.mara, story.serra] }), {
				onNarrationChunk: chunk => { chunks.push(chunk); },
			});
			firstNarration = response.narration;
			expect(dialogueCalls()).toBe(0);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			const narrator = requests[0];
			expect(narrator.serialized).not.toContain('OLD_DIALOGUE_PROMPT');
			expect(narrator.serialized).not.toContain('metadata.dialoguePass');
			expect(response.narration).toBe(prose);
			expect(response.narration.split(SPEECH.mara)).toHaveLength(2);
			expect(response.narration.split(SPEECH.serra)).toHaveLength(2);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(prose);
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
			expect(entry?.metadata?.gmTurnReceipt?.steps?.some((step: { id: string }) => step.id === 'dialogue')).toBe(false);
			expect(JSON.stringify(entry?.metadata)).not.toContain('DIALOGUE_REWRITE');
			expect(chunks.join('').trim()).toBe(prose);
			expect(chunks.length).toBeGreaterThanOrEqual(2);
			expect(chunks.join('')).not.toContain('<state_changes>');
			expect(chunks.join('')).not.toContain('DIALOGUE_REWRITE');
		});
		expect(firstNarration).toBe(prose);

		// The next serialized request carries the accepted prose once, never a rewrite payload.
		const nextProse = '[Great Hall]\nMara nods.';
		const nextChunks: string[] = [];
		await withFakeProvider((body) => plainResponse(body, `${nextProse}\n\n<state_changes>none</state_changes>`), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_legacy_enabled', 'legacy_2', 'I wait by the gate.', { presentNpcIds: [story.mara, story.serra] }), {
				onNarrationChunk: chunk => { nextChunks.push(chunk); },
			});
			expect(dialogueCalls()).toBe(0);
			expect(requests).toHaveLength(1);
			const nextRequest = requests[0].serialized;
			expect(nextRequest).toContain(SPEECH.mara);
			expect(nextRequest).toContain(SPEECH.serra);
			expect(nextRequest).not.toContain('DIALOGUE_REWRITE');
			expect(nextRequest).not.toContain('OLD_DIALOGUE_PROMPT');
			expect(response.narration).toBe(nextProse);
			expect(nextChunks.join('').trim()).toBe(nextProse);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(nextProse);
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
		});
	});

	it('GM-led Classic and Compact keep accepted prose through save and the next request without any dialogue call', async () => {
		let prevMode = process.env.MYTHENGINE_CONTEXT_MODE;
		for (const mode of ['classic', 'compact'] as const) {
			prevMode = process.env.MYTHENGINE_CONTEXT_MODE;
			process.env.MYTHENGINE_CONTEXT_MODE = mode;
			try {
				await resetModels(true);
				const storyId = `dialogue_gm_${mode}`;
				const story = await createStory(storyId, { gmLed: true, beliefs: false });
				const prose = `[Great Hall]\nMara says “${SPEECH.mara}” Serra says “${SPEECH.serra}”`;
				await withFakeProvider(() => jsonResponse(`${prose}\n\n<update_world>{}` + `</update_world>`), async (requests, dialogueCalls) => {
					const run = await startAgentRun({ turn: turnRequest(storyId, `gm_${mode}_1`, 'I ask Mara and Serra about the gate.', { presentNpcIds: [story.mara, story.serra] }) }, storyId);
					expect(run.status, String(run.error)).toBe('completed');
					expect(dialogueCalls()).toBe(0);
					expect(requests.length).toBeGreaterThan(0);
					expect(requests.every(item => item.model === 'replay-gm')).toBe(true);
					const wire = requests.map(item => item.serialized).join('\n');
					if (mode === 'compact') expect(wire).toContain('You are the GameMaster. Run the world and its people.');
					else {
						expect(wire).toContain('ROLEPLAY AUTHORITY:');
						expect(wire).not.toContain('You are the GameMaster. Run the world and its people.');
					}
					expect(wire).not.toContain('DIALOGUE_REWRITE');
					const response = turnOf(run);
					const entry = await narrationEntry(response?.assistantEntryId ?? `narration_gm_${mode}_1`);
					expect(entry?.content).toBe(prose);
					expect(response?.narration).toBe(prose);
					expect(entry?.metadata).not.toHaveProperty('dialoguePass');
					expect(entry?.metadata?.gmTurnReceipt?.steps?.some((step: { id: string }) => step.id === 'dialogue')).toBe(false);
				});
				const nextProse = `[Great Hall]\nMara waits by the gate.`;
				await withFakeProvider(() => jsonResponse(`${nextProse}\n\n<update_world>{}</update_world>`), async (requests, dialogueCalls) => {
					const run = await startAgentRun({ turn: turnRequest(storyId, `gm_${mode}_2`, 'I wait.', { presentNpcIds: [story.mara, story.serra] }) }, storyId);
					expect(run.status, String(run.error)).toBe('completed');
					expect(dialogueCalls()).toBe(0);
					const wire = requests.map(item => item.serialized).join('\n');
					expect(wire).toContain(SPEECH.mara);
					expect(wire).toContain(SPEECH.serra);
					expect(wire).not.toContain('DIALOGUE_REWRITE');
					const entry = await narrationEntry(turnOf(run)?.assistantEntryId ?? `narration_gm_${mode}_2`);
					expect(entry?.content).toBe(nextProse);
				});
			} finally {
				if (prevMode === undefined) delete process.env.MYTHENGINE_CONTEXT_MODE;
				else process.env.MYTHENGINE_CONTEXT_MODE = prevMode;
			}
		}
	}, 60_000);

	it.each([
		['saved Decisions actionCheck', false], ['accepted native askPlayerToRoll', false],
		['saved Decisions actionCheck', true], ['accepted native askPlayerToRoll', true],
	] as const)('settled bridge: %s (marker only: %s)', async (path, markerOnly) => {
		await resetModels(false);
		const decisions = path === 'saved Decisions actionCheck';
		const storyId = `settled_bridge_${randomUUID()}`;
		const { shelfId } = await createStory(storyId, { gmLed: true, beliefs: false });
		const attempt = 'cross the bridge unseen';
		const turn = turnRequestSchema.parse(turnRequest(storyId, storyId, `I ${attempt}.`));
		const prose = '[Great Hall]\nIlan slips across the bridge before the guards turn back.';
		const reply = `${markerOnly ? '' : `${prose} `}{{check:Stealth:hard:cross the bridge unseen}}\n\n<update_world>{}</update_world>`;
		const actionCheck = { skill: 'Stealth', difficulty: 'hard', attempt, tier: 'success',
			odds: { success: 0.85, success_cost: 0.05, failure: 0.05, failure_complication: 0.05 }, confidence: 0.95, model: 'typesafe/jev-1.13' } as const;
		const callId = 'bridge_stealth';
		const diceExpression = '1d1+19';
		await withFakeProvider((body, _request, index) => {
			if (!decisions && index === 0) {
				return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
					tool_calls: [{ id: callId, type: 'function', function: { name: 'askPlayerToRoll',
						arguments: JSON.stringify({ reason: attempt, diceExpression, skillName: 'Stealth' }) } }] } }], usage: usage() });
			}
			if (!decisions && index === 1) return plainResponse(body, reply);
			// Let an unwanted continuation finish so its persisted prose and receipt can also be checked.
			return plainResponse(body, 'Unexpected second resolution of the crossing.');
		}, async requests => {
			let run: Awaited<ReturnType<typeof getAgentRun>>;
			if (decisions) {
				// A finished GM reply checkpoint, with Decisions saved before the GM wrote it.
				const runId = `run_${storyId}`;
				const prepared = await prepareTurnContext(turn);
				const specialists = await decideNarrationSpecialists({ request: turn, prepared, options: { gmLed: true, researchAlreadyPerformed: true } });
				const baseMessages = [...prepared.prompt.messages, { role: 'user', content: turn.playerText }];
				const continuation = {
					runtime: 'pi-v1', receipts: [], gmLed: { baseMessages: baseMessages.length, compact: Boolean(prepared.prompt.continuity), npcNaming: false },
					state: { budget: createAgentRuntimeBudget(), messages: [...baseMessages, { role: 'assistant', content: reply }] },
					narrationSpecialists: { ...specialists, actionCheck },
				};
				await getDb().execute(sql`insert into agent_runs (id, project_id, game_id, client_turn_id, status, request, continuation, lease_until, expires_at)
					values (${runId}, ${shelfId}, ${storyId}, ${turn.clientTurnId}, 'running', ${JSON.stringify(turn)}::jsonb,
					${JSON.stringify(continuation)}::jsonb, now() - interval '1 minute', now() + interval '1 day')`);
				const scope = { runId, storyId };
				run = await vi.waitFor(async () => {
					const snapshot = await getAgentRun(scope);
					expect(['running', 'committing'], `${path}: recovery still pending`).not.toContain(snapshot.status);
					return snapshot;
				}, { timeout: 15_000, interval: 100 });
			} else {
				const paused = await startAgentRun({ turn, wait: true }, storyId);
				expect(paused.status, `${path}: pause (${paused.error})`).toBe('awaiting_input');
				expect(paused.interactions).toHaveLength(1);
				const [interaction] = paused.interactions;
				expect(interaction).toMatchObject({ kind: 'roll', status: 'pending', options_meta: { diceExpression, skillName: 'Stealth' } });
				run = await respondAgentRun({ runId: paused.id, storyId, interactionId: interaction.id,
					expectedRevision: interaction.revision, response: { roll: true }, wait: true });
				const answer = requests[1]?.body.messages?.find((message: { role: string; tool_call_id?: string }) =>
					message.role === 'tool' && message.tool_call_id === callId);
				expect.soft(JSON.parse(answer?.content ?? 'null'), `${path}: resumed GM saw the accepted roll`)
					.toMatchObject({ diceExpression, skillName: 'Stealth', total: 20 });
				const resumedTools = (requests[1]?.body.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name);
				expect.soft(resumedTools).not.toContain('askPlayerToRoll');
				expect.soft(resumedTools).toContain('gmRollDice');
				expect.soft(run.interactions, `${path}: exactly one answered roll`).toMatchObject([
					{ id: interaction.id, kind: 'roll', status: 'answered', response: { diceExpression, total: 20 } },
				]);
			}
			expect.soft(run.status, `${path}: completion (${run.error})`).toBe(markerOnly ? 'failed' : 'completed');
			expect.soft(requests.map(request => request.model), `${path}: no extra provider request for continuation or extraction`)
				.toEqual(decisions ? [] : ['replay-gm', 'replay-gm']);
			expect.soft(run.interactions, `${path}: no second interaction`).toHaveLength(decisions ? 0 : 1);
			expect.soft(run.rolls, `${path}: no additional GM roll`).toHaveLength(0);
			const entry = await narrationEntry(`narration_${turn.clientTurnId}`);
			const jobs = await getDb().execute(sql`select id from backend_jobs where story_id=${storyId} and type='extract_turn_state'`);
			expect.soft(jobs, `${path}: no classifier job`).toHaveLength(0);
			if (markerOnly) {
				expect.soft(run.error).toMatch(/empty response/i);
				expect.soft(entry).toBeUndefined();
				expect.soft(await narrationEntry(`entry_${turn.clientTurnId}`)).toBeUndefined();
				return;
			}
			const saved = entry?.content ?? '';
			const cards = saved.match(/\{\{odds:[^}]+\}\}/g) ?? [];
			expect.soft(cards, `${path}: only the original Decisions card, if any`).toEqual(decisions
				? [`{{odds:Stealth|${attempt}|success|85,5,5,5|decisions}}`] : []);
			const savedProse = decisions ? saved.replace(/\{\{odds:[^}]+\}\}/g, '').replace(/\n{2,}/g, '\n').trim() : saved;
			expect.soft(savedProse, `${path}: saved prose without a redundant marker`).toBe(prose);
			expect.soft(turnOf(run)?.narration, `${path}: returned narration matches the saved passage`).toBe(saved);
			expect.soft(entry?.metadata, `${path}: retained empty GM update in the saved receipt`).toMatchObject({
				stateExtraction: { source: 'gm_update' }, gmLed: { updateDeclared: true, used: true, operations: 0 },
				gmTurnReceipt: { stateExtractionMode: 'sync', stateExtractionStatus: 'succeeded' },
			});
		});
	}, 60_000);

	it('keeps dice and invalidates the GM update on failed continuation, but never saves after abort', async () => {
		await resetModels(false);
		for (const abort of [false, true]) {
			const id = abort ? 'roll_abort' : 'roll_failure';
			await createStory(id, { gmLed: true });
			const controller = new AbortController();
			const chunks: string[] = [];
			const first = '[Great Hall]\nMara catches the falling bar. {{roll:1d1:0:Strength:Hold the gate}}';
			await withFakeProvider(body => plainResponse(body, `${first}\n\n<state_changes>none</state_changes>`), async requests => {
				const { generateServerTextWithMetrics } = await import('./provider');
				let attempts = 0;
				const turn = processTurn(turnRequest(id, id, 'I hold the gate.'), {
					gmLed: true, signal: controller.signal,
					gmWorldUpdate: { update: (await import('$lib/services/ai/tools/schemas')).worldStateUpdateSchema.parse({}), dueEventFeedback: [], summaries: ['Pre-roll only'], warnings: [], operationCount: 0 },
					onNarrationChunk: chunk => { chunks.push(chunk); },
					generateNarration: async options => {
						if (++attempts === 1) return generateServerTextWithMetrics(options);
						if (abort) controller.abort(new Error('test abort'));
						throw new Error('test continuation failure');
					},
				});
				if (abort) {
					await expect(turn).rejects.toThrow(/abort/i);
					expect(await narrationEntry(`narration_${id}`)).toBeFalsy();
				} else {
					const response = await turn;
					expect(response.narration).toContain('{{dice:');
					expect(response.warnings.join(' ')).toContain('test continuation failure');
					const entry = await narrationEntry(`narration_${id}`);
					expect(entry?.content).toBe(response.narration);
					expect(entry?.metadata).toMatchObject({ stateExtraction: { source: 'classifier' }, gmLed: { used: false } });
				}
				expect(attempts).toBe(2);
				expect(requests).toHaveLength(1);
				expect(chunks.join('')).toContain('{{roll:');
				expect(chunks.join('')).not.toMatch(/state_changes|\{\{dice:/);
			});
		}
	}, 30000);

	it('roll continuation and truncated drafts never call the dialogue model or persist rewrite plumbing', async () => {
		await resetModels(true);
		const rollStory = await createStory('dialogue_roll');
		const rollProse = `[Great Hall]\nMara says “${SPEECH.mara}” {{roll:1d1:0:Strength:Hold the gate}}`;
		const continuation = `Mara steadies the bar. Serra says “${SPEECH.serra}”`;
		const chunks: string[] = [];
		await withFakeProvider((body) => {
			const prompt = JSON.stringify(body.messages ?? []);
			if (prompt.includes('Roll Result:')) return plainResponse(body, `${continuation}\n\n<state_changes>none</state_changes>`);
			return plainResponse(body, `${rollProse}\n\n<state_changes>none</state_changes>`);
		}, async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_roll', 'roll_1', 'I hold the gate and roll.', { presentNpcIds: [rollStory.mara, rollStory.serra] }), {
				onNarrationChunk: chunk => { chunks.push(chunk); },
			});
			expect(dialogueCalls()).toBe(0);
			expect(requests.every(item => item.model === 'replay-gm')).toBe(true);
			expect(response.narration.split(SPEECH.mara)).toHaveLength(2);
			expect(response.narration.split(SPEECH.serra)).toHaveLength(2);
			expect(response.narration).not.toContain('DIALOGUE_REWRITE');
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(response.narration);
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
			expect(JSON.stringify(entry?.metadata)).not.toContain('dialoguePass');
			expect(chunks.join('')).not.toContain('DIALOGUE_REWRITE');
			expect(chunks.join('')).not.toContain('"lines"');
		});

		await resetModels(true);
		const truncatedStory = await createStory('dialogue_truncated');
		const truncatedProse = `[Great Hall]\nMara says “${SPEECH.mara}”`;
		const truncatedChunks: string[] = [];
		await withFakeProvider((body) => plainResponse(body, `${truncatedProse}\n\n<state_changes>none</state_changes>`, 'length'), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_truncated', 'truncated_1', 'I ask Mara about the gate.', { presentNpcIds: [truncatedStory.mara] }), {
				onNarrationChunk: chunk => { truncatedChunks.push(chunk); },
			});
			expect(dialogueCalls()).toBe(0);
			expect(requests).toHaveLength(1);
			expect(response.narration).toBe(truncatedProse);
			expect(response.warnings.some(warning => warning.includes('output limit'))).toBe(true);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(truncatedProse);
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
			expect(entry?.metadata?.gmTurnReceipt?.steps?.some((step: { id: string }) => step.id === 'dialogue')).toBe(false);
			expect(truncatedChunks.join('').trim()).toBe(truncatedProse);
		});
	}, 60_000);

	it('OOC and parallel POV dispatch keep their controls without dialogue calls or rewrite metadata', async () => {
		await resetModels(true);
		const oocStory = await createStory('dialogue_ooc');
		const oocText = 'The gate is closed until dawn; no one has crossed it.';
		await withFakeProvider((body) => plainResponse(body, oocText), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_ooc', 'ooc_1', 'How long has the gate been closed?', { actionType: 'ooc' }), {});
			expect(dialogueCalls()).toBe(0);
			expect(requests).toHaveLength(1);
			expect(requests[0].serialized).toContain('OOC');
			expect(response.narration).toBe(oocText);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.metadata).toMatchObject({ narrativeMode: 'ooc', nonCanon: true });
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
		});
		expect(oocStory.mara).toBeTruthy();

		await resetModels(true);
		const povStory = await createStory('dialogue_pov');
		const povText = '[Great Hall]\nMara watches the gate.';
		await withFakeProvider((body) => plainResponse(body, povText), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_pov', 'pov_1', '/pov Mara | What does she see at the gate?'), {});
			expect(dialogueCalls()).toBe(0);
			expect(requests).toHaveLength(1);
			expect(requests[0].serialized).toContain('PARALLEL WRITE COMMAND');
			expect(response.narration).toBe(povText);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.metadata?.narrativeMode).toBe('parallel_pov');
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
		});
		expect(povStory.mara).toBeTruthy();
	}, 60_000);

	it('keeps private knowledge boundaries for an absent subject vs eligible speakers and an empty eligible cast', async () => {
		await resetModels(true);
		const story = await createStory('dialogue_privacy');
		const prose = `[Great Hall]\nA letter from Orven says “Report.” Mara replies “${SPEECH.mara}” Serra says “${SPEECH.serra}”`;
		await withFakeProvider((body) => plainResponse(body, `${prose}\n\n<state_changes>none</state_changes>`), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_privacy', 'privacy_1', 'I open the letter from Orven and ask Mara and Serra.', { presentNpcIds: [story.mara, story.serra] }), {});
			expect(dialogueCalls()).toBe(0);
			expect(requests).toHaveLength(1);
			const wire = requests[0].serialized;
			expect(wire).toContain('VOICE_Mara');
			expect(wire).toContain('VOICE_Serra');
			expect(wire).not.toContain('VOICE_Orven');
			expect(wire).not.toContain('DIALOGUE_REWRITE');
			expect(response.narration).not.toContain('PRIVATE_ORVEN_SECRET');
			expect(response.narration).toBe(prose);
			expect(response.narration.split('Report.')).toHaveLength(2);
			expect(response.narration.split(SPEECH.mara)).toHaveLength(2);
			expect(response.narration.split(SPEECH.serra)).toHaveLength(2);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(prose);
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
		});

		await resetModels(true);
		const emptyStory = await createStory('dialogue_empty_cast');
		const letterOnly = '[Great Hall]\nA letter from Orven says “Return at once.”';
		await withFakeProvider((body) => plainResponse(body, `${letterOnly}\n\n<state_changes>none</state_changes>`), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_empty_cast', 'empty_1', 'I read the letter from Orven.', { presentNpcIds: [] }), {});
			expect(dialogueCalls()).toBe(0);
			expect(requests).toHaveLength(1);
			expect(requests[0].serialized).not.toContain('VOICE_Orven');
			expect(requests[0].serialized).not.toContain('OLD_REWRITE_ONLY_MARKER');
			expect(response.narration).not.toContain('PRIVATE_ORVEN_SECRET');
			expect(response.narration).toBe(letterOnly);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(letterOnly);
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
		});
		expect(emptyStory.mara).toBeTruthy();
	}, 60_000);

	it('recovers old override, receipt and saved prose without activating generation and leaves them readable after clearing', async () => {
		await resetModels(true);
		const story = await createStory('dialogue_recovery');
		const oldReceipt = {
			steps: [{ id: 'dialogue', label: 'Voicing NPC dialogue', status: 'failed', detail: 'fallback' }],
			context: { recentEntries: 1, memoryNodes: 0, wikiChunks: 0, timelineEvents: 0, totalTokens: 10, truncated: false },
			changes: { statePatches: 0, events: 0, memoryNodes: 0 },
			stateExtractionMode: 'none',
			warningCount: 1,
		};
		await getDb().insert(schema.storyEntries).values({
			id: `${story.shelfId}_legacy_receipt`, storyId: 'dialogue_recovery', type: 'narration', position: 2,
			content: '[Great Hall]\nMara says “The old gate holds.”',
			metadata: { dialoguePass: { status: 'fallback', model: 'replay-dialogue', lineCount: 1, draftHash: 'OLD_REWRITE_ONLY_MARKER', requests: [{ speakerId: story.mara, sourceIds: [], contextHash: 'OLD_REWRITE_ONLY_MARKER', requestTokens: 99 }] },
				gmTurnReceipt: oldReceipt },
		});
		const prose = `[Great Hall]\nMara says “${SPEECH.mara}”`;
		await withFakeProvider((body) => plainResponse(body, `${prose}\n\n<state_changes>none</state_changes>`), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_recovery', 'recovery_1', 'I ask Mara about the gate.', { presentNpcIds: [story.mara] }), {});
			expect(dialogueCalls()).toBe(0);
			expect(requests).toHaveLength(1);
			expect(requests[0].serialized).not.toContain('OLD_REWRITE_ONLY_MARKER');
			expect(requests[0].serialized).not.toContain('OLD_DIALOGUE_PROMPT');
			expect(response.narration).toBe(prose);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(prose);
			expect(entry?.metadata).not.toHaveProperty('dialoguePass');
		});
		const [savedOld] = await getDb().select().from(schema.storyEntries).where(eq(schema.storyEntries.id, `${story.shelfId}_legacy_receipt`));
		expect(savedOld?.content).toBe('[Great Hall]\nMara says “The old gate holds.”');
		expect((savedOld?.metadata as any)?.dialoguePass?.status).toBe('fallback');
		expect(gmTurnReceiptSchema.parse((savedOld?.metadata as any).gmTurnReceipt).steps.find(step => step.id === 'dialogue')?.status).toBe('failed');

		// Old override and its profile remain readable and become clearable; after clearing the next turn is still ordinary.
		const beforeClear = await resolveModelTask('dialogue');
		expect(beforeClear.profile).toBeNull();
		expect(beforeClear.provenance.status).toBe('retired');
		expect(beforeClear.setting?.metadata).toMatchObject({ dialogueMode: 'important' });
		await getDb().delete(schema.modelTaskOverrides).where(eq(schema.modelTaskOverrides.taskId, 'dialogue'));
		const afterClear = await resolveModelTask('dialogue');
		expect(afterClear.profile).toBeNull();
		expect(afterClear.systemPromptOverride).toBeNull();
		expect(afterClear.setting?.metadata).not.toHaveProperty('dialogueMode');
		const nextProse = '[Great Hall]\nMara waits.';
		await withFakeProvider((body) => plainResponse(body, `${nextProse}\n\n<state_changes>none</state_changes>`), async (requests, dialogueCalls) => {
			const response = await processTurn(turnRequest('dialogue_recovery', 'recovery_2', 'I wait.', { presentNpcIds: [story.mara] }), {});
			expect(dialogueCalls()).toBe(0);
			expect(requests).toHaveLength(1);
			expect(requests[0].serialized.split('The old gate holds.')).toHaveLength(2);
			expect(response.narration).toBe(nextProse);
		});
	}, 60_000);
});
