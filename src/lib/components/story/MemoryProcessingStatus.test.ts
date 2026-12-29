import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import ts from 'typescript';

function mount(storyId = 'story_a') {
	const component = readFileSync(resolve('src/lib/components/story/MemoryProcessingStatus.svelte'), 'utf8');
	const script = component.match(/<script lang="ts">([\s\S]*?)<\/script>/)?.[1] ?? '';
	const ast = ts.createSourceFile('MemoryProcessingStatus.ts', script, ts.ScriptTarget.Latest, true);
	const edits: Array<{ start: number; end: number; text: string }> = [];
	const effects: Array<() => void | (() => void)> = [];
	const interval = vi.fn();
	const props = Object.assign(() => ({ storyId }), { id: () => 'memory-processing' });
	const globals: Record<string, unknown> = {
		$state: (value: unknown) => value,
		$props: props,
		$effect: (fn: () => void | (() => void)) => { effects.push(fn); },
		setInterval: interval,
		clearInterval: vi.fn(),
	};
	for (const statement of ast.statements) {
		if (ts.isImportDeclaration(statement)) {
			const bindings = statement.importClause?.namedBindings;
			if (bindings && ts.isNamedImports(bindings)) {
				for (const binding of bindings.elements) globals[binding.name.text] = () => {};
			}
			edits.push({ start: statement.getStart(ast), end: statement.end, text: '' });
		} else if (ts.isVariableStatement(statement)) {
			edits.push({ start: statement.getStart(ast), end: statement.end, text: statement.getText(ast).replace(/^(const|let)\b/, 'var') });
		}
	}
	let executable = script;
	for (const edit of edits.reverse()) executable = executable.slice(0, edit.start) + edit.text + executable.slice(edit.end);
	const context = createContext(globals);
	runInContext(ts.transpileModule(executable, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, context);
	return { context, effects, interval };
}

describe('MemoryProcessingStatus polling retirement', () => {
	const source = readFileSync(resolve('src/lib/components/story/MemoryProcessingStatus.svelte'), 'utf8');

	it('keeps an explicit refresh control without Jobs links or timers', () => {
		expect(source).not.toContain('Lore → Advanced → Jobs');
		expect(source).not.toContain('Review failed items');
		expect(source).not.toContain('setInterval');
		expect(source).toContain('label="Refresh memory processing"');
		expect(source).toContain('onclick={() => void load()}');
		expect(source).not.toContain('jobs.recoverMemory');
		expect(source).not.toContain('memoryProcessing');
	});

	it('makes no status call on mount or story change and never starts an interval', async () => {
		const { context, effects, interval } = mount('story_a');
		context.sendEngineCommand = vi.fn();
		expect(effects).toHaveLength(1);

		const cleanup = effects[0]();
		expect(context.sendEngineCommand).not.toHaveBeenCalled();
		expect(interval).not.toHaveBeenCalled();
		if (typeof cleanup === 'function') cleanup();

		context.counts = { complete: 4, failed: 1, waiting: 0, running: 0 };
		context.stages = {};
		context.coverage = { status: 'attention' };
		context.storyId = 'story_b';
		effects[0]();
		expect(context.counts).toBeNull();
		expect(context.stages).toBeNull();
		expect(context.coverage).toBeNull();
		expect(context.sendEngineCommand).not.toHaveBeenCalled();
		expect(interval).not.toHaveBeenCalled();
	});

	it('loads status only when explicitly refreshed and derives counts from coverage', async () => {
		const { context, effects } = mount('story_a');
		effects[0]();
		context.sendEngineCommand = vi.fn(async () => ({
			status: 'succeeded',
			result: {
				stats: {
					// Old classifier job totals must not drive the current turn-update UI.
					memoryProcessing: { complete: 99, failed: 7, waiting: 5, running: 4 },
					memoryCoverage: {
						status: 'current',
						eligibleSources: 3,
						completeSources: 3,
						missingSources: 0,
						failedSources: 0,
						outdatedSources: 0,
						waitingSources: 0,
						runningSources: 0,
						recentUnresolvedSources: 0,
						lastContiguousPosition: 6,
						oldestUnresolvedPosition: null,
						oldestUnresolvedReason: null,
					},
				},
			},
		}));

		await context.load();
		expect(context.sendEngineCommand).toHaveBeenCalledExactlyOnceWith({ storyId: 'story_a', command: 'jobs.status', args: { limit: 1 } });
		expect(context.counts).toEqual({ complete: 3, failed: 0, waiting: 0, running: 0 });
		expect(context.coverage).toMatchObject({ status: 'current', missingSources: 0, outdatedSources: 0 });
		expect(context.loading).toBe(false);
	});

	it('keeps unresolved missing, failed and outdated evidence visible in counts', async () => {
		const { context, effects } = mount('story_a');
		effects[0]();
		context.sendEngineCommand = vi.fn(async () => ({
			status: 'succeeded',
			result: {
				stats: {
					memoryCoverage: {
						status: 'attention',
						eligibleSources: 5,
						completeSources: 1,
						missingSources: 2,
						failedSources: 1,
						outdatedSources: 1,
						waitingSources: 0,
						runningSources: 0,
						recentUnresolvedSources: 3,
						lastContiguousPosition: 2,
						oldestUnresolvedPosition: 4,
						oldestUnresolvedReason: 'missing',
					},
				},
			},
		}));

		await context.load();
		expect(context.counts).toEqual({ complete: 1, failed: 4, waiting: 0, running: 0 });
		expect(context.error).toBe('');
	});

	it('shows an unavailable error when coverage is missing instead of falling back to retired job counts', async () => {
		const { context, effects } = mount('story_a');
		effects[0]();
		context.sendEngineCommand = vi.fn(async () => ({
			status: 'succeeded',
			result: { stats: { memoryProcessing: { complete: 2, failed: 0, waiting: 1, running: 0 } } },
		}));

		await context.load();
		expect(context.counts).toBeNull();
		expect(context.coverage).toBeNull();
		expect(context.error).toContain('Could not refresh');
		expect(context.loading).toBe(false);
	});
});
