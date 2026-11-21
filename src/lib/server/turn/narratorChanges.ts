/**
 * The narrator's own list of what a passage changed. It rides after the narration in a hidden
 * block, is cut from the story text before anything is streamed or saved, is kept on the narration
 * entry, and is handed to state extraction as a guide to what the prose means. It never writes
 * state by itself: the Classifier's validated patch stays the only writer.
 */

const OPEN_TAG = /<\s*state_changes\s*>/i;
const CLOSE_TAG = /<\s*\/\s*state_changes\s*>/i;
const STREAM_MARKER = '<state_changes';
const MAX_LINES = 12;
const MAX_LINE_CHARS = 300;

export type NarratorChangesStatus = 'declared' | 'none' | 'missing' | 'incomplete';
export type NarratorChanges = { status: NarratorChangesStatus; changes: string[] };

/** `MTHERIOS_NARRATOR_CHANGES=0` turns the block off without a code change. */
export function narratorChangesEnabled(): boolean {
	return process.env.MTHERIOS_NARRATOR_CHANGES !== '0';
}

export const NARRATOR_CHANGES_INSTRUCTION = [
	'After the complete narration, add one block for the record keeper. The player never sees it.',
	'<state_changes>',
	'- one short plain sentence for each lasting change this passage made',
	'</state_changes>',
	'List only what the passage itself shows happening: who went where, who joined or left the scene, anyone named for the first time (full name and who they are), things given, taken, used, lost or broken, injuries and recoveries, promises and agreements made, what a character learned, and a change in how a named person or group regards the player character.',
	'Use full names. At most ten lines. Plans, offers, rumours and memories are not changes. Write <state_changes>none</state_changes> when nothing lasting changed.',
].join('\n');

export const NARRATOR_CHANGES_CONTINUATION_INSTRUCTION = 'End with the <state_changes> block for the record keeper, covering the whole turn before and after the roll: one short plain sentence per lasting change, or <state_changes>none</state_changes>.';

function changeLines(body: string): string[] {
	return body.split(/\r?\n/)
		.map(line => line.replace(/^\s*(?:[-*•–]|\d+[.)])\s*/, '').replace(/\s+/g, ' ').trim())
		.filter(line => line && !/^`+\w*$/.test(line))
		.map(line => line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1).trimEnd()}…` : line)
		.slice(0, MAX_LINES);
}

/** Cuts the block out of a narrator reply. Text the narrator wrote after the block stays in the narration. */
export function splitNarratorChanges(raw: string): { narration: string } & NarratorChanges {
	const open = OPEN_TAG.exec(raw);
	if (!open) return { narration: raw.trim(), status: 'missing', changes: [] };
	// A code fence opened just before the block belongs to the block, not the story.
	const before = raw.slice(0, open.index).replace(/\s*`{3,}\w*\s*$/, '').trim();
	const rest = raw.slice(open.index + open[0].length);
	const close = CLOSE_TAG.exec(rest);
	const body = close ? rest.slice(0, close.index) : rest;
	const after = close ? rest.slice(close.index + close[0].length).replace(/^\s*`{3,}\s*/, '').trim() : '';
	const narration = [before, after].filter(Boolean).join('\n\n');
	const lines = changeLines(body);
	const none = lines.length === 0 || (lines.length === 1 && /^(?:none|nothing|no (?:lasting )?changes?)\.?$/i.test(lines[0]));
	if (none) return { narration, status: close ? 'none' : 'incomplete', changes: [] };
	return { narration, status: close ? 'declared' : 'incomplete', changes: lines };
}

/** Passes narration through and stops at the block, holding back only a marker-sized tail. */
export function createNarratorChangesStream(onText: (chunk: string) => void | Promise<void>) {
	let pending = '';
	let hidden = false;
	return {
		async push(chunk: string) {
			if (hidden) return;
			pending += chunk;
			const marker = pending.toLowerCase().indexOf(STREAM_MARKER);
			if (marker >= 0) {
				const visible = pending.slice(0, marker).replace(/\s*`{3,}\w*\s*$/, '');
				if (visible) await onText(visible);
				pending = '';
				hidden = true;
				return;
			}
			// Keep enough back to recognise a marker (and a code fence before it) split across chunks.
			const safeLength = Math.max(0, pending.length - STREAM_MARKER.length - 12);
			if (safeLength) {
				await onText(pending.slice(0, safeLength));
				pending = pending.slice(safeLength);
			}
		},
		async finish() {
			if (!hidden && pending) await onText(pending);
			pending = '';
		},
	};
}

/** Reads the saved block back from a narration entry's metadata. */
export function narratorChangesFromMetadata(metadata: unknown): string[] {
	const saved = metadata && typeof metadata === 'object' ? (metadata as { narratorChanges?: unknown }).narratorChanges : null;
	const changes = saved && typeof saved === 'object' ? (saved as { changes?: unknown }).changes : null;
	return Array.isArray(changes) ? changes.filter((line): line is string => typeof line === 'string' && Boolean(line.trim())).slice(0, MAX_LINES) : [];
}

/** The section state extraction reads; empty when the narrator listed nothing. */
export function renderNarratorChangesForExtraction(changes: readonly string[] | null | undefined): string {
	if (!changes?.length) return '';
	return [
		'Narrator\'s notes: after writing the narration below, its author listed what it changed. The player never saw this list.',
		...changes.map(line => `- ${line}`),
		'Use the notes to tell who and what the narration means: which person moved, who is new, what changed hands. They are claims to check, not evidence. Record a change only when the narration itself shows it, take every quote from the narration, never from the notes, and also record changes the notes leave out.',
	].join('\n');
}
