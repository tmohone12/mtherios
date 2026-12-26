import { sql } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { MutationError } from './mutationSafety';

type BatchDb = ReturnType<typeof getDb>;
type BatchTx = Parameters<Parameters<BatchDb['transaction']>[0]>[0];

export async function readAssistantBatchPlan(batchId: string, scope: { projectId: string; gameId?: string }) {
  const [batch] = await getDb().execute(sql`select id,run_id,call_id,project_id,game_id,type_id,type_revision,objective,instructions,
    allowed_fields,sample,model,budget,status,created_at,updated_at from assistant_batches
    where id=${batchId} and project_id=${scope.projectId} and game_id is not distinct from ${scope.gameId ?? null}`);
  if (!batch) throw new MutationError('SCOPE_DENIED', 'Assistant batch not found in this scope.');
  const children = await getDb().execute(sql`select id,ordinal,status,usage,report,error,started_at,finished_at from assistant_batch_children where batch_id=${batchId} order by ordinal`);
  const targets = await getDb().execute(sql`select item_id,child_id,expected_revision,status,committed_revision,result,error from assistant_batch_targets where batch_id=${batchId} order by item_id`);
  return { batch, children, targets };
}

export async function cancelAssistantBatch(batchId: string, scope: { projectId: string; gameId?: string }) {
  await getDb().transaction(tx => cancelAssistantBatchInTransaction(tx, batchId, scope));
  return readAssistantBatchPlan(batchId, scope);
}

export async function cancelAssistantBatchInTransaction(tx: BatchTx, batchId: string, scope: { projectId: string; gameId?: string }) {
    await tx.execute(sql`select id from shelves where id=${scope.projectId} for update`);
    const [batch] = await tx.execute(sql`select status from assistant_batches where id=${batchId} and project_id=${scope.projectId}
      and game_id is not distinct from ${scope.gameId ?? null} for update`);
    if (!batch) throw new MutationError('SCOPE_DENIED', 'Assistant batch not found in this scope.');
    if (batch.status === 'cancelled' || batch.status === 'completed') return;
    if (batch.status !== 'planned' && batch.status !== 'running')
      throw new MutationError('REVISION_CONFLICT', 'Assistant batch cannot be cancelled in this state.');
    await tx.execute(sql`update assistant_batches set status='cancelled',updated_at=now() where id=${batchId}`);
    await tx.execute(sql`update assistant_batch_children set status='cancelled',finished_at=now(),updated_at=now()
      where batch_id=${batchId} and status in ('pending','running')`);
    await tx.execute(sql`update assistant_batch_targets set status='cancelled',updated_at=now()
      where batch_id=${batchId} and status in ('pending','running')`);
    await tx.execute(sql`update backend_jobs set status='failed',last_error='Assistant batch cancelled.',updated_at=now()
      where project_id=${scope.projectId} and type='assistant_batch_child'
        and payload->>'batchId'=${batchId} and status in ('queued','retry')`);
}

/**
 * Phase 1 retirement: any leftover planned or running batch in this conversation is cancelled
 * in its stored project/game scope. Each batch is isolated so one failure cannot stop the rest.
 */
export async function retireAssistantBatchesInConversation(scope: { projectId: string; gameId?: string; conversationId: string }) {
  const db = getDb();
  const rows = await db.execute(sql`select b.id,b.project_id,b.game_id from assistant_batches b join assistant_runs r on r.id=b.run_id
    where r.conversation_id=${scope.conversationId} and b.project_id=${scope.projectId}
      and b.game_id is not distinct from ${scope.gameId ?? null} and b.status in ('planned','running')
    order by b.created_at,b.id limit 100`);
  for (const row of rows) {
    const batchId = String(row.id);
    const batchScope = { projectId: String(row.project_id), ...(row.game_id ? { gameId: String(row.game_id) } : {}) };
    try {
      await db.transaction(tx => cancelAssistantBatchInTransaction(tx, batchId, batchScope));
    } catch (error) {
      console.error(`[assistant] could not retire leftover batch ${batchId}:`, error instanceof Error ? error.message : String(error));
    }
  }
}
