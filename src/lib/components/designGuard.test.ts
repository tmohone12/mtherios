import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Quiet Ink design guard. Reads every component and route .svelte file and fails on markup or styles that break
 * the token contract in src/app.css: sub-12px text, raw palette or white/black utilities, colour literals, uppercase
 * eyebrows, emoji icons, role="group", alert(), undefined custom properties and the retired surface labels.
 * Fix the file rather than widening a rule; the allowlists below are for values that cannot be tokens.
 */

const SRC = fileURLToPath(new URL('../../', import.meta.url));
const ROOTS = ['lib/components', 'routes'];

/** Persisted map defaults: new pins and regions store a hex colour, and <input type="color"> only accepts hex. */
const COLOUR_LITERAL_ALLOWLIST: Record<string, string[]> = {
	'lib/components/database/LocationMapEditor.svelte': ['#d97706', '#fbbf24', '#92400e'],
};

const RETIRED_LABELS = ['Lore studio', 'World explorer', 'Runtime status', 'Server sync', 'Story controls', 'Player & world', 'World state', 'Your workspace'];

const PALETTE = 'amber|orange|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|red';
/** Colour names app.css no longer defines, so their utilities would silently generate nothing. */
const RETIRED_COLOURS = 'gold-\\d{2,3}|crimson-\\d{2,3}|surface-\\d{2,3}|background|foreground|primary(?:-foreground)?|secondary(?:-foreground)?|card(?:-foreground)?|popover(?:-foreground)?|muted(?:-foreground)?|accent-foreground|destructive(?:-foreground)?|border|input|ring|sage';
const COLOUR_UTILITY = 'text|bg|border(?:-[xytrblse])?|ring(?:-offset)?|inset-ring|from|via|to|fill|stroke|outline|decoration|shadow|inset-shadow|accent|caret|divide|placeholder';

type Hit = { rule: string; line: number; match: string };
type SourceFile = { path: string; source: string };

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) walk(path, out);
		else if (entry.name.endsWith('.svelte')) out.push(path);
	}
	return out;
}

const files: SourceFile[] = ROOTS.flatMap((root) => walk(join(SRC, root))).map((path) => ({
	path: relative(SRC, path).split(sep).join('/'),
	source: readFileSync(path, 'utf8'),
}));

const appCss = readFileSync(join(SRC, 'app.css'), 'utf8');

const lineOf = (source: string, index: number) => source.slice(0, index).split('\n').length;

/** Blanks a region but keeps its newlines, so line numbers still point at the original source. */
const blank = (text: string) => text.replace(/[^\n]/g, ' ');

