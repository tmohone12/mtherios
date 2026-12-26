import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '$lib/server/db/client';
import type { AgentRole } from '$lib/contracts/agentTools';
import { isRetiredMountSourceRef, retiredSourceMountMessage, sourceListArgsSchema, sourceSearchArgsSchema, sourceReadArgsSchema, sourceRunReadSchema } from '$lib/contracts/sourceFiles';
import { readContent } from './content';
import { readCanonicalWorkspace } from './canonicalContent';
import { validateContentFolder } from './contentValidation';
import { MutationError } from './mutationSafety';

export interface SourceAuthority { role: AgentRole; projectId: string; gameId: string | null; branchId?: string | null; povCharacter?: string | null }
type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const fail = (code: string, message: string): never => { throw new MutationError(code, message); };
const maxExcerptChars = 12000;

async function projectScope(db: Db | Tx, projectId: string, gameId?: string | null, lock = false) {
  const [project] = await db.execute(sql`select id from shelves where id=${projectId} ${lock ? sql`for update` : sql``}`);
  if (!project) fail('SCOPE_DENIED', 'Project not found.');
  if (gameId) {
    const [game] = await db.execute(sql`select id from stories where id=${gameId} and shelf_id=${projectId}`);
    if (!game) fail('SCOPE_DENIED', 'The game does not belong to this project.');
  }
}
function assertRole(authority: SourceAuthority) {
  if (!['gm', 'assistant', 'research'].includes(authority.role)) fail('SOURCE_DENIED', 'This role cannot explore source folders.');
}

const encodeCursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function decodeCursor<T extends z.ZodType>(value: string | undefined, schema: T): z.infer<T> | null {
  if (!value) return null;
  try { return schema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))); }
  catch { return fail('SOURCE_CURSOR_INVALID', 'Invalid source cursor. Restart the list or search.'); }
}
const pageCursorSchema = z.object({ fingerprint: z.string(), offset: z.number().int().min(0).max(100000) }).strict();
function pageOffset(cursor: string | undefined, fingerprint: string) {
  const page = decodeCursor(cursor, pageCursorSchema);
  if (page && page.fingerprint !== fingerprint) fail('SOURCE_CURSOR_STALE', 'The source or query changed. Restart this list.');
  return page?.offset ?? 0;
}

export function sourceTextRange<T extends Record<string, unknown>>(text: string, input: { sourceRef: string; startLine: number; lineCount: number }, metadata: T) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (input.startLine > lines.length) fail('SOURCE_RANGE_INVALID', 'The requested line is past the end of this source.');
  let selected: string[] = [];
  let chars = 0;
  for (const line of lines.slice(input.startLine - 1, input.startLine - 1 + input.lineCount)) {
    if (line.length > maxExcerptChars) fail('SOURCE_LINE_TOO_LARGE', 'This source has a line larger than the excerpt limit. Import it as formatted authored content.');
    if (chars + line.length + (selected.length ? 1 : 0) > maxExcerptChars) break;
    selected.push(line); chars += line.length + (selected.length > 1 ? 1 : 0);
  }
  const endLine = input.startLine + selected.length - 1;
  const nextLine = endLine < lines.length ? endLine + 1 : null;
  return { ...metadata, sourceRef: input.sourceRef, text: selected.join('\n'), startLine: input.startLine, endLine, totalLines: lines.length,
    truncated: nextLine !== null, nextRead: nextLine ? { sourceRef: input.sourceRef, startLine: nextLine, lineCount: input.lineCount, expectedHash: metadata.sha256, expectedRevision: metadata.revision } : null };
}
function assertSourceVersion(request: { expectedHash?: string; expectedRevision?: string }, value: { sha256: string; revision: string }) {
  if ((request.expectedHash && request.expectedHash !== value.sha256) || (request.expectedRevision && request.expectedRevision !== value.revision)) fail('SOURCE_CHANGED', 'This source changed. Search or read its current revision before continuing.');
}

