import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { sql } from 'drizzle-orm';
import { getDb, getSqlClient, closeDb } from '$lib/server/db/client';
import { runDueBackendJobs } from '$lib/server/jobs/processor';
import { recoverStaleBackendJobs } from '$lib/server/jobs/outbox';
import { catchUpQueuedJobs } from '$lib/server/jobs/turnJobs';
import { readAssistantConversation, reviewAssistantApproval, undoAssistantStoryApproval } from './assistantConversations';
import { executeAssistantTool } from './assistantTools';
import { writeContent, updateContent } from './content';
import { createCanonicalWorkspace, readCanonicalWorkspace } from './canonicalContent';
import type { CanonicalView } from '$lib/contracts/canonicalContent';
import { AGENT_RUNTIME_VERSION, createAgentRuntimeBudget } from './agentRuntime';
import type { NativeToolCall, ServerGenerationOptions, ServerGenerationResult } from '$lib/server/turn/provider';

const providerMock = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('$lib/server/turn/provider', async original => ({ ...await original<typeof import('$lib/server/turn/provider')>(), generateServerTextWithMetrics: providerMock.fn }));

const databaseUrl = process.env.MYTHENGINE_BATCH_RETIREMENT_TEST_DATABASE_URL;
const enabled = Boolean(databaseUrl && /batch_retirement_test/i.test(new URL(databaseUrl).pathname));
const integration = enabled ? it : it.skip;
let scratch = '';
if (enabled) {
  process.env.DATABASE_URL = databaseUrl;
  scratch = mkdtempSync(resolve(tmpdir(), 'myth-batch-retirement-'));
  writeFileSync(resolve(scratch, 'config.json'), JSON.stringify({ dataDir: resolve(scratch, 'data'), vaultDir: resolve(scratch, 'vaults'), logDir: resolve(scratch, 'logs') }));
  Object.assign(process.env, {
    MTHERIOS_CONFIG: resolve(scratch, 'config.json'),
    MTHERIOS_DATA_DIR: resolve(scratch, 'data'),
    MTHERIOS_VAULT_DIR: resolve(scratch, 'vaults'),
    MTHERIOS_LOG_DIR: resolve(scratch, 'logs'),
    MTHERIOS_TURN_JOBS: 'false',
  });
}

type Scope = { projectId: string; gameId: string | null; typeId: string; conversationId: string; messageId: string; runId: string; itemIds: string[]; suffix: string };
let counter = 0;
const tracked: string[] = [];
const trackedProfiles: string[] = [];
const db = () => getDb();
const delay = (ms: number) => new Promise(resolveDelay => setTimeout(resolveDelay, ms));
const query = async (statement: ReturnType<typeof sql>) => (await db().execute(statement)) as Array<Record<string, any>>;

async function createScope(options: { items?: number; withGame?: boolean; runStatus?: string; runResult?: unknown } = {}): Promise<Scope> {
  const suffix = randomUUID().slice(0, 10);
  const projectId = `shelf_batch_retire_${suffix}`;
  const gameId = options.withGame === false ? null : `story_batch_retire_${suffix}`;
  const typeId = `type_batch_retire_${suffix}`;
  const conversationId = `conv_batch_retire_${suffix}`;
  const messageId = `msg_batch_retire_${suffix}`;
  const runId = `run_batch_retire_${suffix}`;
  tracked.push(projectId);
  const profileId = `profile_batch_retire_${suffix}`;
  trackedProfiles.push(profileId);
  await db().execute(sql`insert into shelves(id,name,slug) values(${projectId},'Batch retirement fixture',${projectId})`);
  // A configured Authoring profile lets the parent baseline run its real batch worker instead of stopping at missing setup.
  await db().execute(sql`insert into model_profiles(id,name,provider_type,base_url,api_key_ref,model,context_window_tokens)
    values(${profileId},'Retirement fixture','openai','https://api.openai.com/v1','REPLAY_API_KEY','fixture-retired-model',128000)`);
  await db().execute(sql`insert into model_roles(role,profile_id,fallback_profile_ids) values('authoring',${profileId},'[]'::jsonb)
    on conflict(role) do update set profile_id=excluded.profile_id`);
  await db().execute(sql`insert into model_task_overrides(task_id,profile_id,enabled,parameters,metadata)
    values('batchAuthoring',${profileId},true,'{}'::jsonb,'{}'::jsonb),('assistant',${profileId},true,'{}'::jsonb,'{}'::jsonb)
    on conflict(task_id) do update set profile_id=excluded.profile_id,enabled=excluded.enabled`);
  if (gameId) await db().execute(sql`insert into stories(id,shelf_id,title) values(${gameId},${projectId},'Disposable retirement story')`);
  const definition = { fields: { notes: { kind: 'longtext', label: 'Notes' } }, layout: [], defaults: { notes: '' }, gmContextMode: 'searchable' };
  await db().execute(sql`insert into content_types(id,project_id,key,extension,name,definition) values(${typeId},${projectId},'gear','gear','Gear',${JSON.stringify(definition)}::jsonb)`);
  const itemIds: string[] = [];
  for (let index = 0; index < (options.items ?? 1); index += 1) {
    const itemId = `${projectId}_item_${index + 1}`;
    itemIds.push(itemId);
    await db().execute(sql`insert into content_items(id,project_id,game_id,type_id,title,slug,data,gm_context_mode,visibility,revision)
      values(${itemId},${projectId},${gameId},${typeId},${`Gear ${index + 1}`},${`gear-${index + 1}`},${JSON.stringify({ notes: 'original' })}::jsonb,'searchable','gm',1)`);
  }
  await db().execute(sql`insert into assistant_conversations(id,project_id,game_id) values(${conversationId},${projectId},${gameId})`);
  await db().execute(sql`insert into assistant_messages(id,conversation_id,role,content,status) values(${messageId},${conversationId},'user','Retire the old batch.','committed')`);
  await db().execute(sql`insert into assistant_runs(id,conversation_id,user_message_id,status,request_fingerprint,lease_until,result)
    values(${runId},${conversationId},${messageId},${options.runStatus ?? 'completed'},'fixture',null,${options.runResult ? JSON.stringify(options.runResult) : null}::jsonb)`);
  return { projectId, gameId, typeId, conversationId, messageId, runId, itemIds, suffix };
}

