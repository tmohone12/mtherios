/**
 * A read-only shell over one story's records, for agents that already know grep, cat and ls.
 * Nothing here touches the host: the "filesystem" is a story-scoped virtual tree (storyShellFiles.ts)
 * and every command is implemented in-process on text. No writes, redirection or substitution exist.
 */

/** Top-level directories load on demand; a file path is absolute ('/characters/aurion.md'). */
export interface ShellFileSystem {
	/** Root entries: directory names and root files. */
	readonly roots: readonly string[];
	/** Every file under one root (or the root file itself), keyed by absolute path. */
	load(root: string): Promise<ReadonlyMap<string, string>>;
}

export interface ShellResult { output: string; exitCode: number; truncated: boolean }

export const SHELL_OUTPUT_CHARS = 16_000;
const MAX_COMMAND_CHARS = 2_000, MAX_PATTERN_CHARS = 300, MAX_STAGES = 8;

type Token = { kind: 'word'; value: string; glob: boolean } | { kind: 'op'; value: '|' | '&&' | ';' };

class ShellError extends Error {}

/** POSIX-style words: single quotes are literal, double quotes and backslashes escape. */
export function tokenize(command: string): Token[] {
	const tokens: Token[] = [];
	let word = '', inWord = false, glob = false;
	const push = () => { if (inWord) tokens.push({ kind: 'word', value: word, glob }); word = ''; inWord = false; glob = false; };
	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (char === "'") {
			const end = command.indexOf("'", index + 1);
			if (end < 0) throw new ShellError('unterminated single quote');
			word += command.slice(index + 1, end); inWord = true; index = end;
		} else if (char === '"') {
			inWord = true;
			for (index++; index < command.length && command[index] !== '"'; index++) {
				if (command[index] === '\\' && ['"', '\\', '$', '`'].includes(command[index + 1])) index++;
				else if (command[index] === '$' || command[index] === '`') throw new ShellError('substitution is not supported');
				word += command[index];
			}
			if (index >= command.length) throw new ShellError('unterminated double quote');
		} else if (char === '\\') {
			if (index + 1 < command.length) { word += command[++index]; inWord = true; }
		} else if (/\s/.test(char)) push();
		else if (char === '|' && command[index + 1] === '|') throw new ShellError('|| is not supported');
		else if (char === '|') { push(); tokens.push({ kind: 'op', value: '|' }); }
		else if (char === '&' && command[index + 1] === '&') { push(); tokens.push({ kind: 'op', value: '&&' }); index++; }
		else if (char === ';') { push(); tokens.push({ kind: 'op', value: ';' }); }
		else if ('<>&`$()'.includes(char)) throw new ShellError(`'${char}' is not supported: this shell is read-only (pipes, && and ; work)`);
		else { word += char; inWord = true; if (char === '*' || char === '?') glob = true; }
	}
	push();
	return tokens;
}

