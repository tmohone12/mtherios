import { describe, expect, it } from 'vitest';
import { projectBackendStatus, verdict, verdictLabel, wikiRepairMessage } from './systemHealth';

function status(overrides: { config?: Record<string, unknown>; ollamaOk?: boolean; ok?: boolean; jobs?: Record<string, unknown>; wiki?: Record<string, unknown> } = {}) {
	return {
		ok: overrides.ok ?? true,
		config: { dataRoot: 'D:/mythengine-data', wikiEmbedProvider: 'transformers', memoryEmbeddingProvider: 'transformers', ...overrides.config },
		services: { ollama: { ok: overrides.ollamaOk ?? false } },
		jobs: { queued: 2, running: 1, failed: 0, failureClasses: [], ...overrides.jobs },
		wiki: { vaultStale: 0, vaultMissing: 0, indexStale: 0, indexMissing: 0, ...overrides.wiki },
	};
}

describe('system health projection', () => {
	it('treats Ollama as optional unless an embedding provider uses it', () => {
		const optional = projectBackendStatus(status())!;
		expect(optional).toMatchObject({ runtimeOk: true, ollamaOk: false, ollamaRequired: false, ollamaLabel: 'optional', dataRoot: 'D:/mythengine-data', queued: 2, running: 1 });

		const wiki = projectBackendStatus(status({ config: { wikiEmbedProvider: 'ollama' } }))!;
		expect(wiki).toMatchObject({ runtimeOk: false, ollamaRequired: true, ollamaLabel: 'down' });

		const memory = projectBackendStatus(status({ config: { memoryEmbeddingProvider: 'ollama' }, ollamaOk: true }))!;
		expect(memory).toMatchObject({ runtimeOk: true, ollamaRequired: true, ollamaLabel: 'ok' });
	});

	it('distinguishes optional indexes from stale records when indexing is off', () => {
		const wiki = { indexMissing: 2, indexStale: 1, vaultMissing: 1 };
		expect(projectBackendStatus(status({ wiki, config: { wikiAutoIndexStoryVaults: false } })))
			.toMatchObject({ indexAttention: 1, vaultAttention: 1, wikiAttention: 2 });
		expect(projectBackendStatus(status({ wiki, config: { wikiAutoIndexStoryVaults: true } })))
			.toMatchObject({ indexAttention: 3, wikiAttention: 4 });
	});

	it('names the configured embedding provider, memory first', () => {
		expect(projectBackendStatus(status({ config: { memoryEmbeddingProvider: 'transformers', wikiEmbedProvider: 'openrouter' } }))).toMatchObject({ embeddingProvider: 'transformers', ollamaRequired: false });
		expect(projectBackendStatus(status({ config: { memoryEmbeddingProvider: '', wikiEmbedProvider: 'openrouter' } }))).toMatchObject({ embeddingProvider: 'openrouter' });
		expect(projectBackendStatus(status({ config: { memoryEmbeddingProvider: undefined, wikiEmbedProvider: undefined } }))).toMatchObject({ embeddingProvider: null });
	});

	it('counts wiki attention and failed jobs and reads failure classes as-is', () => {
		const projection = projectBackendStatus(status({
			wiki: { vaultStale: 2, vaultMissing: 1, indexStale: 1, indexMissing: 0 },
			jobs: { failed: 4, failureClasses: [
				{ storyId: 'story_a', type: 'chapter_summary', cause: 'provider_output', count: 3, sourceVersions: [7077, 7078], latestUpdatedAt: '2026-10-20T10:00:00.000Z', lastError: 'Bad JSON', retryable: true },
				{ storyId: null, type: 'wiki_index', cause: 'configuration', count: 1, sourceVersions: [], latestUpdatedAt: '2026-10-20T11:00:00.000Z', lastError: null, retryable: false },
				'not a failure class',
			] },
		}))!;
		expect(projection).toMatchObject({ vaultAttention: 3, indexAttention: 1, wikiAttention: 4, failedJobs: 4 });
		expect(projection.failureClasses).toEqual([
			{ storyId: 'story_a', type: 'chapter_summary', cause: 'provider_output', count: 3, sourceVersions: [7077, 7078], latestUpdatedAt: '2026-10-20T10:00:00.000Z', lastError: 'Bad JSON', retryable: true },
			{ storyId: null, type: 'wiki_index', cause: 'configuration', count: 1, sourceVersions: [], latestUpdatedAt: '2026-10-20T11:00:00.000Z', lastError: null, retryable: false },
		]);
	});

	it('ignores legacy Qdrant service health fields', () => {
		const projection = projectBackendStatus({
			...status(),
			services: { qdrant: { ok: false }, ollama: { ok: false } },
		})!;
		expect(projection).toMatchObject({ runtimeOk: true, ollamaOk: false, ollamaLabel: 'optional' });
		expect(projection).not.toHaveProperty('qdrantOk');
	});

	it('returns null without a status body and falls back for a missing data root', () => {
		expect(projectBackendStatus(null)).toBeNull();
		expect(projectBackendStatus([])).toBeNull();
		expect(projectBackendStatus({ ok: true })).toMatchObject({ runtimeOk: false, dataRoot: 'Data root unavailable', failedJobs: 0, failureClasses: [] });
	});
});

