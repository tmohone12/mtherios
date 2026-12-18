import { describe, expect, it, vi } from 'vitest';
import { getDb } from '$lib/server/db/client';
import { chapters, entities, stories, storyEntries, storyEvents } from '$lib/server/db/schema';
import { OPEN_POV_CHARACTER } from '$lib/services/ai/context/parallelPov';
import { capture, coast, compact } from '../evals/gmContinuity';
import { loadTurnContext, TURN_CONTEXT_ENTITY_LIMIT } from './context';

vi.mock('$lib/server/db/client', () => ({ getDb: vi.fn() }));

const query = '/pov Spy also said the war reached the ford.';
const report = 'A herald reported that Minister Vale died at the ford.';
const war = 'The frontier war spreads as Spy’s report arrives.';
function fixture() {
	const ctx = coast();
	const person = (id: string, name: string, state: object) => ({ ...ctx.entities[2], storyId: 'coast', id, name, description: name, state });
	const cast = [...ctx.entities, person('spy', 'Spy', { goals: ['Track Minister Vale'], pressures: ['Meet Minister Vale'], currentGoal: 'Watch Minister Vale' }),
		person('minister', 'Minister Vale', { present: true, goals: ['Chair council'] }), person('porter', 'Porter', {})];
	const entry = (id: string, content: string, position: number, parentId: string | null) => ({
		id, storyId: 'coast', position, content, parentId, branchId: null as string | null, type: parentId ? 'narration' : 'user_action',
		metadata: { visibility: 'public' } as Record<string, unknown>,
	});
	const history = [entry('p12', 'I listen.', 459, null), entry('n12', report + ' UNRELATED.', 460, 'p12')];
	ctx.chapters[11].storyId = 'coast';
	ctx.chapters[11].sourceEntryIds = ['p12', 'n12'];
	ctx.chapters[11].metadata = { sourceAccounts: [{ sourceId: 'n12', summary: report + ' MIXED_SECRET' }] };
	const command = entry('pc', '/pov Show the war', 20001, null);
	const choice = entry('nc', war + ' PRIVATE_DISPATCH.', 20002, 'pc');
	choice.metadata.parallelPov = { character: OPEN_POV_CHARACTER, direction: 'Show the war' };
	const recent = [choice, command, entry('main', 'PRIMARY_SECRET', 20000, 'pm'), entry('pm', 'I wait.', 19999, null)];
	const archive = [ctx.chapters[11]];
	const events: object[] = [{ id: 'frontier', storyId: 'coast', type: 'reveal', visibility: 'public', status: 'committed',
		title: 'News', body: war, metadata: {}, sourceEntryIds: ['nc'], actorEntityIds: [], targetEntityIds: [] }];
	const revisions: Array<{ branchId: string | null; metadata: Record<string, unknown> }> = [];
	const historicalEvents: object[] = [];
	// Only storage is mocked. The compact loader, dialogue boundary and wire serializer are real.
	const rows = (table: unknown, columns?: object) => {
		if (table === stories) return [ctx.story];
		if (table === entities) return columns ? cast.filter(row => row.id === 'minister') : cast;
		if (table === chapters) return columns ? archive : [...ctx.chapters].reverse();
		if (table === storyEvents && columns && 'body' in columns) return historicalEvents;
		if (table === storyEvents) return columns ? events.filter(event => 'type' in event && event.type === 'correction') : events;
		if (table !== storyEntries) return [];
		if (columns && !('id' in columns)) return revisions;
		return columns && 'createdAt' in columns ? recent : [...history, ...recent];
	};
	vi.mocked(getDb).mockReturnValue({ select: (columns?: object) => ({ from: (table: unknown) => {
		const data = rows(table, columns);
		return Object.assign(Promise.resolve(data), { where() { return this; }, orderBy() { return this; }, limit: (n: number) => Promise.resolve(data.slice(0, n)) });
	} }) } as unknown as ReturnType<typeof getDb>);
	async function wire(action = query) {
		const loaded = await loadTurnContext('coast', [], [], action, true);
		expect(loaded.chapters).toHaveLength(4);
		expect(loaded.recentEntries.some(row => row.id === 'n12')).toBe(false);
		if (action === query) expect(loaded.sceneActorId).toBe('spy');
		return capture(loaded, compact, action);
	}
	return { wire, revisions, archive, corrections: events, historicalEvents, history, choice, recent, entry, cast };
}

