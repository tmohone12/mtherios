import { describe, expect, it } from 'vitest';
import { addManualLoreDraft, buildManualLoreEntries, removeManualLoreDraft, splitLoreKeywords } from './onboardingLore';

function idSequence() {
	let count = 0;
	return () => `entry_${++count}`;
}

describe('manual onboarding lore', () => {
	it('writes nothing when the optional Lore step is empty or only blank rows', () => {
		const nextId = idSequence();
		expect(buildManualLoreEntries([], { storyId: 'story_new', now: 1000, nextId })).toEqual([]);
		expect(buildManualLoreEntries([
			{ name: '', content: 'Draft text without a name.', keywords: 'ashen, court' },
			{ name: '   ', content: '', keywords: '' },
		], { storyId: 'story_new', now: 1000, nextId })).toEqual([]);

		// Control: a named row beside blank rows is still written once.
		const entries = buildManualLoreEntries([
			{ name: '', content: '', keywords: '' },
			{ name: 'The Ashen Court', content: 'A quiet tribunal.', keywords: 'ashen, court' },
		], { storyId: 'story_new', now: 1000, nextId });
		expect(entries).toHaveLength(1);
		expect(entries[0].id).toBe('entry_1');
	});

	it('keeps the remaining manual entries intact when adding and removing rows', () => {
		let drafts = addManualLoreDraft([]);
		expect(drafts).toEqual([{ name: '', content: '', keywords: '' }]);
		drafts = addManualLoreDraft(drafts);
		drafts = addManualLoreDraft(drafts);

		drafts[0] = { name: 'The Ashen Court', content: 'A quiet tribunal.', keywords: 'ashen, court' };
		drafts[1] = { name: 'Salt Lanterns', content: 'Blue lamps along the quay.', keywords: 'lantern, quay' };
		drafts[2] = { name: 'The Drowned Bell', content: 'It rings under the tide.', keywords: 'bell, tide' };

		drafts = removeManualLoreDraft(drafts, 1);
		expect(drafts).toEqual([
			{ name: 'The Ashen Court', content: 'A quiet tribunal.', keywords: 'ashen, court' },
			{ name: 'The Drowned Bell', content: 'It rings under the tide.', keywords: 'bell, tide' },
		]);

		// Removing an absent row changes nothing.
		expect(removeManualLoreDraft(drafts, 9)).toEqual(drafts);

		// Editing a draft and adding another leaves earlier entries preserved.
		drafts[1] = { ...drafts[1], keywords: 'bell, tide, reef' };
		drafts = addManualLoreDraft(drafts);
		expect(drafts.map(entry => entry.name)).toEqual(['The Ashen Court', 'The Drowned Bell', '']);
		expect(drafts[1].keywords).toBe('bell, tide, reef');
	});

	it('writes each named manual entry once into the new story with concept fields', () => {
		const entries = buildManualLoreEntries([
			{ name: 'The Ashen Court', content: 'A quiet tribunal.', keywords: ' ashen, court ,, tribunal ' },
			{ name: '   ', content: 'No name, no entry.', keywords: 'ignored' },
			{ name: 'Salt Lanterns', content: '', keywords: '' },
		], { storyId: 'story_created_id', now: 4242, nextId: idSequence() });

		expect(entries).toHaveLength(2);
		expect(entries.map(entry => entry.id)).toEqual(['entry_1', 'entry_2']);
		expect(entries.every(entry => entry.storyId === 'story_created_id')).toBe(true);
		expect(entries.every(entry => entry.createdBy === 'user' && entry.createdAt === 4242 && entry.updatedAt === 4242)).toBe(true);
		expect(entries[0]).toMatchObject({
			name: 'The Ashen Court',
			type: 'concept',
			description: 'A quiet tribunal.',
			hiddenInfo: null,
			aliases: [],
			branchId: null,
			state: { type: 'concept', revealed: false, comprehensionLevel: 'unknown', relatedEntries: [] },
			injection: { mode: 'keyword', keywords: ['ashen', 'court', 'tribunal'], priority: 100 },
			loreManagementBlacklisted: false,
			mentionCount: 0,
		});
		expect(entries[1]).toMatchObject({
			name: 'Salt Lanterns',
			type: 'concept',
			description: '',
			injection: { mode: 'keyword', keywords: [], priority: 100 },
		});
		expect(splitLoreKeywords(' , a, ,b ')).toEqual(['a', 'b']);
	});

	it('gives each write a fresh id so navigating back does not reuse a previous entry id', () => {
		const seen = new Set<string>();
		const nextId = () => {
			const id = `id_${seen.size + 1}`;
			seen.add(id);
			return id;
		};
		const drafts = [{ name: 'The Ashen Court', content: 'A quiet tribunal.', keywords: 'ashen' }];
		const first = buildManualLoreEntries(drafts, { storyId: 'story_one', now: 10, nextId });
		const second = buildManualLoreEntries(drafts, { storyId: 'story_two', now: 20, nextId });
		expect(first[0].id).not.toBe(second[0].id);
		expect(first[0].storyId).toBe('story_one');
		expect(second[0].storyId).toBe('story_two');
	});
});
