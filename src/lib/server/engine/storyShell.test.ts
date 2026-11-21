import { describe, expect, it, vi } from 'vitest';
import { runStoryShell, tokenize, type ShellFileSystem } from './storyShell';

function memoryFs(files: Record<string, string>): ShellFileSystem & { loads: string[] } {
	const roots = [...new Set(Object.keys(files).map(path => path.split('/')[1]))];
	const loads: string[] = [];
	return {
		roots, loads,
		load: vi.fn(async (root: string) => {
			loads.push(root);
			return new Map(Object.entries(files).filter(([path]) => path === `/${root}` || path.startsWith(`/${root}/`)));
		}),
	};
}

const fs = () => memoryFs({
	'/README.md': '# Story records\n',
	'/transcript/000001-player.md': '# player · position 1\n\nI ride to Dragonstone.\n',
	'/transcript/000002-gm.md': '# gm · position 2\n\nThe gates of Dragonstone open.\nA raven waits.\n',
	'/transcript/000003-player.md': '# player · position 3\n\nI read the raven letter.\n',
	'/characters/aurion.md': '# Aurion\nid: ent_1\nvisibility: player_known\n\nThe crowned king.\n',
	'/characters/mara.md': '# Mara\nid: ent_2\nvisibility: secret\n\nA spy for the Tyrells.\n',
});

describe('story shell', () => {
	it('lists the root and a directory', async () => {
		const shell = fs();
		expect((await runStoryShell(shell, 'ls')).output).toBe('README.md\ntranscript/\ncharacters/\n');
		expect((await runStoryShell(shell, 'ls /characters')).output).toBe('aurion.md\nmara.md\n');
	});

	it('greps recursively with file names, line numbers and case folding', async () => {
		const result = await runStoryShell(fs(), 'grep -in dragonstone /transcript');
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe('/transcript/000001-player.md:3:I ride to Dragonstone.\n/transcript/000002-gm.md:3:The gates of Dragonstone open.\n');
	});

	it('searches the whole story when grep has no path, and exits 1 on no match', async () => {
		expect((await runStoryShell(fs(), 'grep -l Tyrell')).output).toBe('/characters/mara.md\n');
		expect((await runStoryShell(fs(), 'grep -l nothing-here')).exitCode).toBe(1);
	});

	it('maps basic-regex alternation and counts per file', async () => {
		expect((await runStoryShell(fs(), 'grep -c "raven\\|gates" /transcript/000002-gm.md')).output).toBe('2\n');
		expect((await runStoryShell(fs(), "grep -E -o 'Drag[a-z]+' /transcript/000001-player.md")).output).toBe('Dragonstone\n');
	});

	it('pipes, expands globs and reads line ranges', async () => {
		expect((await runStoryShell(fs(), 'cat /transcript/*-player.md | grep -v "^#" | grep . | wc -l')).output).toBe('2\n');
		expect((await runStoryShell(fs(), "sed -n '3,4p' /transcript/000002-gm.md")).output).toBe('The gates of Dragonstone open.\nA raven waits.\n');
		expect((await runStoryShell(fs(), 'ls /transcript | tail -n 1')).output).toBe('000003-player.md\n');
		expect((await runStoryShell(fs(), 'grep -h visibility /characters/* | sort | uniq -c')).output).toBe('      1 visibility: player_known\n      1 visibility: secret\n');
	});

	it('shows context around hits', async () => {
		expect((await runStoryShell(fs(), 'grep -A1 gates /transcript/000002-gm.md')).output).toBe('The gates of Dragonstone open.\nA raven waits.\n');
	});

	it('finds files by name', async () => {
		expect((await runStoryShell(fs(), 'find /transcript -name "*-gm.md"')).output).toBe('/transcript/000002-gm.md\n');
	});

	it('loads only the directories a command touches', async () => {
		const shell = fs();
		await runStoryShell(shell, 'cat /characters/aurion.md');
		expect(shell.loads).toEqual(['characters']);
	});

	it('honours && and ; between commands', async () => {
		expect((await runStoryShell(fs(), 'grep -q nothing /README.md && echo yes; echo done')).output).toBe('done\n');
	});

	it('refuses redirection, substitution and unknown commands without touching anything', async () => {
		expect(() => tokenize('cat /README.md > /tmp/x')).toThrow(/read-only/);
		expect((await runStoryShell(fs(), 'echo $(whoami)')).exitCode).toBe(2);
		expect((await runStoryShell(fs(), 'rm -rf /')).output).toBe('rm: command not found (try: help)\n');
		expect((await runStoryShell(fs(), 'cat /nope.md')).output).toBe('cat: /nope.md: No such file or directory\n');
	});

	it('rejects catastrophic-backtracking patterns', async () => {
		expect((await runStoryShell(fs(), "grep -E '(a+)+$' /README.md")).output).toMatch(/nested repetition/);
	});

	it('truncates long output with a note', async () => {
		const result = await runStoryShell(memoryFs({ '/big/file.md': 'x'.repeat(500) }), 'cat /big/file.md', 100);
		expect(result.truncated).toBe(true);
		expect(result.output).toMatch(/output truncated at 100 of 501 characters/);
	});
});
