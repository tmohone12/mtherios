import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import ContentWorkspace, { parseContentSource } from './ContentWorkspace.svelte';
import AssistantPanel, { compactTokens, costLabel, formatUsd, shortCost, usageLine } from './AssistantPanel.svelte';
import { effectiveGmContextMode, gmContextLabel, GM_CONTEXT_EXPLANATION, normalizeGmContextMode } from './GmContextSelect.svelte';
import { historyTime, historyValue } from './RevisionHistory.svelte';

// Documents and Assistant (Quiet Ink stage 3E): pure helpers, the unchanged engine-command contract and the first paint.
const read = (name: string) => readFileSync(`src/lib/components/content/${name}.svelte`, 'utf8');
const styleOf = (source: string) => source.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';

const OWNED = ['ContentWorkspace', 'AssistantPanel', 'ChatgptConnection', 'CanonicalContentEditor', 'CanonicalLayout', 'CanonicalTypeEditor', 'FolderManager', 'GameMigration', 'PrivateImagePreview', 'RevisionHistory', 'GmContextSelect'];

describe('parseContentSource', () => {
	it('reads the three ?source= deep links', () => {
		expect(parseContentSource('content:item_1@4')).toEqual({ kind: 'content', id: 'item_1', revision: 4 });
		expect(parseContentSource('content-type:type_9@12')).toEqual({ kind: 'content-type', id: 'type_9', revision: 12 });
		expect(parseContentSource('canonical:factions:faction_2@3')).toEqual({ kind: 'canonical', recordKind: 'factions', id: 'faction_2', revision: 3 });
	});

	it('ignores missing, unknown or malformed sources', () => {
		expect(parseContentSource(null)).toBeNull();
		expect(parseContentSource('')).toBeNull();
		expect(parseContentSource('content:item_1')).toBeNull();
		expect(parseContentSource('canonical:spells:x@1')).toBeNull();
		expect(parseContentSource('story:abc@1')).toBeNull();
	});
});

describe('GM context helpers', () => {
	it('prefers the explicit choice, then the type default, then searchable', () => {
		expect(effectiveGmContextMode('pinned', 'partial')).toBe('pinned');
		expect(effectiveGmContextMode('', 'partial')).toBe('partial');
		expect(effectiveGmContextMode(null, undefined)).toBe('searchable');
		expect(normalizeGmContextMode('anything')).toBe('searchable');
		expect(gmContextLabel('partial')).toBe('Partial');
	});

	it('keeps one explanation of the three modes', () => {
		expect(GM_CONTEXT_EXPLANATION).toContain('Pinned sends full authored fields');
		expect(GM_CONTEXT_EXPLANATION).toContain('Searchable has no catalog preload');
		for (const name of ['ContentWorkspace', 'CanonicalContentEditor', 'CanonicalTypeEditor']) {
			expect(read(name)).not.toContain('Pinned sends full authored fields');
		}
	});
});

describe('revision history helpers', () => {
	it('formats snapshot values and times', () => {
		expect(historyValue('plain text')).toBe('plain text');
		expect(historyValue(undefined)).toBe('—');
		expect(historyValue({ a: 1 })).toBe('{\n  "a": 1\n}');
		expect(historyTime('not a date')).toBe('not a date');
		expect(historyTime(null)).toBe('');
	});
});

describe('Assistant usage line', () => {
	it('compacts token counts', () => {
		expect(compactTokens(950)).toBe('950');
		expect(compactTokens(1234)).toBe('1.2k');
		expect(compactTokens(12_000)).toBe('12k');
		expect(compactTokens(2_500_000)).toBe('2.5M');
		expect(compactTokens(null)).toBe('unknown');
	});

	it('shows provider-reported cost plainly and estimates with a tilde', () => {
		expect(formatUsd(1.234)).toBe('$1.23');
		expect(formatUsd(0.012)).toBe('$0.012');
		expect(formatUsd(0.0042)).toBe('$0.004');
		expect(shortCost({ attemptedCalls: 2, providerCostUsd: 0.0042 })).toBe('$0.004');
		expect(shortCost({ attemptedCalls: 2, estimatedCostUsd: 0.0042 })).toBe('~$0.004');
		expect(shortCost({ attemptedCalls: 0 })).toBe('no provider cost');
		expect(usageLine({ totalTokens: 1234, attemptedCalls: 1, estimatedCostUsd: 0.0042 })).toBe('1.2k tokens · ~$0.004');
	});

	it('keeps the provider-reported versus estimated wording for the details', () => {
		expect(costLabel({ attemptedCalls: 1, providerCostUsd: 0.01, estimatedCostUsd: 0.02 })).toBe('provider-reported 0.01 USD · conservative estimate 0.02 USD');
		expect(costLabel({ attemptedCalls: 1 })).toBe('cost unknown');
	});
});

