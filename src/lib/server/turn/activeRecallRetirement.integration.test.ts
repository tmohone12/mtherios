import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('$env/dynamic/private', () => ({ env: process.env }));

import { closeDb, getDb } from '$lib/server/db/client';
import * as schema from '$lib/server/db/schema';
import { processTurn, normalizeGmToolArgs } from '$lib/server/turn/orchestrator';
import { startAgentRun } from '$lib/server/engine/agentRuns';
import { executeEngineCommand } from '$lib/server/engine/command';
import { getAgentSettings, saveAgentSettings } from '$lib/server/engine/agentSettings';
import { describeModelSettings, resolveModelTask, saveModelSettings } from '$lib/server/engine/modelSettings';
import { upsertLlmServiceSettings } from '$lib/server/engine/llmSettings';
import { gmTurnReceiptSchema } from '$lib/contracts/memory';

const databaseUrl = process.env.MYTHENGINE_ACTIVE_RECALL_TEST_DATABASE_URL;
const integration = databaseUrl && /(?:test|lifecycle)/i.test(new URL(databaseUrl).pathname) ? describe : describe.skip;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const testEnvRoot = mkdtempSync(resolve(process.cwd(), '.codex-run', 'active-recall-retirement-'));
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
type EntryMetadata = { gmTurnReceipt?: unknown } & Record<string, unknown>;
type AgentTurnResult = { turn?: { assistantEntryId?: string; narration?: string; gmTurnReceipt?: any } };