function scopedRecord(authority: SourceAuthority, row: { project_id?: unknown; game_id?: unknown; branch_id?: unknown; pov_character?: unknown; visibility?: unknown; deleted_at?: unknown; hidden?: unknown; source_deleted?: unknown }) {
  if (row.project_id !== authority.projectId || (row.game_id !== null && row.game_id !== authority.gameId) || row.deleted_at || row.hidden || row.source_deleted
    || (row.branch_id != null && row.branch_id !== (authority.branchId ?? null))
    || (row.pov_character != null && String(row.pov_character).trim().toLowerCase() !== authority.povCharacter?.trim().toLowerCase())
    || (authority.role === 'research' && !['public', 'player_known'].includes(String(row.visibility)))) fail('SCOPE_DENIED', 'Source is not available in this scope.');
}
const logicalText = (row: Record<string, unknown>) => `# ${row.title ?? row.name ?? ''}\n${row.description ?? ''}\n${JSON.stringify(row.data ?? {}, null, 2)}`;
function logicalEntry(row: Record<string, unknown>, sourceKind: 'content' | 'canonical') {
  const sourceRef = sourceKind === 'content' ? `content:${row.id}` : `canonical:${row.kind}:${row.record_id}`;
  return { sourceRef, name: row.title, path: [row.folder, `${row.slug}.${row.extension ?? 'json'}`].filter(Boolean).join('/'),
    kind: 'file', revision: sourceKind === 'canonical' ? `${row.revision}:${row.source_revision ?? 0}` : `${row.revision}:${row.type_revision ?? 0}`, visibility: row.visibility ?? 'gm',
    ...(sourceKind === 'canonical' ? { canonicalKind: row.kind } : {}),
    ...(row.data != null && sourceKind === 'content' ? { sha256: hash(logicalText(row)) } : {}) };
}
async function logicalSources(authority: SourceAuthority, request: ReturnType<typeof sourceListArgsSchema.parse> | ReturnType<typeof sourceSearchArgsSchema.parse>) {
  validateContentFolder(request.path);
  const kind = request.sourceKind === 'canonical' ? 'canonical' : 'content';
  if (kind === 'canonical' && !authority.gameId) return { items: [], nextCursor: null, truncated: false };
  const query = 'query' in request ? request.query : '';
  const fingerprint = hash(JSON.stringify([authority, kind, request.path, query]));
  const offset = pageOffset(request.cursor, fingerprint);
  const pov = authority.povCharacter?.trim().toLowerCase() ?? null;
  const canonicalVisibility = sql`case when c.kind='factions' then case when fe.visibility='secret' then 'secret' else coalesce(f.metadata->>'visibility','gm') end else coalesce(e.visibility,'secret') end`;
  const rowData = kind === 'content' ? sql`i.data` : sql`case when c.kind='factions' then jsonb_build_object('goals',f.goals,'resources',f.resources,'members',f.member_entity_ids,'metadata',f.metadata - 'originalMetadata' - 'entityResolver' - 'activationPlan') else jsonb_build_object('state',e.state,'status',e.status,'metadata',e.metadata - 'originalMetadata' - 'entityResolver' - 'activationPlan') end`;
  const catalog = kind === 'content'
    ? sql`select i.id,i.title,i.description,i.folder,i.slug,i.visibility,i.revision,t.revision as type_revision,t.extension,${query ? rowData : sql`null::jsonb`} as data
      from content_items i join content_types t on t.id=i.type_id and t.project_id=i.project_id
      where i.project_id=${authority.projectId} and (i.game_id is null or i.game_id=${authority.gameId}) and i.deleted_at is null
      and i.visibility in ${authority.role === 'research' ? sql`('public')` : sql`('public','gm')`}
      and (i.branch_id is null or i.branch_id=${authority.branchId ?? null}) and (i.pov_character is null or lower(i.pov_character)=${pov})
      and (${request.path}='' or i.folder=${request.path} or starts_with(i.folder,${request.path + '/'}))
      ${query ? sql`and strpos(lower(i.title || ' ' || i.description || ' ' || i.data::text),lower(${query}))>0` : sql``}`
    : sql`select c.id,c.kind,c.record_id,coalesce(e.name,f.name,c.record_id) as title,coalesce(e.description,f.metadata->>'description','') as description,c.folder,c.slug,c.revision,
      coalesce(t.revision,0) as type_revision,coalesce(e.server_version,f.server_version,0) as source_revision,${canonicalVisibility} as visibility,${query ? rowData : sql`null::jsonb`} as data
      from canonical_content c left join canonical_type_settings t on t.project_id=c.project_id and t.kind=c.kind
      left join entities e on e.id=c.record_id and e.story_id=c.game_id and c.kind<>'factions'
      left join factions f on f.id=c.record_id and f.story_id=c.game_id and c.kind='factions'
      left join entities fe on fe.id=f.entity_id and fe.story_id=f.story_id
      where c.project_id=${authority.projectId} and c.game_id=${authority.gameId} and not c.hidden and not c.source_deleted and (e.id is not null or f.id is not null)
      ${authority.role === 'research' ? sql`and ${canonicalVisibility} in ('public','player_known')` : sql``}
      and (c.branch_id is null or c.branch_id=${authority.branchId ?? null}) and (c.pov_character is null or lower(c.pov_character)=${pov})
      and (${request.path}='' or c.folder=${request.path} or starts_with(c.folder,${request.path + '/'}))
      ${query ? sql`and strpos(lower(coalesce(e.name,f.name,'') || ' ' || coalesce(e.description,f.metadata->>'description','') || ' ' || ${rowData}::text),lower(${query}))>0` : sql``}`;
  const rows = query ? await getDb().execute(sql`${catalog} order by folder,title,id limit ${request.limit + 1} offset ${offset}`)
    : (await getDb().execute(sql`with sources as (${catalog}), children as (
        select to_jsonb(s) as entry from sources s where s.folder=${request.path}
        union all select distinct jsonb_build_object('directory',true,'title',split_part(case when ${request.path}='' then s.folder else substring(s.folder from length(${request.path})+2) end,'/',1),
          'folder',case when ${request.path}='' then '' else ${request.path + '/'} end || split_part(case when ${request.path}='' then s.folder else substring(s.folder from length(${request.path})+2) end,'/',1))
          from sources s where s.folder<>${request.path}
      ) select entry from children order by entry->>'directory' desc nulls last,entry->>'folder',entry->>'title',entry->>'id' limit ${request.limit + 1} offset ${offset}`))
      .map(row => row.entry as Record<string, unknown>);
  const items = rows.slice(0, request.limit).map(row => {
    if (row.directory) return { kind: 'directory', path: row.folder, name: row.title, readOnly: true };
    const entry = logicalEntry(row, kind);
    if (!query) return entry;
    const text = logicalText(row), index = text.toLowerCase().indexOf(query.toLowerCase());
    const start = Math.max(0, index - 80), end = index + query.length + 200;
    return { ...entry, text: text.slice(start, end), startLine: text.slice(0, start).split('\n').length, endLine: text.slice(0, end).split('\n').length, snippetTruncated: start > 0 || end < text.length };
  });
  return { items, nextCursor: rows.length > request.limit ? encodeCursor({ fingerprint, offset: offset + request.limit }) : null, truncated: rows.length > request.limit };
}