/** Custom properties app.css defines at runtime. The @theme block only feeds Tailwind utilities, so it does not count. */
function runtimeCssVariables(css: string): Set<string> {
	const theme = css.indexOf('@theme');
	let outside = css;
	if (theme !== -1) {
		const open = css.indexOf('{', theme);
		let depth = 0;
		let close = open;
		for (; close < css.length; close++) {
			if (css[close] === '{') depth++;
			else if (css[close] === '}' && --depth === 0) break;
		}
		outside = css.slice(0, theme) + css.slice(close + 1);
	}
	return new Set([...outside.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
}

/** Variables a page script sets on <html> (for example +layout's visual-viewport values) are global. */
const documentVariables = new Set(
	files.flatMap(({ source }) => [...source.matchAll(/documentElement\.style\.setProperty\(\s*['"`](--[\w-]+)/g)].map((m) => m[1])),
);
const globalVariables = new Set([...runtimeCssVariables(appCss), ...documentVariables]);

function localVariables(source: string): Set<string> {
	const names = [
		...source.matchAll(/(--[\w-]+)\s*:/g),
		...source.matchAll(/style:(--[\w-]+)/g),
		...source.matchAll(/setProperty\(\s*['"`](--[\w-]+)/g),
	].map((m) => m[1]);
	return new Set(names);
}

function belowFloor(value: string, unit: string): boolean {
	const size = Number(value);
	if (unit === 'px') return size < 12;
	return size < 0.75; // rem and em
}

function markupOnly(source: string): string {
	return source
		.replace(/<script\b[\s\S]*?<\/script>/g, blank)
		.replace(/<style\b[\s\S]*?<\/style>/g, blank)
		.replace(/<!--[\s\S]*?-->/g, blank);
}

function scriptsOnly(source: string): string {
	return [...source.matchAll(/<script\b[\s\S]*?<\/script>/g)].map((m) => m[0]).join('\n');
}

function stylesOnly(source: string): string {
	return [...source.matchAll(/<style\b[\s\S]*?<\/style>/g)].map((m) => m[0]).join('\n');
}

function classAttributes(source: string): { value: string; index: number }[] {
	const out: { value: string; index: number }[] = [];
	for (const m of source.matchAll(/\bclass=(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/g)) out.push({ value: m[1] ?? m[2] ?? m[3] ?? '', index: m.index });
	for (const m of source.matchAll(/\bclass:([\w-]+)/g)) out.push({ value: m[1], index: m.index });
	return out;
}

function scan(path: string, source: string): Hit[] {
	const hits: Hit[] = [];
	const add = (rule: string, index: number, match: string) => hits.push({ rule, line: lineOf(source, index), match });

	// 1. Nothing below the 12px floor.
	for (const m of source.matchAll(/\btext-\[(\d*\.?\d+)(px|rem|em)\]/g)) if (belowFloor(m[1], m[2])) add('small-text', m.index, m[0]);
	for (const m of source.matchAll(/font-size\s*[:=]\s*["'{]?\s*(\d*\.?\d+)(px|rem|em)\b/g)) if (belowFloor(m[1], m[2])) add('small-text', m.index, m[0]);
	for (const m of source.matchAll(/\bfont\s*:\s*([^;}"\n]+)/g)) {
		const size = /(?:^|\s)(\d*\.?\d+)(px|rem|em)\b/.exec(m[1].split('/')[0]);
		if (size && belowFloor(size[1], size[2])) add('small-text', m.index, m[0].trim());
	}

	// 2. No raw Tailwind palette, white or black colour utilities.
	for (const m of source.matchAll(new RegExp(`(?<![\\w-])(?:${COLOUR_UTILITY})-(?:${PALETTE})-(?:50|[1-9]00|950)(?![\\w-])`, 'g'))) add('palette-utility', m.index, m[0]);
	for (const m of source.matchAll(new RegExp(`(?<![\\w-])(?:${COLOUR_UTILITY})-(?:white|black)(?![\\w-])`, 'g'))) add('white-black-utility', m.index, m[0]);
	for (const m of source.matchAll(new RegExp(`(?<![\\w-])(?:${COLOUR_UTILITY})-(?:${RETIRED_COLOURS})(?![\\w-])`, 'g'))) add('retired-colour-utility', m.index, m[0]);

	// 3. No colour literals; colours come from tokens.
	const allowed = COLOUR_LITERAL_ALLOWLIST[path] ?? [];
	for (const m of source.matchAll(/(?<![&\w])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g)) {
		if (allowed.includes(m[0].toLowerCase())) continue;
		if (/href=["'{`]*$/.test(source.slice(Math.max(0, m.index - 8), m.index))) continue;
		add('colour-literal', m.index, m[0]);
	}
	for (const m of source.matchAll(/\b(?:rgba?|hsla?|hwb|oklch|oklab)\(/g)) add('colour-literal', m.index, m[0]);

	// 4. Sentence case: no uppercase eyebrows.
	for (const attr of classAttributes(source)) {
		if (/(?<![\w-])uppercase(?![\w-])/.test(attr.value)) add(/(?<![\w-])tracking-/.test(attr.value) ? 'uppercase-tracking' : 'uppercase', attr.index, attr.value.trim());
	}
	for (const m of stylesOnly(source).matchAll(/([^{}]*)\{[^}]*text-transform\s*:\s*uppercase/g)) {
		if (!m[1].includes('::first-letter')) add('uppercase', source.indexOf(m[0]), m[0].trim().slice(0, 80));
	}

	// 5. No emoji icons.
	for (const m of source.matchAll(/\p{Extended_Pictographic}/gu)) add('emoji', m.index, m[0]);

	// 6. Never role="group" (the Segmented control uses aria-pressed buttons), never alert().
	for (const m of source.matchAll(/\brole\s*=\s*\{?\s*["'`]group["'`]/g)) add('role-group', m.index, m[0]);
	for (const m of source.matchAll(/(?<![\w$])alert\s*\(/g)) add('alert', m.index, m[0]);

	// 7. Every var(--x) is defined in app.css, set on <html> at runtime, or defined in this file.
	const local = localVariables(source);
	for (const m of source.matchAll(/var\(\s*(--[\w-]+)/g)) if (!globalVariables.has(m[1]) && !local.has(m[1])) add('undefined-variable', m.index, m[1]);

	// 8. Retired surface names, as visible markup text or as a whole label string in script.
	const markup = markupOnly(source);
	const scripts = scriptsOnly(source);
	for (const label of RETIRED_LABELS) {
		const [first, ...rest] = label.split(' ');
		const tail = rest.join(' ').replace('&', '(?:&|&amp;|and)').replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
		for (const m of markup.matchAll(new RegExp(`\\b${first}\\s+${tail}\\b`, 'g'))) add('retired-label', m.index, m[0]);
		const literal = new RegExp(`["'\`]${first}\\s+${tail}["'\`]`, 'g');
		for (const m of scripts.matchAll(literal)) add('retired-label', source.indexOf(m[0]), m[0]);
	}

	return hits;
}

const describeHits = (hits: { path: string; hit: Hit }[]) => hits.map(({ path, hit }) => `${path}:${hit.line} ${hit.rule} ${hit.match}`);

describe('Quiet Ink design guard', () => {
	it('scans every component and route', () => {
		expect(files.length).toBeGreaterThan(100);
		expect(files.some((file) => file.path === 'routes/+layout.svelte')).toBe(true);
		expect(files.some((file) => file.path === 'lib/components/ui/Button.svelte')).toBe(true);
	});

	it('finds no violations in components and routes', () => {
		const hits = files.flatMap(({ path, source }) => scan(path, source).map((hit) => ({ path, hit })));
		expect(describeHits(hits)).toEqual([]);
	});

	it('keeps the colour allowlist current', () => {
		for (const [path, literals] of Object.entries(COLOUR_LITERAL_ALLOWLIST)) {
			const file = files.find((entry) => entry.path === path);
			expect(file, path).toBeDefined();
			for (const literal of literals) expect(file!.source.toLowerCase(), `${path} ${literal}`).toContain(literal);
		}
	});

	it('keeps app.css free of the retired legacy layer', () => {
		for (const legacy of ['--color-gold-', '--color-crimson-', '--color-surface-', '--color-amber-', '--color-rose-', '--color-sky-', '.workspace-', '.diagnostic-page', "[role='group']", '.dice-player-roll', '.settings-modal-shell', '--border-color', '--shadow-panel', '--sage']) {
			expect(appCss, legacy).not.toContain(legacy);
		}
		expect(appCss).not.toMatch(/^\s*--(?:background|foreground|card|popover|primary|secondary|muted|accent|destructive|border|input|ring|error)\s*:/m);
	});

	it('catches each kind of violation', () => {
		const sample = (source: string) => scan('sample.svelte', source).map((hit) => hit.rule);
		expect(sample('<p class="text-[11px]">x</p>')).toContain('small-text');
		expect(sample('<style>p { font-size: 0.6875rem; }</style>')).toContain('small-text');
		expect(sample('<style>p { font: 600 10px/1.2 var(--font-ui); }</style>')).toContain('small-text');
		expect(sample('<p class="text-[12px] text-xs">x</p>')).not.toContain('small-text');
		expect(sample('<p class="hover:bg-rose-500/10">x</p>')).toContain('palette-utility');
		expect(sample('<p class="bg-black/40 text-white">x</p>')).toEqual(['white-black-utility', 'white-black-utility']);
		expect(sample('<p class="text-gold-400 bg-surface-900 border-border text-primary">x</p>')).toEqual(Array(4).fill('retired-colour-utility'));
		expect(sample('<p class="bg-surface text-fg-muted border-line text-brass">x</p>')).toEqual([]);
		expect(sample('<style>p { color: #fff; background: rgba(0, 0, 0, 0.4); }</style>')).toEqual(['colour-literal', 'colour-literal']);
		expect(sample('<a href="#add">x</a><p>&#127922;</p>{#each items as item}{/each}')).not.toContain('colour-literal');
		expect(sample('<p class="uppercase tracking-widest">x</p>')).toContain('uppercase-tracking');
		expect(sample('<style>.eyebrow { text-transform: uppercase; }</style>')).toContain('uppercase');
		expect(sample('<style>.status::first-letter { text-transform: uppercase; }</style>')).not.toContain('uppercase');
		expect(sample('<span>\u{1F3B2}</span>')).toContain('emoji');
		expect(sample('<div role="group">x</div>')).toContain('role-group');
		expect(sample('<script>alert("x");</script>')).toContain('alert');
		expect(sample('<style>p { color: var(--not-a-token); }</style>')).toContain('undefined-variable');
		expect(sample('<style>p { --local: 1px; margin: var(--local); color: var(--text-muted); }</style>')).not.toContain('undefined-variable');
		expect(sample('<h2>World explorer</h2><button title="Story Controls">x</button>')).toEqual(['retired-label', 'retired-label']);
		expect(sample(`<script>const tabs = [{ label: 'Server sync' }];</script>`)).toContain('retired-label');
		expect(sample(`<script>const note = 'World state, memories and plans are not rewound.';</script><p>{note}</p>`)).not.toContain('retired-label');
	});
});
