import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import AgentSettingsPanel from '$lib/components/settings/AgentSettingsPanel.svelte';
import RunActivity from '$lib/components/story/RunActivity.svelte';
import { isRetiredMountSourceRef } from '$lib/contracts/sourceFiles';

const read = (path: string) => readFileSync(path, 'utf8');

describe('retired external source folder UI', () => {
  it('removes local source folder settings while keeping agent preference saves and scoped tools', () => {
    expect(existsSync('src/lib/components/settings/SourceMountSettings.svelte')).toBe(false);
    const panel = read('src/lib/components/settings/AgentSettingsPanel.svelte');
    for (const gone of ['SourceMountSettings', 'Local source folders', 'source.mounts', 'Agent source folders']) {
      expect(panel, gone).not.toContain(gone);
    }
    for (const kept of ["command('settings.agent.get'", "command('settings.agent.save'", 'Save tool preferences', 'assistantPiRuntime', 'gmResearch', 'assistantQuestions', 'Reload saved preferences']) {
      expect(panel, kept).toContain(kept);
    }
    const { body } = render(AgentSettingsPanel, { props: {} });
    expect(body).not.toMatch(/source folder/i);
    expect(body).toContain('Agent tool preferences');
  });

  it('keeps historical mounted file citations readable as unavailable without offering to open them', () => {
    const assistant = read('src/lib/components/content/AssistantPanel.svelte');
    expect(assistant).toContain('isRetiredMountSourceRef');
    expect(assistant).toMatch(/external source folders are retired/i);
    const runActivity = read('src/lib/components/story/RunActivity.svelte');
    expect(runActivity).toContain('isRetiredMountSourceRef');
    expect(runActivity).toMatch(/external source folders are retired/i);
    for (const file of ['src/lib/components/content/AssistantPanel.svelte', 'src/lib/components/story/RunActivity.svelte']) {
      const source = read(file);
      expect(source, file).not.toMatch(/source\.mounts|SourceMountSettings/);
    }
  });

  it('renders historical mounted run sources as unavailable and keeps logical source opening available', () => {
    expect(isRetiredMountSourceRef('mount:old:lore%2Fpromise.md')).toBe(true);
    expect(isRetiredMountSourceRef('content:promise')).toBe(false);
    expect(isRetiredMountSourceRef(undefined)).toBe(false);
    const run = {
      id: 'run', gameId: 'game', projectId: 'project', clientTurnId: 'turn', status: 'completed', error: null, result: null,
      interactions: [], rolls: [], images: [], research: [], activity: [],
      continuation: { runtime: 'pi-v1', budget: { modelRequests: 1, toolCalls: 1, consumedTokens: 10, unknownUsage: false }, receipts: [] },
      sources: [
        { callId: 'old', runId: 'run', sourceRef: 'mount:old:lore%2Fpromise.md', path: 'mount:old:lore/promise.md', revision: '1:hash', sha256: 'a'.repeat(64), startLine: 1, endLine: 2, truncated: false },
        { callId: 'new', runId: 'run', sourceRef: 'content:promise', path: 'History/promise.md', revision: '2:1', sha256: 'b'.repeat(64), startLine: 3, endLine: 4, truncated: false },
      ],
    };
    const { body } = render(RunActivity, { props: { run: run as never } });
    expect(body).toContain('unavailable — external source folders are retired');
    expect(body).toContain('History/promise.md · lines 3–4 · revision 2:1');
    // Only the surviving logical source is an opening control.
    expect((body.match(/class="ui-link run-source/g) ?? []).length).toBe(1);
    expect(body).not.toContain('mount:old:lore%2Fpromise.md</button>');
  });

  it('does not offer mounted source tools in the Assistant or Game Master tool definitions', () => {
    const assistant = read('src/lib/server/engine/assistantTools.ts');
    expect(assistant).not.toMatch(/mounted local sources|local mounts|sourceKind:\s*mounts/);
    const agentRuns = read('src/lib/server/engine/agentRuns.ts');
    expect(agentRuns).not.toMatch(/approved mounts|sourceKind:mounts|selected local folders/);
  });
});
