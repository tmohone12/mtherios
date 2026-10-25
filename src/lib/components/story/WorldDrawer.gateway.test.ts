import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (path: string) => readFileSync(resolve(path), 'utf8');

describe('WorldDrawer terminal control-surface diagnostics', () => {
	it('campaign brief renders once, in the GM view', () => {
		const drawer = read('src/lib/components/story/WorldDrawer.svelte');
		const sheet = read('src/lib/components/story/WorldSheet.svelte');
		expect(drawer).toContain('<CampaignFacts />');
		for (const gmOnly of ['<CampaignFacts', '<SecretsPanel', '<PlotDirectorPanel', "label: 'Director'", '<MemoryProcessingStatus', '<ThreadManager', '<CommitmentManager', 'beginNpcEdit', 'story.createCharacter', 'clearPresence']) {
			expect(sheet).not.toContain(gmOnly);
		}
		// The Player view imports none of the GM panels or editors.
		for (const gmFile of ['CampaignFacts.svelte', 'SecretsPanel.svelte', 'PlotDirectorPanel.svelte', 'ThreadManager.svelte', 'CommitmentManager.svelte', 'MemoryProcessingStatus.svelte', 'NpcEditor.svelte', 'NewCharacterForm.svelte', 'ProtagonistProfile.svelte']) {
			expect(sheet).not.toContain(gmFile);
		}
		expect(sheet).toContain("secrecy !== 'secret'");
		expect(sheet).toContain('publicCharacterDescription(');
		// Creation and presence removal stay reachable from the GM view.
		expect(read('src/lib/components/story/world/NewCharacterForm.svelte')).toContain('story.createCharacter');
		expect(drawer).toContain('<NewCharacterForm');
		expect(drawer).toContain('story.clearPresence');
	});

	it('renders last-turn performance from backend stream state without direct turn APIs', () => {
		const source = read('src/lib/components/story/WorldDrawer.svelte');

		expect(source).toContain('story.lastTurnPerformance');
		expect(source).toContain('Last Turn');
		expect(source).toContain('Prepared');
		expect(source).not.toContain('/api/turn');
	});

	it('renders backend context receipts with continuity audit counts', () => {
		const source = read('src/lib/components/story/WorldDrawer.svelte');

		expect(source).toContain('story.lastContextReceipt');
		expect(source).toContain('Context Receipt');
		expect(source).toContain('Unresolved refs');
		expect(source).toContain('lastContextReceipt.unresolvedCharacterReferences');
		expect(source).toContain('Ledger evidence');
		expect(source).toContain('lastContextReceipt.continuityLedger');
		expect(source).toContain('Patch proposals');
		expect(source).toContain('Skipped');
		expect(source).toContain('Cache segments');
		expect(source).toContain('lastContextReceipt.cacheSegments');
		expect(source).not.toContain('/api/turn');
	});

	it('renders unresolved faction member names as review context, not canon members', () => {
		const source = read('src/lib/components/story/WorldDrawer.svelte');

		expect(source).toContain('fs.unresolvedKnownMembers');
		expect(source).toContain('Unresolved members');
		expect(source).toContain('factionSearchText');
		expect(source).toContain('state.unresolvedKnownMembers');
	});

	it('normalizes escaped imported line breaks in character summaries', () => {
		expect(read('src/lib/utils/displayText.ts')).toContain("replace(/\\\\r\\\\n|\\\\n|\\\\r/g, '\\n')");
		expect(read('src/lib/components/story/WorldDrawer.svelte')).toContain('{displayText(character.description)}');
		expect(read('src/lib/components/story/WorldSheet.svelte')).toContain('displayText(');
	});

	it('shows private faction inspection only in the GM view and separates intentions, events and forecasts', () => {
		const source = read('src/lib/components/story/WorldDrawer.svelte');
		const sheet = read('src/lib/components/story/WorldSheet.svelte');
		const panel = read('src/lib/components/story/PlotDirectorPanel.svelte');
		expect(source).toContain('<PlotDirectorPanel />');
		expect(sheet).not.toContain('<PlotDirectorPanel');
		expect(panel).not.toContain('<ThreadManager');
		expect(panel).toContain('GM / developer inspection');
		expect(panel).toContain('Contains private plans');
		expect(panel).toContain('Intentions &amp; recent decisions');
		expect(panel).toContain('Established events');
		expect(panel).toContain('Conditional forecasts');
		expect(panel).toContain('Have not happened');
		expect(panel).toContain('Review changed context');
		expect(source).not.toContain('Run terminal world tick');
	});
});
