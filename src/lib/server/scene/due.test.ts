import { describe, expect, it } from 'vitest';
import { feast, minimal, prose, voyage } from '../evals/jadeCup';
import { buildGmTimelineBrief, type StoryEventRow } from '../events/timeline';
import { dueEventFeedbackSchema, factionCueCandidate, supportedDueEventFeedback } from '../events/dueEventFeedback';
import { guardDueFeedback, scopeDueEvents } from './due';
import { focusScene, relevantTerms } from './selection';

/** Exercise the actual timeline DTO. Its status is projected as 'due' for
 * reached turn schedules even before the promoter has updated the source. */
function pending(overrides: Partial<StoryEventRow> = {}) {
	const { ctx } = feast();
	const row = { ...ctx.events[0], ...voyage, type: 'promise', occurredTurn: null, sourceEntryIds: ['feast_705'],
		metadata: {}, ...overrides };
	ctx.events.push(row);
	const brief = buildGmTimelineBrief({ storyId: ctx.story.id, currentTurn: ctx.story.currentTurn,
		currentWorldTime: ctx.story.currentWorldTime, events: ctx.events, includeSecret: true, npcLinks: [] });
	return { ctx, row, brief };
}

describe('pre-turn due-event scope', () => {
	it('passes the existing Asshai ID through the schedule, then accepts a deferral without advancing time or history', () => {
		const { ctx, brief } = pending({ status: 'scheduled' });
		const before = structuredClone({ ctx, brief });
		const filtered = scopeDueEvents(ctx, brief);
		expect(filtered.dueEvents.map(e => e.id)).toEqual([voyage.id]);
		const feedback = supportedDueEventFeedback([{ ...voyage, status: 'scheduled' }],
			guardDueFeedback([voyage], minimal.dueEventFeedback.map(item => dueEventFeedbackSchema.parse(item)), prose), prose);
		expect(feedback.map(({ candidate: _, ...value }) => value)).toEqual(minimal.dueEventFeedback);
		expect(feedback.filter(row => row.outcome === 'realized')).toEqual([]);
		expect({ ctx, brief }).toEqual(before);
		expect(scopeDueEvents(ctx, filtered)).toEqual(filtered);
	});

	it('rechecks a live commitment and its dependencies, preserving committed history on closure', () => {
		const { ctx, row, brief } = pending({ metadata: { agreementId: 'fire', agreementStatus: 'fulfilled', prerequisiteEventIds: ['cup'] } });
		const read = () => scopeDueEvents(ctx, brief);
		expect(read().dueEvents).toHaveLength(1);
		for (const status of ['expired', 'superseded', 'broken', 'deleted', 'fulfilled', 'annulled']) {
			ctx.agreements[0].status = status;
			expect(read().dueEvents, status).toEqual([]);
		}
		expect(read().recentEvents.map(e => e.id)).toEqual(['cup']);
		ctx.agreements[0].status = 'active';
		row.metadata.agreementId = 'wrong-story';
		expect(read().dueEvents).toEqual([]);
		row.metadata.agreementId = 'fire';
		for (const dependency of [['cup', 'missing'], [row.id], 'cup', [{ id: 'cup' }]]) {
			row.metadata.prerequisiteEventIds = dependency;
			expect(read().dueEvents).toEqual([]);
		}
		row.metadata.prerequisiteEventIds = ['cup'];
		ctx.events[0].status = 'proposed';
		expect(read().dueEvents).toEqual([]);
		ctx.events[0].status = 'committed';
		expect(read().dueEvents).toHaveLength(1);
	});

	it.each([
		['Sea-consort proposal abandoned.', false],
		['The sea-consort proposal has been withdrawn.', false],
		['Abandoned sea-consort proposal', false],
		['Sea-consort proposal: rejected.', false],
		['The treaty was superseded by a new charter.', false],
		['The charter was never withdrawn.', true],
		['If the charter is annulled, anchorage resumes.', true],
		['The charter grants access to the abandoned port.', true],
		['This charter superseded the earlier terms and was subsequently revoked.', false],
		['This charter superseded the earlier terms.', true],
		['The former severance was superseded. The new charter governs the listed ports.', true],
	])('applies the same active terms to context and scheduling for "%s"', (terms, active) => {
		const { ctx, brief } = pending({ metadata: { agreementId: 'fire' } });
		ctx.agreements[0].terms = terms;
		const focus = focusScene(ctx, 'fire', ctx, 709);
		expect(relevantTerms(ctx.agreements, focus, 'fire', []).map(row => row.id)).toEqual(active ? ['fire'] : []);
		expect(scopeDueEvents(ctx, brief).dueEvents.map(row => row.id)).toEqual(active ? [voyage.id] : []);
	});

	it('does not fall back to turn count or a display label for a world-time candidate', () => {
		const { ctx, brief, row } = pending({ scheduledTurn: null, createdTurn: 6, metadata: { dueWorldMinutes: 5100 } });
		const clock = { storyId: ctx.story.id, branch: 'primary', minutes: 5100 };
		expect(scopeDueEvents(ctx, brief).dueEvents).toEqual([]);
		for (const patch of [{ minutes: 5099 }, { minutes: NaN }, { branch: 'other' }, { storyId: 'other' }, { label: 'Different day' }]) {
			expect(scopeDueEvents(ctx, brief, { ...clock, ...patch }).dueEvents).toEqual([]);
		}
		expect(scopeDueEvents(ctx, brief, clock).dueEvents).toHaveLength(1);
		row.metadata.dueWorldMinutes = '5100';
		expect(scopeDueEvents(ctx, brief, clock).dueEvents).toEqual([]);
	});

	it('uses an updated shortlist only when the underlying rows still agree', () => {
		for (const change of [
			{ status: 'cancelled' }, { status: 'committed' }, { status: 'proposed' },
			{ storyId: 'other' }, { serverVersion: 100 }, { scheduledTurn: 357 }, { body: 'Cancelled secretly.' },
			{ metadata: { originalMetadata: { sealed: true } } }, { metadata: { validToTurn: 355 } },
			{ metadata: { validFromTurn: 357 } }, { metadata: { nonCanon: true } }, { sourceEntryIds: ['unknown'] },
			{ locationId: 'hidden_room' }, { factionIds: ['hidden_faction'] },
			{ actorEntityIds: ['unavailable'] }, { visibility: 'secret' }, { sourcePatchIds: ['removed'] },
		]) {
			const { ctx, row, brief } = pending();
			ctx.retractedSourceIds = ['removed'];
			Object.assign(row, change);
			expect(scopeDueEvents(ctx, brief).dueEvents, JSON.stringify(change)).toEqual([]);
		}
		const { ctx, brief } = pending();
		ctx.retractedSourceIds = ['feast_704'];
		expect(scopeDueEvents(ctx, brief).dueEvents).toEqual([]);
		ctx.retractedSourceIds = [];
		ctx.story.currentTurn++;
		expect(scopeDueEvents(ctx, brief).dueEvents).toEqual([]);
	});

	it('blocks hidden and lapsed candidates even via duplicate NPC summaries or a stale due status', () => {
		const { ctx, brief } = pending({ visibility: 'secret', title: 'SEALED PLAN' });
		brief.npcEvents.push({ npcEntityId: 'guard', eventIds: [voyage.id], summary: 'SEALED PLAN', visibility: 'public' });
		expect(JSON.stringify(scopeDueEvents(ctx, brief))).not.toContain('SEALED PLAN');
		const future = pending({ scheduledTurn: 364 });
		expect(future.brief.dueEvents).toHaveLength(1);
		expect(scopeDueEvents(future.ctx, future.brief).dueEvents).toEqual([]);
		const old = pending({ scheduledTurn: 314 });
		old.brief.dueEvents.push({ ...future.brief.dueEvents[0], turnsUntilDue: -42 });
		expect(scopeDueEvents(old.ctx, old.brief).dueEvents).toEqual([]);
	});

	it('checks disclosure on the due row, actor, source, prerequisite and linked commitment', () => {
		for (const metadata of [{ sealed: true }, { revoked: true }, { fromPosition: 711 }, { untilPosition: 709 },
			{ audienceIds: ['queen'] }, { branchId: 'west' }, { originalMetadata: { branchId: 'west' } },
			{ validToTurn: 340 }, { povCharacter: 'queen' }, { originalMetadata: { nonCanon: true } }]) {
			for (const target of ['candidate', 'actor', 'source', 'prerequisite', 'agreement source']) {
				const {ctx, row, brief} = pending({ metadata: { agreementId: 'fire', prerequisiteEventIds: ['cup'] } });
				ctx.agreements[0].sourceEntryIds = ['feast_703'];
				expect(scopeDueEvents(ctx, brief).dueEvents).toHaveLength(1);
				if (target === 'candidate') Object.assign(row.metadata, metadata);
				if (target === 'actor') ctx.entities[1].metadata = metadata;
				if (target === 'source') ctx.recentEntries[3].metadata = metadata;
				if (target === 'prerequisite') ctx.events[0].metadata = metadata;
				if (target === 'agreement source') ctx.recentEntries[1].metadata = metadata;
				expect(scopeDueEvents(ctx, brief).dueEvents, target + JSON.stringify(metadata)).toEqual([]);
			}
		}
	});

	it('does not treat an incentive as a decision, even with an existing due row', () => {
		const { ctx, brief, row } = pending({ type: 'betrayal', metadata: { sourceType: 'turn_timeline_event' },
			body: 'Perhaps the steward will betray them for gold.' });
		ctx.recentEntries[3].content = row.body;
		expect(scopeDueEvents(ctx, brief).dueEvents).toEqual([]);
		row.body = brief.dueEvents[0].body = ctx.recentEntries[3].content = 'The steward vows to hand the gate to his rival tomorrow.';
		expect(scopeDueEvents(ctx, brief).dueEvents).toHaveLength(1);
	});
});

