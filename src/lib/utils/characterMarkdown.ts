const sections = [
	['Personality', 'personality'],
	['Speech Style', 'speechStyle'],
] as const;
type PortrayalField = typeof sections[number][1];
type MarkdownError = { ok: false; error: string };
type ExportResult = { ok: true; markdown: string } | MarkdownError;
type DraftResult = { ok: true; patch: Partial<Record<PortrayalField, string>> } | MarkdownError;
type DecodeResult = { ok: true; fields: Map<PortrayalField, string> } | MarkdownError;
const blank = (line: string) => !line.trim();
const lines = (text: string) => text.replace(/\r\n?/g, '\n').split('\n');

function body(content: string[]): string {
	const start = content.findIndex(line => !blank(line));
	return start === -1 ? '' : content.slice(start, content.findLastIndex(line => !blank(line)) + 1).join('\n');
}

function authored(value: unknown): string {
	return typeof value === 'string' ? body(lines(value)) : '';
}

export const CHARACTER_MARKDOWN_TEMPLATE = sections.map(([heading]) => `## ${heading}\n`).join('\n');

/** Export only authored text whose field boundaries survive Markdown decoding. */
export function exportCharacterMarkdown(state: Record<string, unknown>): ExportResult {
	const blocks: string[] = [];
	for (const [heading, field] of sections) {
		const text = authored(state[field]);
		if (!text) continue;
		const block = `## ${heading}\n\n${text}`;
		const decoded = decodeCharacterMarkdown(block);
		if (!decoded.ok || decoded.fields.size !== 1 || decoded.fields.get(field) !== text) {
			return { ok: false, error: `${heading} contains text that cannot be safely represented in this Markdown format. Use Classic fields to edit it.` };
		}
		blocks.push(block);
	}
	return { ok: true, markdown: blocks.join('\n\n') };
}

function nextFence(line: string, open: string): string {
	const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
	if (!match) return open;
	const [, marker, tail] = match;
	if (!open) return marker[0] === '`' && tail.includes('`') ? '' : marker;
	return marker[0] === open[0] && marker.length >= open.length && blank(tail) ? '' : open;
}

/** Decode section contents without consulting the current character state. */
function decodeCharacterMarkdown(draft: string): DecodeResult {
	const content = new Map<PortrayalField, string[]>();
	let current: string[] | undefined;
	let fence = '';
	for (const [index, line] of lines(draft).entries()) {
		const error = (message: string): MarkdownError => ({ ok: false, error: `Line ${index + 1}: ${message}` });
		if (!fence && /^ {0,3}#{1,2}(?!#)/.test(line)) {
			const section = sections.find(([heading]) => line.trimEnd() === `## ${heading}`);
			if (!section) return error('Use exactly ## Personality or ## Speech Style. Use ### for nested headings.');
			const [heading, field] = section;
			if (content.has(field)) return error(`Duplicate ${heading} section.`);
			current = [];
			content.set(field, current);
			continue;
		}
		if (!current) {
			if (!blank(line)) return error('Start with ## Personality or ## Speech Style; no frontmatter.');
			continue;
		}
		if (!fence && current.length && !blank(current[current.length - 1]) && /^ {0,3}(?:=+|-+)\s*$/.test(line)) {
			return error('Underline-style headings are not supported. Use ### for nested headings.');
		}
		fence = nextFence(line, fence);
		current.push(line);
	}
	if (fence) return { ok: false, error: 'Close the fenced code block before applying.' };
	if (!content.size) return { ok: false, error: 'Add a Personality or Speech Style section.' };
	const fields = new Map<PortrayalField, string>();
	for (const [heading, field] of sections) {
		const section = content.get(field);
		if (!section) continue;
		const text = body(section);
		if (!text) return { ok: false, error: `${heading} is empty. Omit that section to leave it unchanged, or clear it in Classic fields.` };
		fields.set(field, text);
	}
	return { ok: true, fields };
}

/** Read a deliberately small section format. A rejected document never returns a partial patch. */
export function parseCharacterMarkdown(draft: string, state: Record<string, unknown>): DraftResult {
	const baseline = exportCharacterMarkdown(state);
	if (!baseline.ok) return baseline;
	const decoded = decodeCharacterMarkdown(draft);
	if (!decoded.ok) return decoded;
	const patch: Partial<Record<PortrayalField, string>> = {};
	for (const [field, text] of decoded.fields) {
		if (text !== authored(state[field])) patch[field] = text;
	}
	return { ok: true, patch };
}

const heading = /^ {0,3}#{1,6}[\t ]+(\S.*?)\s*$/;
const listItem = /^(?:[-+*]|\d+[.)])[\t ]+\S/;
const markdownLine = /^\s*>|^ {0,3}(?:`{3,}|~{3,})/;
const inlineMarkdown = /(\*\*|`)[^\n]+?\1/;
const asteriskEmphasis = /(?<![\\*])\*(?![\s*])[^\n*]+?(?<![\s\\])\*(?!\*)/;
// Underscores within words (such as harbor_watch_ledger) are not emphasis delimiters.
const underscoreEmphasis = /(?<![\\\p{L}\p{M}\p{N}_])(_{1,3})(?![\s_])[^\n]+?(?<![\s\\_])\1(?![\p{L}\p{M}\p{N}_])/u;

export function hasPortrayalMarkdown(text: string): boolean {
	return inlineMarkdown.test(text) || asteriskEmphasis.test(text) || underscoreEmphasis.test(text)
		|| lines(text).some(line => heading.test(line) || listItem.test(line.trimStart()) || markdownLine.test(line));
}

/** Compact only complete authored blocks. Keep headings with their body and never clip a qualifier. */
export function compactPortrayalMarkdown(text: string, cap: number): string {
	const blocks: string[] = [];
	let block: string[] = [];
	let hasBody = false;
	let hasListItem = false;
	let separated = false;
	let fence = '';
	for (const line of lines(text)) {
		if (blank(line)) { separated = !fence; continue; }
		const title = !fence ? heading.exec(line)?.[1] : undefined;
		const item = !fence && listItem.test(line);
		if (!fence && hasBody && !/^\s/.test(line) && (title || (item && hasListItem) || separated)) {
			blocks.push(block.join(' '));
			block = [];
			hasBody = false;
			hasListItem = false;
		}
		block.push((title ? `${title}:` : line).replace(/\s+/g, ' ').trim());
		hasBody ||= !title;
		hasListItem ||= item;
		separated = false;
		fence = nextFence(line, fence);
	}
	if (block.length) blocks.push(block.join(' '));
	const omission = '[more authored text omitted]';
	let result = '';
	for (const [index, block] of blocks.entries()) {
		const next = result ? `${result} | ${block}` : block;
		if (next.length + (index < blocks.length - 1 ? omission.length + 1 : 0) > cap) return result ? `${result} ${omission}` : omission;
		result = next;
	}
	return result;
}
