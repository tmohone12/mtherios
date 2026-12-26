import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '$lib/server/db/client';
import { MutationError } from './mutationSafety';
import { cancelAssistantBatchInTransaction } from './assistantBatchPlan';

const payloadSchema = z.object({ batchId: z.string().min(1).max(200), childId: z.string().min(1).max(200) }).passthrough();
export const retiredAssistantBatchError = 'Batch authoring is retired; the leftover job was cancelled without a provider call or content edit.';

/**
 * Phase 1: keep the job type claimable so old queued/running rows drain. Never call a provider,
 * retry, charge or edit content; validate stored ownership, cancel only planned/running batches
 * and fail the job as non-retryable.
 */
export async function processAssistantBatchJob(job: { projectId: string; payload: Record<string, unknown> }): Promise<never> {
  const retired = new Error(retiredAssistantBatchError);
  Object.assign(retired, { retryable: false });
  try {
    const parsed = payloadSchema.safeParse(job.payload);
    if (!parsed.success) throw new MutationError('INVALID_FIELD', 'Leftover batch job payload is invalid.');
    const { batchId, childId } = parsed.data;
    await getDb().transaction(async tx => {
      await tx.execute(sql`select id from shelves where id=${job.projectId} for update`);
      const [owned] = await tx.execute(sql`select b.status,b.project_id,b.game_id from assistant_batches b
        join assistant_batch_children c on c.batch_id=b.id
        where b.id=${batchId} and b.project_id=${job.projectId} and c.id=${childId} for update of b,c`);
      if (!owned) throw new MutationError('SCOPE_DENIED', 'Leftover batch job does not match its stored project, batch or child.');
      if (owned.status === 'planned' || owned.status === 'running') {
        const scope = { projectId: String(owned.project_id), ...(owned.game_id ? { gameId: String(owned.game_id) } : {}) };
        await cancelAssistantBatchInTransaction(tx, batchId, scope);
      }
    });
  } catch (error) {
    if (error instanceof MutationError || error instanceof z.ZodError || error instanceof SyntaxError) throw retired;
    throw error;
  }
  throw retired;
}
