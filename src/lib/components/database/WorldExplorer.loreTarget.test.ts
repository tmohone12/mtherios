import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import ts from 'typescript';
import { proposalRecordView } from '../../services/canonProposalDisplay';

// Runs the component script the same way WorldExplorer.lifecycle.test.ts does: imports are stubbed,
// $state values become globals and $derived values become live getters.
function explorer() {
	const component = readFileSync(resolve('src/lib/components/database/WorldExplorer.svelte'), 'utf8');
	const script = component.match(/<script lang="ts">([\s\S]*?)<\/script>/)?.[1] ?? '';
	const ast = ts.createSourceFile('WorldExplorer.ts', script, ts.ScriptTarget.Latest, true);
	const edits: Array<{ start: number; end: number; text: string }> = [];
	const globals: Record<string, unknown> = { $state: (value: unknown) => value, $props: Object.assign(() => ({}), { id: () => 'test-id' }), $effect: () => {} };
	for (const statement of ast.statements) {
		if (ts.isImportDeclaration(statement)) {
			const bindings = statement.importClause?.namedBindings;
			if (bindings && ts.isNamedImports(bindings)) {
				for (const binding of bindings.elements) globals[binding.name.text] = () => {};
			}
			edits.push({ start: statement.getStart(ast), end: statement.end, text: '' });
		} else if (ts.isVariableStatement(statement)) {
			const declaration = statement.declarationList.declarations[0];
			const value = declaration.initializer;
			const call = value && ts.isCallExpression(value) ? value : null;
			const rune = call?.expression.getText(ast);
			const text = call && (rune === '$derived' || rune === '$derived.by')
				? `Object.defineProperty(globalThis, '${declaration.name.getText(ast)}', { get: ${rune === '$derived.by' ? call.arguments[0].getText(ast) : `() => (${call.arguments[0].getText(ast)})`} });`
				: statement.getText(ast).replace(/^(const|let)\b/, 'var');
			edits.push({ start: statement.getStart(ast), end: statement.end, text });
		}
	}
	let executable = script;
	for (const edit of edits.reverse()) executable = executable.slice(0, edit.start) + edit.text + executable.slice(edit.end);
	const context = createContext({ ...globals, proposalRecordView });
	runInContext(ts.transpileModule(executable, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, context);
	context.stories = [{ id: 'story_a', title: 'A' }, { id: 'story_b', title: 'B' }];
	context.selectedStoryId = 'story_a';
	context.activeSection = 'characters';
	return context;
}

const mira = { id: 'char_mira', type: 'character', name: 'Mira' };

function engine() {
	return vi.fn(async (_story: string, command: string) => {
		if (command === 'world.record.get') return { record: mira };
		if (command === 'world.search') return { results: [{ recordId: mira.id, title: 'Mira' }] };
		return { records: [mira] };
	});
}

describe('WorldExplorer Lore targets (app.openLore)', () => {
	it('reads the store only inside its own effect and clears it once applied', () => {
		const source = readFileSync(resolve('src/lib/components/database/WorldExplorer.svelte'), 'utf8');
		const script = source.match(/<script lang="ts">([\s\S]*?)<\/script>/)?.[1] ?? '';
		const effect = script.slice(script.lastIndexOf('$effect(() => {'));
		expect(script.split('app.loreTarget').length - 1).toBe(effect.split('app.loreTarget').length - 1);
		expect(effect).toContain('const target = app.loreTarget;');
		expect(effect).toContain('app.loreTarget = null;');
		expect(effect).toContain('applyLoreTarget(target)');
	});

	it('falls back safely when a stale Jobs deep link targets the removed section', async () => {
		const page = explorer();
		page.runEngineCommand = engine();
		expect(page.sections.map((item: { id: string }) => item.id)).not.toContain('jobs');
		await page.applyLoreTarget({ storyId: 'story_b', section: 'jobs' });
		expect(page.selectedStoryId).toBe('story_b');
		expect(page.showDiagnostics).toBe(false);
		expect(page.activeSection).toBe('characters');
		expect(page.runEngineCommand).toHaveBeenCalledWith('story_b', 'world.records', expect.objectContaining({ type: 'characters' }));
		expect(page.runEngineCommand.mock.calls.some((call: unknown[]) => String(call[1]).startsWith('jobs.'))).toBe(false);
	});

	it('opens a record target directly, without a back entry', async () => {
		const page = explorer();
		page.runEngineCommand = engine();
		await page.applyLoreTarget({ storyId: 'story_a', section: 'characters', recordId: mira.id });
		expect(page.runEngineCommand).toHaveBeenCalledExactlyOnceWith('story_a', 'world.record.get', { type: 'characters', sourceView: 'links', recordId: mira.id });
		expect(page.selectedRecord.id).toBe(mira.id);
		expect(page.focusedRecord).toBe(true);
		expect(page.recordHistory).toEqual([]);
	});

	it('falls back to the section and a name search when a World row id is not a record id', async () => {
		const page = explorer();
		const base = engine();
		page.runEngineCommand = vi.fn(async (storyId: string, command: string) => {
			if (command === 'world.record.get') throw new Error('Record not found: factions/entity_iron');
			return base(storyId, command);
		});
		await page.applyLoreTarget({ section: 'factions', recordId: 'entity_iron', query: 'Iron Bank' });
		expect(page.activeSection).toBe('factions');
		expect(page.query).toBe('Iron Bank');
		expect(page.status).toBe('');
		expect(page.runEngineCommand).toHaveBeenCalledWith('story_a', 'world.records', expect.objectContaining({ type: 'factions', q: 'Iron Bank' }));
		expect(page.runEngineCommand).toHaveBeenCalledWith('story_a', 'world.search', { q: 'Iron Bank', limit: 12, type: 'factions' });
	});

	it('keeps the error when a record target without a name cannot be opened', async () => {
		const page = explorer();
		page.runEngineCommand = vi.fn(async (_storyId: string, command: string) => {
			if (command === 'world.record.get') throw new Error('Record not found: characters/missing');
			return { records: [] };
		});
		await page.applyLoreTarget({ section: 'characters', recordId: 'missing' });
		// The VM context has its own Error, so the message arrives through String(error).
		expect(page.status).toContain('Record not found: characters/missing');
		expect(page.runEngineCommand).toHaveBeenCalledTimes(1);
	});

	it('filters the list and runs hybrid search for a query target', async () => {
		const page = explorer();
		page.runEngineCommand = engine();
		await page.applyLoreTarget({ query: '  Mira ' });
		expect(page.query).toBe('Mira');
		expect(page.runEngineCommand).toHaveBeenCalledWith('story_a', 'world.records', expect.objectContaining({ type: 'characters', q: 'Mira' }));
		expect(page.runEngineCommand).toHaveBeenCalledWith('story_a', 'world.search', { q: 'Mira', limit: 12, type: 'characters' });
		expect(page.searchResults).toHaveLength(1);
	});

	it('ignores the story id in story scope, where app.openLore already matched the open story', async () => {
		const page = explorer();
		page.fixedStoryId = 'story_a';
		page.runEngineCommand = engine();
		await page.applyLoreTarget({ storyId: 'local-story-id', section: 'locations' });
		expect(page.status).toBe('');
		expect(page.selectedStoryId).toBe('story_a');
		expect(page.activeSection).toBe('locations');
		expect(page.runEngineCommand).toHaveBeenCalledWith('story_a', 'world.records', expect.objectContaining({ type: 'locations' }));
	});

	it('refuses an unknown story and never replaces an unsaved edit', async () => {
		const unknown = explorer();
		unknown.runEngineCommand = engine();
		await unknown.applyLoreTarget({ storyId: 'story_gone', section: 'factions' });
		expect(unknown.status).toBe('That story is not in Lore.');
		expect(unknown.selectedStoryId).toBe('story_a');
		expect(unknown.runEngineCommand).not.toHaveBeenCalled();

		const dirty = explorer();
		dirty.runEngineCommand = engine();
		dirty.locationWorkspaceDirty = true;
		await dirty.applyLoreTarget({ section: 'factions' });
		expect(dirty.activeSection).toBe('characters');
		expect(dirty.status).toContain('Save or discard');
		expect(dirty.runEngineCommand).not.toHaveBeenCalled();
	});
});