type SeedBatchTarget = { itemId?: string; status?: string; committedRevision?: number | null; result?: unknown; error?: string | null };
type SeedBatchOptions = {
  callId?: string;
  batchStatus?: string;
  childStatus?: string;
  childReport?: unknown;
  targets?: SeedBatchTarget[];
  job?: { id?: string; status?: string; lockedBy?: string | null; lockedAt?: string | null; attemptCount?: number; maxAttempts?: number; lastError?: string | null; payload?: unknown } | null;
  conversationId?: string;
  runId?: string;
};

async function seedBatch(scope: Scope, options: SeedBatchOptions = {}) {
  counter += 1;
  const batchId = `assistant_batch_retire_${scope.suffix}_${counter}`;
  const childId = `assistant_batch_child_retire_${scope.suffix}_${counter}`;
  const targetInputs: SeedBatchTarget[] = options.targets ?? scope.itemIds.map(itemId => ({ itemId }));
  const budget = { maxCostUsd: 10, inputUsdPerMillion: 1, outputUsdPerMillion: 2, maxOutputTokens: 4096 };
  await db().execute(sql`insert into assistant_batches(id,run_id,project_id,game_id,call_id,type_id,type_revision,objective,instructions,allowed_fields,sample,model,budget,status)
    values(${batchId},${options.runId ?? scope.runId},${scope.projectId},${scope.gameId},${options.callId ?? `call_${counter}`},${scope.typeId},1,'Update notes','Keep fields intact',${JSON.stringify(['notes'])}::jsonb,'{}'::jsonb,'fixture-retired-model',${JSON.stringify(budget)}::jsonb,${options.batchStatus ?? 'running'})`);
  await db().execute(sql`insert into assistant_batch_children(id,batch_id,ordinal,status,report)
    values(${childId},${batchId},0,${options.childStatus ?? 'pending'},${options.childReport ? JSON.stringify(options.childReport) : null}::jsonb)`);
  for (const target of targetInputs) {
    await db().execute(sql`insert into assistant_batch_targets(batch_id,item_id,child_id,expected_revision,status,committed_revision,result,error)
      values(${batchId},${target.itemId ?? scope.itemIds[0]},${childId},1,${target.status ?? 'pending'},${target.committedRevision ?? null},${target.result ? JSON.stringify(target.result) : null}::jsonb,${target.error ?? null})`);
  }
  let jobId: string | null = null;
  if (options.job) {
    jobId = options.job.id ?? `job_batch_retire_${scope.suffix}_${counter}`;
    const payload = options.job.payload ?? { batchId, childId };
    await db().execute(sql`insert into backend_jobs(id,project_id,story_id,type,payload,status,attempt_count,max_attempts,run_after,locked_by,locked_at,last_error,metadata)
      values(${jobId},${scope.projectId},null,'assistant_batch_child',${JSON.stringify(payload)}::jsonb,${options.job.status ?? 'queued'},${options.job.attemptCount ?? 0},${options.job.maxAttempts ?? 3},now()-interval '1 minute',${options.job.lockedBy ?? null},${options.job.lockedAt ?? null},${options.job.lastError ?? null},${JSON.stringify({ assistantBatchId: batchId, childId })}::jsonb)`);
  }
  return { batchId, childId, jobId, targetInputs };
}

