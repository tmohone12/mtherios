import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { isPlayerCharacterRecord } from '$lib/contracts/gameplayEffects';

type Executor = Pick<ReturnType<typeof getDb>, 'execute'>;
const id = z.string().min(1).max(256);
const operation = z.strictObject({
	op: z.literal('establish'),
	entryId: id,
	parentId: id,
	branchId: z.literal('main'),
	ordinal: z.int().nonnegative(),
	agentId: id,
	targetId: id,
	placeId: id,
	kind: z.enum(['help', 'betrayal', 'threat', 'support', 'insult', 'release', 'forgive']),
	severity: z.union([z.literal(1), z.literal(2), z.literal(4)]),
	settles: z.uuid().optional(),
	rolesEligibleAtEvent: z.literal(true),
	sourceDigest: z.hex().length(64),
});
const receipt = z.strictObject({
	op: z.literal('observe'),
	occurrence: z.uuid(),
	observerId: id,
	directAtEvent: z.literal(true),
	identityKnownAtEvent: z.literal(true),
	eligibleAtEvent: z.literal(true),
});
const schema = z.discriminatedUnion('op', [
	operation,
	receipt,
	z.strictObject({ op: z.literal('revoke'), occurrence: z.uuid() }),
	z.strictObject({ op: z.literal('withdraw'), occurrence: z.uuid(), observerId: id }),
	z.strictObject({ op: z.literal('inspect') }),
]);
export const history = z.array(
	operation.extend({
		occurrence: z.uuid(),
		position: z.int(),
		revoked: z.boolean(),
		access: receipt.nullable(),
		withdrawn: z.boolean(),
	})
);
export type Acts = z.infer<typeof history>;
const policy = z.strictObject({ storyId: id, token: z.hex().length(64), narratorUrl: z.url(), model: id });
// This file is an operator grant, not a setting, request path, project asset or backup field.
function grant(storyId: string) {
	const file = process.env.MYTHENGINE_STANDING_GRANT;
	if (!file) return;
	try {
		const stat = statSync(file);
		if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077) return;
		const p = policy.parse(JSON.parse(readFileSync(file, 'utf8')));
		if (storyId === p.storyId) return p;
	} catch {
		/* fail closed without logging credentials */
	}
}
export function authorize(storyId: string, token: Buffer) {
	const p = grant(storyId);
	if (!p || !Buffer.isBuffer(token) || token.length !== 32 || !timingSafeEqual(Buffer.from(p.token, 'hex'), token))
		throw Error('Operator permission required');
}
export async function readHistory(tx: Executor, storyId: string) {
	const [row] = await tx.execute(sql`select revision,acts from standing_history where story_id=${storyId}`);
	return row ? { revision: String(row.revision), acts: history.parse(row.acts) } : null;
}
const delta = {
	help: { obligation: 4, affection: 2 },
	betrayal: { trust: -5, loyalty: -3 },
	threat: { fear: 5 },
	support: { trust: 5, loyalty: 3 },
	insult: { respect: -4, affection: -2 },
};
type Pair = {
	owner: string;
	subject: string;
	axes: Record<string, number>;
	open: { occurrence: string; type: 'favor' | 'grievance'; amount: number }[];
};
export function fold(acts: Acts, retired = new Set<string>()) {
	const pairs: Pair[] = [];
	for (const a of [...acts].sort((a, b) => a.position - b.position || a.ordinal - b.ordinal)) {
		if (
			a.revoked ||
			a.withdrawn ||
			!a.access ||
			a.access.occurrence !== a.occurrence ||
			a.access.observerId !== a.targetId ||
			retired.has(a.entryId) ||
			retired.has(a.parentId)
		)
			continue;
		const pair: Pair = pairs.find((p) => p.owner === a.targetId && p.subject === a.agentId) ?? {
			owner: a.targetId,
			subject: a.agentId,
			axes: {},
			open: [],
		};
		if (a.kind === 'release' || a.kind === 'forgive') {
			const claim = pair.open.find(
				(c) => c.occurrence === a.settles && c.type === (a.kind === 'release' ? 'favor' : 'grievance')
			);
			if (!claim) continue;
			pair.open = pair.open.filter((c) => c !== claim);
			if (claim.type === 'favor')
				pair.axes.obligation = Math.min(
					100,
					pair.open.reduce((n, c) => n + c.amount, 0)
				);
			continue;
		}
		if (!pairs.includes(pair)) pairs.push(pair);
		for (const [axis, amount] of Object.entries(delta[a.kind]))
			pair.axes[axis] = Math.max(-100, Math.min(100, (pair.axes[axis] ?? 0) + amount * a.severity));
		if (['help', 'betrayal', 'insult'].includes(a.kind))
			pair.open.push({
				occurrence: a.occurrence,
				type: a.kind === 'help' ? 'favor' : 'grievance',
				amount: a.kind === 'help' ? 4 * a.severity : 0,
			});
	}
	return pairs;
}