/** Shell glob to an anchored RegExp: * and ? never cross '/'. */
function globRegExp(pattern: string): RegExp {
	const body = pattern.split('').map(char => char === '*' ? '[^/]*' : char === '?' ? '[^/]' : char.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('');
	return new RegExp(`^${body}$`);
}

function normalizePath(path: string): string {
	const parts: string[] = [];
	for (const part of path.split('/')) {
		if (!part || part === '.') continue;
		if (part === '..') parts.pop(); else parts.push(part);
	}
	return `/${parts.join('/')}`;
}

function lines(text: string): string[] {
	if (!text) return [];
	const split = text.split('\n');
	return split.at(-1) === '' ? split.slice(0, -1) : split;
}
const joinLines = (values: string[]) => values.length ? `${values.join('\n')}\n` : '';

/** Rejects regexes with nested unbounded quantifiers, the usual catastrophic-backtracking shape. */
function safeRegExp(source: string, flags: string): RegExp {
	if (source.length > MAX_PATTERN_CHARS) throw new ShellError(`pattern longer than ${MAX_PATTERN_CHARS} characters`);
	if (/\((?:[^()\\]|\\.)*[*+](?:[^()\\]|\\.)*\)\s*(?:[*+]|\{\d*,\d*\})/.test(source)) throw new ShellError('nested repetition like (a+)+ is not allowed; simplify the pattern');
	try { return new RegExp(source, flags); } catch (error) { throw new ShellError(`invalid pattern: ${error instanceof Error ? error.message : String(error)}`); }
}

/** GNU basic regex habits (\| \( \) \< \>) mapped to JavaScript syntax. */
function basicToJs(pattern: string): string {
	return pattern.replace(/\\([|()<>{}+?])/g, (_, char: string) => char === '<' || char === '>' ? '\\b' : char);
}

interface Context { fs: ShellFileSystem; cache: Map<string, ReadonlyMap<string, string>> }

async function rootFiles(ctx: Context, root: string): Promise<ReadonlyMap<string, string>> {
	let files = ctx.cache.get(root);
	if (!files) { files = await ctx.fs.load(root); ctx.cache.set(root, files); }
	return files;
}

type Resolved = { kind: 'file'; path: string; text: string } | { kind: 'dir'; path: string };

/** Every file under a directory (sorted), or the one file at a path. */
async function filesUnder(ctx: Context, path: string): Promise<Array<[string, string]>> {
	const normalized = normalizePath(path);
	if (normalized === '/') {
		const all: Array<[string, string]> = [];
		for (const root of ctx.fs.roots) all.push(...(await rootFiles(ctx, root)));
		return all.sort(([a], [b]) => a.localeCompare(b));
	}
	const root = normalized.split('/')[1];
	if (!ctx.fs.roots.includes(root)) return [];
	const files = await rootFiles(ctx, root);
	const exact = files.get(normalized);
	if (exact !== undefined) return [[normalized, exact]];
	const prefix = `${normalized}/`;
	return [...files].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
}

async function resolve(ctx: Context, path: string): Promise<Resolved | null> {
	const normalized = normalizePath(path);
	if (normalized === '/') return { kind: 'dir', path: '/' };
	const found = await filesUnder(ctx, normalized);
	if (found.length === 1 && found[0][0] === normalized) return { kind: 'file', path: normalized, text: found[0][1] };
	return found.length ? { kind: 'dir', path: normalized } : null;
}

/** Expands glob words against the virtual tree; a glob with no match stays literal, as in bash. */
async function expandGlobs(ctx: Context, words: Array<Extract<Token, { kind: 'word' }>>): Promise<string[]> {
	const out: string[] = [];
	for (const word of words) {
		if (!word.glob || word.value.startsWith('-')) { out.push(word.value); continue; }
		const pattern = normalizePath(word.value);
		const parts = pattern.split('/').filter(Boolean);
		const staticParts: string[] = [];
		for (const part of parts) { if (/[*?]/.test(part)) break; staticParts.push(part); }
		const regex = globRegExp(pattern);
		const candidates = new Set<string>();
		for (const [file] of await filesUnder(ctx, `/${staticParts.join('/')}`)) {
			const segments = file.split('/');
			// A glob may name a directory level as well as files.
			for (let depth = 2; depth <= segments.length; depth++) {
				const candidate = segments.slice(0, depth).join('/');
				if (regex.test(candidate)) candidates.add(candidate);
			}
		}
		if (candidates.size) out.push(...[...candidates].sort()); else out.push(word.value);
	}
	return out;
}

/** Splits leading options; supports clustered flags (-in), attached values (-C2, -n5) and --. */
function parseOptions(args: string[], valued: string, numericShorthand = false) {
	const flags = new Set<string>(); const values = new Map<string, string>(); const rest: string[] = []; const patterns: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === '--') { rest.push(...args.slice(index + 1)); break; }
		if (!arg.startsWith('-') || arg === '-') { rest.push(arg); continue; }
		if (numericShorthand && /^-\d+$/.test(arg)) { values.set('n', arg.slice(1)); continue; }
		if (arg.startsWith('--')) {
			const [name, value] = arg.slice(2).split('=');
			const long: Record<string, string> = { 'ignore-case': 'i', 'line-number': 'n', count: 'c', 'files-with-matches': 'l', 'files-without-match': 'L', 'invert-match': 'v', 'word-regexp': 'w', 'fixed-strings': 'F', 'extended-regexp': 'E', recursive: 'r', 'only-matching': 'o', 'max-count': 'm', context: 'C', 'after-context': 'A', 'before-context': 'B', 'no-filename': 'h', 'with-filename': 'H', lines: 'n', reverse: 'r', numeric: 'n', unique: 'u' };
			const flag = long[name];
			if (!flag) throw new ShellError(`unknown option --${name}`);
			if (valued.includes(flag)) values.set(flag, value ?? args[++index] ?? ''); else flags.add(flag);
			continue;
		}
		for (let offset = 1; offset < arg.length; offset++) {
			const flag = arg[offset];
			if (valued.includes(flag)) {
				const value = arg.slice(offset + 1) || args[++index];
				if (value === undefined) throw new ShellError(`option -${flag} needs a value`);
				if (flag === 'e') patterns.push(value); else values.set(flag, value);
				break;
			}
			flags.add(flag);
		}
	}
	return { flags, values, rest, patterns };
}