const jobRow = async (id: string) => (await query(sql`select * from backend_jobs where id=${id}`))[0];
const batchRow = async (id: string) => (await query(sql`select * from assistant_batches where id=${id}`))[0];
const childRows = async (id: string) => query(sql`select * from assistant_batch_children where batch_id=${id} order by ordinal`);
const targetRows = async (id: string) => query(sql`select * from assistant_batch_targets where batch_id=${id} order by item_id`);
const itemRow = async (id: string) => (await query(sql`select * from content_items where id=${id}`))[0];
const revisionRows = async (id: string) => query(sql`select * from content_revisions where target_id=${id} order by revision`);

async function legacyApply(scope: Scope, batchId: string, childId: string, itemId: string, nextNotes: string, hold?: Promise<void>, ready?: () => void) {
  return getSqlClient().begin(async tx => {
    await tx`select id from shelves where id=${scope.projectId} for update`;
    const [batch] = await tx`select status from assistant_batches where id=${batchId} and project_id=${scope.projectId} for update`;
    const [child] = await tx`select status from assistant_batch_children where id=${childId} and batch_id=${batchId} for update`;
    const [target] = await tx`select status,expected_revision from assistant_batch_targets where batch_id=${batchId} and child_id=${childId} and item_id=${itemId} for update`;
    if (!batch || batch.status !== 'running' || !child || child.status !== 'running' || !target || !['pending', 'running'].includes(String(target.status))) {
      throw new Error('Batch or child stopped before this edit.');
    }
    const [item] = await tx`select * from content_items where id=${itemId} for update`;
    if (!item || Number(item.revision) !== Number(target.expected_revision)) throw new Error('Target revision moved.');
    const nextRevision = Number(item.revision) + 1;
    const [saved] = await tx`update content_items set data=${JSON.stringify({ notes: nextNotes })}::jsonb, revision=${nextRevision}, updated_at=now() where id=${itemId} returning *`;
    await tx`insert into content_revisions(id,project_id,target_kind,target_id,revision,prior_revision,type_revision,snapshot,actor,reason)
      values(${randomUUID()},${scope.projectId},'item',${itemId},${nextRevision},${Number(item.revision)},1,${JSON.stringify(saved)}::jsonb,${JSON.stringify({ role: 'batch', batchId, childId })}::jsonb,'Legacy apply fixture')`;
    await tx`update assistant_batch_targets set status='applied', committed_revision=${nextRevision}, result=${JSON.stringify({ changedFields: ['notes'] })}::jsonb, updated_at=now() where batch_id=${batchId} and item_id=${itemId}`;
    ready?.();
    if (hold) await hold;
    return saved;
  });
}

beforeEach(() => {
  providerMock.fn.mockReset();
  providerMock.fn.mockImplementation(async () => { throw new Error('Provider must not be called while retiring batch jobs.'); });
});
afterEach(async () => {
  if (!enabled) return;
  for (const projectId of tracked.splice(0)) {
    await db().execute(sql`delete from backend_jobs where project_id=${projectId}`);
    await db().execute(sql`delete from shelves where id=${projectId}`);
  }
  for (const profileId of trackedProfiles.splice(0)) {
    await db().execute(sql`delete from model_roles where profile_id=${profileId}`);
    await db().execute(sql`delete from model_task_overrides where profile_id=${profileId}`);
    await db().execute(sql`delete from model_profiles where id=${profileId}`);
  }
});
afterAll(async () => {
  if (!enabled) return;
  await closeDb();
  rmSync(scratch, { recursive: true, force: true });
});