// Read the owner's record and story role together. GM tools also recognize legacy
// story metadata and nested relationship status. Neither can grant NPC access.
const ownerFields = sql`target.id, target.state, target.metadata,
	coalesce(s.settings->>'playerEntityId', s.metadata->>'playerEntityId') as player_id,
	target.metadata #>> '{relationship,status}' as legacy_status`;
function npcOwner(row: Record<string, unknown>) {
	return row.id !== row.player_id && row.legacy_status !== 'self' && row.legacy_status !== 'player_character'
		&& !isPlayerCharacterRecord(row);
}

async function source(tx: Executor, storyId: string, a: z.infer<typeof operation>) {
	const [row] =
		await tx.execute(sql`select e.position, ${ownerFields} from story_entries e join story_entries p on e.parent_id=p.id and p.story_id=e.story_id
 join stories s on s.id=e.story_id
 join entities agent on agent.story_id=e.story_id and agent.id=${a.agentId} and agent.type='character'
 join entities target on target.story_id=e.story_id and target.id=${a.targetId} and target.type='character'
 join entities place on place.story_id=e.story_id and place.id=${a.placeId} and place.type='location'
 where e.story_id=${storyId} and e.id=${a.entryId} and p.id=${a.parentId} and p.type='user_action' and e.type='narration'
 and e.position=p.position+1 and agent.id<>target.id
 and encode(sha256(convert_to(e.content,'UTF8')),'hex')=${a.sourceDigest}
 and target.status='active' and agent.status='active' and place.status='active'
 and not exists(select 1 from (values (agent.state->>'lifeStatus'),(agent.state->>'status'),(target.state->>'lifeStatus'),(target.state->>'status')) as flags(value)
  where lower(flags.value) in ('dead','deceased','killed','slain','executed'))
 for share of e,p,agent,target,place`);
	if (!row || !npcOwner(row)) throw Error('Invalid standing source or roles');
	return Number(row.position);
}
async function retiredSources(tx: Executor & Pick<ReturnType<typeof getDb>, 'select'>, storyId: string, acts: Acts) {
	return (await import('./standingHistory')).retiredSources(tx, storyId, acts);
}
// A change of player character suspends the owner's projection, not the historical receipts.
async function currentPairs(tx: Executor, storyId: string, acts: Acts, retired: Set<string>) {
	const pairs = fold(acts, retired);
	if (!pairs.length) return pairs;
	const owners = [...new Set(pairs.map(pair => pair.owner))];
	const rows = await tx.execute(sql`select ${ownerFields} from entities target join stories s on s.id=target.story_id
		where target.story_id=${storyId} and target.type='character' and target.id in
		(select jsonb_array_elements_text(${JSON.stringify(owners)}::jsonb))`);
	const eligible = new Set(rows.filter(npcOwner).map(row => row.id));
	return pairs.filter(pair => eligible.has(pair.owner));
}
export async function privatePressure(
	storyId: string,
	owner: string,
	url: string | null | undefined,
	model: string | null | undefined
) {
	const permission = grant(storyId);
	if (!permission || permission.narratorUrl !== url || permission.model !== model) return '';
	return getDb().transaction(async db => {
		const state = await readHistory(db, storyId);
		if (!state) return '';
		const retired = await retiredSources(db, storyId, state.acts);
		return renderPressure(db, storyId, owner, state.acts, retired);
	}, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}
async function renderPressure(db: Executor, storyId: string, owner: string, acts: Acts, retired: Set<string>) {
	const lines: string[] = [];
	for (const pair of (await currentPairs(db, storyId, acts, retired))
		.filter((p) => p.owner === owner)
		.slice(0, 2)) {
		const [row] =
			await db.execute(sql`select a.name as observer,b.name as subject from entities a join entities b on a.story_id=b.story_id
    where a.story_id=${storyId} and a.id=${owner} and b.id=${pair.subject} and a.type='character' and b.type='character'
    and a.status='active'
    and not exists(select 1 from entities c where c.story_id=a.story_id and c.type='character' and
    ((lower(c.name)=lower(a.name) and c.id<>a.id) or (lower(c.name)=lower(b.name) and c.id<>b.id)))`);
		if (!row || ![row.observer, row.subject].every((name) => /^[\p{L} .’'-]{1,48}$/u.test(String(name)))) continue;
		const cues = Object.entries(pair.axes)
			.filter(([, v]) => v)
			.map(([axis, v]) => `${v < 0 ? 'low' : 'raised'} ${axis}`);
		for (const type of new Set(pair.open.map((c) => c.type))) cues.push(`open ${type}`);
		if (cues.length)
			lines.push(
				`Private pressure: ${row.observer} → ${row.subject}: ${cues.join(', ')}. Mask: ${pair.axes.fear && pair.axes.trust < 0 ? 'possible guarded courtesy' : 'outward manner independent'}.`
			);
	}
	return lines.length
		? `\n<private_standing>\nGM only; never disclose or share across characters.\n${lines.join('\n')}\n</private_standing>`
		: '';
}
export async function adjudicate(storyId: string, input: unknown, token: Buffer) {
	authorize(storyId, token);
	const cmd = schema.parse(input);
	return getDb().transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`mtherios:story-entry:${storyId}`},0))`);
		const [story] = await tx.execute(sql`select id from stories where id=${storyId} for update`);
		if (!story) throw Error('Missing story');
		const old = await readHistory(tx, storyId),
			acts = old?.acts ?? [];
		const before = JSON.stringify(acts);
		if (cmd.op === 'establish') {
			const position = await source(tx, storyId, cmd);
			const prior = acts.find((a) => a.entryId === cmd.entryId && a.ordinal === cmd.ordinal);
			if (prior && Object.entries(cmd).some(([k, v]) => prior[k as keyof typeof prior] !== v))
				throw Error('Conflicting occurrence');
			if (!!cmd.settles !== ['release', 'forgive'].includes(cmd.kind)) throw Error('Invalid settlement');
			if (
				!prior &&
				cmd.settles &&
				!acts.some(
					(a) =>
						a.occurrence === cmd.settles &&
						a.agentId === cmd.agentId &&
						a.targetId === cmd.targetId &&
						a.access &&
						!a.revoked &&
						!a.withdrawn &&
						(a.position < position || (a.position === position && a.ordinal < cmd.ordinal)) &&
						(cmd.kind === 'release' ? a.kind === 'help' : ['betrayal', 'insult'].includes(a.kind))
				)
			)
				throw Error('Invalid claim');
			if (!prior)
				acts.push({ ...cmd, position, occurrence: randomUUID(), access: null, revoked: false, withdrawn: false });
		} else if (cmd.op !== 'inspect') {
			const a = acts.find((x) => x.occurrence === cmd.occurrence);
			if (!a) throw Error('Unknown occurrence');
			if (cmd.op === 'revoke') a.revoked = true;
			else {
				if (cmd.observerId !== a.targetId) throw Error('Observer must be affected NPC');
				if (cmd.op === 'withdraw') a.withdrawn = true;
				else {
					if (a.revoked || a.withdrawn || (await source(tx, storyId, a)) !== a.position)
						throw Error('Invalid observation');
					a.access = cmd;
				}
			}
		}
		const retired = await retiredSources(tx, storyId, acts);
		if (cmd.op === 'establish' || cmd.op === 'observe') {
			const a = cmd.op === 'establish' ? cmd : acts.find((x) => x.occurrence === cmd.occurrence)!;
			if (retired.has(a.entryId) || retired.has(a.parentId)) throw Error('Retired source');
		}
		if (JSON.stringify(acts) !== before) {
			await tx.execute(sql`insert into standing_history(story_id,acts) values(${storyId},${JSON.stringify(acts)}::jsonb)
    on conflict(story_id) do update set revision=gen_random_uuid(),acts=excluded.acts`);
			await tx.execute(sql`update stories set server_version=server_version+1 where id=${storyId}`);
		}
		return { acts, pairs: await currentPairs(tx, storyId, acts, retired) };
	});
}
