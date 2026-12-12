/**
 * Short relationship badges for list rows, kept apart from prose dispositions.
 *
 * Extraction writes `state.currentDisposition` as a sentence or two (80-180 characters is common), and the story
 * store copies it into both `metadata.currentDisposition` and `character.relationship`. A badge must stay a word
 * or two so it never crowds out a character's name; anything longer is a note shown as clamped body text.
 */
import type { Character } from '$lib/types';

const MAX_BADGE_CHARS = 24;
const MAX_BADGE_WORDS = 3;

function metadataString(character: Character, key: string): string {
	const metadata = character.metadata && typeof character.metadata === 'object' ? character.metadata as Record<string, unknown> : {};
	const value = metadata[key];
	return typeof value === 'string' ? value.trim() : '';
}

/** A word or two such as "rival" or "wary ally"; not a sentence. */
export function isBadgeText(value: string): boolean {
	const text = value.trim();
	if (!text || text.length > MAX_BADGE_CHARS) return false;
	if (/[.;:!?,(]/.test(text)) return false;
	return text.split(/\s+/).length <= MAX_BADGE_WORDS;
}

const capitalise = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

/** The pill for a character row: You, Party, or a short relationship word. Null when there is nothing short to say. */
export function relationshipBadge(character: Character): string | null {
	if (character.relationship === 'self') return 'You';
	const metadata = character.metadata && typeof character.metadata === 'object' ? character.metadata as Record<string, unknown> : {};
	if (metadata.partyMember === true) return 'Party';
	for (const candidate of [metadataString(character, 'currentDisposition'), character.relationship?.trim() ?? '']) {
		if (isBadgeText(candidate)) return capitalise(candidate);
	}
	return null;
}

/** The character's disposition as prose, when it is more than the badge already says. */
export function dispositionNote(character: Character): string {
	const disposition = metadataString(character, 'currentDisposition') || (character.relationship !== 'self' ? character.relationship?.trim() ?? '' : '');
	if (!disposition) return '';
	return isBadgeText(disposition) ? '' : disposition;
}