export async function listSourceFiles(authority: SourceAuthority, input: unknown) {
  assertRole(authority); const request = sourceListArgsSchema.parse(input);
  await projectScope(getDb(), authority.projectId, authority.gameId);
  return logicalSources(authority, request);
}
export async function searchSourceFiles(authority: SourceAuthority, input: unknown) {
  assertRole(authority); const request = sourceSearchArgsSchema.parse(input);
  await projectScope(getDb(), authority.projectId, authority.gameId);
  return logicalSources(authority, request);
}
export async function readSourceFile(authority: SourceAuthority, input: unknown) {
  assertRole(authority); const request = sourceReadArgsSchema.parse(input);
  if (isRetiredMountSourceRef(request.sourceRef)) return fail('SOURCE_UNAVAILABLE', retiredSourceMountMessage);
  await projectScope(getDb(), authority.projectId, authority.gameId);
  const content = request.sourceRef.match(/^content:(.+)$/);
  let row: Record<string, unknown>, entry: ReturnType<typeof logicalEntry>;
  if (content) {
    const item = (await readContent({ projectId: authority.projectId, ...(authority.gameId ? { gameId: authority.gameId } : {}), ids: [content[1]] })).items[0];
    scopedRecord(authority, item);
    row = item as unknown as Record<string, unknown>;
    entry = logicalEntry(row, 'content');
  } else {
    const canonical = request.sourceRef.match(/^canonical:(characters|locations|items|factions):(.+)$/);
    if (!canonical || !authority.gameId) return fail('SCOPE_DENIED', 'Source is not available in this scope.');
    const result = await readCanonicalWorkspace({ projectId: authority.projectId, gameId: authority.gameId, kind: canonical[1], id: canonical[2] });
    if (!('record' in result)) return fail('SCOPE_DENIED', 'Source is not available in this scope.');
    const metadata = result.record.metadata as Record<string, unknown> | null;
    let visibility = result.record.visibility ?? 'secret';
    if (canonical[1] === 'factions') {
      const [linked] = result.record.entity_id ? await getDb().execute(sql`select visibility from entities where id=${String(result.record.entity_id)} and story_id=${authority.gameId}`) : [];
      visibility = linked?.visibility === 'secret' ? 'secret' : metadata?.visibility ?? 'gm';
    }
    scopedRecord(authority, { ...result.envelope, visibility });
    const data = { ...result.record, metadata: metadata ? Object.fromEntries(Object.entries(metadata).filter(([key]) => !['originalMetadata', 'entityResolver', 'activationPlan'].includes(key))) : {} };
    row = { ...result.envelope, title: result.record.name, description: result.record.description ?? metadata?.description ?? '', data, type_revision: 0, source_revision: result.revision.recordVersion, visibility };
    entry = logicalEntry(row, 'canonical');
  }
  const text = logicalText(row), sha256 = hash(text);
  assertSourceVersion(request, { sha256, revision: entry.revision });
  return sourceTextRange(text, request, { ...entry, sha256, readOnly: true, sourceScope: { branchId: authority.branchId ?? null, povCharacter: authority.povCharacter ?? null } });
}