describe('system health verdict', () => {
	const healthy = { ok: true, configured: true };

	it('is ok when the runtime is up and nothing needs attention', () => {
		expect(verdict(projectBackendStatus(status()), healthy)).toEqual({ state: 'ok', attentionCount: 0 });
	});

	it('warns for failed jobs and wiki items needing repair', () => {
		expect(verdict(projectBackendStatus(status({ jobs: { failed: 2 } })), healthy)).toEqual({ state: 'warn', attentionCount: 1 });
		expect(verdict(projectBackendStatus(status({ jobs: { failed: 2 }, wiki: { indexMissing: 1 } })), healthy)).toEqual({ state: 'warn', attentionCount: 2 });
	});

	it('is an error when the runtime is down or health is unconfigured', () => {
		expect(verdict(projectBackendStatus(status({ ok: false })), healthy).state).toBe('error');
		expect(verdict(projectBackendStatus(status({ config: { wikiEmbedProvider: 'ollama' } })), healthy).state).toBe('error');
		expect(verdict(projectBackendStatus(status({ jobs: { failed: 1 } })), { ok: false, configured: false })).toEqual({ state: 'error', attentionCount: 2 });
		expect(verdict(null, { configured: false })).toEqual({ state: 'error', attentionCount: 1 });
	});

	it('is unknown before anything was read', () => {
		expect(verdict(null, null, null)).toEqual({ state: 'unknown', attentionCount: 0 });
		expect(verdict(null, healthy)).toEqual({ state: 'unknown', attentionCount: 0 });
	});

	it('labels each state', () => {
		expect(verdictLabel({ state: 'ok', attentionCount: 0 })).toBe('All systems ready');
		expect(verdictLabel({ state: 'warn', attentionCount: 1 })).toBe('1 item needs attention');
		expect(verdictLabel({ state: 'warn', attentionCount: 2 })).toBe('2 items need attention');
		expect(verdictLabel({ state: 'error', attentionCount: 1 })).toBe('Service problem');
		expect(verdictLabel({ state: 'unknown', attentionCount: 0 })).toBe('Not checked yet');
	});

	it('describes a wiki repair the way the Library did', () => {
		expect(wikiRepairMessage({ result: { queued: 1 } })).toBe('Ran 1 wiki repair job.');
		expect(wikiRepairMessage({ result: { queued: 3 } })).toBe('Ran 3 wiki repair jobs.');
		expect(wikiRepairMessage({ result: {} })).toBe('No wiki repair jobs needed.');
	});
});