describe('batch authoring retirement on PG16 synthetic legacy rows', () => {
  integration('P1/P2: an untyped claim retires a queued old child without provider calls, edits or overwriting a partial report', async () => {
    const scope = await createScope({ items: 10 });
    const edits = scope.itemIds.map((itemId, index) => ({ action: 'update', itemId, data: { notes: `Batch edit ${index + 1}` } }));
    // Three targets already applied with committed revisions; the child also carries a saved proposal.
    for (let index = 0; index < 3; index += 1) {
      const itemId = scope.itemIds[index];
      const data = { notes: `Batch edit ${index + 1}` };
      const [item] = await db().execute(sql`update content_items set data=${JSON.stringify(data)}::jsonb, revision=2, updated_at=now() where id=${itemId} returning *`);
      await db().execute(sql`insert into content_revisions(id,project_id,target_kind,target_id,revision,prior_revision,type_revision,snapshot,actor,reason)
        values(${randomUUID()},${scope.projectId},'item',${itemId},2,1,1,${JSON.stringify(item)}::jsonb,${JSON.stringify({ role: 'batch', batchId: 'later', childId: 'later' })}::jsonb,'seed')`);
    }
    const seeded = await seedBatch(scope, {
      batchStatus: 'running', childStatus: 'running',
      childReport: { providerAttempted: true, proposal: { edits } },
      targets: scope.itemIds.map((itemId, index) => index < 3
        ? { itemId, status: 'applied', committedRevision: 2, result: { changedFields: ['notes'] } }
        : { itemId }),
      job: { status: 'queued', payload: { batchId: 'placeholder', childId: 'placeholder' } },
    });
    // Fix the test batch/child ids used by the saved revisions' actor, then verify the handler retires the job.
    await db().execute(sql`update content_revisions set actor=${JSON.stringify({ role: 'batch', batchId: seeded.batchId, childId: seeded.childId })}::jsonb where target_id in (${scope.itemIds[0]},${scope.itemIds[1]},${scope.itemIds[2]}) and revision=2`);
    await db().execute(sql`update backend_jobs set payload=${JSON.stringify({ batchId: seeded.batchId, childId: seeded.childId })}::jsonb, metadata=${JSON.stringify({ assistantBatchId: seeded.batchId, childId: seeded.childId })}::jsonb where id=${seeded.jobId}`);
    const claimed = await runDueBackendJobs('worker_retire_p2', 5, null, undefined, scope.projectId);
    expect(providerMock.fn).not.toHaveBeenCalled();
    const job = await jobRow(seeded.jobId!);
    expect(job.status).toBe('failed');
    expect(claimed.failed.map(result => result.jobId)).toContain(seeded.jobId);
    expect(job.last_error).toMatch(/Batch authoring is retired/i);
    expect(job.metadata.lastFailure?.retryable).toBe(false);
    expect((await batchRow(seeded.batchId)).status).toBe('cancelled');
    expect((await childRows(seeded.batchId)).every(row => row.status === 'cancelled')).toBe(true);
    const targets = await targetRows(seeded.batchId);
    expect(targets.filter(row => row.status === 'applied')).toHaveLength(3);
    expect(targets.filter(row => row.status === 'cancelled')).toHaveLength(7);
    for (const itemId of scope.itemIds.slice(3)) expect(await revisionRows(itemId)).toHaveLength(0);
    for (const itemId of scope.itemIds.slice(0, 3)) expect((await itemRow(itemId)).data).toEqual({ notes: `Batch edit ${scope.itemIds.indexOf(itemId) + 1}` });
    const snapshot = await readAssistantConversation({ projectId: scope.projectId, gameId: scope.gameId, conversationId: scope.conversationId });
    const report = snapshot.messages.filter(message => message.role === 'assistant').at(-1)!;
    expect(report.content).toContain('cancelled. 10 targets: 3 applied, 0 conflicted, 0 failed, 0 skipped, 7 cancelled, 0 unfinished.');
    expect(report.content).toContain('Spot-checked 2 committed revisions');
    expect(report.source_refs).toHaveLength(2);
    expect(report.content).not.toMatch(/verified.*(?:item4|item5|item6|item7|item8|item9|item10)/);
  });

  integration('P1b: a leftover job whose payload does not match its stored project, batch or child fails retired without touching either batch', async () => {
    const victim = await createScope({ items: 1 });
    const other = await createScope({ items: 1 });
    const seeded = await seedBatch(victim, { batchStatus: 'running', childStatus: 'running' });
    const wrongJob = `job_batch_wrong_${victim.suffix}`;
    await db().execute(sql`insert into backend_jobs(id,project_id,story_id,type,payload,status,attempt_count,max_attempts,run_after,metadata)
      values(${wrongJob},${other.projectId},null,'assistant_batch_child',${JSON.stringify({ batchId: seeded.batchId, childId: seeded.childId })}::jsonb,'queued',0,3,now()-interval '1 minute','{}'::jsonb)`);
    const wrongChildJob = `job_child_wrong_${victim.suffix}`;
    await db().execute(sql`insert into backend_jobs(id,project_id,story_id,type,payload,status,attempt_count,max_attempts,run_after,metadata)
      values(${wrongChildJob},${victim.projectId},null,'assistant_batch_child',${JSON.stringify({ batchId: seeded.batchId, childId: 'not-a-child' })}::jsonb,'queued',0,3,now()-interval '1 minute','{}'::jsonb)`);
    await runDueBackendJobs('worker_retire_owner_other', 5, null, undefined, other.projectId);
    await runDueBackendJobs('worker_retire_owner_victim', 5, null, undefined, victim.projectId);
    expect(providerMock.fn).not.toHaveBeenCalled();
    for (const jobId of [wrongJob, wrongChildJob]) {
      const job = await jobRow(jobId);
      expect(job.status).toBe('failed');
      expect(job.last_error).toMatch(/Batch authoring is retired/i);
      expect(job.metadata.lastFailure?.retryable).toBe(false);
    }
    expect((await batchRow(seeded.batchId)).status).toBe('running');
    expect((await childRows(seeded.batchId))[0].status).toBe('running');
    expect((await targetRows(seeded.batchId))[0].status).toBe('pending');
    expect(await revisionRows(victim.itemIds[0])).toHaveLength(0);
  });

  integration('P3/P4: conversation read sweeps planned and running leftovers idempotently, leaves failed batches alone', async () => {
    const scope = await createScope({ items: 2 });
    const planned = await seedBatch(scope, { callId: 'planned', batchStatus: 'planned', childStatus: 'pending' });
    const running = await seedBatch(scope, { callId: 'running', batchStatus: 'running', childStatus: 'running', job: { status: 'queued' } });
    const failed = await seedBatch(scope, { callId: 'failed', batchStatus: 'failed', childStatus: 'failed', targets: scope.itemIds.map(itemId => ({ itemId, status: 'failed', error: 'old failure' })) });
    const beforeFailedTargets = await targetRows(failed.batchId);
    const first = await readAssistantConversation({ projectId: scope.projectId, gameId: scope.gameId, conversationId: scope.conversationId });
    for (const batch of [planned, running]) {
      expect((await batchRow(batch.batchId)).status).toBe('cancelled');
      expect((await childRows(batch.batchId)).every(row => row.status === 'cancelled')).toBe(true);
      expect((await targetRows(batch.batchId)).every(row => row.status === 'cancelled')).toBe(true);
    }
    expect((await batchRow(failed.batchId)).status).toBe('failed');
    expect(await targetRows(failed.batchId)).toEqual(beforeFailedTargets);
    expect((await jobRow(running.jobId!)).status).toBe('failed');
    expect((await jobRow(running.jobId!)).last_error).toMatch(/cancelled/i);
    expect(providerMock.fn).not.toHaveBeenCalled();
    const count = first.messages.length;
    const second = await readAssistantConversation({ projectId: scope.projectId, gameId: scope.gameId, conversationId: scope.conversationId });
    expect(second.messages).toHaveLength(count);
    expect((await batchRow(planned.batchId)).status).toBe('cancelled');
    expect(second.messages.filter(message => message.role === 'assistant')).toHaveLength(
      first.messages.filter(message => message.role === 'assistant').length,
    );
  });

  integration('P5/P6: dead-lane catch-up and stale-lock recovery both drain a legacy running job to a non-retryable retired stop', async () => {
    const scope = await createScope({ items: 2 });
    const dead = await seedBatch(scope, { batchStatus: 'running', childStatus: 'running', job: { status: 'running', attemptCount: 1, lockedBy: 'turn_jobs_9999999', lockedAt: new Date().toISOString() } });
    const prior = process.env.MTHERIOS_TURN_JOBS;
    process.env.MTHERIOS_TURN_JOBS = 'true';
    try {
      const kicked = await catchUpQueuedJobs();
      expect(kicked).toBeGreaterThan(0);
      let deadJob: Record<string, any> | undefined;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        deadJob = await jobRow(dead.jobId!);
        if (deadJob?.status === 'failed') break;
        await delay(50);
      }
      expect(deadJob?.status).toBe('failed');
      expect(deadJob?.last_error).toMatch(/Batch authoring is retired/i);
      expect(deadJob?.metadata.lastFailure?.retryable).toBe(false);
      expect((await batchRow(dead.batchId)).status).toBe('cancelled');
    } finally {
      process.env.MTHERIOS_TURN_JOBS = prior;
    }
    const staleScope = await createScope({ items: 1 });
    const stale = await seedBatch(staleScope, { batchStatus: 'running', childStatus: 'running', job: { status: 'running', attemptCount: 1, lockedBy: 'worker_other', lockedAt: new Date(Date.now() - 120_000).toISOString() } });
    expect(await recoverStaleBackendJobs(60_000)).toBeGreaterThanOrEqual(1);
    const recovered = await jobRow(stale.jobId!);
    expect(recovered.status).toBe('retry');
    expect(recovered.locked_by).toBeNull();
    await runDueBackendJobs('worker_retire_p6', 5, null, undefined, staleScope.projectId);
    const drained = await jobRow(stale.jobId!);
    expect(drained.status).toBe('failed');
    expect(drained.last_error).toMatch(/Batch authoring is retired/i);
    expect(drained.metadata.lastFailure?.retryable).toBe(false);
    expect((await batchRow(stale.batchId)).status).toBe('cancelled');
    expect(providerMock.fn).not.toHaveBeenCalled();
  });

  integration('P7: a second connection holding an old apply cannot stop the phase-1 cancel or resurrect cancelled content', async () => {
    const scope = await createScope({ items: 2 });
    const seeded = await seedBatch(scope, { batchStatus: 'running', childStatus: 'running', job: { status: 'queued' } });
    let releaseReady!: () => void;
    const ready = new Promise<void>(resolveReady => { releaseReady = resolveReady; });
    let allowCommit!: () => void;
    const hold = new Promise<void>(resolveCommit => { allowCommit = resolveCommit; });
    const oldApply = legacyApply(scope, seeded.batchId, seeded.childId, scope.itemIds[0], 'Old worker edit', hold, releaseReady);
    await ready;
    const draining = runDueBackendJobs('worker_retire_p7', 5, null, undefined, scope.projectId);
    await delay(200);
    expect((await batchRow(seeded.batchId)).status).toBe('running');
    expect((await jobRow(seeded.jobId!)).status).toBe('running');
    allowCommit();
    await oldApply;
    await draining;
    expect(providerMock.fn).not.toHaveBeenCalled();
    const job = await jobRow(seeded.jobId!);
    expect(job.status).toBe('failed');
    expect(job.last_error).toMatch(/Batch authoring is retired/i);
    expect(job.metadata.lastFailure?.retryable).toBe(false);
    expect((await batchRow(seeded.batchId)).status).toBe('cancelled');
    expect((await childRows(seeded.batchId))[0].status).toBe('cancelled');
    const targets = await targetRows(seeded.batchId);
    expect(targets.find(row => row.item_id === scope.itemIds[0])?.status).toBe('applied');
    expect(targets.find(row => row.item_id === scope.itemIds[1])?.status).toBe('cancelled');
    expect((await itemRow(scope.itemIds[0])).data).toEqual({ notes: 'Old worker edit' });
    expect((await revisionRows(scope.itemIds[0]))).toHaveLength(1);
    expect((await itemRow(scope.itemIds[1])).revision).toBe(1);
    expect(await revisionRows(scope.itemIds[1])).toHaveLength(0);
    await expect(legacyApply(scope, seeded.batchId, seeded.childId, scope.itemIds[1], 'Late worker edit')).rejects.toThrow(/stopped before this edit/i);
    expect((await itemRow(scope.itemIds[1])).data).toEqual({ notes: 'original' });
    expect(await revisionRows(scope.itemIds[1])).toHaveLength(0);
  });

  integration('P8: a pending restore approval resumes through a retired subagent dispatch with no new batch or job and keeps the restore applied', async () => {
    const scope = await createScope({ items: 1, runStatus: 'running', runResult: { runtimeVersion: AGENT_RUNTIME_VERSION, leaseOwner: 'fixture-owner', runtime: { messages: [], budget: createAgentRuntimeBudget() }, usageRows: [], attemptedCalls: 0, requestReceipts: [] } });
    const created = await writeContent({ projectId: scope.projectId, gameId: scope.gameId, typeId: scope.typeId, expectedTypeRevision: 1, title: 'Restore target', slug: 'restore-target', data: { notes: 'old notes' } }) as { item: Record<string, any> };
    const itemId = String(created.item.id);
    await updateContent({ projectId: scope.projectId, gameId: scope.gameId, id: itemId, expectedRevision: 1, expectedTypeRevision: 1, changes: { data: { notes: 'current notes' } } });
    const authority = { runId: scope.runId, conversationId: scope.conversationId, projectId: scope.projectId, gameId: scope.gameId };
    const revertArgs = { targetKind: 'item' as const, id: itemId, targetRevision: 1, expectedRevision: 2 };
    const pending = await executeAssistantTool(authority, { tool: 'revert', callId: 'restore-call', args: revertArgs }) as { pendingRestoreId: string };
    const seeded = await seedBatch(scope, { callId: 'old-batch', batchStatus: 'planned', childStatus: 'pending', job: null });
    const pausedRuntime = { runtimeVersion: AGENT_RUNTIME_VERSION, leaseOwner: 'fixture-owner',
      runtime: { messages: [
        { role: 'user', content: 'Restore the old note.' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'restore-call', name: 'revert', arguments: revertArgs }] },
        { role: 'tool', toolCallId: 'restore-call', toolName: 'revert', content: JSON.stringify({ pendingRestoreId: pending.pendingRestoreId }), isError: false },
      ], budget: createAgentRuntimeBudget() }, usageRows: [], attemptedCalls: 0, requestReceipts: [] };
    await db().execute(sql`update assistant_runs set result=${JSON.stringify(pausedRuntime)}::jsonb where id=${scope.runId}`);
    const call = (id: string, name: string, args: Record<string, unknown>): NativeToolCall => ({ id, name, arguments: args });
    const decision = (text: string, toolCalls?: NativeToolCall[]): ServerGenerationResult => ({ text, toolCalls, model: 'scripted-assistant', endpoint: 'fixture', durationMs: 1, finishReason: toolCalls?.length ? 'tool_calls' : 'stop', promptChars: 1, responseChars: text.length,
      usage: { requestTokens: 100, responseTokens: 20, totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedInputTokens: null, cacheWriteTokens: null, reasoningTokens: null, providerCostUsd: null, estimatedCostUsd: null } });
    const requests: ServerGenerationOptions[] = [];
    const responses = [decision('', [call('retired-dispatch', 'subagent', { action: 'dispatch', batchId: seeded.batchId })]), decision('Restored the old note; batch authoring is retired.')];
    providerMock.fn.mockImplementation(async (options: ServerGenerationOptions) => {
      requests.push(options);
      await options.onBeforeRequest?.({ body: { messages: options.messages }, serializedBody: JSON.stringify({ messages: options.messages }),
        inputTokens: 100, reservedOutputTokens: 1024, contextWindowTokens: 128000 });
      const next = responses.shift();
      if (!next) throw new Error('Unexpected extra provider request.');
      return next;
    });
    const [approval] = await query(sql`select * from assistant_approvals where id=${pending.pendingRestoreId}`);
    await reviewAssistantApproval({ projectId: scope.projectId, gameId: scope.gameId, conversationId: scope.conversationId, runId: scope.runId, approvalId: pending.pendingRestoreId, expectedRevision: approval.revision, decision: 'approve' });
    expect(providerMock.fn).toHaveBeenCalledTimes(2);
    const approveRequests = requests;
    expect((approveRequests[0].tools ?? []).map(tool => tool.name)).not.toContain('subagent');
    expect((await itemRow(itemId)).data).toEqual({ notes: 'old notes' });
    expect((await batchRow(seeded.batchId)).status).toBe('cancelled');
    expect(await query(sql`select id from backend_jobs where payload->>'batchId'=${seeded.batchId}`)).toHaveLength(0);
    const [run] = await query(sql`select status from assistant_runs where id=${scope.runId}`);
    expect(run.status).toBe('completed');
    const [staleRow] = await query(sql`select status,error from assistant_tool_calls where run_id=${scope.runId} and call_id='retired-dispatch'`);
    expect(staleRow).toMatchObject({ status: 'failed', error: expect.stringMatching(/Batch authoring is retired/i) });
    const [approvalRow] = await query(sql`select status from assistant_approvals where id=${pending.pendingRestoreId}`);
    expect(approvalRow.status).toBe('approved');
  });

  integration('controls: single item edits, storyContent approval/undo, sibling validate job and settings saves still work', async () => {
    const scope = await createScope({ items: 2 });
    const authority = { runId: scope.runId, conversationId: scope.conversationId, projectId: scope.projectId, gameId: scope.gameId };
    // Assistant single-item write/update still work in a fresh running run.
    const run2 = `run_controls_${scope.suffix}`;
    const message2 = `msg_controls_${scope.suffix}`;
    await db().execute(sql`insert into assistant_messages(id,conversation_id,role,content,status) values(${message2},${scope.conversationId},'user','Single edit control.','committed')`);
    await db().execute(sql`insert into assistant_runs(id,conversation_id,user_message_id,status,request_fingerprint,lease_until) values(${run2},${scope.conversationId},${message2},'running','fixture',now()+interval '10 minutes')`);
    const controlAuthority = { ...authority, runId: run2 };
    const written = await executeAssistantTool(controlAuthority, { tool: 'write', callId: 'single-write', args: { typeId: scope.typeId, expectedTypeRevision: 1, title: 'Single item', slug: 'single-item', data: { notes: 'single edit' } } }) as Record<string, any>;
    expect(written.applied).toBe(true);
    const updated = await executeAssistantTool(controlAuthority, { tool: 'update', callId: 'single-update', args: { id: String(written.itemId), expectedRevision: 1, expectedTypeRevision: 1, changes: { data: { notes: 'updated single edit' } } } }) as Record<string, any>;
    expect(updated.applied).toBe(true);
    expect((await itemRow(String(written.itemId))).data).toEqual({ notes: 'updated single edit' });
    await db().execute(sql`update assistant_runs set status='completed',lease_until=null,updated_at=now() where id=${run2}`);
    // Story content proposal approval and undo remain intact.
    const storyRun = `run_story_controls_${scope.suffix}`;
    const storyMessage = `msg_story_controls_${scope.suffix}`;
    await db().execute(sql`insert into assistant_messages(id,conversation_id,role,content,status) values(${storyMessage},${scope.conversationId},'user','Story edit control.','committed')`);
    await db().execute(sql`insert into assistant_runs(id,conversation_id,user_message_id,status,request_fingerprint,lease_until) values(${storyRun},${scope.conversationId},${storyMessage},'running','fixture',now()+interval '10 minutes')`);
    const character = await createCanonicalWorkspace({ projectId: scope.projectId, gameId: scope.gameId, kind: 'characters', fields: { name: 'Mira', description: 'Original bridge keeper.' } }) as CanonicalView;
    const storyAuthority = { ...authority, runId: storyRun };
    await executeAssistantTool(storyAuthority, { tool: 'storyContent', callId: 'story-propose', args: { action: 'propose', kind: 'characters', id: character.record.id, expected: character.revision, changes: { description: 'Updated bridge keeper.' }, reason: 'Control edit' } });
    const [storyApproval] = await query(sql`select * from assistant_approvals where run_id=${storyRun}`);
    await reviewAssistantApproval({ projectId: scope.projectId, gameId: scope.gameId, conversationId: scope.conversationId, runId: storyRun, approvalId: storyApproval.id, expectedRevision: storyApproval.revision, decision: 'approve' });
    expect((await readCanonicalWorkspace({ projectId: scope.projectId, gameId: scope.gameId, kind: 'characters', id: character.record.id }) as CanonicalView).record.description).toBe('Updated bridge keeper.');
    const [storyReceipt] = await query(sql`select revision from assistant_approvals where id=${storyApproval.id}`);
    await undoAssistantStoryApproval({ projectId: scope.projectId, gameId: scope.gameId, conversationId: scope.conversationId, approvalId: storyApproval.id, expectedRevision: storyReceipt.revision });
    expect((await readCanonicalWorkspace({ projectId: scope.projectId, gameId: scope.gameId, kind: 'characters', id: character.record.id }) as CanonicalView).record.description).toBe('Original bridge keeper.');
    // Sibling validate_agent_settings job in the same project lane completes while a retired child job fails safely.
    const retired = await seedBatch(scope, { batchStatus: 'running', childStatus: 'pending', job: { status: 'queued' } });
    const siblingJob = `job_validate_${scope.suffix}`;
    await db().execute(sql`insert into backend_jobs(id,project_id,story_id,type,payload,status,attempt_count,max_attempts,run_after,metadata)
      values(${siblingJob},${scope.projectId},null,'validate_agent_settings',${JSON.stringify({ projectId: scope.projectId })}::jsonb,'queued',0,3,now()-interval '1 minute','{}'::jsonb)`);
    const result = await runDueBackendJobs('worker_controls', 10, null, undefined, scope.projectId);
    expect(result.failed.map(row => row.jobId)).toContain(retired.jobId);
    expect((await jobRow(siblingJob)).status).toBe('complete');
    expect((await batchRow(retired.batchId)).status).toBe('cancelled');
    // Agent settings save other keys and clear the inert retired setting.
    const { saveAgentSettings } = await import('./agentSettings');
    const saved = await saveAgentSettings({ projectId: scope.projectId, expectedRevision: 0, changes: { assistantSubagents: true } });
    expect(saved.effective.assistantSubagents).toBe(true);
    expect(saved.project.overrides).toEqual({ assistantSubagents: true });
    const changed = await saveAgentSettings({ projectId: scope.projectId, expectedRevision: 1, changes: { assistantQuestions: false } });
    expect(changed.project.overrides).toEqual({ assistantSubagents: true, assistantQuestions: false });
    const cleared = await saveAgentSettings({ projectId: scope.projectId, expectedRevision: 2, changes: { assistantSubagents: null } });
    expect(cleared.project.overrides).toEqual({ assistantQuestions: false });
    expect(cleared.effective.assistantSubagents).toBe(true);
  });
});