const ALLOWED_MARKER = 'ALLOWED_EVIDENCE_SALT_RITE';
const PRIVATE_SIBLING = 'PRIVATE_SIBLING_SENTINEL';
const PLANNER_SENTENCE = 'bounded, read-only recall planner';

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
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`));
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

function plannerResponse(body: Record<string, any>) {
	return Response.json({
		id: 'planner_fake', model: body.model,
		choices: [{ message: { role: 'assistant', content: JSON.stringify({ status: 'insufficient_evidence', reason: 'No matching source.', calls: [] }) }, finish_reason: 'stop' }],
		usage: usage(),
	});
}

async function resetModels(withLegacyActiveRecall: boolean) {
	const db = getDb();
	await db.delete(schema.modelTaskOverrides);
	await db.delete(schema.modelRoles);
	await db.delete(schema.modelProfiles);
	await db.insert(schema.modelProfiles).values([
		{ id: 'gm', name: 'Fixture GM', providerType: 'openai', baseUrl: 'http://replay.invalid/v1', apiKeyRef: 'env:REPLAY_API_KEY',
			model: 'replay-gm', contextWindowTokens: 128000, generation: { temperature: 0, maxTokens: 2048 } },
		{ id: 'cls', name: 'Fixture Classifier', providerType: 'openai', baseUrl: 'http://replay.invalid/v1', apiKeyRef: 'env:REPLAY_API_KEY',
			model: 'replay-classifier', contextWindowTokens: 128000, generation: { temperature: 0, maxTokens: 1024 } },
		...(withLegacyActiveRecall ? [{ id: 'legacy-recall', name: 'Old adaptive research model', providerType: 'openai',
			baseUrl: 'http://replay.invalid/v1', apiKeyRef: 'env:REPLAY_API_KEY', model: 'replay-active-recall',
			contextWindowTokens: 128000, generation: { temperature: 0.1, maxTokens: 900 } }] : []),
	]);
	await db.insert(schema.modelRoles).values([
		{ role: 'gameMaster', profileId: 'gm' },
		{ role: 'classifier', profileId: 'cls' },
		{ role: 'summaries', profileId: 'cls' },
	]);
	if (withLegacyActiveRecall) {
		await db.insert(schema.modelTaskOverrides).values({
			taskId: 'activeRecall', profileId: 'legacy-recall', enabled: true,
			parameters: { temperature: 0.1, maxTokens: 900 }, systemPromptOverride: 'OLD_ACTIVE_RECALL_PROMPT',
			metadata: { source: 'frontend_settings' },
		});
	}
}

async function createStory(storyId: string, input: {
	gmLed?: boolean; gmResearch?: boolean; gmAdaptiveResearch?: boolean; gameAdaptiveResearch?: boolean; includeSaltRite?: boolean;
} = {}) {
	const db = getDb();
	const shelfId = `${storyId}_shelf`;
	const hall = `${storyId}_hall`;
	const elsewhere = `${storyId}_elsewhere`;
	const ids = { storyId, shelfId, hall, elsewhere, player: `${storyId}_player`, mara: `${storyId}_mara`, orven: `${storyId}_orven`,
		saltRite: `${storyId}_salt_rite`, opening: `${storyId}_opening` };
	await db.insert(schema.shelves).values({ id: shelfId, name: `Fixture ${storyId}`, slug: shelfId,
		settings: { agentTools: { schemaVersion: 1, revision: 1, overrides: {
			gmLed: input.gmLed === true, gmInvestigation: false, gmResearch: input.gmResearch !== false,
			gmQuestions: false, gmNames: false, gmPlayerRolls: false, automaticCovers: false,
			...(input.gmAdaptiveResearch !== undefined ? { gmAdaptiveResearch: input.gmAdaptiveResearch } : {}),
		} } } });
	await db.insert(schema.stories).values({ id: storyId, shelfId, title: `Synthetic ${storyId}`, currentTurn: 1, currentLocationId: hall,
		settings: input.gameAdaptiveResearch !== undefined ? { agentTools: { schemaVersion: 1, revision: 1, overrides: { gmAdaptiveResearch: input.gameAdaptiveResearch } } } : {} });
	await db.insert(schema.entities).values([
		{ id: hall, storyId, type: 'location', name: 'Great Hall', description: 'A quiet hall.' },
		{ id: elsewhere, storyId, type: 'location', name: 'North Tower', description: 'A distant tower.' },
		{ id: ids.player, storyId, type: 'character', name: 'Ilan', state: { relationship: 'self', present: true, currentLocationId: hall } },
		{ id: ids.mara, storyId, type: 'character', name: 'Mara', description: 'A gate warden.', state: { present: true, currentLocationId: hall, speechStyle: 'VOICE_Mara' } },
		{ id: ids.orven, storyId, type: 'character', name: 'Orven', description: 'An absent captain.', state: { present: false, currentLocationId: elsewhere, speechStyle: 'VOICE_Orven' } },
		...(input.includeSaltRite === false ? [] : [{ id: ids.saltRite, storyId, type: 'item', name: 'Salt Rite',
			description: `${ALLOWED_MARKER}: The Salt Rite uses brine to welcome a ship into the harbor.`, state: { present: true, currentLocationId: hall } }]),
	]);
	await db.insert(schema.npcBeliefs).values({ id: `${storyId}_orven_secret`, storyId, believerEntityId: ids.orven,
		belief: PRIVATE_SIBLING, confidence: 1, visibility: 'secret' });
	await db.insert(schema.storyEntries).values({ id: ids.opening, storyId, type: 'narration', position: 1,
		content: '[Great Hall]\nThe harbor master promised the new route would stay open.', metadata: {} });
	return ids;
}

function turnRequest(storyId: string, clientTurnId: string, playerText: string, input: { actionType?: string; presentNpcIds?: string[] } = {}) {
	return {
		storyId, clientTurnId, playerText, actionType: input.actionType ?? 'do', localVersion: 0,
		clientContext: { deferStateExtraction: true, contextBudget: 12000, chapterThreshold: 200, postChapterBuffer: 100,
			...(input.presentNpcIds ? { presentNpcIds: input.presentNpcIds } : {}) },
	};
}

function makeToolRunner(storyId: string, commands: Array<{ command: string; args: Record<string, unknown> }>) {
	let counter = 0;
	return async (call: { command: string; args: Record<string, unknown>; id: string; round: number }) => {
		commands.push({ command: call.command, args: call.args });
		const response = await executeEngineCommand({ storyId, command: call.command,
			clientCommandId: `active-recall-replay:${storyId}:${call.id}:${++counter}`, args: normalizeGmToolArgs(call as never) });
		if (response.status !== 'succeeded') throw new Error(response.error ?? `${call.command} failed`);
		return response.result;
	};
}

async function withFakeProvider<T>(handler: (body: Record<string, any>, record: RequestRecord, index: number) => Response,
	run: (requests: RequestRecord[], plannerCalls: () => number) => Promise<T>): Promise<T> {
	const requests: RequestRecord[] = [];
	let plannerCalls = 0;
	const previous = globalThis.fetch;
	globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url !== 'http://replay.invalid/v1/chat/completions') throw new Error(`Synthetic active-recall replay forbids external request: ${url}`);
		const serialized = String(init?.body ?? '');
		const body = JSON.parse(serialized) as Record<string, any>;
		const record = { model: String(body.model ?? ''), body, serialized };
		requests.push(record);
		if (record.model === 'replay-active-recall') {
			plannerCalls += 1;
			return plannerResponse(body);
		}
		return handler(body, record, requests.length - 1);
	};
	try {
		return await run(requests, () => plannerCalls);
	} finally {
		globalThis.fetch = previous;
	}
}

function plannerRequests(requests: RequestRecord[]) {
	return requests.filter(request => request.model === 'replay-active-recall'
		|| request.serialized.includes(PLANNER_SENTENCE) || request.serialized.includes('OLD_ACTIVE_RECALL_PROMPT'));
}

async function narrationEntry(id: string) {
	const [row] = await getDb().select().from(schema.storyEntries).where(eq(schema.storyEntries.id, id));
	return row ? { ...row, metadata: (row.metadata ?? {}) as EntryMetadata } : undefined;
}

function turnOf(run: { result?: unknown }): AgentTurnResult['turn'] {
	return (run.result as AgentTurnResult | null | undefined)?.turn;
}

function commandCounts(commands: Array<{ command: string }>) {
	return commands.reduce<Record<string, number>>((counts, call) => {
		counts[call.command] = (counts[call.command] ?? 0) + 1;
		return counts;
	}, {});
}

const directNarration = '[Great Hall]\nThe harbor master confirms the old route remains open.';

integration('retired adaptive GM research planner in the production turn pipeline', () => {
	it('old enabled legacy profile exercises the planner on the parent contract but makes zero planner requests now', async () => {
		await resetModels(true);
		const story = await createStory('recall_legacy', { includeSaltRite: false });
		const commands: Array<{ command: string; args: Record<string, unknown> }> = [];
		const narration = '[Great Hall]\nNo record of an unrecorded salt rite survives in the hall.';
		await withFakeProvider((body) => plainResponse(body, `${narration}\n\n<state_changes>none</state_changes>`), async (requests, plannerCalls) => {
			const response = await processTurn(turnRequest('recall_legacy', 'legacy_1', 'What can I discover about an unrecorded salt rite?', { presentNpcIds: [story.mara] }), {
				runGmTool: makeToolRunner('recall_legacy', commands),
			});
			expect(plannerCalls(), `Parent/legacy planner calls: ${JSON.stringify(plannerRequests(requests).map(item => ({ model: item.model, snippet: item.serialized.slice(0, 120) })))}`).toBe(0);
			expect(plannerRequests(requests)).toEqual([]);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			expect(response.narration).toBe(narration);
			expect(response.gmTurnReceipt!.activeRecall).toMatchObject({ status: 'disabled', model: null, searchedSourceIds: [], omissions: [] });
			expect(response.gmTurnReceipt!.activeRecall.reason).toMatch(/retired/i);
			expect(response.generationTimings?.some(timing => timing.serviceId === 'activeRecall')).toBe(false);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(narration);
			expect(gmTurnReceiptSchema.parse(entry?.metadata?.gmTurnReceipt).activeRecall.status).toBe('disabled');
		});
		// The next turn still starts, carries the accepted prose and makes no planner request.
		await withFakeProvider((body) => plainResponse(body, `${directNarration}\n\n<state_changes>none</state_changes>`), async (requests, plannerCalls) => {
			const response = await processTurn(turnRequest('recall_legacy', 'legacy_2', 'I wait by the gate.', { presentNpcIds: [story.mara] }), {
				runGmTool: makeToolRunner('recall_legacy', commands),
			});
			expect(plannerCalls()).toBe(0);
			expect(plannerRequests(requests)).toEqual([]);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			expect(requests[0].serialized).toContain('No record of an unrecorded salt rite survives in the hall.');
			expect(requests[0].serialized).not.toContain(PLANNER_SENTENCE);
			expect(response.narration).toBe(directNarration);
		});
	});

	it('old stored gmAdaptiveResearch true stays readable and inert, with zero planner requests', async () => {
		await resetModels(true);
		const story = await createStory('recall_adaptive_true', { gmAdaptiveResearch: true, gameAdaptiveResearch: true, includeSaltRite: false });
		const commands: Array<{ command: string; args: Record<string, unknown> }> = [];
		const narration = '[Great Hall]\nStill nothing is known of the unrecorded salt rite.';
		await withFakeProvider((body) => plainResponse(body, `${narration}\n\n<state_changes>none</state_changes>`), async (requests, plannerCalls) => {
			const response = await processTurn(turnRequest('recall_adaptive_true', 'adaptive_1', 'What can I discover about an unrecorded salt rite?', { presentNpcIds: [story.mara] }), {
				runGmTool: makeToolRunner('recall_adaptive_true', commands),
			});
			expect(plannerCalls(), `Parent adaptive planner calls: ${JSON.stringify(plannerRequests(requests).map(item => item.model))}`).toBe(0);
			expect(plannerRequests(requests)).toEqual([]);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			expect(response.gmTurnReceipt!.activeRecall).toMatchObject({ status: 'disabled', model: null, searchedSourceIds: [], omissions: [] });
			expect(response.narration).toBe(narration);
		});
	});

	it('old gmAdaptiveResearch true with no configured research model still starts an ordinary turn without a planner', async () => {
		await resetModels(false);
		const story = await createStory('recall_missing_profile', { gmAdaptiveResearch: true, includeSaltRite: false });
		const commands: Array<{ command: string; args: Record<string, unknown> }> = [];
		const narration = '[Great Hall]\nThe hall keeps its silence.';
		await withFakeProvider((body) => plainResponse(body, `${narration}\n\n<state_changes>none</state_changes>`), async (requests, plannerCalls) => {
			const response = await processTurn(turnRequest('recall_missing_profile', 'missing_1', 'What can I discover about an unrecorded salt rite?', { presentNpcIds: [story.mara] }), {
				runGmTool: makeToolRunner('recall_missing_profile', commands),
			});
			expect(plannerCalls()).toBe(0);
			expect(plannerRequests(requests)).toEqual([]);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			expect(response.gmTurnReceipt!.activeRecall).toMatchObject({ status: 'disabled', model: null });
			expect(response.narration).toBe(narration);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.content).toBe(narration);
		});
	});

	it('deterministic precise-source search and read keeps allowed evidence in Classic and Compact, withholds its private sibling and never calls a planner', async () => {
		let previousMode = process.env.MYTHENGINE_CONTEXT_MODE;
		for (const mode of ['classic', 'compact'] as const) {
			previousMode = process.env.MYTHENGINE_CONTEXT_MODE;
			process.env.MYTHENGINE_CONTEXT_MODE = mode;
			try {
				await resetModels(true);
				const storyId = `recall_direct_${mode}`;
				const story = await createStory(storyId, { gmAdaptiveResearch: true });
				const commands: Array<{ command: string; args: Record<string, unknown> }> = [];
				const narration = `[Great Hall]\nThe Salt Rite welcomes ships with brine in the ${mode} hall.`;
				await withFakeProvider((body) => plainResponse(body, `${narration}\n\n<state_changes>none</state_changes>`), async (requests, plannerCalls) => {
					const response = await processTurn(turnRequest(storyId, `direct_${mode}_1`, 'What do I know about the Salt Rite?', { presentNpcIds: [story.mara] }), {
						runGmTool: makeToolRunner(storyId, commands),
					});
					expect(plannerCalls()).toBe(0);
					expect(plannerRequests(requests)).toEqual([]);
					expect(requests.map(item => item.model)).toEqual(['replay-gm']);
					const wire = requests[0].serialized;
					expect(wire).toContain(ALLOWED_MARKER);
					expect(wire).not.toContain(PRIVATE_SIBLING);
					expect(wire).not.toContain('VOICE_Orven');
					expect(wire).not.toContain(PLANNER_SENTENCE);
					const counts = commandCounts(commands);
					expect(counts['world.search']).toBe(1);
					expect(counts['world.record.get']).toBe(1);
					expect(commands.findIndex(call => call.command === 'world.record.get'))
						.toBeGreaterThan(commands.findIndex(call => call.command === 'world.search'));
					const receipt = response.gmTurnReceipt!;
					expect(receipt.tools.filter((tool: { command: string }) => tool.command === 'world.record.get')).toHaveLength(1);
					expect(receipt.activeRecall).toMatchObject({ status: 'succeeded', model: null, searchedSourceIds: [story.saltRite], omissions: [] });
					expect(receipt.activeRecall.reason).toMatch(/specific source/i);
					expect(response.generationTimings?.some(timing => timing.serviceId === 'activeRecall')).toBe(false);
					expect(response.narration).toBe(narration);
					const entry = await narrationEntry(response.assistantEntryId!);
					expect(entry?.content).toBe(narration);
					expect(gmTurnReceiptSchema.parse(entry?.metadata?.gmTurnReceipt).activeRecall.searchedSourceIds).toContain(story.saltRite);
				});
				// Next turn starts, carries accepted prose, and makes no planner request.
				await withFakeProvider((body) => plainResponse(body, `${directNarration}\n\n<state_changes>none</state_changes>`), async (requests, plannerCalls) => {
					const response = await processTurn(turnRequest(storyId, `direct_${mode}_2`, 'I wait quietly.', { presentNpcIds: [story.mara] }), {
						runGmTool: makeToolRunner(storyId, commands),
					});
					expect(plannerCalls()).toBe(0);
					expect(plannerRequests(requests)).toEqual([]);
					expect(requests.map(item => item.model)).toEqual(['replay-gm']);
					expect(requests[0].serialized).toContain(`The Salt Rite welcomes ships with brine in the ${mode} hall.`);
					expect(response.narration).toBe(directNarration);
				});
			} finally {
				if (previousMode === undefined) delete process.env.MYTHENGINE_CONTEXT_MODE;
				else process.env.MYTHENGINE_CONTEXT_MODE = previousMode;
			}
		}
	}, 60_000);

	it('composer (Pi) path makes no planner request and does not duplicate deterministic research', async () => {
		await resetModels(true);
		const storyId = 'recall_composer_legacy';
		const story = await createStory(storyId, { gmLed: true, gmAdaptiveResearch: true });
		const narration = `[Great Hall]\nThe Salt Rite is distinct from the harbor levy.`;
		let legacySummary: { models: string[]; commands: Record<string, number> } | null = null;
		await withFakeProvider((body) => jsonResponse(`${narration}\n\n<update_world>{}</update_world>`), async (requests, plannerCalls) => {
			const run = await startAgentRun({ turn: turnRequest(storyId, 'composer_legacy_1', 'What do I know about the Salt Rite?', { presentNpcIds: [story.mara] }) }, storyId);
			expect(run.status, String(run.error)).toBe('completed');
			const turn = turnOf(run);
			const entry = await narrationEntry(turn?.assistantEntryId ?? 'narration_composer_legacy_1');
			const receipt = gmTurnReceiptSchema.parse((entry?.metadata as EntryMetadata | undefined)?.gmTurnReceipt);
			expect(plannerCalls()).toBe(0);
			expect(plannerRequests(requests)).toEqual([]);
			expect(requests.every(item => item.model === 'replay-gm')).toBe(true);
			expect(requests.length).toBe(1);
			const wire = requests.map(item => item.serialized).join('\n');
			expect(wire).toContain(ALLOWED_MARKER);
			expect(wire).not.toContain(PRIVATE_SIBLING);
			expect(wire).not.toContain(PLANNER_SENTENCE);
			const counts = commandCounts(receipt.tools as Array<{ command: string }>);
			expect(counts['world.search']).toBe(1);
			expect(counts['world.record.get']).toBe(1);
			expect(receipt.activeRecall).toMatchObject({ status: 'succeeded', model: null, searchedSourceIds: [story.saltRite] });
			expect(entry?.content).toBe(narration);
			legacySummary = { models: requests.map(item => item.model), commands: counts };
		});
		expect(legacySummary).not.toBeNull();

		// Control: same story settings without the legacy Active Recall configuration.
		await resetModels(false);
		const controlStoryId = 'recall_composer_control';
		const controlStory = await createStory(controlStoryId, { gmLed: true, gmResearch: true });
		await withFakeProvider((body) => jsonResponse(`${narration}\n\n<update_world>{}</update_world>`), async (requests, plannerCalls) => {
			const run = await startAgentRun({ turn: turnRequest(controlStoryId, 'composer_control_1', 'What do I know about the Salt Rite?', { presentNpcIds: [controlStory.mara] }) }, controlStoryId);
			expect(run.status, String(run.error)).toBe('completed');
			const turn = turnOf(run);
			const entry = await narrationEntry(turn?.assistantEntryId ?? 'narration_composer_control_1');
			const receipt = gmTurnReceiptSchema.parse((entry?.metadata as EntryMetadata | undefined)?.gmTurnReceipt);
			expect(plannerCalls()).toBe(0);
			expect(requests.map(item => item.model)).toEqual(legacySummary!.models);
			expect(commandCounts(receipt.tools as Array<{ command: string }>)).toEqual(legacySummary!.commands);
		});
	}, 60_000);

	it('POV, OOC and gmResearch-off controls make no planner requests and withhold private siblings', async () => {
		await resetModels(true);
		const povStory = await createStory('recall_pov', { gmAdaptiveResearch: true });
		let povCommands: Array<{ command: string; args: Record<string, unknown> }> = [];
		await withFakeProvider((body) => plainResponse(body, '[Great Hall]\nMara watches the gate.'), async (requests, plannerCalls) => {
			const response = await processTurn(turnRequest('recall_pov', 'pov_1', '/pov Mara | What can I discover about an unrecorded salt rite?'), {
				runGmTool: makeToolRunner('recall_pov', povCommands),
			});
			expect(plannerCalls()).toBe(0);
			expect(plannerRequests(requests)).toEqual([]);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			expect(requests[0].serialized).toContain('PARALLEL WRITE COMMAND');
			expect(requests[0].serialized).not.toContain(PRIVATE_SIBLING);
			expect(response.gmTurnReceipt!.activeRecall.status).toBe('not_requested');
			expect(response.gmTurnReceipt!.tools).toEqual([]);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect((entry?.metadata as EntryMetadata)?.narrativeMode).toBe('parallel_pov');
		});
		expect(povCommands).toEqual([]);

		await resetModels(true);
		const oocStory = await createStory('recall_ooc', { gmAdaptiveResearch: true });
		const oocCommands: Array<{ command: string; args: Record<string, unknown> }> = [];
		const oocText = 'The gate is closed until dawn; no one has crossed it.';
		await withFakeProvider((body) => plainResponse(body, oocText), async (requests, plannerCalls) => {
			const response = await processTurn(turnRequest('recall_ooc', 'ooc_1', 'What can I discover about the unrecorded salt rite?', { actionType: 'ooc' }), {
				runGmTool: makeToolRunner('recall_ooc', oocCommands),
			});
			expect(plannerCalls()).toBe(0);
			expect(plannerRequests(requests)).toEqual([]);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			expect(requests[0].serialized).toContain('OOC');
			expect(response.narration).toBe(oocText);
			expect(response.gmTurnReceipt!.activeRecall.status).toBe('not_requested');
			expect(response.gmTurnReceipt!.tools).toEqual([]);
			const entry = await narrationEntry(response.assistantEntryId!);
			expect(entry?.metadata).toMatchObject({ narrativeMode: 'ooc', nonCanon: true });
		});
		expect(oocCommands).toEqual([]);
		expect(oocStory.mara).toBeTruthy();

		await resetModels(true);
		const offStory = await createStory('recall_research_off', { gmResearch: false, gmAdaptiveResearch: true });
		const offCommands: Array<{ command: string; args: Record<string, unknown> }> = [];
		await withFakeProvider((body) => plainResponse(body, `${directNarration}\n\n<state_changes>none</state_changes>`), async (requests, plannerCalls) => {
			const response = await processTurn(turnRequest('recall_research_off', 'off_1', 'What happened at the start of the story?', { presentNpcIds: [offStory.mara] }), {
				runGmTool: makeToolRunner('recall_research_off', offCommands),
			});
			expect(plannerCalls()).toBe(0);
			expect(plannerRequests(requests)).toEqual([]);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			expect(response.gmTurnReceipt!.activeRecall.status).toBe('not_requested');
			expect(response.gmTurnReceipt!.tools).toEqual([]);
			expect(response.gmTurnReceipt!.tools.some((tool: { command: string }) => tool.command === 'campaign.entriesAround')).toBe(false);
			expect(response.narration).toBe(directNarration);
		});
		expect(offCommands).toEqual([]);
		expect(povStory.mara).toBeTruthy();
	}, 60_000);

	it('round-trips strict gmAdaptiveResearch shelf/story settings, rejects unknown keys and clears retired Active Recall overrides', async () => {
		await resetModels(true);
		const story = await createStory('recall_settings', { gmAdaptiveResearch: true, includeSaltRite: false });
		const before = await getAgentSettings({ projectId: story.shelfId, gameId: 'recall_settings' });
		expect(before.project.overrides.gmAdaptiveResearch).toBe(true);
		expect(before.profiles.map(profile => profile.service_id)).not.toContain('activeRecall');
		expect(before).toMatchObject({ effective: { gmAdaptiveResearch: true }, sources: { gmAdaptiveResearch: 'project' } });
		const projectRevision = before.project.revision;
		await expect(saveAgentSettings({ projectId: story.shelfId, expectedRevision: projectRevision, changes: { adaptiveResearch: true } as never })).rejects.toThrow();
		const afterUnknown = await getAgentSettings({ projectId: story.shelfId, gameId: 'recall_settings' });
		expect(afterUnknown.project.revision).toBe(projectRevision);
		expect(afterUnknown.project.overrides).not.toHaveProperty('adaptiveResearch');

		const unrelated = await saveAgentSettings({ projectId: story.shelfId, expectedRevision: projectRevision, changes: { gmResearch: false } });
		expect(unrelated.project.overrides).toMatchObject({ gmAdaptiveResearch: true, gmResearch: false });
		expect(unrelated).toMatchObject({ effective: { gmAdaptiveResearch: true, gmResearch: false }, sources: { gmAdaptiveResearch: 'project', gmResearch: 'project' } });
		const storedFalse = await saveAgentSettings({ projectId: story.shelfId, expectedRevision: unrelated.project.revision, changes: { gmAdaptiveResearch: false } });
		expect(storedFalse.project.overrides.gmAdaptiveResearch).toBe(false);
		expect(storedFalse.effective.gmAdaptiveResearch).toBe(false);
		const cleared = await saveAgentSettings({ projectId: story.shelfId, expectedRevision: storedFalse.project.revision, changes: { gmAdaptiveResearch: null } });
		expect(cleared.project.overrides).not.toHaveProperty('gmAdaptiveResearch');
		expect(cleared).toMatchObject({ effective: { gmAdaptiveResearch: false }, sources: { gmAdaptiveResearch: 'default' } });

		const gameSaved = await saveAgentSettings({ projectId: story.shelfId, gameId: 'recall_settings', expectedRevision: 0, changes: { gmAdaptiveResearch: true } });
		expect(gameSaved.game?.overrides.gmAdaptiveResearch).toBe(true);
		expect(gameSaved).toMatchObject({ effective: { gmAdaptiveResearch: true }, sources: { gmAdaptiveResearch: 'game' } });
		const gameCleared = await saveAgentSettings({ projectId: story.shelfId, gameId: 'recall_settings', expectedRevision: gameSaved.game!.revision, changes: { gmAdaptiveResearch: null } });
		expect(gameCleared.game?.overrides).not.toHaveProperty('gmAdaptiveResearch');

		// Old Active Recall model override and profile stay readable and clearable.
		const view = await describeModelSettings();
		expect(view.tasks.some(task => task.definition.id === 'activeRecall')).toBe(false);
		expect(view.retiredOverrides).toEqual(expect.arrayContaining([
			expect.objectContaining({ taskId: 'activeRecall', profileId: 'legacy-recall', enabled: true, label: 'Adaptive GM research (retired)' }),
		]));
		const resolved = await resolveModelTask('activeRecall');
		expect(resolved.profile).toBeNull();
		expect(resolved.generation).toEqual({});
		expect(resolved.provenance).toMatchObject({ taskId: 'activeRecall', role: 'gameMaster', status: 'retired', enabled: false });
		expect(resolved.systemPromptOverride).toBe('OLD_ACTIVE_RECALL_PROMPT');
		await expect(upsertLlmServiceSettings([{ serviceId: 'activeRecall', enabled: false }])).rejects.toThrow(/retired/);
		const clearedModels = await saveModelSettings({ expectedRevision: view.revision, clearTaskIds: ['activeRecall'], deleteProfileIds: ['legacy-recall'] });
		expect(clearedModels.retiredOverrides.some(row => row.taskId === 'activeRecall')).toBe(false);
		expect(clearedModels.profiles.some(row => row.id === 'legacy-recall')).toBe(false);
		const clearedResolve = await resolveModelTask('activeRecall');
		expect(clearedResolve.profile).toBeNull();
		expect(clearedResolve.generation).toEqual({});
		expect(clearedResolve.systemPromptOverride).toBeNull();
		expect(clearedResolve.setting?.metadata).not.toHaveProperty('source');
		expect(clearedResolve.provenance.status).toBe('retired');

		// Ordinary turn still starts after the retired override is cleared.
		const commands: Array<{ command: string; args: Record<string, unknown> }> = [];
		const narration = '[Great Hall]\nThe hall waits.';
		await withFakeProvider((body) => plainResponse(body, `${narration}\n\n<state_changes>none</state_changes>`), async (requests, plannerCalls) => {
			const response = await processTurn(turnRequest('recall_settings', 'settings_1', 'I wait by the gate.', { presentNpcIds: [story.mara] }), {
				runGmTool: makeToolRunner('recall_settings', commands),
			});
			expect(plannerCalls()).toBe(0);
			expect(plannerRequests(requests)).toEqual([]);
			expect(requests.map(item => item.model)).toEqual(['replay-gm']);
			expect(response.narration).toBe(narration);
		});
	}, 60_000);
});