/** Source inspection follows a completed run receipt; the UI cannot choose another role or scope. */
export async function readRunSourceFile(input: unknown) {
  const request = sourceRunReadSchema.parse(input);
  if (isRetiredMountSourceRef(request.sourceRef)) return fail('SOURCE_UNAVAILABLE', retiredSourceMountMessage);
  const receipts = await getDb().execute(sql`
    select 'gm'::text as role,r.project_id,r.game_id,c.result from agent_runs r join agent_tool_calls c on c.run_id=r.id
    where r.id=${request.runId} and r.project_id=${request.projectId} and r.game_id is not distinct from ${request.gameId ?? null}
      and c.tool='read' and c.status='completed' and c.result->>'sourceRef'=${request.sourceRef}
      and c.result->>'visibility' in ('public','player_known')
    union all
    select 'assistant'::text as role,v.project_id,v.game_id,c.result from assistant_runs r
    join assistant_conversations v on v.id=r.conversation_id join assistant_tool_calls c on c.run_id=r.id
    where r.id=${request.runId} and v.project_id=${request.projectId} and v.game_id is not distinct from ${request.gameId ?? null}
      and c.tool='read' and c.status='completed' and c.result->>'sourceRef'=${request.sourceRef}`);
  const receiptSchema = z.object({ sourceRef: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), revision: z.string(), startLine: z.number().int().positive(), endLine: z.number().int().positive(), sourceScope: z.object({ branchId: z.string().nullable(), povCharacter: z.string().nullable() }).strict() });
  const candidates = receipts.map(row => ({ row, result: receiptSchema.safeParse(row.result) })).filter(value => value.result.success);
  const candidate = candidates.find(value => {
    const receipt = value.result.data!;
    const startLine = request.startLine ?? receipt.startLine;
    const lastLine = startLine + (request.lineCount ?? Math.min(200, receipt.endLine - startLine + 1)) - 1;
    return startLine >= receipt.startLine && startLine <= receipt.endLine && lastLine <= receipt.endLine
      && (!request.expectedHash || request.expectedHash === receipt.sha256) && (!request.expectedRevision || request.expectedRevision === receipt.revision);
  });
  if (!candidate?.result.success) return fail('SCOPE_DENIED', 'This source range was not read by the selected run.');
  const receipt = candidate.result.data;
  const startLine = request.startLine ?? receipt.startLine;
  return readSourceFile({ role: candidate.row.role as 'gm' | 'assistant', projectId: String(candidate.row.project_id), gameId: candidate.row.game_id === null ? null : String(candidate.row.game_id), ...receipt.sourceScope },
    { sourceRef: receipt.sourceRef, startLine, lineCount: request.lineCount ?? Math.min(200, receipt.endLine - startLine + 1), expectedHash: receipt.sha256, expectedRevision: receipt.revision });
}