describe('engine commands are unchanged', () => {
	const commands: Record<string, string[]> = {
		ContentWorkspace: ['content.canonical', 'content.canonical.edit', 'content.canonicalTypes.read', 'content.export', 'content.folders.list', 'content.history', 'content.history.previewRestore', 'content.history.restore', 'content.import', 'content.import.preview', 'content.list', 'content.organize', 'content.read', 'content.types.list', 'content.types.preview', 'content.types.save', 'content.update', 'content.write', 'shelf.list', 'story.list'],
		FolderManager: ['content.folders.', 'content.folders.create', 'content.folders.list', 'content.folders.preview'],
		GameMigration: ['content.games.move', 'content.games.previewMove'],
		CanonicalContentEditor: ['content.canonical', 'content.canonical.copy', 'content.canonical.create', 'content.canonical.edit', 'content.canonical.history', 'content.canonical.previewRestore', 'content.canonical.restore', 'content.canonicalTypes.read'],
		CanonicalTypeEditor: ['content.canonicalTypes.'],
		AssistantPanel: ['assistant.approval.review', 'assistant.batch.cancel', 'assistant.conversation.create', 'assistant.conversation.list', 'assistant.conversation.read', 'assistant.message.send', 'assistant.question.answer', 'assistant.run.cancel', 'assistant.run.resume', 'assistant.storyEdit.undo', 'source.file.read'],
	};

	it('sends every command through postEngineCommand instead of a local fetch wrapper', () => {
		for (const [name, names] of Object.entries(commands)) {
			const source = read(name);
			expect(source, name).toContain("import { postEngineCommand } from '$lib/services/backendMemory'");
			expect(source, name).not.toContain("fetch('/api/engine/command'");
			for (const command of names) expect(source, `${name}: ${command}`).toContain(`'${command}'`);
		}
	});

	it('keeps each caller on the same story id', () => {
		expect(read('ContentWorkspace')).toContain("postEngineCommand('__app__', name, args)");
		expect(read('FolderManager')).toContain("postEngineCommand('__app__', name, { projectId, ...(gameId ? { gameId } : {}), ...args })");
		expect(read('GameMigration')).toContain("postEngineCommand('__app__', apply ? 'content.games.move' : 'content.games.previewMove', { projectId, gameId, destinationProjectId: destination, sharedItemIds: selected, ...(apply ? { expectedSnapshot: review?.expectedSnapshot } : {}) })");
		expect(read('CanonicalTypeEditor')).toContain("postEngineCommand('__app__', 'content.canonicalTypes.' + command, { projectId, kind, ...args })");
		expect(read('CanonicalContentEditor')).toContain("postEngineCommand(gameId, command, { projectId, gameId, kind, ...(recordId ? { id: recordId } : {}), ...args })");
		expect(read('CanonicalContentEditor')).toContain("postEngineCommand('__app__', 'content.canonicalTypes.read', { projectId, kind })");
	});
});

describe('Quiet Ink rules for the Documents files', () => {
	it('uses no emoji icons', () => {
		for (const name of OWNED) expect(read(name), name).not.toMatch(/\p{Extended_Pictographic}/u);
	});

	it('has no element resets, raw colours or the undefined --border-color', () => {
		for (const name of OWNED) {
			const style = styleOf(read(name));
			expect(style, name).not.toMatch(/(^|[\s,}])(button|input|select|textarea)\s*[,{:]/);
			expect(style, name).not.toMatch(/#[0-9a-f]{3,8}\b/i);
			expect(style, name).not.toContain('--border-color');
			expect(style, name).not.toContain('var(--error)');
		}
	});

	it('keeps the Assistant shell contracts', () => {
		const panel = read('AssistantPanel');
		expect(panel).toContain(`'button[aria-label="Open Assistant"], button[aria-label="Open story actions"]'`);
		expect(panel).toContain("window.matchMedia('(max-width: 1399px)')");
		expect(panel).toContain('id={`assistant-response-${question.id}`}');
		expect(panel).toContain('id={`assistant-response-${approval.id}`}');
		expect(panel).toContain('data-sveltekit-reload');
		expect(panel).toContain('onOpenStoryEntry?.(source.id)');
		expect(panel).not.toContain('Sending via');
		expect(panel).not.toContain('Scope details');

		// The sign-in popup opens inside the click, before the first await.
		const connection = read('ChatgptConnection');
		const begin = connection.slice(connection.indexOf('async function begin()'));
		expect(begin.indexOf("window.open('about:blank','_blank')")).toBeGreaterThan(-1);
		expect(begin.indexOf("window.open('about:blank','_blank')")).toBeLessThan(begin.indexOf('await '));
		expect(connection).toContain('never fall back to another provider');
		expect(connection).not.toContain('Active:');
	});
});

describe('first paint', () => {
	it('renders Documents with one page header and an Assistant button labelled for focus return', () => {
		const { body } = render(ContentWorkspace, { props: {} });
		expect(body).toMatch(/<h1[^>]*>Documents/);
		expect(body).toContain('Rules, equipment and custom documents for a shelf or a single story.');
		expect(body).toContain('aria-label="Open Assistant"');
		expect(body).toContain('aria-label="Search documents"');
		expect(body).not.toContain('Project content');
		expect(body).not.toMatch(/\p{Extended_Pictographic}/u);
	});

	it('renders the Assistant header, scope pill and a plain Send button', () => {
		const { body } = render(AssistantPanel, { props: { projectId: 'shelf_1', gameId: 'story_1', onClose: () => {} } });
		expect(body).toContain('id="assistant-title"');
		expect(body).toContain('This story');
		expect(body).toContain('aria-label="Close Assistant"');
		expect(body).toContain('aria-controls="assistant-connection"');
		expect(body).toMatch(/>(?:<!---->)?Send(?:<!---->)?<\/span>/);
		expect(body).not.toContain('Send via');
		expect(body).not.toContain('Your creative companion');
	});

	it('names shared shelf documents without IDs', () => {
		const { body } = render(AssistantPanel, { props: { projectId: 'shelf_1', gameId: '', onClose: () => {} } });
		expect(body).toContain('Shelf documents');
		expect(body).not.toContain('shelf_1');
	});
});
