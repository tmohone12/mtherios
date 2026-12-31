import { env } from '$env/dynamic/private';
import { getMtheriosAppConfig, ensureServerDataDirs } from '$lib/server/app/config';
import { getServerMemoryConfig } from '$lib/server/env';
import { getBackendJobStats } from '$lib/server/jobs/processor';
import { getStoryVaultFreshnessSummary } from '$lib/server/wiki/storyVault';
import packageJson from '../../../../package.json';

export interface AppStatusInput {
	storyId?: string | null;
}

export async function getAppStatus(input: AppStatusInput = {}) {
	const config = getMtheriosAppConfig();
	const memory = getServerMemoryConfig();
	const storyId = input.storyId?.trim() || null;
	ensureServerDataDirs(config);
	const [ollama, jobs] = await Promise.all([
		probe(`${config.ollamaUrl.replace(/\/$/, '')}/api/tags`),
		getBackendJobStats(storyId).catch((error) => ({ error: error instanceof Error ? error.message : String(error) })),
	]);
	const wiki = await getStoryVaultFreshnessSummary(config)
		.catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));

	return {
		ok: true,
		mode: 'terminal-process',
		build: {
			identity: `${packageJson.name}@${packageJson.version}`,
			version: packageJson.version,
			source: (env.MYTHENGINE_BUILD_SOURCE ?? env.MTHERIOS_BUILD_SOURCE)?.trim() || 'local-checkout',
			artifact: (env.MYTHENGINE_BUILD_ARTIFACT ?? env.MTHERIOS_BUILD_ARTIFACT)?.trim() || 'runtime',
			externalId: (env.MYTHENGINE_BUILD_ID ?? env.MTHERIOS_BUILD_ID)?.trim() || null,
		},
		scope: {
			storyId,
		},
		runtime: {
			pid: process.pid,
			uptimeSeconds: Math.round(process.uptime()),
			timestamp: new Date().toISOString(),
		},
		config: {
			dataRoot: config.dataRoot,
			vaultRoot: config.vaultRoot,
			defaultVault: config.defaultVault,
			allowExternalVaults: config.allowExternalVaults,
			ollamaUrl: config.ollamaUrl,
			localKevEnabled: config.localKevEnabled, localEmbeddingsEnabled: config.localEmbeddingsEnabled,
			wikiEmbedProvider: config.wikiEmbedProvider,
			wikiEmbedModel: config.wikiEmbedModel,
			wikiAutoIndexStoryVaults: config.wikiAutoIndexStoryVaults,
			turnJobsEnabled: config.turnJobsEnabled,
			chapterRunnerEnabled: config.chapterRunnerEnabled,
			chapterRunnerStoryId: config.chapterRunnerStoryId,
			chapterThreshold: memory.chapterThreshold,
			postChapterBuffer: memory.postChapterBuffer,
			chaptersPerArc: memory.chaptersPerArc,
			memoryEmbeddingsConfigured: Boolean(memory.embeddingProvider && memory.embeddingModel),
			memoryEmbeddingProvider: memory.embeddingProvider,
			memoryEmbeddingModel: memory.embeddingModel,
			memoryEmbeddingDimensions: memory.embeddingDimensions,
			memoryEmbeddingBatchSize: memory.embeddingBatchSize,
			databaseConfigured: Boolean(env.DATABASE_URL),
		},
		services: {
			ollama,
		},
		jobs,
		wiki,
	};
}

async function probe(url: string): Promise<{ ok: boolean; status?: number; error?: string }> {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
		return { ok: response.ok, status: response.status };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
