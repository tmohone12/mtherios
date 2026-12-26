import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import CanonicalTypeEditor from './CanonicalTypeEditor.svelte';

const read = (path: string) => readFileSync(path, 'utf8');

describe('retired built-in type designer UI', () => {
  const editor = read('src/lib/components/content/CanonicalTypeEditor.svelte');
  const workspace = read('src/lib/components/content/ContentWorkspace.svelte');

  it('removes design editors, sample preview and clear confirmation while keeping GM context and recovery', () => {
    for (const forbidden of [
      'Field schema', 'Field defaults', 'Apply missing defaults to existing records',
      'Sample layout preview', 'Preview layout', 'Save built-in type settings',
      'Layout & defaults', '<textarea', 'CanonicalLayout', 'canonicalLayoutRoots',
    ]) expect(editor, forbidden).not.toContain(forbidden);
    for (const required of [
      "postEngineCommand('__app__', 'content.canonicalTypes.' + command, { projectId, kind, ...args })",
      'Default GM context', 'Save GM context', 'Preview impact', 'Discard and reload',
      'History', 'impact.estimatedTokens', 'GmContextSelect', 'RevisionHistory',
      'Fill missing defaults when restoring', 'previewRestore', 'applyRestore',
    ]) expect(editor, required).toContain(required);
    expect(editor).not.toMatch(/\bconfirmClear\b|\bconfirmation\b/);
  });

  it('labels the workspace entry and editor pane as GM context & history', () => {
    expect(workspace).not.toContain('Layout & defaults');
    expect(workspace.match(/GM context & history/g)?.length).toBeGreaterThanOrEqual(2);
    expect(workspace).toContain('<CanonicalTypeEditor {projectId} kind={canonicalKind}');
  });

  it('renders the GM context and history shell without design controls on first paint', () => {
    const { body } = render(CanonicalTypeEditor, { props: { projectId: 'p', kind: 'characters', onDirtyChange: () => {}, onBusyChange: () => {} } });
    expect(body).toContain('aria-label="Built-in type GM context and history"');
    expect(body).toContain('this shelf');
    for (const forbidden of ['Field schema', 'Field defaults', 'Sample layout preview', 'Preview layout', 'Layout &amp; defaults', 'Layout & defaults']) expect(body, forbidden).not.toContain(forbidden);
  });
});