describe('compact viewpoint evidence', () => {
	it.each([false, true])('preserves an independent aim without assuming availability; crowded=%s', async crowded => {
		const { wire, cast, archive } = fixture();
		archive.length = 0;
		const spy = cast.find(row => row.id === 'spy')!;
		Object.assign(spy.state, { goals: ['Honor Minister Vale’s memory', 'Track Minister Vale'] });
		if (crowded) cast.splice(5, 0, ...Array.from({ length: TURN_CONTEXT_ENTITY_LIMIT }, (_, i) => ({
			...spy, id: `extra${i}`, name: `Other ${i}`, state: {},
		})));
		const { text } = await wire();
		expect(text.includes('Track Minister Vale')).toBe(false);
		expect(text.includes('Honor Minister Vale’s memory')).toBe(true);
		expect(text).toContain('Unverified profile');
		expect(text).not.toContain('Chair council');
	});

	it('uses only public event bodies with server_turn parents and an event beyond the recent 80', async () => {
		const { wire, history, recent, corrections, historicalEvents } = fixture();
		for (const row of [...history, ...recent]) {
			const cut = ['pc', 'nc'].includes(row.id);
			row.metadata = { source: 'server_turn', actionType: cut ? 'pov' : 'do', clientTurnId: row.parentId ?? row.id,
				...(cut ? { narrativeMode: 'parallel_pov', parallelPov: { character: OPEN_POV_CHARACTER, direction: 'Show the war' } } : {}) };
		}
		history[1].content = 'Minister Vale UNLABELLED_SECRET. ' + report;
		const event = { id: 'ev12', storyId: 'coast', type: 'reveal', status: 'committed', visibility: 'public', createdTurn: 230,
			occurredTurn: 230, body: 'A messenger reports Minister Vale may not have survived. ' + 'Other business. '.repeat(30), targetEntityIds: ['minister'], sourceEntryIds: ['n12'],
			metadata: { sourceType: 'turn_timeline_event', reason: 'HIDDEN_REASON' } };
		Object.assign(corrections[0], { metadata: event.metadata, body: 'Spy sends news of the frontier war.' });
		corrections.push(...Array.from({ length: 79 }, (_, i) => ({ ...event, id: `recent_${i}`, body: '', visibility: 'secret', sourceEntryIds: [] })));
		historicalEvents.push(event);
		const { text, packet } = await wire();
		expect(text.includes('A messenger reports Minister Vale may not have survived.')).toBe(true);
		expect(text).toContain('Spy sends news of the frontier war.');
		expect(text).toContain('ev12');
		expect(text).not.toMatch(/UNLABELLED_SECRET|MIXED_SECRET|PRIVATE_DISPATCH|HIDDEN_REASON|died at the ford/);
		expect(JSON.stringify(packet.dialogueActorCards)).not.toContain('may not have survived');
		expect(text).not.toContain('Other business');
		const original = event.body;
		event.body = `Minister Vale ${'according to witnesses '.repeat(20)}did not die.`;
		const long = await wire();
		expect(long.text.includes('ev12')).toBe(true);
		expect(long.text).not.toContain('according to witnesses');
		event.body = original;
		history[0].branchId = 'other';
		expect((await wire()).text.includes('A messenger reports Minister Vale may not have survived.')).toBe(false);
		history[0].branchId = null;
		event.visibility = 'secret';
		expect((await wire()).text.includes('A messenger reports Minister Vale may not have survived.')).toBe(false);
	});
	it.each(['absent', 'private', 'thought', 'branch', 'wrong story', 'correction', 'mismatch', 'future', 'proposal'])('demotes unsupported profile aims: %s', async mode => {
		const { wire, history, corrections } = fixture();
		if (mode === 'absent') history.length = 0;
		if (mode === 'private') history[1].metadata.visibility = 'player_known';
		if (mode === 'thought') history[0].metadata.actionType = 'think';
		if (mode === 'branch') history[1].branchId = 'other';
		if (mode === 'wrong story') history[0].storyId = 'other';
		if (mode === 'future') history[1].metadata.validFromTurn = 10001;
		if (mode === 'proposal') history[1].metadata.status = 'proposed';
		if (mode === 'mismatch') history[1].content = 'No news.';
		if (mode === 'correction') corrections.push({ id: 'rev', type: 'correction', storyId: 'coast', visibility: 'secret', status: 'committed',
			metadata: {}, sourceEntryIds: ['n12'], body: 'PRIVATE_REPLACEMENT' });
		const { text } = await wire();
		expect(text.includes('Unverified profile')).toBe(true);
		expect(text).toContain('Minister Vale');
		expect(text).not.toMatch(/died at the ford|PRIVATE_REPLACEMENT|Track Minister Vale|Meet Minister Vale|Watch Minister Vale/);
	});

	it('uses the account as an index to public narration even without an imported fact row', async () => {
		const { wire, corrections } = fixture();
		corrections.length = 0;
		const result = await wire();
		expect(result.text.includes(report)).toBe(true);
		expect(result.text).toContain('chapter_12');
		expect(result.text).not.toMatch(/MIXED_SECRET|UNRELATED/);
	});

	it.each([
		['future creation', { createdTurn: 10001 }, {}], ['future occurrence', { occurredTurn: 10001 }, {}],
		['scheduled', { status: 'scheduled' }, {}], ['due', { status: 'due' }, {}],
		['foreign branch', {}, { branchId: 'elsewhere' }], ['retracted', {}, { retracted: true }],
		['expired', {}, { validToTurn: 10000 }], ['not yet valid', {}, { validFromTurn: 10001 }],
		['superseded', {}, { superseded: true }], ['nested retraction', {}, { originalMetadata: { retracted: true } }],
	] as const)('does not apply an ineffective same-source correction: %s', async (_, fields, flags) => {
		const { wire, corrections } = fixture();
		const valid = { id: 'current', storyId: 'coast', type: 'correction', status: 'committed', visibility: 'public',
			createdTurn: 250, occurredTurn: 250, body: 'Minister Vale retired.', metadata: {}, targetEntityIds: ['minister'], sourceEntryIds: ['n12'] };
		corrections.push(valid, { ...valid, id: 'invalid', createdTurn: 300, visibility: 'secret', body: 'PRIVATE_REPLACEMENT',
			...fields, metadata: { supersedesEventId: 'current', supersedesEntryId: 'pc', ...flags } });
		const { text } = await wire();
		expect(text.includes(valid.body)).toBe(true);
		expect(text.includes(war)).toBe(true);
		expect(text).not.toContain('PRIVATE_REPLACEMENT');
	});

	it('does not let another branch retract primary evidence through transcript metadata', async () => {
		const { wire, revisions } = fixture();
		revisions.push({ branchId: 'elsewhere', metadata: { supersedesEntryId: 'n12' } });
		expect((await wire()).text.includes(report)).toBe(true);
		revisions[0].branchId = null;
		expect((await wire()).text.includes(report)).toBe(false);
	});

	it('does not propagate links from a retired correction', async () => {
		const { wire, corrections } = fixture();
		const current = { id: 'current', storyId: 'coast', type: 'correction', status: 'committed', visibility: 'public',
			createdTurn: 250, body: 'Minister Vale retired.', metadata: {}, targetEntityIds: ['minister'], sourceEntryIds: ['n12'] };
		corrections.push(current, { ...current, id: 'retired', visibility: 'secret', createdTurn: 300,
			metadata: { supersedesEventId: 'current', supersedesEntryId: 'pc' } },
		{ ...current, id: 'veto', visibility: 'secret', sourceEntryIds: [], createdTurn: 310, metadata: { supersedesEventId: 'retired' } });
		const { text } = await wire();
		expect(text).toContain(current.body);
		expect(text).toContain(war);
	});

	it.each(['wrong branch', 'missing parent', 'later secret correction'])('withholds invalid correction: %s', async mode => {
		const { wire, history, corrections } = fixture();
		const revision = { id: 'rev', type: 'correction', storyId: 'coast', visibility: 'public', status: 'committed', title: 'Revision',
			createdTurn: 250, metadata: {}, targetEntityIds: ['minister'], actorEntityIds: [], sourceEntryIds: ['n12'], body: 'Minister Vale retired.' };
		corrections.push(revision);
		if (mode === 'wrong branch') history[1].branchId = 'other';
		if (mode === 'missing parent') history.shift();
		if (mode === 'later secret correction') corrections.push({ ...revision, id: 'rev2', createdTurn: 270, visibility: 'secret', body: 'PRIVATE_REPLACEMENT' });
		const { text } = await wire();
		expect(text.includes('Minister Vale retired.')).toBe(false);
		expect(text).not.toMatch(/PRIVATE_REPLACEMENT|died at the ford/);
	});

	it.each(['correction', 'reveal'])('keeps recantations attached to a public %s and never confirms the outcome', async type => {
		const { wire, historicalEvents, corrections } = fixture();
		const body = 'Minister Vale reportedly died. The witnesses recanted.';
		const row = { id: 'qualified', type, storyId: 'coast', visibility: 'public', status: 'committed', createdTurn: 310,
			metadata: { sourceType: 'turn_timeline_event' }, targetEntityIds: ['minister'], sourceEntryIds: ['n12'], body };
		(type === 'correction' ? corrections : historicalEvents).push(row);
		const { text } = await wire();
		expect(text.includes(body)).toBe(true);
		expect(text).not.toContain('Confirmed correction');
		row.body = 'Minister Vale reportedly died. ' + 'The hearing was adjourned. '.repeat(10) + 'The witnesses recanted.';
		const long = await wire();
		expect(long.text.includes('Minister Vale reportedly died.')).toBe(false);
		expect(long.text).toContain('qualified');
	});

	it.each(['AB', 'BA', 'ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA'])('unions same-turn vetoes without publishing ambiguous replacements: %s', async order => {
		const { wire, archive, history, entry, corrections } = fixture();
		const contrary = 'A scout saw Minister Vale alive.';
		history.push(entry('p13', 'I wait.', 461, null), entry('n13', contrary, 462, 'p13'));
		archive.unshift({ ...archive[0], id: 'chapter_13', number: 13, sourceEntryIds: ['p13', 'n13'],
			metadata: { sourceAccounts: [{ sourceId: 'n13', summary: contrary }] } });
		for (const id of order) corrections.push({ id, type: 'correction', storyId: 'coast', createdTurn: 250,
			visibility: id === 'B' ? 'secret' : 'public', status: 'committed', metadata: {}, targetEntityIds: ['minister'],
			sourceEntryIds: id === 'A' ? ['n13'] : id === 'B' ? ['n13', 'n12'] : ['n12'], body: `Minister Vale REPLACEMENT_${id}.` });
		const { text } = await wire();
		expect(text.match(/died at the ford|saw Minister Vale alive|REPLACEMENT_\w/g)).toBeNull();
		expect(text).toContain(war);
	});

	it('keeps competing reports unresolved, then honors a committed public correction', async () => {
		const { wire, archive, history, entry, corrections } = fixture();
		const contrary = 'A scout saw Minister Vale alive.';
		history.push(entry('p13', 'I wait.', 461, null), entry('n13', contrary, 462, 'p13'));
		archive.unshift({ ...archive[0], id: 'chapter_13', number: 13, sourceEntryIds: ['p13', 'n13'],
			metadata: { sourceAccounts: [{ sourceId: 'n13', summary: contrary }] } });
		const first = await wire();
		expect(first.text).toContain(contrary);
		expect(first.text).toContain(report);
		expect(first.text).toContain('Leave conflicting reports unresolved');
		corrections.push({ id: 'rev', type: 'correction', storyId: 'coast', visibility: 'public', status: 'committed', title: 'Revision',
			metadata: {}, targetEntityIds: ['minister'], actorEntityIds: [], sourceEntryIds: ['n12', 'n13'], body: 'Minister Vale retired.' });
		const second = await wire();
		expect(second.text.includes('Correction source [rev]')).toBe(true);
		expect(second.text).toContain('Minister Vale retired.');
		expect(second.text).not.toMatch(/died at the ford|saw Minister Vale alive/);
	});

	it('follows a subject named in a verified handoff even without a profile goal', async () => {
		const { wire, choice, corrections } = fixture();
		const link = 'Porter brings word of Minister Vale.';
		choice.content = link;
		Object.assign(corrections[0], { body: link });
		expect((await wire('/pov Porter')).text.includes(report)).toBe(true);
		Object.assign(corrections[0], { visibility: 'secret' });
		expect((await wire('/pov Porter')).text.includes(report)).toBe(false);
	});

	it('links only the immediately preceding open scene via a public claim; never imports dialogue', async () => {
		const { wire, choice, recent } = fixture();
		const linked = await wire();
		expect(linked.text.includes(war)).toBe(true);
		expect(linked.text).not.toContain('PRIVATE_DISPATCH');
		expect(JSON.stringify(linked.packet.dialogueActorCards)).not.toContain(war);
		expect((await wire('/pov Porter')).text).not.toContain(war);
		expect((await wire('/pov Show the orchard')).text).not.toContain('PRIVATE_DISPATCH');
		const main = await wire('I wait.');
		expect(main.text).toContain('PRIMARY_SECRET');
		expect(main.text).not.toMatch(/PRIVATE_DISPATCH|Unverified profile|Public handoff/);
		choice.metadata.visibility = 'secret';
		expect((await wire()).text).not.toContain(war);
		choice.metadata.visibility = 'public';
		recent.unshift({ ...choice, id: 'other', position: 20003, metadata: { parallelPov: { character: 'Mara' } } });
		expect((await wire()).text).not.toContain(war);
	});

	it('keeps the surviving goal playable across a POV evidence retraction without teaching the speaker the report', async () => {
		const { cast, wire, history } = fixture();
		const spy = cast.find(row => row.id === 'spy')!;
		Object.assign(spy.state, { goals: ['Track Minister Vale', 'Protect the ferry route'] });
		for (const retracted of [false, true]) {
			history[1].metadata.retracted = retracted;
			const { packet, text } = await wire();
			const speaker = packet.dialogueActorCards.find(row => row.id === 'spy')!;
			expect(text.includes(report)).toBe(!retracted);
			expect(text.includes(war)).toBe(true);
			for (const surface of [speaker.text, text]) {
				expect(surface.includes('[Play]: Protect the ferry route')).toBe(true);
				expect(/Track Minister Vale|MIXED_SECRET|PRIMARY_SECRET|PRIVATE_DISPATCH/.test(surface)).toBe(false);
			}
			expect(speaker.text).not.toContain(report);
			expect(speaker.text).not.toContain(war);
		}
		const main = await wire('I ask Mara about the crossing.');
		expect(main.text.includes('PRIMARY_SECRET')).toBe(true);
		expect(/Protect the ferry route|PRIVATE_DISPATCH|Public handoff/.test(main.text)).toBe(false);
	});

	it('retrieves a public report outside four chapters through the profile, not the player action', async () => {
		const { text, packet } = await fixture().wire();
		expect(text.includes(report)).toBe(true);
		expect(text).toContain('n12');
		expect(text).toContain('Unverified report');
		expect(text).not.toMatch(/MIXED_SECRET|UNRELATED|PRIMARY_SECRET|PRIVATE_DISPATCH|Chair council/);
		expect(JSON.stringify(packet.dialogueActorCards)).not.toContain(report);
	});
});
