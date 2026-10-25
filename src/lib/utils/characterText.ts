/**
 * The part of a character description the player may read. Everything from the first [gm-only], [hidden]
 * or [secret] note onward is GM material and is dropped. Escaped "\n" breaks count as line breaks, so a note
 * on its own imported line is caught too. Pass the result through displayText() before rendering it.
 */
export function publicCharacterDescription(character: { description?: string | null } | null | undefined): string {
	const description = character?.description?.replace(/\\n/g, '\n') ?? '';
	return description.split(/\n?\s*\[(?:gm[- ]?only|hidden|secret)[^\]]*\][:\s]*/i)[0]?.trim() ?? '';
}
