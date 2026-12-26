import type { Entry } from '$lib/types';

/** One manual starting-lore row from the wizard's Lore step. */
export interface ManualLoreDraft {
	name: string;
	content: string;
	keywords: string;
}

export function emptyManualLoreDraft(): ManualLoreDraft {
	return { name: '', content: '', keywords: '' };
}

export function splitLoreKeywords(value: string): string[] {
	return value.split(',').map(keyword => keyword.trim()).filter(Boolean);
}

/** Add one blank row; existing drafts keep their values and order. */
export function addManualLoreDraft(drafts: readonly ManualLoreDraft[]): ManualLoreDraft[] {
	return [...drafts, emptyManualLoreDraft()];
}

/** Remove one row by position; the remaining drafts keep their values and order. */
export function removeManualLoreDraft(drafts: readonly ManualLoreDraft[], index: number): ManualLoreDraft[] {
	return drafts.filter((_, position) => position !== index);
}

export interface ManualLoreWriteContext {
	storyId: string;
	now: number;
	nextId: () => string;
}

/**
 * Turn the manual Lore rows into canonical entries for the new story.
 * A row without a name is skipped, so an empty or blank Lore step writes nothing.
 */
export function buildManualLoreEntries(drafts: readonly ManualLoreDraft[], context: ManualLoreWriteContext): Entry[] {
	return drafts.filter(draft => draft.name.trim()).map(draft => ({
		id: context.nextId(),
		storyId: context.storyId,
		branchId: null,
		name: draft.name,
		type: 'concept',
		description: draft.content,
		hiddenInfo: null,
		aliases: [],
		state: {
			type: 'concept',
			revealed: false,
			comprehensionLevel: 'unknown',
			relatedEntries: [],
		},
		adventureState: null,
		creativeState: null,
		injection: {
			mode: 'keyword',
			keywords: splitLoreKeywords(draft.keywords),
			priority: 100,
		},
		firstMentioned: null,
		lastMentioned: null,
		mentionCount: 0,
		createdBy: 'user',
		createdAt: context.now,
		updatedAt: context.now,
		loreManagementBlacklisted: false,
	}));
}
