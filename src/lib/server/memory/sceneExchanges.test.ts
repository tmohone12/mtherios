import { extractSceneExchanges } from './sceneExchanges';
import { sceneCheckpointSchema } from '$lib/contracts/sceneCheckpoint';
import { buildConversationCandidates, conversationChoiceMetadata, extractSceneNotes, sceneCheckpointSources } from './sceneCheckpoint';
import { expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import * as client from '../db/client';
import { entities, stories, storyEntries, worldTimeChanges } from '../db/schema';
import { refreshSceneCheckpoint } from './sceneCheckpoint';
import { capture, coast, compact } from '../evals/gmContinuity';
import { buildContextSelection } from '../turn/promptReceipt';
import { pendingTimeSkip } from '../turn/timeSkip';

const question = 'Will you acknowledge Valar before the court?';
const reply = "I'll give him an island.";
const reaction = 'Su Lan smooths a crease in her sleeve.';

it('keeps an emphatic myself in a spoken player question', () => {
	const rows = court().recentEntries.slice(0, 2);
	rows[0].metadata = { actionType: 'say' };
	rows[0].content = 'I ask Mara, “Will you let me go myself?”';
	rows[1].content = '[North Quay]\nMara says, “Perhaps.”';
	expect(extractSceneExchanges(rows)).toMatchObject([{ question: { text: 'Will you let me go myself?', addressee: 'Mara' },
		response: { text: 'Perhaps.', speaker: 'Mara' } }]);
});

it('keeps an emphatic myself in a spoken player reply', () => {
	const rows = court().recentEntries.slice(0, 4);
	rows[1].content = '[North Quay]\nMara asks, “Will you deliver the letter?”';
	rows[2].content = 'I will deliver it myself.';
	expect(extractSceneExchanges(rows)).toMatchObject([{ question: { text: 'Will you deliver the letter?' },
		response: { text: 'I will deliver it myself.', speaker: 'player' } }]);
});

it.each(['I ask myself, is PRIVATE_CODE safe?', 'I say to myself, is PRIVATE_CODE safe?', 'I wonder to myself, is PRIVATE_CODE safe?',
	'I silently rehearse this: is PRIVATE_CODE safe?'])('does not project internal questions: %s', async content => {
	const ctx = court();
	ctx.recentEntries[0].content = content;
	ctx.recentEntries[0].metadata = { actionType: 'do' };
	ctx.recentEntries[1].content = '[North Quay]\nMara says, “Perhaps.”';
	expect(buildConversationCandidates(ctx.recentEntries.slice(0, 2), 'narration_1')).toEqual([]);
	checkpoint(ctx);
	expect(JSON.stringify(ctx.sceneCheckpoint?.exchanges)).not.toContain('PRIVATE_CODE');
	expect((await capture(ctx, compact, 'I wait.')).text).not.toContain('PRIVATE_CODE');
});

it('does not project mixed private actions as observed reactions', async () => {
	const ctx = court();
	ctx.recentEntries[0].content = 'I ask Su Lan, “Will you come?”';
	ctx.recentEntries[1].content = '[North Quay]\nSu Lan says, “Perhaps.”';
	ctx.recentEntries[2].metadata = { actionType: 'do' };
	ctx.recentEntries[2].content = 'I smile and silently rehearse my PRIVATE_CODE in my head.';
	expect(checkpoint(ctx).reaction).toBeUndefined();
	expect((await capture(ctx, compact, 'I wait.')).text).not.toContain('PRIVATE_CODE');
});

it.each([
	['Mara asks, “Lena, will you come?”', 'I will give you a key.'],
	['Mara asks, “Will you come, Lena?”', 'I will give you a key.'],
	['Mara asks, “Well, Lena, will you come?”', 'I will give you a key.'],
	['Mara asks, “Will you come?”', 'Yes, Lena, I will.'],
	['Mara asks, “Aegon, will you come?”', 'Lena, I will give you a key.'],
	['Mara asks, “Will you come?”', 'I will give you a key, Lena.'],
])('checks vocatives on both sides: %s / %s', (ask, response) => {
	const rows = court().recentEntries.slice(0, 4);
	rows[1].content = `[North Quay]\n${ask}`;
	rows[2].content = response;
	expect(buildConversationCandidates(rows, 'narration_2', new Set(), 'Aegon')).toEqual([]);
	expect(extractSceneExchanges(rows, 'Aegon').at(-1)?.response).toBeUndefined();
});

it('checks quoted NPC reply audience and permits matching names', () => {
	const rows = court().recentEntries.slice(0, 2);
	rows[0].content = 'I ask Mara, “Will you come?”';
	rows[1].content = '[North Quay]\nMara says, “Lena, perhaps.”';
	expect(buildConversationCandidates(rows, 'narration_1', new Set(), 'Aegon')).toEqual([]);
	rows[1].content = '[North Quay]\nMara says, “Aegon, perhaps.”';
	expect(buildConversationCandidates(rows, 'narration_1', new Set(), 'Aegon')).toHaveLength(1);
});

it('withholds internal quoted do actions from verification and the compressed wire', async () => {
	const ctx = court();
	ctx.recentEntries[2].metadata = { actionType: 'do' };
	ctx.recentEntries[2].content = '“MYSECRET,” I say only in my head.';
	checkpoint(ctx);
	expect.soft((await capture(ctx, compact, 'I wait.')).text.includes('MYSECRET')).toBe(false);
	expect(buildConversationCandidates(ctx.recentEntries.slice(0, 4), 'narration_2')).toEqual([]);
});

it('does not count speech directed to a third party as a reply to the player', async () => {
	const ctx = court();
	ctx.recentEntries[0].content = 'I ask Su Lan, “Will you come?”';
	ctx.recentEntries[1].content = '[North Quay]\nSu Lan says to Orven, “Yes.”';
	const item = checkpoint(ctx);
	expect((await capture(ctx, compact, 'I wait.')).text.includes('Will you come?')).toBe(true);
	expect(item.response).toBeUndefined();
	ctx.recentEntries[1].content = '[North Quay]\nSu Lan says to Aegon, “Yes.”';
	expect(extractSceneExchanges(ctx.recentEntries, 'Aegon')[0].status).toBe('answered');
});

it('reserves an explicit answer for the nearest matching question, not both questioners', async () => {
	const ctx = court();
	ctx.recentEntries[5].content = `[North Quay]\nOrven asks, “${question}”`;
	ctx.recentEntries[6].content = 'I will acknowledge Valar before the court.';
	checkpoint(ctx);
	expect((await capture(ctx, compact, 'I wait.')).text.includes(reply)).toBe(true);
	const [first, second] = ctx.sceneCheckpoint!.exchanges!;
	expect(first.resolution).toBeUndefined();
	expect(second).toMatchObject({ status: 'answered', response: { sourceEntryId: 'player_4' } });
});

it.each([' Aegon', ''])('keeps older saved dialogue beyond the 200-row read: asks%s', async target => {
	const ctx = court();
	const rows = ctx.recentEntries.slice(0, 4);
	rows[1].content = `[North Quay]\nSu Lan asks${target}, “${question}”`;
	for (let n = 3; n <= 102; n++) {
		const position = rows.at(-1)!.position + 1;
		rows.push({ ...rows[0], position, id: `player_${n}`, content: 'I wait.' },
			{ ...rows[1], position: position + 1, id: `narration_${n}`, parentId: `player_${n}`, content: '[North Quay]\nThe tide rises.' });
	}
	await runCheckpointWorker(ctx, rows);
	ctx.recentEntries = rows.slice(-200);
	const result = await capture(ctx, compact, 'I wait.');
	for (const part of [question, reply, reaction]) expect(result.text.includes(part), part).toBe(true);
	// A delayed refresh must merge the earlier question with the new tail, not replace it.
	const position = rows.at(-1)!.position + 1;
	ctx.recentEntries.push({ ...rows[0], id: 'p103', position, content: 'I wait.' },
		{ ...rows[1], id: 'n103', position: position + 1, parentId: 'p103', content: '[North Quay]\nSu Lan waits.' });
	ctx.recentEntries = ctx.recentEntries.slice(-200);
	expect((await capture(ctx, compact, 'I wait.')).text.includes(reply)).toBe(true);
	ctx.recentEntries.at(-2)!.content = 'I will acknowledge Valar before the court.';
	expect((await capture(ctx, compact, 'I wait.')).text.includes(reply)).toBe(false);
});

it('does not revive a same-location exchange when the pending time-skip notice clears', async () => {
	const ctx = court();
	const clock = { id: 'gap', status: 'applied', proposer: 'world_chronicle', opKey: 'world-chronicle:gap',
		appliedMinutes: 1440, beforeLabel: null, afterLabel: null, reason: 'next day', metadata: null, createdAt: '2026-01-02T00:00:00Z' };
	for (const [i, row] of ctx.recentEntries.entries()) row.createdAt = i < 4 ? '2026-01-01T00:00:00Z' : '2026-01-03T00:00:00Z';
	checkpoint(ctx);
	ctx.timeSkip = pendingTimeSkip(clock, ctx.recentEntries);
	expect(ctx.timeSkip).toBeNull();
	const after = { ...ctx, sceneAfter: pendingTimeSkip(clock, [])!.createdAt };
	after.recentEntries[5].content = '[North Quay]\nSu Lan asks, “Will you sing?”';
	await runCheckpointWorker(after, after.recentEntries, after.sceneAfter);
	expect(after.sceneCheckpoint?.sourceStart).toBe(after.recentEntries[4].position);
	for (const sceneCheckpoint of [ctx.sceneCheckpoint, after.sceneCheckpoint, null]) {
		const { text } = await capture({ ...after, sceneCheckpoint }, compact, 'I wait.');
		expect(text.includes(reply) || text.includes(question)).toBe(false);
		expect(text.includes('Will you sing?')).toBe(true);
	}
});

// Exercise the worker writer and real SQL fragments without a live database.
async function runCheckpointWorker(ctx: ReturnType<typeof court>, rows: typeof ctx.recentEntries, gap?: string) {
	const dialect = new PgDialect();
	const tx = {
		select: (fields?: { name?: unknown }) => ({ from: (table: unknown) => ({ where: (where: SQL) => {
			const limit = () => {
				if (table === worldTimeChanges) return gap ? [{ createdAt: gap }] : [];
				if (table === entities && fields?.name) {
					expect(dialect.sqlToQuery(where).params).toContain(ctx.entities[1].id);
					return [{ name: ctx.entities[1].name }];
				}
				if (table !== storyEntries) return [];
				if (gap) expect(dialect.sqlToQuery(where).params).toContain(gap);
				return rows.filter(row => !gap || Date.parse(row.createdAt) > Date.parse(gap)).reverse()
					.map(row => ({ ...row, branchId: null, signature: JSON.stringify(row) }));
			};
			return { for: () => [ctx.story], orderBy: () => ({ limit }), limit };
		} }) }),
		update: (table: unknown) => ({ set: ({ metadata }: { metadata: SQL }) => ({ where: () => {
			if (table === stories) ctx.sceneCheckpoint = sceneCheckpointSchema.parse(JSON.parse(String(dialect.sqlToQuery(metadata).params[0])));
		} }) }),
	};
	const db = { transaction: (fn: (transaction: typeof tx) => unknown) => fn(tx) };
	const spy = vi.spyOn(client, 'getDb').mockReturnValue(db as unknown as ReturnType<typeof client.getDb>);
	try {
		expect(await refreshSceneCheckpoint(ctx.story.id)).toMatchObject({ refreshed: true });
	} finally { spy.mockRestore(); }
}

function court() {
	const ctx = coast();
	ctx.entities[1].name = 'Aegon';
	ctx.entities[2].name = 'Su Lan';
	ctx.recentEntries[1].content = `[North Quay]\nSu Lan asks, “${question}”`;
	ctx.recentEntries[2].content = reply;
	ctx.recentEntries[2].metadata = { actionType: 'say' };
	ctx.recentEntries[3].content = `[North Quay]\n${reaction}`;
	ctx.chapters.at(-1)!.metadata = { endPosition: ctx.recentEntries.at(-1)!.position };
	return ctx;
}

it('accounts for compressed exchange sources without copying dialogue into the turn receipt', async () => {
	const { packet } = await capture(court(), compact, 'I wait.');
	const selection = buildContextSelection({ packet, loaded: { sceneExchangeSources: 3 }, includeDialogue: true,
		ranges: [{ start: 0, end: packet.dynamicPrompt.length }] });
	expect.soft(selection.groups[0].sentIds).toEqual(['narration_1', 'player_2', 'narration_2']);
	expect(selection.sceneCheckpoint?.exchanges).toBeUndefined();
});

it('keeps both sides and reaction once beyond the chapter bridge on the serialized GM request', async () => {
	const { text, packet } = await capture(court(), compact, 'I wait.');
	for (const part of [reply, question, reaction]) expect(text.split(part)).toHaveLength(2);
	expect(packet.sceneCheckpoint?.exchanges).toMatchObject([{
		question: { sourceEntryId: 'narration_1', speaker: 'Su Lan' },
		response: { sourceEntryId: 'player_2', speaker: 'player' },
		reaction: { sourceEntryId: 'narration_2' }, status: 'uncertain',
	}]);
});

function checkpoint(ctx: ReturnType<typeof court>, rows = ctx.recentEntries) {
	const { scene, entries } = sceneCheckpointSources(rows);
	const saved = sceneCheckpointSchema.parse({ version: 1, id: 'checkpoint', storyId: ctx.story.id,
		locationId: ctx.story.currentLocationId, scene, branchId: null, pov: 'primary', sourceStart: entries[0].position,
		sourceEnd: entries.at(-1)!.position, sourceEntryIds: entries.map(row => row.id), sourceHash: 'a'.repeat(32),
		notes: extractSceneNotes(entries), exchanges: extractSceneExchanges(entries, ctx.entities[1].name), createdAt: 'offline' });
	ctx.sceneCheckpoint = sceneCheckpointSchema.parse(JSON.parse(JSON.stringify(saved)));
	return saved.exchanges![0];
}

it('keeps the original exchange after reload and closes only on an explicit later answer, even before refresh', async () => {
	const ctx = court();
	checkpoint(ctx);
	expect((await capture(ctx, compact, 'I wait.')).text).toContain(reply);
	ctx.recentEntries[4].content = 'Yes.'; // not adjacent
	ctx.recentEntries[6].content = 'I will acknowledge Valar before the court if he returns.';
	expect(checkpoint(ctx, ctx.recentEntries.slice(0, 8)).status).toBe('uncertain');
	ctx.recentEntries[8].content = 'I will acknowledge Valar before the court.';
	expect((await capture(ctx, compact, 'I wait.')).text.includes(reply)).toBe(false);
	expect(checkpoint(ctx)).toMatchObject({ status: 'answered', response: { text: reply }, resolution: { sourceEntryId: 'player_5' } });
});

it.each([['No.', 'answered'], ['Yes, if he returns.', 'uncertain'], ['I remain silent.', 'unanswered'],
	['I change the subject.', 'evaded']])('classifies %s conservatively', (text, expected) => {
	const ctx = court();
	ctx.recentEntries[2].content = text;
	ctx.recentEntries[2].metadata = { actionType: 'do' };
	expect(checkpoint(ctx).status).toBe(expected);
});

it('keeps player questions, addressed NPC replies and interruptions distinct', async () => {
	const ctx = court();
	ctx.recentEntries[0].content = `I ask Su Lan, “${question}”`;
	ctx.recentEntries[1].content = `[North Quay]\nSu Lan replies, “${reply}”`;
	ctx.recentEntries[2].content = 'I wait.';
	expect(checkpoint(ctx)).toMatchObject({ question: { speaker: 'player', addressee: 'Su Lan' }, response: { speaker: 'Su Lan' } });
	expect((await capture(ctx, compact, 'I wait.')).text).toContain(question);
	ctx.recentEntries[1].content = '[North Quay]\nOrven replies, “Yes.”';
	expect(checkpoint(ctx).status).not.toBe('answered');
	ctx.recentEntries[1].content = '[North Quay]\nA bell interrupts Su Lan.';
	expect(checkpoint(ctx).status).toBe('interrupted');
});
it('offers only new ambiguity and replays a confident, content-bound decision from final narration metadata', () => {
	const ctx = court();
	const rows = ctx.recentEntries.slice(0, 4);
	const fresh = () => buildConversationCandidates(rows, 'narration_2');
	const candidates = fresh();
	expect(candidates).toHaveLength(1);
	const [{ id, evidence }] = candidates;
	expect(id).toMatch(/^c_[a-z0-9]+$/);
	expect(evidence).toEqual([{ number: 1, text: question }, { number: 2, text: reply }]);
	expect(buildConversationCandidates(ctx.recentEntries, 'narration_19')).toEqual([]);
	expect(conversationChoiceMetadata(candidates, new Map())).toEqual({});
	expect(conversationChoiceMetadata(candidates, new Map([[id, 'invented']]))).toEqual({});
	rows[3].metadata = conversationChoiceMetadata(candidates, new Map([[id, 'evaded']]));
	expect(fresh()).toEqual([]);
	expect(checkpoint(ctx).status).toBe('evaded');
	rows[2].content = 'I will buy a pony.';
	expect(checkpoint(ctx).status).toBe('uncertain');
	rows[2].content = 'Yes.';
	expect(fresh()).toEqual([]);
});

it.each([{ actionType: 'think' }, { originalMetadata: { action_type: 'think' } }, { narrative_mode: 'parallel_pov' },
	{ visibility: 'private' }, { secrecy: 'secret' }, { retracted: true }, { actionType: 'story' }])('does not project private or invalid player input %j', async metadata => {
	const ctx = court();
	ctx.recentEntries[2].metadata = metadata;
	expect((await capture(ctx, compact, 'I wait.')).text.includes(reply)).toBe(false);
	expect(buildConversationCandidates(ctx.recentEntries.slice(0, 4), 'narration_2')).toEqual([]);
});

it('vetoes withdrawn responses and separate viewpoints in the serialized request', async () => {
	const ctx = court();
	checkpoint(ctx);
	ctx.retractedSourceIds = ['player_2'];
	expect((await capture(ctx, compact, 'I wait.')).text.includes(reply)).toBe(false);
	ctx.retractedSourceIds = [];
	ctx.scenePov = { character: 'Orven' } as typeof ctx.scenePov;
	expect((await capture(ctx, compact, '/pov Orven')).text.includes(reply)).toBe(false);
});
it('does not sacrifice unrelated commitments from the same narration or duplicate a retained reply', async () => {
	const ctx = court();
	const commitment = 'Su Lan promised to bring a painted fan.';
	ctx.recentEntries[1].content = `[North Quay]\n${commitment} Su Lan asks, “${question}”`;
	checkpoint(ctx);
	const result = await capture(ctx, compact, 'I wait.');
	expect(result.text.includes(commitment)).toBe(true);
	expect(result.tokens).toBeLessThanOrEqual(8000);
	ctx.recentEntries = ctx.recentEntries.slice(0, 6);
	checkpoint(ctx);
	const bridge = await capture(ctx, compact, 'I wait.');
	for (const part of [reply, question, reaction]) expect(bridge.text.split(part)).toHaveLength(2);
});

it('preserves player reactions to attributed NPC replies, and does not answer on behalf of a third party', () => {
	const ctx = court();
	ctx.recentEntries[0].content = `I ask Su Lan, “${question}”`;
	ctx.recentEntries[1].content = `[North Quay]\n“${reply}” Su Lan replies.`;
	ctx.recentEntries[2].content = 'I nod.';
	ctx.recentEntries[2].metadata = { actionType: 'do' };
	expect(checkpoint(ctx)).toMatchObject({ response: { speaker: 'Su Lan' }, reaction: { text: 'I nod.' } });
	ctx.recentEntries[0].content = 'I wait.';
	ctx.recentEntries[1].content = `[North Quay]\nSu Lan asks, “${question}”`;
	ctx.recentEntries[2].content = 'I tell Orven, “Yes.”';
	expect(checkpoint(ctx).status).not.toBe('answered');
});

it.each(['[PRIVATE THOUGHT] Yes.', 'I remember his words: “Yes.”', 'I read the letter, “Yes.”', 'I think “Yes.”'])('never promotes a non-utterance %s', content => {
	const ctx = court();
	ctx.recentEntries[2].metadata = { actionType: 'do' };
	ctx.recentEntries[2].content = content;
	expect(checkpoint(ctx).response).toBeUndefined();
});

it('does not match across a corrected turn, time skip, branch or location change', async () => {
	const ctx = court();
	ctx.recentEntries[4].content = 'Yes.';
	ctx.recentEntries.splice(2, 2);
	expect(checkpoint(ctx).status).not.toBe('answered');
	for (const change of ['time', 'branch', 'place']) {
		const other = court();
		if (change === 'time') other.timeSkip = { } as typeof other.timeSkip;
		if (change === 'branch') for (const row of other.recentEntries) row.branchId = 'other';
		if (change === 'place') other.recentEntries.at(-1)!.content = '[East Gate]\nSu Lan enters.';
		expect((await capture(other, compact, 'I wait.')).text.includes(reply)).toBe(false);
	}
});
it('keeps an ambiguous reply fresh only once, including an uncertain vote; never shares surrounding interior prose', () => {
	const ctx = court();
	const rows = ctx.recentEntries.slice(0, 4);
	rows[1].content = `[North Quay]\nSu Lan thinks of SECRET. Su Lan asks, “${question}”`;
	rows[3].content = '[North Quay]\nSu Lan thinks of PRIVATE.';
	const questions = buildConversationCandidates(rows, 'narration_2');
	expect(questions).toHaveLength(1);
	expect(JSON.stringify(questions)).not.toMatch(/SECRET|PRIVATE/);
	rows[3].metadata = conversationChoiceMetadata(questions, new Map([[questions[0].id, 'uncertain']]));
	expect(buildConversationCandidates(rows, 'narration_2')).toEqual([]);
});

it('closes on an explicit present-tense answer but not a second-hand quotation', async () => {
	const ctx = court();
	ctx.recentEntries[6].content = 'I read aloud, “I acknowledge Valar before the court.”';
	expect(checkpoint(ctx).status).toBe('uncertain');
	ctx.recentEntries[8].content = '“I acknowledge Valar before the court.”';
	expect(checkpoint(ctx).status).toBe('answered');
	expect((await capture(ctx, compact, 'I wait.')).text.includes(reply)).toBe(false);
});

it('rejects a stale exchange from another scene, even when positions match', async () => {
	const ctx = court();
	checkpoint(ctx);
	ctx.recentEntries.at(-1)!.content = '[East Gate]\nSu Lan walks away.';
	expect((await capture(ctx, compact, 'I wait.')).text.includes(reply)).toBe(false);
});
it('does not duplicate a counterquestion as both a response and the next question', async () => {
	const ctx = court();
	ctx.recentEntries[2].content = 'Will Su Lan accept a charter instead?';
	ctx.recentEntries[3].content = '[North Quay]\nSu Lan says, “Perhaps.”';
	const result = await capture(ctx, compact, 'I wait.');
	expect(result.text.split('Will Su Lan accept a charter instead?')).toHaveLength(2);
});

it('retains the response of an active speaker even when the counterparty is explicitly named', async () => {
	const ctx = court();
	ctx.recentEntries[1].content = `[North Quay]\nSu Lan asks Aegon, “${question}”`;
	expect(checkpoint(ctx)).toMatchObject({ question: { speaker: 'Su Lan', addressee: 'Aegon' } });
	expect((await capture(ctx, compact, 'I wait.')).text.includes(reply)).toBe(true);
});