function count(value: string | undefined, fallback: number, name: string): number {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0) throw new ShellError(`invalid ${name}: ${value}`);
	return parsed;
}

/** Text from named files or stdin; directories are an error, as in coreutils. */
async function inputs(ctx: Context, name: string, paths: string[], stdin: string | null): Promise<Array<{ name: string; text: string }>> {
	if (!paths.length) {
		if (stdin === null) throw new ShellError(`${name}: missing file operand`);
		return [{ name: '(standard input)', text: stdin }];
	}
	const out: Array<{ name: string; text: string }> = [];
	for (const path of paths) {
		const found = await resolve(ctx, path);
		if (!found) throw new ShellError(`${name}: ${path}: No such file or directory`);
		if (found.kind === 'dir') throw new ShellError(`${name}: ${path}: Is a directory`);
		out.push({ name: found.path, text: found.text });
	}
	return out;
}

async function ls(ctx: Context, args: string[]): Promise<string> {
	const { flags, rest } = parseOptions(args, '');
	const targets = rest.length ? rest : ['/'];
	const sections: string[] = [];
	for (const target of targets) {
		const found = await resolve(ctx, target);
		if (!found) throw new ShellError(`ls: cannot access '${target}': No such file or directory`);
		if (found.kind === 'file') { sections.push(flags.has('l') ? `${String(found.text.length).padStart(9)}  ${found.path}` : found.path); continue; }
		const entries = new Map<string, { dir: boolean; size: number; files: number }>();
		if (found.path === '/') {
			for (const root of ctx.fs.roots) {
				const files = await rootFiles(ctx, root);
				const file = files.get(`/${root}`);
				entries.set(root, file !== undefined ? { dir: false, size: file.length, files: 1 } : { dir: true, size: [...files.values()].reduce((sum, text) => sum + text.length, 0), files: files.size });
			}
		} else {
			const prefix = `${found.path}/`;
			for (const [file, text] of await filesUnder(ctx, found.path)) {
				const [name, ...deeper] = file.slice(prefix.length).split('/');
				const entry = entries.get(name) ?? { dir: deeper.length > 0, size: 0, files: 0 };
				entry.size += text.length; entry.files += 1; entries.set(name, entry);
			}
		}
		// The root keeps its documented order (README first); directories sort by name.
		const listed = (found.path === '/' ? [...entries] : [...entries].sort(([a], [b]) => a.localeCompare(b))).map(([name, entry]) => flags.has('l')
			? `${String(entry.size).padStart(9)}  ${entry.dir ? `${name}/  (${entry.files} files)` : name}`
			: `${name}${entry.dir ? '/' : ''}`);
		sections.push(targets.length > 1 ? `${found.path}:\n${listed.join('\n')}` : listed.join('\n'));
	}
	return `${sections.join('\n\n')}\n`;
}

