import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { turnRequestSchema, turnRewriteRequestSchema } from '$lib/contracts/memory';
import { planTurnUndoRow, type TurnUndoLogEntry } from './turnUndo';
import { rewriteFeedbackNote } from './orchestrator';

let nextId = 100;
const entry = (op: TurnUndoLogEntry['op'], old: Record<string, unknown> | null = null): TurnUndoLogEntry =>
	({ id: nextId++, table: 'entities', key: { id: 'character_1' }, op, old });
/** The log is written oldest first and read back newest first. */
const newestFirst = (...entries: TurnUndoLogEntry[]) => entries.slice().reverse();

describe('taking a turn back', () => {
	it('removes a row the turn created, whatever happened to it afterwards', () => {
		expect(planTurnUndoRow(newestFirst(entry('I')), { id: 'character_1', name: 'Kinvara' })).toEqual({ action: 'delete' });
		// Created and already gone again: nothing to do.
		expect(planTurnUndoRow(newestFirst(entry('I')), null)).toEqual({ action: 'none' });
	});

	it('puts changed columns back to their value before the turn, across several updates', () => {
		const current = { id: 'character_1', name: 'Aurion', state: { hp: 4, place: 'Red Temple' }, server_version: 12, updated_at: 'now' };
		const plan = planTurnUndoRow(newestFirst(
			entry('U', { state: { hp: 9, place: 'Black Walls' } }),
			entry('U', { state: { hp: 6, place: 'Black Walls' } }),
		), current);
		expect(plan).toEqual({ action: 'update', columns: ['state'],
			row: { id: 'character_1', name: 'Aurion', state: { hp: 9, place: 'Black Walls' }, server_version: 12, updated_at: 'now' } });
	});

	it('leaves a row alone when it is already back where it started, ignoring version stamps', () => {
		const current = { id: 'character_1', mood: 'calm', server_version: 30, updated_at: 'later' };
		expect(planTurnUndoRow(newestFirst(entry('U', { mood: 'calm' })), current)).toEqual({ action: 'none' });
		// Key order inside a JSON column is not a difference.
		expect(planTurnUndoRow(newestFirst(entry('U', { state: { a: 1, b: 2 } })), { id: 'character_1', state: { b: 2, a: 1 } })).toEqual({ action: 'none' });
	});

	it('re-creates a row the turn deleted, as it was before any change the turn made first', () => {
		const original = { id: 'character_1', name: 'Malaquo', status: 'active' };
		expect(planTurnUndoRow(newestFirst(entry('U', { status: 'active' }), entry('D', { ...original, status: 'departed' })), null))
			.toEqual({ action: 'insert', row: original });
		// Deleted, then re-created under the same key: the original row comes back in place of the new one.
		expect(planTurnUndoRow(newestFirst(entry('D', original), entry('I')), { id: 'character_1', name: 'Someone else', status: 'active' }))
			.toEqual({ action: 'update', columns: ['name'], row: original });
	});

	it('logs every table the undo knows how to restore, and nothing else', () => {
		const migration = ['0059_turn_undo', '0068_delivery_agreements', '0071_scene_evidence']
			.map(name => readFileSync(`drizzle/${name}.sql`, 'utf8')).join('\n');
		const triggered = [...migration.matchAll(/create trigger turn_undo_capture after [a-z ]+ on ([a-z_]+)/g)].map(match => match[1]).sort();
		const restored = [...readFileSync('src/lib/server/turn/turnUndo.ts', 'utf8').matchAll(/\{ name: '([a-z_]+)', key: \[([^\]]+)\] \}/g)]
			.map(match => ({ name: match[1], key: match[2].replace(/'/g, '').split(', ') }));
		expect(restored.map(table => table.name).sort()).toEqual(triggered);
		for (const table of restored) {
			// The trigger's key arguments are the key the undo looks rows up by.
			const args = new RegExp(`on ${table.name}\\s+for each row execute function mythengine_turn_undo_capture\\(([^)]*)\\)`).exec(migration)?.[1].replace(/'/g, '').split(', ') ?? [];
			expect(args.slice(1), table.name).toEqual(table.key);
		}
	});
});

it('keeps turn writes in one transaction owner without statically importing the run guard', () => {
	const coordinator = readFileSync('src/lib/server/turn/orchestrator.ts', 'utf8');
	expect(coordinator.includes('await persistTurnEntries(')).toBe(true);
	const save = readFileSync('src/lib/server/turn/turnPersistence.ts', 'utf8');
	expect(save).not.toMatch(/from\s+['"][^'"]*agentRunGuard['"]/);
	expect(save).toContain('db.transaction(');
	expect(coordinator).not.toContain('tx.insert(storyEntries)');
});

it('does not import the run guard statically', () => {
	// A static import here, beside the orchestrator's dynamic one, made the bundler specialise
	// assertNoPendingAgentRun for a call without a run id: the built check then refused every turn (2026-11-17).
	expect(readFileSync('src/lib/server/turn/turnUndo.ts', 'utf8')).not.toMatch(/from '[^']*agentRunGuard'/);
});

describe('a rewritten move', () => {
	const request = { storyId: 'story_1', clientTurnId: 'turn_1', playerText: '> I knock on the door.' };

	it('carries the player\'s note to the narrator and keeps it out of out-of-character turns', () => {
		const parsed = turnRequestSchema.parse({ ...request, rewriteFeedback: '  shorter, and let the door open  ' });
		expect(parsed.rewriteFeedback).toBe('shorter, and let the door open');
		const note = rewriteFeedbackNote(parsed);
		expect(note).toContain('shorter, and let the door open');
		expect(note).toContain('discarded');
		expect(rewriteFeedbackNote(turnRequestSchema.parse(request))).toBe('');
		expect(rewriteFeedbackNote(turnRequestSchema.parse({ ...request, playerText: 'OOC: what time is it?', actionType: 'ooc', rewriteFeedback: 'shorter' }))).toBe('');
		expect(() => turnRequestSchema.parse({ ...request, rewriteFeedback: 'x'.repeat(1001) })).toThrow();
	});

	it('names exactly one reply to replace', () => {
		expect(turnRewriteRequestSchema.parse({ entryId: ' narration_1 ' })).toEqual({ entryId: 'narration_1' });
		expect(() => turnRewriteRequestSchema.parse({})).toThrow();
		expect(() => turnRewriteRequestSchema.parse({ entryId: 'narration_1', fromPosition: 3 })).toThrow();
	});
});