describe('post-turn evidence for a queued event', () => {
	const evidenceSpan = 'The ship leaves for Asshai';
	const realized = { id: voyage.id, outcome: 'realized' as const, evidenceSpan };
	const unclear = { id: voyage.id, outcome: 'uncertain', evidenceSpan: '' };
	it('passes a direct departure and withholds exact quotes from a different subject or a hypothetical', () => {
		expect(guardDueFeedback([voyage], [realized], evidenceSpan + ' at noon.')).toEqual([realized]);
		for (const sentence of [evidenceSpan + ' tomorrow.', evidenceSpan + ' if the rain stops.',
			evidenceSpan + ' when the seal arrives.', evidenceSpan + '?', '“' + evidenceSpan + ',” she reports.',
			'Perhaps ' + evidenceSpan + '.', 'I heard ' + evidenceSpan + '.', 'Yesterday ' + evidenceSpan + '.']) {
			expect(guardDueFeedback([voyage], [realized], sentence), sentence).toEqual([unclear]);
		}
		for (const text of ['The ship is ready for Asshai.', 'Khiara IV notices Aruaria turn.', 'Aureon tells Aruaria and Mhea that two glass candles work.']) {
			expect(guardDueFeedback([voyage], [{ ...realized, evidenceSpan: text }], text)).toEqual([unclear]);
		}
	});

	it('requires the correct direction and a real departure in the whole source sentence', () => {
		for (const text of ['The ship leaves Asshai for Leng Ma.', 'Aureon leaves the Asshai map on the table.',
			'The ship leaves the Asshai berth but stays in port.', 'The ship leaves for Asshai next week.',
			'Aureon leaves for Asshai in a dream.', 'The ship leaves for Asshai in two weeks.',
			'Aruaria leaves the feast and takes an Asshai silk scarf.', 'The captain imagines the ship leaves for Asshai.',
			'The ship leaves for Asshai, according to the steward.', 'The ship leaves for Asshai Bay.']) {
			expect(guardDueFeedback([voyage], [{...realized, evidenceSpan:text}], text), text).toEqual([unclear]);
			if (text.startsWith(evidenceSpan)) expect(guardDueFeedback([voyage], [realized], text), text).toEqual([unclear]);
		}
		for (const text of ['The ship leaves for Asshai at noon.', 'The ship left for Asshai at noon.']) {
			const feedback = {...realized, evidenceSpan:text};
			expect(guardDueFeedback([voyage], [feedback], text)).toEqual([feedback]);
		}
	});

	it('keeps faction signals separate and reports each candidate under its own ID', () => {
		const cue = factionCueCandidate({ sourceKey: 'fee', title: 'Levies', logline: 'A ferryman changes his prices.' });
		const signal = { id: cue.id, outcome: 'signal' as const, evidenceSpan: 'The ferryman erases an old price.' };
		const narration = evidenceSpan + '. ' + signal.evidenceSpan;
		expect(guardDueFeedback([voyage, cue], [signal], narration)).toEqual([unclear, signal]);
		expect(guardDueFeedback([voyage, cue], [realized, signal, { ...signal, id: 'other' }], narration)).toEqual([realized, signal]);
		expect(guardDueFeedback([cue], [{ ...signal, outcome: 'realized' }], narration)).toEqual([{ ...unclear, id: cue.id }]);
		expect(guardDueFeedback([voyage], [realized, { ...realized, outcome: 'deferred' }], narration)).toEqual([unclear]);
		expect(guardDueFeedback([voyage], [{ ...realized, outcome: 'deferred' }], narration)).toEqual(minimal.dueEventFeedback);
		expect(guardDueFeedback([{ ...voyage, status: 'cancelled' }], [realized], narration)).toEqual([]);
	});
});