async function grep(ctx: Context, args: string[], stdin: string | null, limit: number): Promise<{ output: string; matched: boolean }> {
	const { flags, values, rest, patterns } = parseOptions(args, 'emABC');
	if (!patterns.length) { const pattern = rest.shift(); if (pattern === undefined) throw new ShellError('grep: missing pattern'); patterns.push(pattern); }
	const sources = patterns.map(pattern => flags.has('F') ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : flags.has('E') || flags.has('P') ? pattern : basicToJs(pattern));
	const joined = sources.map(source => flags.has('w') ? `\\b(?:${source})\\b` : `(?:${source})`).join('|');
	const regex = safeRegExp(joined, flags.has('i') || flags.has('y') ? 'i' : '');
	const after = count(values.get('A') ?? values.get('C'), 0, 'context'), before = count(values.get('B') ?? values.get('C'), 0, 'context');
	const maxCount = values.has('m') ? count(values.get('m'), 0, 'max count') : Infinity;
	// No path and no pipe: search the whole story, the useful default for an agent.
	let targets: Array<{ name: string; text: string }>, searchedDirectory = false;
	if (!rest.length && stdin !== null) targets = [{ name: '(standard input)', text: stdin }];
	else {
		targets = [];
		for (const path of rest.length ? rest : ['/']) {
			const found = await resolve(ctx, path);
			if (!found) throw new ShellError(`grep: ${path}: No such file or directory`);
			if (found.kind === 'file') targets.push({ name: found.path, text: found.text });
			else { searchedDirectory = true; targets.push(...(await filesUnder(ctx, found.path)).map(([name, text]) => ({ name, text }))); }
		}
	}
	const showName = flags.has('H') || (!flags.has('h') && (targets.length > 1 || searchedDirectory));
	const out: string[] = []; let size = 0, matchedAny = false;
	const emit = (line: string) => { out.push(line); size += line.length + 1; };
	for (const target of targets) {
		if (size > limit) break;
		const fileLines = lines(target.text);
		let matches = 0, lastPrinted = -1;
		const hits: number[] = [];
		const hitSet = new Set<number>();
		for (let index = 0; index < fileLines.length && matches < maxCount; index++) {
			if (regex.test(fileLines[index]) !== flags.has('v')) { hits.push(index); hitSet.add(index); matches++; }
		}
		if (hits.length) matchedAny = true;
		if (flags.has('l')) { if (hits.length) emit(target.name); continue; }
		if (flags.has('L')) { if (!hits.length) emit(target.name); continue; }
		if (flags.has('c')) { emit(showName ? `${target.name}:${hits.length}` : String(hits.length)); continue; }
		for (const hit of hits) {
			if (size > limit) break;
			const from = Math.max(0, hit - before, lastPrinted + 1), to = Math.min(fileLines.length - 1, hit + after);
			if ((before || after) && lastPrinted >= 0 && from > lastPrinted + 1) emit('--');
			for (let index = from; index <= to; index++) {
				const isHit = hitSet.has(index);
				const prefix = `${showName ? `${target.name}${isHit ? ':' : '-'}` : ''}${flags.has('n') ? `${index + 1}${isHit ? ':' : '-'}` : ''}`;
				if (flags.has('o') && isHit && !flags.has('v')) {
					for (const match of fileLines[index].matchAll(new RegExp(regex.source, `${regex.flags}g`))) if (match[0]) emit(`${prefix}${match[0]}`);
				} else emit(`${prefix}${fileLines[index]}`);
			}
			lastPrinted = Math.max(lastPrinted, to);
		}
	}
	return { output: flags.has('q') ? '' : joinLines(out), matched: matchedAny };
}

async function find(ctx: Context, args: string[]): Promise<string> {
	const paths: string[] = []; let name: RegExp | null = null, type: string | null = null, iname = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === '-name' || arg === '-iname') { iname = arg === '-iname'; const value = args[++index]; if (!value) throw new ShellError(`find: ${arg} needs a pattern`); name = globRegExp(value); if (iname) name = new RegExp(name.source, 'i'); }
		else if (arg === '-type') { type = args[++index] ?? null; if (type !== 'f' && type !== 'd') throw new ShellError('find: -type takes f or d'); }
		else if (arg.startsWith('-')) throw new ShellError(`find: unsupported option ${arg} (supported: -name, -iname, -type)`);
		else paths.push(arg);
	}
	const out = new Set<string>();
	for (const path of paths.length ? paths : ['/']) {
		const found = await resolve(ctx, path);
		if (!found) throw new ShellError(`find: '${path}': No such file or directory`);
		const base = found.path;
		for (const [file] of await filesUnder(ctx, base)) {
			const segments = file.split('/');
			const baseDepth = base === '/' ? 1 : base.split('/').length;
			for (let depth = baseDepth + 1; depth < segments.length; depth++) {
				const dir = segments.slice(0, depth).join('/');
				if (type !== 'f' && (!name || name.test(segments[depth - 1]))) out.add(dir);
			}
			if (type !== 'd' && (!name || name.test(segments.at(-1)!))) out.add(file);
		}
	}
	return joinLines([...out].sort());
}

