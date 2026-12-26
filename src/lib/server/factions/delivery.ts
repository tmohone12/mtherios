import { isDeepStrictEqual } from 'node:util';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '$lib/server/db/client';
import { entities, factionResources, factions, stories } from '$lib/server/db/schema';
import { loadWorldClock, minutesPerDay } from '$lib/server/events/worldClock';
import { grainPool } from './reliefAdapter';

// faction_resources.amount is float4. Restrict whole units on BOTH sides of every write.
const stock = z.number().int().min(0).max(2 ** 24);
const quantity = stock.positive();
const id = z.string().trim().min(1).max(200);
const endpoint = z.strictObject({ factionId: id, locationId: id, lotId: id });
const schedule = { quantity, days: z.number().int().positive().max(3660), graceMinutes: z.number().int().nonnegative().max(527040) };
const keyed = { agreementId: id, key: id };
const reason = z.string().trim().min(1).max(500);
const agreement = z.strictObject({ ...keyed, action: z.literal('agree'), from: endpoint, to: endpoint,
	resource: z.literal('grain'), unit: id, defaultRule: z.literal('explicit-after-grace'), ...schedule });
const operations = [agreement,
	z.strictObject({ ...keyed, action: z.literal('deliver'), amount: quantity }),
	z.strictObject({ ...keyed, action: z.literal('renegotiate'), ...schedule, reason }),
	z.strictObject({ ...keyed, action: z.literal('default'), reason }),
	z.strictObject({ ...keyed, action: z.literal('cancel'), reason }),
	z.strictObject({ ...keyed, action: z.literal('reverse'), target: id, reason })
] as const;
export const deliveryCommand = z.discriminatedUnion('action', [...operations, z.strictObject({ agreementId: id, action: z.literal('read') })]);
const minute = z.number().int().nonnegative();
const pair = z.tuple([stock, stock]);
const receipt = z.strictObject({
	operation: z.discriminatedUnion('action', operations), minute, clockRevision: minute, serverVersion: minute,
	quantity, delivered: stock, dueMinute: minute, graceMinutes: minute, basis: z.string(),
	status: z.enum(['open', 'partial', 'defaulted', 'cancelled', 'fulfilled']),
	transfer: z.strictObject({ before: pair, after: pair, versions: z.tuple([minute, minute]) }).optional()
});
const journal = z.strictObject({ version: z.literal(1), history: z.array(receipt).min(1) });
type Receipt = z.infer<typeof receipt>;
type Tx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];

async function lockLots(tx: Tx, storyId: string, terms: z.infer<typeof agreement>) {
	const { from, to } = terms;
	const owners = await tx.select({ id: factions.id }).from(factions).where(and(eq(factions.storyId, storyId),
		inArray(factions.id, [from.factionId, to.factionId]))).orderBy(factions.id).for('share');
	const locations = [...new Set([from.locationId, to.locationId])];
	const places = await tx.select({ id: entities.id }).from(entities).where(and(eq(entities.storyId, storyId),
		eq(entities.type, 'location'), eq(entities.status, 'active'), inArray(entities.id, locations))).orderBy(entities.id).for('share');
	if (owners.length !== 2 || places.length !== locations.length || from.lotId === to.lotId) throw Error('Invalid parties or locations.');
	const rows = await tx.select().from(factionResources).where(and(eq(factionResources.storyId, storyId),
		inArray(factionResources.id, [from.lotId, to.lotId]))).orderBy(factionResources.id).for('update');
	return [from, to].map(side => {
		const row = rows.find(r => r.id === side.lotId);
		if (!row || row.factionId !== side.factionId || row.locationId !== side.locationId || row.kind !== terms.resource
			|| row.metadata.unit !== terms.unit || row.metadata.holding || row.visibility !== 'public' || row.status !== 'available'
			|| grainPool(row).total !== 0) throw Error('Unavailable or mismatched grain lot.');
		return { id: row.id, amount: stock.parse(row.amount), version: row.serverVersion };
	});
}

// A deadline is a read of the actual clock, not a scheduled event, social act or settlement.
function timing(state: Receipt, now: number, basis: string) {
	if (basis !== state.basis) return 'reanchored';
	return now < state.dueMinute ? 'before' : now === state.dueMinute ? 'due' : 'overdue';
}

