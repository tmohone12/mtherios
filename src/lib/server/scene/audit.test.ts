import { describe, expect, it } from 'vitest';
import { feast } from '../evals/jadeCup';
import { auditCharacters } from './audit';
import { compileCharacterLibrary, validateReviewedBinding } from './profiles';

describe('characters audit --dry-run', () => {
	it('returns stable handles for review without moving a garment, changing a goal or revealing story text', () => {
		const { ctx } = feast();
		const before = structuredClone(ctx);
		const result = auditCharacters(ctx);
		expect(result).toMatchObject({ dryRun: true, storyId: ctx.story.id, revision: ctx.story.serverVersion });
		expect(result.issues).toEqual(expect.arrayContaining([
			expect.objectContaining({ kind: 'alias_collision', entityIds: ['hall_ma', 'hall_yi'] }),
			expect.objectContaining({ kind: 'wardrobe', entityIds: ['aruaria'], field: 'state.appearance' }),
			expect.objectContaining({ kind: 'stale_goal', sources: expect.arrayContaining(['entity:mhea#state.goals[0]', 'event:cup']) }),
		]));
		expect(result.issues).toHaveLength(3);
		expect(result.issues.every(issue => issue.action === 'review')).toBe(true);
		expect(JSON.stringify(result)).not.toMatch(/crimson|dirk|privacy|glass candles|jade cup|white silk|ten thousand/i);
		expect(ctx).toStrictEqual(before);
		expect(auditCharacters({ ...ctx, entities: [...ctx.entities].reverse() })).toStrictEqual(result);
	});

	it('compares like claims only, keeping holders, doubts, witnesses and historical knowledge apart', () => {
		const { ctx } = feast();
		const actor = ctx.entities.find(row => row.id === 'aruaria')!;
		actor.state.eventMemory = { knows: ['Perhaps two glass candles work.'], saw: ['two glass candles work'], knew: ['two glass candles work'] };
		const duplicates = () => auditCharacters(ctx).issues.filter(row => row.kind === 'duplicate_fact');
		expect(duplicates()).toEqual([]);
		actor.state.eventMemory = { knows: [' Two   glass candles work! ', 'Two glass candles work.'] };
		expect(duplicates()).toMatchObject([{
			entityIds: ['aruaria'], sources: [
				'entity:aruaria#state.eventMemory.knows[0]', 'entity:aruaria#state.eventMemory.knows[1]', 'entity:aruaria#state.knownFacts[0]',
			],
		}]);
	});

	it('uses evidence from the requested revision only and never upgrades a proposed rite', () => {
		const { ctx } = feast();
		const event = ctx.events[0];
		for (const changed of [
			{ status: 'scheduled' }, { storyId: 'foreign' }, { serverVersion: 34 }, { occurredTurn: 358 },
			{ visibility: 'secret' }, { metadata: { sealed: true } }, { metadata: { branchId: 'other' } },
			{ body: 'Aureon proposed that he and Aruaria should marry.' }, { sourceEntryIds: [] },
		]) {
			expect(auditCharacters({ ...ctx, events: [{ ...event, ...changed }] }).issues.map(item => item.kind)).not.toContain('stale_goal');
		}
		expect(auditCharacters({ ...ctx, retractedSourceIds: ['feast_707'] }).issues.map(item => item.kind)).not.toContain('stale_goal');
	});

	it('compares the same rite, not every marriage involving the two participants', () => {
		const { ctx } = feast();
		const conflicts = () => auditCharacters(ctx).issues.filter(issue => issue.kind === 'conflicting_rite');
		expect(conflicts()).toEqual([]);
		ctx.events[0].metadata = { agreementId: 'fire' };
		expect(conflicts()).toMatchObject([{ sources: ['agreement:fire', 'event:cup'] }]);
		ctx.agreements[0].status = 'fulfilled';
		expect(conflicts()).toEqual([]);
	});

	it('does not reveal sealed actors via alias collisions, dangling references or profile notes', () => {
		const { ctx, library } = feast();
		const secret = ctx.entities.find(row => row.id === 'queen')!;
		secret.visibility = 'secret';
		secret.state.aliases = ['Aruaria'];
		const reviewed = validateReviewedBinding(compileCharacterLibrary(library.xml), {
			entityId: secret.id, reviewed: true, refs: [], personal: [{ id: 'private', topics: ['oath'], text: 'Forbidden name.', visibility: 'holder_only' }],
		});
		const result = auditCharacters(ctx, [reviewed]);
		expect(result.issues.filter(issue => issue.kind === 'uncertain_mapping')).toMatchObject([{ sources: ['binding:0'], entityIds: [] }]);
		expect(JSON.stringify(result)).not.toMatch(/queen|forbidden|khiara|holder_only/i);
		expect(result.issues.filter(issue => issue.kind === 'alias_collision')).toHaveLength(1);
	});
});