function sed(args: string[], text: string): string {
	const { flags, rest } = parseOptions(args, '');
	const script = rest[0];
	if (!flags.has('n') || !script) throw new ShellError("sed: only line ranges are supported, e.g. sed -n '120,160p' FILE");
	const match = /^(\d+)(?:,(\d+|\$))?p$/.exec(script);
	if (!match) throw new ShellError("sed: only line ranges are supported, e.g. sed -n '120,160p' FILE");
	const all = lines(text), from = Number(match[1]), to = match[2] === '$' ? all.length : match[2] ? Number(match[2]) : from;
	return joinLines(all.slice(Math.max(0, from - 1), to));
}

export const SHELL_HELP = `Read-only story shell. Commands: ls [-l] [PATH], cat FILE..., head/tail [-n N] [FILE], grep [-i -n -c -l -L -v -w -o -q -F -E -h -H -r -m N -A N -B N -C N -e PAT] PATTERN [PATH...],
wc [-l -w -c], find [PATH] [-name GLOB] [-type f|d], sed -n 'A,Bp' FILE, sort [-r -n -u], uniq [-c], cut -c A-B, echo, pwd, help.
Pipes (|), && and ; work; globs (*, ?) expand against the tree. grep with no path searches everything. Start with: cat /README.md`;

async function runStage(ctx: Context, argv: string[], stdin: string | null, limit: number): Promise<{ output: string; exitCode: number }> {
	const [name, ...args] = argv;
	switch (name) {
		case 'help': return { output: `${SHELL_HELP}\n`, exitCode: 0 };
		case 'pwd': return { output: '/\n', exitCode: 0 };
		case 'echo': return { output: `${args.join(' ')}\n`, exitCode: 0 };
		case 'cd': throw new ShellError('cd: the working directory is always /; use absolute paths');
		case 'ls': return { output: await ls(ctx, args), exitCode: 0 };
		case 'cat': return { output: (await inputs(ctx, 'cat', args.filter(arg => !arg.startsWith('-')), stdin)).map(item => item.text.endsWith('\n') || !item.text ? item.text : `${item.text}\n`).join(''), exitCode: 0 };
		case 'head': case 'tail': {
			const { values, rest } = parseOptions(args, 'nc', true);
			const take = count(values.get('n'), 10, 'line count');
			const items = await inputs(ctx, name, rest, stdin);
			return { output: items.map(item => {
				const all = lines(item.text), picked = name === 'head' ? all.slice(0, take) : take === 0 ? [] : all.slice(-take);
				return `${items.length > 1 ? `==> ${item.name} <==\n` : ''}${joinLines(picked)}`;
			}).join(items.length > 1 ? '\n' : ''), exitCode: 0 };
		}
		case 'wc': {
			const { flags, rest } = parseOptions(args, '');
			const items = await inputs(ctx, 'wc', rest, stdin);
			const show = flags.size ? flags : new Set(['l', 'w', 'c']);
			const row = (text: string, label: string) => [show.has('l') ? lines(text).length : null, show.has('w') ? (text.match(/\S+/g) ?? []).length : null, show.has('c') || show.has('m') ? text.length : null]
				.filter(value => value !== null).join(' ') + (label ? ` ${label}` : '');
			const rows = items.map(item => row(item.text, item.name === '(standard input)' ? '' : item.name));
			if (items.length > 1) rows.push(row(items.map(item => item.text).join(''), 'total'));
			return { output: joinLines(rows), exitCode: 0 };
		}
		case 'grep': case 'egrep': case 'fgrep': case 'rg': {
			const flagged = name === 'egrep' ? ['-E', ...args] : name === 'fgrep' ? ['-F', ...args] : name === 'rg' ? ['-E', '-n', ...args] : args;
			const result = await grep(ctx, flagged, stdin, limit);
			return { output: result.output, exitCode: result.matched ? 0 : 1 };
		}
		case 'find': return { output: await find(ctx, args), exitCode: 0 };
		case 'sed': {
			const { rest } = parseOptions(args, '');
			const items = await inputs(ctx, 'sed', rest.slice(1), stdin);
			return { output: items.map(item => sed(args.filter(arg => !rest.slice(1).includes(arg)), item.text)).join(''), exitCode: 0 };
		}
		case 'sort': {
			const { flags, rest } = parseOptions(args, 'kt');
			let all = (await inputs(ctx, 'sort', rest, stdin)).flatMap(item => lines(item.text));
			all = flags.has('n') ? all.sort((a, b) => (parseFloat(a) || 0) - (parseFloat(b) || 0)) : all.sort((a, b) => a.localeCompare(b));
			if (flags.has('r')) all.reverse();
			if (flags.has('u')) all = [...new Set(all)];
			return { output: joinLines(all), exitCode: 0 };
		}
		case 'uniq': {
			const { flags, rest } = parseOptions(args, '');
			const out: Array<[string, number]> = [];
			for (const line of (await inputs(ctx, 'uniq', rest, stdin)).flatMap(item => lines(item.text))) {
				if (out.length && out[out.length - 1][0] === line) out[out.length - 1][1]++; else out.push([line, 1]);
			}
			return { output: joinLines(out.map(([line, times]) => flags.has('c') ? `${String(times).padStart(7)} ${line}` : line)), exitCode: 0 };
		}
		case 'cut': {
			const { values, rest } = parseOptions(args, 'cdf');
			const range = /^(\d*)-(\d*)$|^(\d+)$/.exec(values.get('c') ?? '');
			if (!range) throw new ShellError('cut: only character ranges are supported, e.g. cut -c 1-200');
			const from = Number(range[1] || range[3] || 1), to = range[3] ? Number(range[3]) : range[2] ? Number(range[2]) : Infinity;
			return { output: joinLines((await inputs(ctx, 'cut', rest, stdin)).flatMap(item => lines(item.text)).map(line => line.slice(from - 1, to))), exitCode: 0 };
		}
		default: throw new ShellError(`${name}: command not found (try: help)`);
	}
}

