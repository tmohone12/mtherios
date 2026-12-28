import { sql } from 'drizzle-orm';
import type { getDb } from '../db/client';
import { turnStateSourceFingerprint } from '../jobs/outbox';
import type { ApplyTurnUpdateInput } from '../turn/patchValidator';
import type { ClassifierPrior } from './classifier';
import { visibleMetadata } from './selection';
import { isParallelPovEntry, parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';
import { asRecord } from '../values';

type Executor = Pick<ReturnType<typeof getDb>, 'execute'>;
type Pair = { id:string; type:string; content:string; parentId:string|null; branchId?:string|null;
	position?:number; metadata?:Record<string,unknown>|null };

/** persistTurnEntries always writes a primary branch pair, including /pov.
 * Compare both sources again under lock, even when only feedback will apply. */
export function validScenePair(player:Pair, narrator:Pair, revision:unknown) {
	const parallel = isParallelPovEntry(player);
	const thought = player.metadata?.actionType==='think';
	if (thought !== (narrator.metadata?.actionType==='think')) return false;
	if (parallel) {
		const request=parseParallelPovCommand(player.content);
		if (!request || ![player,narrator].every(row=>{
			const saved=asRecord(row.metadata?.parallelPov);
			return saved.character===request.character && (saved.direction ?? null)===request.direction;
		})) return false;
	}
	const canonical = (row:Pair) => {
		const metadata = row.metadata ?? {};
		return row.branchId == null && metadata.actionType !== 'ooc' && metadata.narrativeMode !== 'ooc'
			// The history filter hides thoughts from other people. It must
			// not prevent the current thought's own turn from finishing.
			&& visibleMetadata(parallel ? {...metadata,parallelPov:undefined,narrativeMode:undefined,actionType:undefined}
				: thought ? {...metadata,actionType:undefined} : metadata);
	};
	return typeof revision==='number' && Number.isSafeInteger(revision) && narrator.metadata?.scenePriorRevision===revision
		&& player.type==='user_action' && narrator.type==='narration' && player.parentId==null && narrator.parentId===player.id
		&& Number.isSafeInteger(player.position) && narrator.position === player.position! + 1
		&& isParallelPovEntry(narrator)===parallel && canonical(player) && canonical(narrator);
}

export async function saveScenePacket(tx:Executor, input:{
	storyId:string; playerEntryId:string; assistantEntryId:string; playerText:string; narration:string;
	turnVersion:number; position:number; prior:ClassifierPrior; selection:unknown;
}) {
	const {storyId, playerEntryId, assistantEntryId, prior} = input;
	if (prior.storyId !== storyId || prior.revision + 1 !== input.turnVersion) {
		throw new Error('Scene changed during narration. Prepare the turn again.');
	}
	const fingerprint = turnStateSourceFingerprint(input.playerText,input.narration);
	await tx.execute(sql`insert into scene_turn_packets
		(story_id,entry_id,player_id,source_position,prior_revision,source_hash,prior_values,selection)
		values (${storyId},${assistantEntryId},${playerEntryId},${input.position},${prior.revision},${fingerprint},
		${JSON.stringify(prior)}::jsonb,${JSON.stringify(input.selection)}::jsonb)`);
}

export async function loadScenePrior(db: Executor, storyId:string, entryId:string, playerText:string, narration:string) {
	const [row] = await db.execute(sql`select prior_values, prior_revision from scene_turn_packets p
		join stories s on s.id=p.story_id and s.server_version=p.prior_revision+1
		join story_entries a on a.id=p.player_id and a.story_id=p.story_id and a.position=p.source_position and a.branch_id is null
		join story_entries b on b.id=p.entry_id and b.story_id=p.story_id and b.position=p.source_position+1 and b.branch_id is null
			and b.parent_id=a.id and b.metadata->>'scenePriorRevision'=p.prior_revision::text
		where p.story_id=${storyId} and p.entry_id=${entryId} and p.primary_applied and not p.state_applied
		and p.source_hash=${turnStateSourceFingerprint(playerText,narration)}`);
	const prior = row?.prior_values as ClassifierPrior | undefined;
	if (!prior || prior.storyId !== storyId || prior.revision !== row.prior_revision) {
		return undefined;
	}
	return prior;
}

export async function closeEmptySceneOperation(tx:Executor, storyId:string, entryId:string, revision:number, sourceHash:string, sourcePosition:number) {
	const [closed] = await tx.execute(sql`update scene_turn_packets set state_applied=true
		where story_id=${storyId} and entry_id=${entryId} and prior_revision=${revision}
		and source_position=${sourcePosition-1} and primary_applied and not state_applied and source_hash=${sourceHash} returning entry_id`);
	if (!closed) throw new Error('Stale or already applied scene operation.');
}

/** Called with the story already locked. Claim and reducers commit or roll back together.
 * A deferred job gets the one remaining state slot after the primary clock/header apply. */
export async function claimSceneOperation(tx:Executor, input:ApplyTurnUpdateInput, version:number, entries: Pair[]) {
	const player = entries.find(e => e.id === input.playerEntryId && e.type === 'user_action');
	const narrator = entries.find(e => e.id === input.assistantEntryId && e.type === 'narration');
	const supplemental = input.mode === 'supplemental';
	const revision = version - (supplemental ? 2 : 1);
	if (!player || !narrator || !validScenePair(player,narrator,revision) || version !== input.serverVersion
		|| input.narration !== narrator.content) throw new Error('Stale scene source pair.');
	const hash = turnStateSourceFingerprint(player.content,narrator.content);
	const [claimed] = await tx.execute(sql`update scene_turn_packets set primary_applied=true,
		state_applied=${supplemental || !input.sceneDeferred}
		where story_id=${input.storyId} and entry_id=${narrator.id} and player_id=${player.id} and source_hash=${hash}
		and prior_revision=${revision} and source_position=${player.position}
		and primary_applied=${supplemental} and state_applied=false returning entry_id`);
	if (!claimed) throw new Error('Stale or already applied scene operation.');
}
