import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { modelTaskDefinition } from '$lib/contracts/modelTasks';
import { TERMINAL_WORLD_DATABASE_SCHEMA } from '$lib/server/db/worldDatabaseSchema';
import * as turnOrchestrator from '$lib/server/turn/orchestrator';
import { executeEngineCommand } from './command';
import { resetEngineEventsForTest, subscribeEngineEvents } from './events';

const root = process.cwd();

function sourceFiles(dir: string): string[] {
	const found: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'node_modules' || entry.name === '.svelte-kit') continue;
			found.push(...sourceFiles(full));
		} else if (/\.(?:ts|js|mjs|svelte)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && !full.includes(`${path.sep}__tests__${path.sep}`)) {
			found.push(full);
		}
	}
	return found;
}

async function importScriptModule(filePath: string): Promise<unknown> {
	const source = await readFile(resolve(process.cwd(), filePath), 'utf8');
	const importableSource = source.replace(/^#![^\n]*(\r?\n)/, '').replaceAll("'./runtime-config.mjs'", JSON.stringify(pathToFileURL(resolve('scripts/runtime-config.mjs')).href));
	return import(`data:text/javascript;base64,${Buffer.from(importableSource).toString('base64')}`);
}

// @ts-ignore The CLI and MCP server are plain ESM script modules exercised through Vitest.
const mcp = (await importScriptModule('scripts/mtherios-mcp.mjs')) as {
	tools: Array<{ name: string; inputSchema: Record<string, unknown> }>;
	callTool: (
		name: string,
		args: Record<string, unknown>,
		options?: {
			requestJson?: (requestPath: string, options?: Record<string, unknown>) => Promise<unknown>;
		},
	) => Promise<unknown>;
};

// @ts-ignore The CLI is a plain ESM script module exercised through Vitest.
const cli = (await importScriptModule('scripts/app-engine.mjs')) as {
	buildEngineCommandPayload: (argv: string[]) => {
		help?: boolean;
		requestPath: string;
		json: boolean;
		body: Record<string, unknown>;
	};
	formatEngineHelp: () => string;
};

function captureEvents() {
	resetEngineEventsForTest();
	const events: Array<{ type: string; data: unknown }> = [];
	const unsubscribe = subscribeEngineEvents(null, (event) => events.push({ type: event.type, data: event.data }));
	return { events, unsubscribe };
}

const preparedSummary = {
	storyId: 'story_alpha',
	clientTurnId: 'cli_cmd_prepare',
	playerEntryId: 'entry_prepare',
	preparedAt: '2026-12-25T00:00:00.000Z',
	contextCounts: { recentEntries: 4, entities: 2, factions: 1, gmDueEvents: 0 },
	prompt: {
		systemChars: 100,
		systemDynamicChars: 200,
		playerPromptChars: 30,
		messageCount: 3,
		messageChars: 400,
		totalChars: 700,
		tokenEstimate: 180,
	},
	retrievedMemory: { nodeCount: 0, tokenEstimate: 0, nodeIds: [] },
	wikiContext: { presentNpcIds: [], sceneEntityIds: [], memoryTokenBudget: 600, threadIds: [] },
	timeline: { currentTurn: 2, currentWorldTime: 'Day 1', dueEventCount: 0, recentEventCount: 1, scheduledEventCount: 0, npcEventCount: 0 },
	cache: null,
	warnings: [],
	timings: [],
};

describe('retired standalone staged orchestrator', () => {
	it('removes only the staged engine entrypoint and its controls while surviving orchestration helpers stay', () => {
		expect(fs.existsSync(path.join(root, 'src', 'lib', 'server', 'engine', 'orchestrator.ts'))).toBe(false);
		expect(fs.existsSync(path.join(root, 'src', 'lib', 'server', 'engine', 'orchestrator.test.ts'))).toBe(false);

		const forbidden = /\b(?:orchestrator\.run|orchestrator\.completed|mtherios_orchestrator_run|mythengine_orchestrator_run|runEngineOrchestrator|buildEngineOrchestratorPlan|engineOrchestratorRunArgsSchema|engineOrchestratorAgentRoleSchema|engineOrchestratorContextSchema|engineOrchestratorModeSchema|player_guidance)\b/;
		const offenders = [...sourceFiles(path.join(root, 'src')), ...sourceFiles(path.join(root, 'scripts'))]
			.filter((file) => !file.endsWith(`${path.sep}stagedOrchestratorRetirement.test.ts`))
			.filter((file) => forbidden.test(fs.readFileSync(file, 'utf8')))
			.map((file) => path.relative(root, file));
		expect(offenders).toEqual([]);

		// The turn orchestrator, Pi runtime, agent planner, bounded GM reads and earlier retired controls stay.
		for (const file of [
			'src/lib/server/turn/orchestrator.ts',
			'src/lib/server/engine/agentRunPlanner.ts',
			'src/lib/server/engine/agentRuns.ts',
			'src/lib/server/engine/generatedNames.ts',
			'src/lib/server/engine/nameGenerationRetirement.test.ts',
			'src/lib/server/turn/dialoguePass.ts',
		]) {
			expect(fs.existsSync(path.join(root, file))).toBe(true);
		}
		const agentRuns = fs.readFileSync(path.join(root, 'src', 'lib', 'server', 'engine', 'agentRuns.ts'), 'utf8');
		expect(agentRuns).toContain('GM_RECALL_COMMANDS');
		expect(agentRuns).toContain('boundedRecallArgs');
		expect(fs.existsSync(path.join(root, 'src', 'lib', 'server', 'engine', 'gmTools.ts'))).toBe(true);
		expect(modelTaskDefinition('gmToolPlanner')).toMatchObject({ status: 'active', owner: 'server/engine/agentRuns' });
		expect(typeof turnOrchestrator.prepareTurnRequest).toBe('function');
		expect(typeof turnOrchestrator.shouldRunActiveRecallInvestigation).toBe('function');
		expect(turnOrchestrator.GM_RECALL_COMMANDS).toContain('world.search');
		expect(turnOrchestrator.GM_RECALL_COMMANDS).toContain('world.record.get');
		expect(turnOrchestrator.GM_RECALL_COMMANDS).toContain('memory.retrieve');
		expect(turnOrchestrator.GM_RECALL_COMMANDS).not.toContain('world.record.patch');
		expect(turnOrchestrator.boundedRecallArgs('world.search', { q: 'x'.repeat(2000), limit: 99, extra: 'drop' }))
			.toEqual({ q: 'x'.repeat(1200), limit: 12 });
		expect(turnOrchestrator.boundedRecallArgs('campaign.entriesAround', { position: 10, radius: 99 }))
			.toEqual({ position: 10, radius: 8 });
		expect(() => turnOrchestrator.boundedRecallArgs('campaign.entriesAround', {})).toThrow();
	});

	it('fails a stale orchestrator.run command closed with zero downstream tool, provider or world writes', async () => {
		const { events, unsubscribe } = captureEvents();
		const handlers = {
			runOrchestrator: vi.fn(async () => { throw new Error('must not run'); }),
			submitTurn: vi.fn(async () => { throw new Error('must not submit'); }),
			prepareTurn: vi.fn(async () => { throw new Error('must not prepare'); }),
			previewTurn: vi.fn(async () => { throw new Error('must not preview'); }),
			retrieveMemory: vi.fn(async () => { throw new Error('must not retrieve'); }),
			loadTimelineBrief: vi.fn(async () => { throw new Error('must not read timeline'); }),
			scheduleTimelineEvent: vi.fn(async () => { throw new Error('must not schedule'); }),
			advanceStoryTurn: vi.fn(async () => { throw new Error('must not advance'); }),
			runPlotBrainPlan: vi.fn(async () => { throw new Error('must not plan'); }),
			runPlotBrainRetire: vi.fn(async () => { throw new Error('must not retire plot'); }),
			runWorldSimJob: vi.fn(async () => { throw new Error('must not simulate'); }),
			runDueJobs: vi.fn(async () => { throw new Error('must not run jobs'); }),
			patchWorldRecord: vi.fn(async () => { throw new Error('must not patch world'); }),
			runWikiAction: vi.fn(async () => { throw new Error('must not run wiki'); }),
		};

		for (const args of [
			{ mode: 'turn', goal: 'Prepare the next response.', playerText: 'I ask who benefits.', execute: true },
			{ mode: 'world_tick', goal: 'Advance off-screen pressure.', execute: true },
			{ mode: 'lore_curation', goal: 'Cure the wiki.', execute: false },
		]) {
			const response = await executeEngineCommand({
				command: 'orchestrator.run',
				storyId: 'story_alpha',
				clientCommandId: 'cmd_orchestrator',
				args,
			}, handlers as never);
			expect(response.status).toBe('failed');
			expect(response.error).toBe('Unknown engine command: orchestrator.run');
			expect(response.result).toBeNull();
			expect(response.projectionChanges).toEqual({});
		}
		unsubscribe();

		expect(Object.values(handlers).every((handler) => handler.mock.calls.length === 0)).toBe(true);
		const types = events.map((event) => event.type);
		expect(types.filter((type) => type === 'command.failed')).toHaveLength(3);
		expect(types).not.toContain('command.succeeded');
		expect(types).not.toContain('orchestrator.completed');
		expect(types).not.toContain('state.changed');
		for (const event of events.filter((item) => item.type === 'command.failed')) {
			expect(event.data).toMatchObject({
				command: 'orchestrator.run',
				status: 'failed',
				error: 'Unknown engine command: orchestrator.run',
			});
		}
	});

	it('keeps direct turn preparation, bounded GM reads and earlier retirement controls working', async () => {
		const prepare = vi.fn(async () => preparedSummary as never);
		const prepared = await executeEngineCommand({
			command: 'turn.prepare',
			storyId: 'story_alpha',
			clientCommandId: 'cmd_prepare_control',
			args: {
				playerText: 'I check the harbor gate.',
				clientContext: { presentNpcIds: ['npc_mira'], memoryTokenBudget: 640 },
			},
		}, { prepareTurn: prepare });
		expect(prepared.status).toBe('succeeded');
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(prepared.projectionChanges).toEqual({
			turnPreparation: {
				clientTurnId: 'cli_cmd_prepare',
				prompt: { tokenEstimate: 180, totalChars: 700, messageCount: 3 },
				contextCounts: preparedSummary.contextCounts,
				cache: null,
			},
		});

		const helper = vi.fn();
		const staleHelper = await executeEngineCommand({
			command: 'ai.helper.generate',
			storyId: '__app__',
			args: { taskId: 'suggestions', system: 'Suggest actions.', prompt: 'Synthetic prompt.' },
		}, { runHelperGeneration: helper } as never);
		expect(staleHelper.status).toBe('failed');
		expect(staleHelper.error).toBe('Unknown engine command: ai.helper.generate');
		expect(helper).not.toHaveBeenCalled();

		for (const taskId of ['smallBrain', 'nameGeneration', 'activeRecall', 'dialogue', 'suggestions', 'storySetupAssist']) {
			expect(modelTaskDefinition(taskId)).toMatchObject({ status: 'retired', owner: 'retired', budget: { maxRequests: 0 } });
		}
	});

	it('drops the staged orchestrator MCP tool from both namespaces and the published manifest', () => {
		const names = mcp.tools.map((tool) => tool.name);
		expect(names).not.toContain('mtherios_orchestrator_run');
		expect(names).not.toContain('mythengine_orchestrator_run');
		expect(names).toContain('mtherios_engine_command');
		expect(names).toContain('mythengine_engine_command');
		expect(TERMINAL_WORLD_DATABASE_SCHEMA.mcp.tools).toEqual(names);
		expect(TERMINAL_WORLD_DATABASE_SCHEMA.mcp.tools).not.toContain('mtherios_orchestrator_run');
		expect(TERMINAL_WORLD_DATABASE_SCHEMA.mcp.tools).not.toContain('mythengine_orchestrator_run');
	});

	it('rejects stale orchestrator MCP calls in both namespaces while direct and generic calls stay unchanged', async () => {
		for (const name of ['mtherios_orchestrator_run', 'mythengine_orchestrator_run']) {
			const requests: unknown[] = [];
			const requestJson = async (requestPath: string, options?: Record<string, unknown>) => {
				requests.push({ requestPath, options });
				return { ok: true };
			};
			await expect(mcp.callTool(name, {
				storyId: 'story_alpha',
				mode: 'turn',
				goal: 'Prepare the next response.',
				execute: true,
			}, { requestJson })).rejects.toThrow('Unknown tool: mtherios_orchestrator_run');
			expect(requests).toEqual([]);
		}

		const controlRequests: Array<{ path: string; body: unknown }> = [];
		await mcp.callTool('mythengine_timeline_brief', {
			storyId: 'story_alpha',
			clientCommandId: 'cmd_control',
			dueLimit: 2,
			includeSecret: true,
		}, {
			requestJson: async (requestPath, options = {}) => {
				controlRequests.push({ path: requestPath, body: JSON.parse(String(options.body)) });
				return { ok: true };
			},
		});
		expect(controlRequests).toEqual([{
			path: '/api/engine/command',
			body: {
				storyId: 'story_alpha',
				command: 'timeline.brief',
				clientCommandId: 'cmd_control',
				args: { includeSecret: true, dueLimit: 2 },
			},
		}]);

		const forwarded: Array<{ path: string; body: unknown }> = [];
		const forwardedResponse = await mcp.callTool('mtherios_engine_command', {
			storyId: 'story_alpha',
			command: 'orchestrator.run',
			args: { goal: 'Stale request.' },
		}, {
			requestJson: async (requestPath, options = {}) => {
				forwarded.push({ path: requestPath, body: JSON.parse(String(options.body)) });
				return { command: 'orchestrator.run', status: 'failed', error: 'Unknown engine command: orchestrator.run' };
			},
		});
		expect(forwarded).toEqual([{
			path: '/api/engine/command',
			body: { storyId: 'story_alpha', command: 'orchestrator.run', args: { goal: 'Stale request.' } },
		}]);
		expect(forwardedResponse).toMatchObject({ status: 'failed', error: 'Unknown engine command: orchestrator.run' });
	});

	it('leaves stale CLI aliases as literal unknown commands and keeps ordinary CLI commands working', async () => {
		for (const alias of ['orchestrate', 'orchestrator', 'orchestrator:run']) {
			const payload = cli.buildEngineCommandPayload([
				alias,
				'--story',
				'story_alpha',
				'--mode',
				'turn',
				'--goal',
				'Prepare the next response.',
				'--execute',
				'I ask who benefits.',
			]);
			expect(payload.requestPath).toBe('/api/engine/command');
			expect(payload.body.command).toBe(alias);
			expect(payload.body.args).toEqual({});
			const spies = {
				runOrchestrator: vi.fn(async () => ({})),
				submitTurn: vi.fn(async () => ({})),
				prepareTurn: vi.fn(async () => ({})),
			};
			const response = await executeEngineCommand(payload.body as never, spies as never);
			expect(response.status).toBe('failed');
			expect(response.error).toBe(`Unknown engine command: ${alias}`);
			expect(Object.values(spies).every((spy) => spy.mock.calls.length === 0)).toBe(true);
		}

		const explicit = cli.buildEngineCommandPayload([
			'command',
			'--story',
			'story_alpha',
			'--command',
			'orchestrator.run',
			'--args',
			'{"goal":"Prepare the next response."}',
		]);
		expect(explicit.body.command).toBe('orchestrator.run');
		expect(explicit.body.args).toEqual({ goal: 'Prepare the next response.' });

		// An omitted command still means the documented campaign.status default, never a retired command.
		expect(cli.buildEngineCommandPayload(['--story', 'story_alpha']).body.command).toBe('campaign.status');

		// Ordinary control: prepare still builds and executes the direct turn preparation command.
		const preparePayload = cli.buildEngineCommandPayload([
			'prepare',
			'--story',
			'story_alpha',
			'--client-command-id',
			'cmd_prepare',
			'I check the harbor gate.',
		]);
		expect(preparePayload.body).toEqual({
			storyId: 'story_alpha',
			command: 'turn.prepare',
			clientCommandId: 'cmd_prepare',
			args: { playerText: 'I check the harbor gate.', clientTurnId: 'cmd_prepare' },
		});
		const prepare = vi.fn(async () => preparedSummary as never);
		const preparedResponse = await executeEngineCommand(preparePayload.body as never, { prepareTurn: prepare });
		expect(preparedResponse.status).toBe('succeeded');
		expect(prepare).toHaveBeenCalledTimes(1);

		const help = cli.formatEngineHelp();
		expect(help).not.toMatch(/orchestrat/i);
		expect(help).toContain('npm run app:engine -- prepare --story <storyId>');
		expect(help).toContain('npm run app:engine -- turn --story <storyId>');
	});
});