export async function runDeliveryCommand(storyId: string, input: unknown) {
	const op = deliveryCommand.parse(input);
	const { agreementId } = op;
	return getDb().transaction(async tx => {
		const [story] = await tx.select().from(stories).where(eq(stories.id, storyId)).for('update');
		if (!story) throw Error('Unknown story.');
		const [row] = await tx.execute(sql`select payload from delivery_agreements where story_id=${storyId} and id=${agreementId} for update`);
		const history = row ? journal.parse(row.payload).history : [];
		const last = history.at(-1);
		const terms = history[0]?.operation ?? op;
		if (terms.action !== 'agree' || terms.agreementId !== agreementId) throw Error('Missing agreement.');
		const clock = await loadWorldClock(storyId, tx, story.currentWorldTime);
		const now = minute.parse(clock.minutes);
		// PostgreSQL jsonb reorders anchor keys on first persistence. Calendar fields
		// are already normalized by loadWorldClock, anchor fields are not.
		const basis = JSON.stringify([Object.entries(clock.anchor).sort(([a], [b]) => a.localeCompare(b)), clock.calendar]);
		const view = (state: Receipt, at: number, frame: string) => ({
			...state, agreementId, timing: timing(state, at, frame),
			outstanding: state.status === 'cancelled' ? 0 : state.quantity - state.delivered,
		});
		if (op.action === 'read') {
			if (!last) throw Error('Missing agreement.');
			const revised = history.map(r => r.operation).reverse().find(o => o.action === 'renegotiate');
			const currentTerms = { from: terms.from, to: terms.to, resource: terms.resource, unit: terms.unit,
				defaultRule: terms.defaultRule, quantity: last.quantity, graceMinutes: last.graceMinutes,
				days: revised?.days ?? terms.days, dueMinute: last.dueMinute };
			return { ...view(last, now, basis), terms: currentTerms, history, currentMinute: now };
		}
		const replay = history.find(r => r.operation.key === op.key);
		if (replay) {
			if (!isDeepStrictEqual(replay.operation, op)) throw Error('Conflicting operation key.');
			return view(replay, replay.minute, replay.basis);
		}
		const serverVersion = story.serverVersion + 1;
		const updatedAt = new Date().toISOString();
		const stamp = { operation: op, minute: now, serverVersion, clockRevision: clock.revision };
		let next: Receipt;
		if (op.action === 'agree' || op.action === 'renegotiate') {
			if (op.action === 'agree') {
				if (last) throw Error('Agreement already exists.');
				await lockLots(tx, storyId, terms);
			} else if (!last || last.status === 'cancelled' || last.status === 'fulfilled') throw Error('Cannot renegotiate.');
			const delivered = last?.delivered ?? 0;
			if (op.quantity <= delivered) throw Error('New terms must leave a positive balance.');
			next = { ...stamp, basis, quantity: op.quantity, delivered, status: delivered ? 'partial' : 'open',
				dueMinute: now + op.days * minutesPerDay(clock.calendar), graceMinutes: op.graceMinutes };
		} else {
			if (!last || last.status === 'cancelled' || (last.status === 'fulfilled' && op.action !== 'reverse')
				|| (last.status === 'defaulted' && op.action !== 'cancel')) throw Error('Agreement not open.');
			next = { ...last, ...stamp };
			delete next.transfer;
			if (op.action === 'cancel') next.status = 'cancelled';
			else if (op.action === 'default') {
				if (timing(last, now, basis) !== 'overdue' || now <= last.dueMinute + last.graceMinutes) throw Error('Not past grace.');
				next.status = 'defaulted';
			} else {
				const lots = await lockLots(tx, storyId, terms);
				const before = pair.parse(lots.map(l => l.amount));
				let delta: number;
				if (op.action === 'reverse') {
					if (last.operation.action !== 'deliver' || op.target !== last.operation.key || !last.transfer
						|| !isDeepStrictEqual(before, last.transfer.after) || lots.some(l => l.version !== last.serverVersion)) throw Error('Stale reversal.');
					delta = -last.operation.amount;
				} else delta = op.amount;
				next.delivered += delta;
				if (next.delivered > next.quantity) throw Error('Exceeds agreement.');
				const after = pair.parse([before[0] - delta, before[1] + delta]);
				next.transfer = { before, after, versions: [lots[0].version, lots[1].version] };
				next.status = next.delivered === next.quantity ? 'fulfilled' : next.delivered ? 'partial' : 'open';
				for (const [index, lot] of lots.entries()) {
					await tx.update(factionResources).set({ amount: after[index], serverVersion, updatedAt })
						.where(and(eq(factionResources.storyId, storyId), eq(factionResources.id, lot.id)));
				}
			}
		}
		const payload = JSON.stringify({ version: 1, history: [...history, receipt.parse(next)] });
		await tx.execute(sql`insert into delivery_agreements(story_id,id,payload) values (${storyId},${agreementId},${payload}::jsonb)
			on conflict (story_id,id) do update set payload=excluded.payload`);
		await tx.update(stories).set({ serverVersion, updatedAt }).where(eq(stories.id, storyId));
		return view(next, now, basis);
	});
}
