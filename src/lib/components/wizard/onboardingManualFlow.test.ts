import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from 'svelte/server';
import OnboardingWizard from './OnboardingWizard.svelte';

const source = readFileSync(resolve('src/lib/components/wizard/OnboardingWizard.svelte'), 'utf8');

function functionBody(name: string): string {
	const start = source.indexOf(`function ${name}(`);
	expect(start, name).toBeGreaterThan(-1);
	const open = source.indexOf('{', start);
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		if (source[i] === '{') depth++;
		else if (source[i] === '}' && --depth === 0) return source.slice(open + 1, i);
	}
	throw new Error(`unterminated ${name}`);
}

describe('manual onboarding without browser AI helpers', () => {
	it('keeps manual story creation and removes the story setup assist control and fetch', () => {
		for (const removed of [
			"from '$lib/services/ai'", '/services/ai/index', 'storySetupAssist', 'assistStorySetup', 'storyAssistNotes', 'storyAssistError',
			'storyAssistRationale', 'Draft with AI', 'Writing assist', 'Story setup assist model', 'ai.helper.generate',
		]) {
			expect(source, removed).not.toContain(removed);
		}
		for (const kept of [
			'bind:value={storyTitle}', 'bind:value={worldDescription}', 'bind:value={protagonistName}',
			'saveStoryToDb', 'beginStory', 'Begin story', 'createBackendStoryShell', 'saveCanonicalCharacter',
			'selectedGenrePromptPack', 'Add lore entry', 'createStory',
		]) {
			expect(source, kept).toContain(kept);
		}
		expect(source).not.toMatch(/\bfetch\s*\(/);
	});

	it('removes the external lorebook file workflow and keeps manual lore plus Import instead', () => {
		for (const removed of [
			'LorebookImport', 'lorebookImporter', 'importedFileEntries', 'convertToEntries', 'parseLorebook',
			'Import a lorebook', 'storyId="buffer"', 'SillyTavern', 'Aventura', 'buffered lorebook',
		]) {
			expect(source, removed).not.toContain(removed);
		}
		for (const kept of [
			"import { onboardingCanContinue, shouldRequireProviderSetup } from './onboardingFlow'",
			"import { addManualLoreDraft, buildManualLoreEntries, removeManualLoreDraft, type ManualLoreDraft } from './onboardingLore'",
			'Optional. Add entries the story should remember.',
			'<!-- Lore: manual starting entries -->',
			'Import instead', '<ImportDialog open={importOpen}', 'onImported={handleImported}',
			'bind:value={entry.name}', 'bind:value={entry.content}', 'bind:value={entry.keywords}',
			'Add lore entry', 'Remove entry {i + 1}',
		]) {
			expect(source, kept).toContain(kept);
		}
	});

	it('adds and removes manual lore rows without clearing entries on back and next', () => {
		expect(functionBody('addLorebookEntry')).toContain('addManualLoreDraft(lorebookEntries)');
		expect(functionBody('removeLorebookEntry')).toContain('removeManualLoreDraft(lorebookEntries, index)');
		for (const name of ['next', 'prev']) {
			const body = functionBody(name);
			expect(body, name).not.toContain('lorebookEntries');
			expect(body, name).toMatch(/currentStep\s*(\+\+|--)/);
		}
		// The Lore step remains optional: leaving it empty never blocks Continue or Begin story.
		expect(source).toContain('onboardingCanContinue({ step: currentStep, onboardedBefore, serverReady, storyTitle })');
		expect(source).not.toMatch(/case 4:[^\n]*lorebookEntries/);
	});

	it('renders the wizard first paint with Import instead and no lorebook file import', () => {
		const { body } = render(OnboardingWizard, { props: { onComplete: () => {} } });
		expect(body).toContain('Import instead');
		expect(body).toContain('Connect a narrator');
		expect(body).toContain('Read the sample');
		expect(body).not.toContain('Import a lorebook');
	});

	it('writes manual lore entries once for the new story and keeps Begin story idempotent', () => {
		const save = functionBody('saveStoryToDb');
		expect(save).toContain('buildManualLoreEntries(lorebookEntries, { storyId, now, nextId: uuid })');
		expect(save.match(/saveCanonicalLorebookEntry\(/g)).toHaveLength(1);
		expect(save).toContain("await saveCanonicalLorebookEntry(lorebookEntry, 'create')");
		expect(save).not.toContain('fullEntry');
		const begin = functionBody('beginStory');
		expect(begin).toContain('if (createdStoryId || saving) return;');
		expect(begin.match(/saveStoryToDb\(/g)).toHaveLength(1);
	});
});
