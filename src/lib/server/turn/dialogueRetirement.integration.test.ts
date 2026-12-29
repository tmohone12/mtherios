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

async function submitFixture(turn: ReturnType<typeof turnRequest>) {
	const run = await startAgentRun({turn, wait:true}, turn.storyId);
	expect(run.status, String(run.error)).toBe('completed');
	const response = turnOf(run);
	if (!response?.narration) throw new Error('Missing fixture narration');
	return { ...response, narration: response.narration };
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
		...(withLegacyDialogue ? [{ id: 'legacy-dialogue', name: 'Old dialogue model', providerType: 'openai', baseUrl: 'http://replay.invalid/v1',
			apiKeyRef: 'env:REPLAY_API_KEY', model: 'replay-dialogue', contextWindowTokens: 128000,
			generation: { temperature: 0.7, maxTokens: 2048 } }] : []),
	]);
	await db.insert(schema.modelRoles).values([
		{ role: 'gameMaster', profileId: 'gm' },
		{ role: 'summaries', profileId: 'gm' },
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
		clientContext: { contextBudget: 12000, chapterThreshold: 200, postChapterBuffer: 100,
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

integration('retired secondary NPC dialogue rewrite in the production turn pipeline', () => {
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
		await withFakeProvider(() => jsonResponse(`${prose}\n\n<update_world>{}</update_world>`), async (requests, dialogueCalls) => {
			const response = await submitFixture(turnRequest('dialogue_privacy', 'privacy_1', 'I open the letter from Orven and ask Mara and Serra.', { presentNpcIds: [story.mara, story.serra] }));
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
		await withFakeProvider(() => jsonResponse(`${letterOnly}\n\n<update_world>{}</update_world>`), async (requests, dialogueCalls) => {
			const response = await submitFixture(turnRequest('dialogue_empty_cast', 'empty_1', 'I read the letter from Orven.', { presentNpcIds: [] }));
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
		await withFakeProvider(() => jsonResponse(`${prose}\n\n<update_world>{}</update_world>`), async (requests, dialogueCalls) => {
			const response = await submitFixture(turnRequest('dialogue_recovery', 'recovery_1', 'I ask Mara about the gate.', { presentNpcIds: [story.mara] }));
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
		await withFakeProvider(() => jsonResponse(`${nextProse}\n\n<update_world>{}</update_world>`), async (requests, dialogueCalls) => {
			const response = await submitFixture(turnRequest('dialogue_recovery', 'recovery_2', 'I wait.', { presentNpcIds: [story.mara] }));
			expect(dialogueCalls()).toBe(0);
			expect(requests).toHaveLength(1);
			expect(requests[0].serialized.split('The old gate holds.')).toHaveLength(2);
			expect(response.narration).toBe(nextProse);
		});
	}, 60_000);
});
