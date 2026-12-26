import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { listSourceFiles, readSourceFile, readRunSourceFile, searchSourceFiles, sourceTextRange } from './sourceFiles';

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), readContent: vi.fn(), readCanonicalWorkspace: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('./content', () => ({ readContent: mocks.readContent }));
vi.mock('./canonicalContent', () => ({ readCanonicalWorkspace: mocks.readCanonicalWorkspace }));
const authority = { role: 'gm' as const, projectId: 'project', gameId: 'game', branchId: 'branch', povCharacter: 'Mara' };
beforeEach(() => { vi.clearAllMocks(); });

describe('bounded logical campaign sources', () => {
  it('never clips a long line while claiming it was a complete range', () => {
    expect(() => sourceTextRange('x'.repeat(12001), { sourceRef: 'content:id', startLine: 1, lineCount: 1 }, {})).toThrow();
    const range = sourceTextRange(['x'.repeat(7000), 'y'.repeat(7000)].join('\n'), { sourceRef: 'content:id', startLine: 1, lineCount: 2 }, {});
    expect(range).toMatchObject({ endLine: 1, truncated: true, nextRead: { startLine: 2 } });
  });
});

describe('server-bound source scope and revisions', () => {
  it('denies retired batch exploration before touching persistence', async () => {
    // 'batch' was retired from agentRoleSchema; this fixture deliberately supplies the
    // stale role from an old caller. Runtime validation must still fail closed before any DB access.
    // @ts-expect-error 'batch' is no longer a valid agent role; the runtime check must keep rejecting it.
    await expect(listSourceFiles({ ...authority, role: 'batch' }, {})).rejects.toMatchObject({ code: 'SOURCE_DENIED' });
    expect(mocks.getDb).not.toHaveBeenCalled();
  });
  it('filters project/game/branch/POV/visibility before listing document names', async () => {
    const execute = vi.fn().mockResolvedValueOnce([{ id: 'project' }]).mockResolvedValueOnce([{ id: 'game' }]).mockResolvedValueOnce([]);
    mocks.getDb.mockReturnValue({ execute });
    await listSourceFiles(authority, { sourceKind: 'content' });
    const query = new PgDialect().sqlToQuery(execute.mock.calls[2][0]);
    expect(query.sql).toContain('i.deleted_at is null');
    expect(query.sql).toContain('i.branch_id is null');
    expect(query.sql).toContain('i.pov_character is null');
    expect(query.params).toEqual(expect.arrayContaining(['project', 'game', 'branch', 'mara']));
  });
  it('filters project/game/branch/POV/visibility before matching logical search results', async () => {
    const execute = vi.fn().mockResolvedValueOnce([{ id: 'project' }]).mockResolvedValueOnce([{ id: 'game' }]).mockResolvedValueOnce([]);
    mocks.getDb.mockReturnValue({ execute });
    await searchSourceFiles(authority, { sourceKind: 'content', query: 'promise', path: 'History' });
    const query = new PgDialect().sqlToQuery(execute.mock.calls[2][0]);
    expect(query.sql).toContain('i.deleted_at is null');
    expect(query.sql).toContain('i.visibility in');
    expect(query.sql).toContain('i.branch_id is null');
    expect(query.sql).toContain('i.pov_character is null');
    expect(query.params).toEqual(expect.arrayContaining(['project', 'game', 'branch', 'mara', 'promise', 'History']));
    const canonicalExecute = vi.fn().mockResolvedValueOnce([{ id: 'project' }]).mockResolvedValueOnce([{ id: 'game' }]).mockResolvedValueOnce([]);
    mocks.getDb.mockReturnValue({ execute: canonicalExecute });
    await searchSourceFiles({ ...authority, role: 'research' }, { sourceKind: 'canonical', query: 'Mara' });
    const canonical = new PgDialect().sqlToQuery(canonicalExecute.mock.calls[2][0]);
    expect(canonical.sql).toContain("in ('public','player_known')");
    expect(canonical.params).toEqual(expect.arrayContaining(['project', 'game', 'branch', 'mara', 'Mara']));
  });
  it('returns logical child folders and stable document refs from the already-filtered catalog', async () => {
    const execute = vi.fn().mockResolvedValueOnce([{ id: 'project' }]).mockResolvedValueOnce([{ id: 'game' }]).mockResolvedValueOnce([
      { entry: { directory: true, folder: 'Rules', title: 'Rules' } },
      { entry: { id: 'promise', title: 'Bridge promise', folder: '', slug: 'bridge', revision: 2, type_revision: 1, extension: 'md', visibility: 'public', data: null } },
    ]);
    mocks.getDb.mockReturnValue({ execute });
    const result = await listSourceFiles(authority, { sourceKind: 'content' });
    expect(result.items).toEqual([
      { kind: 'directory', path: 'Rules', name: 'Rules', readOnly: true },
      { kind: 'file', sourceRef: 'content:promise', path: 'bridge.md', name: 'Bridge promise', revision: '2:1', visibility: 'public' },
    ]);
    expect(new PgDialect().sqlToQuery(execute.mock.calls[2][0]).sql).toContain('with sources as');
  });
  it('rechecks actual read visibility, branch, POV and revision through the canonical content reader', async () => {
    mocks.getDb.mockReturnValue({ execute: vi.fn().mockResolvedValue([{ id: 'project' }]) });
    const item = { id: 'rule', project_id: 'project', game_id: 'game', title: 'City rule', description: '', data: { rule: 'Promise' }, revision: 2, type_revision: 1, visibility: 'gm', branch_id: 'branch', pov_character: 'Mara' };
    mocks.readContent.mockResolvedValue({ items: [item] });
    const result = await readSourceFile(authority, { sourceRef: 'content:rule' });
    expect(result).toMatchObject({ sourceRef: 'content:rule', revision: '2:1', visibility: 'gm' });
    await expect(readSourceFile({ ...authority, branchId: 'other' }, { sourceRef: 'content:rule' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await expect(readSourceFile({ ...authority, povCharacter: 'Other' }, { sourceRef: 'content:rule' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await expect(readSourceFile({ ...authority, role: 'research' }, { sourceRef: 'content:rule' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await expect(readSourceFile(authority, { sourceRef: 'content:rule', expectedRevision: '9:9' })).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    mocks.readContent.mockResolvedValue({ items: [{ ...item, game_id: 'foreign' }] });
    await expect(readSourceFile(authority, { sourceRef: 'content:rule' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  });
  it('opens only an observed range using its original server-bound scope and revision', async () => {
    mocks.getDb.mockReturnValue({ execute: vi.fn().mockResolvedValue([{ id: 'project' }]) });
    const item = { id: 'rule', project_id: 'project', game_id: 'game', title: 'City rule', description: 'The original rule', data: {}, revision: 2, type_revision: 1, visibility: 'public', branch_id: 'branch', pov_character: 'Mara' };
    mocks.readContent.mockResolvedValue({ items: [item] });
    const result = await readSourceFile(authority, { sourceRef: 'content:rule', startLine: 2, lineCount: 1 });
    const execute = vi.fn().mockResolvedValueOnce([{ role: 'gm', project_id: 'project', game_id: 'game', result }]).mockResolvedValue([{ id: 'project' }]);
    mocks.getDb.mockReturnValue({ execute });
    const inspected = await readRunSourceFile({ projectId: 'project', gameId: 'game', runId: 'run', sourceRef: 'content:rule' });
    expect(inspected).toMatchObject({ text: 'The original rule', startLine: 2, endLine: 2, sourceScope: { branchId: 'branch', povCharacter: 'Mara' } });
    const query = new PgDialect().sqlToQuery(execute.mock.calls[0][0]);
    expect(query.params).toEqual(expect.arrayContaining(['run', 'project', 'game', 'content:rule']));
    expect(query.sql).toContain("c.status='completed'");
    expect(query.sql).toContain("c.result->>'visibility' in ('public','player_known')");
    execute.mockResolvedValueOnce([{ role: 'gm', project_id: 'project', game_id: 'game', result }]);
    await expect(readRunSourceFile({ projectId: 'project', gameId: 'game', runId: 'run', sourceRef: 'content:rule', startLine: 1, lineCount: 3 })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  });
  it('does not let the viewer select a role or open an unobserved file', async () => {
    mocks.getDb.mockReturnValue({ execute: vi.fn().mockResolvedValue([]) });
    await expect(readRunSourceFile({ projectId: 'project', runId: 'run', sourceRef: 'content:unread' })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    await expect(readRunSourceFile({ projectId: 'project', runId: 'run', sourceRef: 'content:unread', role: 'gm' })).rejects.toThrow();
  });
});