/** Runs one command line. Errors become shell-style messages with a non-zero exit code. */
export async function runStoryShell(fs: ShellFileSystem, command: string, limit = SHELL_OUTPUT_CHARS): Promise<ShellResult> {
	const ctx: Context = { fs, cache: new Map() };
	const finish = (output: string, exitCode: number): ShellResult => output.length <= limit ? { output, exitCode, truncated: false }
		: { output: `${output.slice(0, limit)}\n[output truncated at ${limit} of ${output.length} characters; narrow it with grep, head, sed -n or a smaller path]\n`, exitCode, truncated: true };
	if (command.length > MAX_COMMAND_CHARS) return finish(`command longer than ${MAX_COMMAND_CHARS} characters\n`, 2);
	let tokens: Token[];
	try { tokens = tokenize(command.trim()); } catch (error) { return finish(`shell: ${(error as Error).message}\n`, 2); }
	// Split into ; / && lists of | pipelines.
	const lists: Array<{ op: '&&' | ';' | null; stages: Array<Array<Extract<Token, { kind: 'word' }>>> }> = [{ op: null, stages: [[]] }];
	for (const token of tokens) {
		const current = lists.at(-1)!;
		if (token.kind === 'word') current.stages.at(-1)!.push(token);
		else if (token.value === '|') current.stages.push([]);
		else lists.push({ op: token.value, stages: [[]] });
	}
	let output = '', exitCode = 0;
	for (const list of lists) {
		if (list.stages.every(stage => !stage.length)) continue;
		if (list.op === '&&' && exitCode !== 0) continue;
		if (list.stages.some(stage => !stage.length)) return finish(`${output}shell: syntax error near '|'\n`, 2);
		if (list.stages.length > MAX_STAGES) return finish(`${output}shell: at most ${MAX_STAGES} pipeline stages\n`, 2);
		let stdin: string | null = null;
		try {
			for (const stage of list.stages) {
				const result = await runStage(ctx, await expandGlobs(ctx, stage), stdin, limit * 4);
				stdin = result.output; exitCode = result.exitCode;
			}
			output += stdin ?? '';
		} catch (error) {
			if (!(error instanceof ShellError)) throw error;
			output += `${error.message}\n`; exitCode = 2;
		}
		if (output.length > limit * 2) break;
	}
	return finish(output, exitCode);
}
