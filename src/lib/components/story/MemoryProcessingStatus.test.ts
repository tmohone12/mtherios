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

	it('keeps memory recovery and an explicit refresh control without Jobs links or timers', () => {
		expect(source).not.toContain('Lore → Advanced → Jobs');
		expect(source).not.toContain('Review failed items');
		expect(source).not.toContain('setInterval');
		expect(source).toContain('label="Refresh memory processing"');
		expect(source).toContain('onclick={() => void load()}');
		expect(source).toContain('function recoverMissingSource');
		expect(source).toContain('Recover 3 recent turns');
		expect(source).toContain('Queueing recovery');
		expect(source).toContain('jobs.recoverMemory');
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

	it('loads status only when explicitly refreshed and recovery does not auto-refresh it', async () => {
		const { context, effects } = mount('story_a');
		effects[0]();
		context.sendEngineCommand = vi.fn(async () => ({
			status: 'succeeded',
			result: {
				stats: {
					memoryProcessing: { complete: 2, failed: 0, waiting: 1, running: 0 },
				},
			},
		}));

		await context.load();
		expect(context.sendEngineCommand).toHaveBeenCalledExactlyOnceWith({ storyId: 'story_a', command: 'jobs.status', args: { limit: 1 } });
		expect(context.counts).toEqual({ complete: 2, failed: 0, waiting: 1, running: 0 });
		expect(context.loading).toBe(false);

		context.sendEngineCommand.mockClear();
		context.sendEngineCommand.mockResolvedValue({ status: 'succeeded', result: { queued: ['source_1'] } });
		await context.recoverMissingSource('recent');
		expect(context.sendEngineCommand).toHaveBeenCalledExactlyOnceWith({ storyId: 'story_a', command: 'jobs.recoverMemory', args: { limit: 3, order: 'recent' } });
		expect(context.recoveryMessage).toContain('1 unresolved source');
	});
});
