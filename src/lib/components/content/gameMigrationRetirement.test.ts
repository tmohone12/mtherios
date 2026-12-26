import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import ContentWorkspace from './ContentWorkspace.svelte';

const read = (path: string) => readFileSync(path, 'utf8');

describe('retired cross-shelf story move UI', () => {
  const workspace = read('src/lib/components/content/ContentWorkspace.svelte');

  it('removes the migration editor, menu entry, icon and commands while keeping authoring controls', () => {
    for (const forbidden of [
      'GameMigration', 'content.games', 'Move story to another shelf', 'openMigration',
      "'migration'", 'ArrowRightLeft', 'onMoved', 'previewMove',
    ]) expect(workspace, forbidden).not.toContain(forbidden);
    for (const required of [
      "editor = $state<'none' | 'item' | 'type' | 'canonical' | 'canonical-type' | 'folders'>('none')",
      'Menu label="Shelf and story"', 'MenuLabel text="Shelf"', 'MenuLabel text="Documents for"',
      'MenuItem label="Shared documents"', 'selectShelf(', 'selectStory(',
      'Menu label="Document tools"', 'Manage folders', 'Export content', 'Import content snapshot…',
      'Save document', 'Discard', 'Save or discard your edits first.', 'discardItem', 'dirty',
      'content.history.previewRestore', 'content.history.restore', 'RevisionHistory',
      'GmContextSelect', 'content.update', 'content.canonical.edit',
      'CanonicalTypeEditor', 'FolderManager', 'AssistantPanel', 'parseContentSource',
    ]) expect(workspace, required).toContain(required);
  });

  it('keeps normal shelf and story selection wiring and dirty/busy guards for manual editors', () => {
    expect(workspace).toContain('function selectShelf(id: string) { if (id === projectId || locked) return; projectId = id; void selectProject(); }');
    expect(workspace).toContain('function selectStory(id: string) { if (id === gameId || locked) return; gameId = id; void loadScope(); }');
    expect(workspace).toContain('function leave() { if (dirty)');
    expect(workspace).toContain('function confirmDiscard(action: () => void) { if (dirty) pendingDiscard = action; else action(); }');
    expect(workspace).toContain("const dirty = $derived(editor === 'item' ? itemSnapshot() !== baseline : editor === 'type' ? typeDraft !== baseline : (editor === 'canonical' || editor === 'canonical-type' || editor === 'folders') ? canonicalDirty : false);");
    expect(workspace).toContain('let pendingDiscard = $state<(() => void) | null>(null);');
  });

  it('renders the Documents first paint without any cross-shelf move control', () => {
    const { body } = render(ContentWorkspace, { props: {} });
    for (const forbidden of ['Move story', 'migration', 'content.games', 'GameMigration']) expect(body, forbidden).not.toContain(forbidden);
    expect(body).toMatch(/<h1[^>]*>Documents/);
    expect(body).toContain('Rules, equipment and custom documents for a shelf or a single story.');
    expect(body).toContain('aria-label="Search documents"');
    expect(body).toContain('aria-label="Open Assistant"');
  });
});
