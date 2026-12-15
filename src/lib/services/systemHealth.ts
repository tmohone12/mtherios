/**
 * System health: one pure model of the runtime status for the System page and the rail/More status dot.
 * projectBackendStatus reads the /api/app/status body exactly as LibraryPanel's runtime footer did.
 */

import type { EngineCacheStatus } from '$lib/contracts/engine';

/** One row of /api/app/status jobs.failureClasses (the server's BackendJobFailureClass, read as-is). */
export interface SystemFailureClass {
	storyId: string | null;
	projectId?: string;
	type: string;
	cause: string;
	count: number;
	sourceVersions: number[];
	latestUpdatedAt: string;
	lastError: string | null;
	retryable: boolean;
}

export interface SystemProjection {
	runtimeOk: boolean;
	qdrantOk: boolean;
	ollamaOk: boolean;
	ollamaRequired: boolean;
	/** 'optional' when nothing is configured to embed through Ollama. */
	ollamaLabel: 'ok' | 'down' | 'optional';
	/** The memory (else wiki) embedding provider the server is configured with, e.g. 'transformers' or 'ollama'. */
	embeddingProvider: string | null;
	dataRoot: string;
	failedJobs: number;
	queued: number;
	running: number;
	vaultAttention: number;
	indexAttention: number;
	wikiAttention: number;
	failureClasses: SystemFailureClass[];
}

export type SystemVerdictState = 'ok' | 'warn' | 'error' | 'unknown';

export interface SystemVerdict {
	state: SystemVerdictState;
	/** How many separate things need attention (runtime, health, failed jobs, wiki). */
	attentionCount: number;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function numberField(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readFailureClasses(value: unknown): SystemFailureClass[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item))).map(item => ({
		storyId: typeof item.storyId === 'string' ? item.storyId : null,
		...(typeof item.projectId === 'string' ? { projectId: item.projectId } : {}),
		type: typeof item.type === 'string' ? item.type : 'unknown',
		cause: typeof item.cause === 'string' ? item.cause : 'unknown',
		count: numberField(item.count),
		sourceVersions: Array.isArray(item.sourceVersions) ? item.sourceVersions.filter((version): version is number => typeof version === 'number' && Number.isFinite(version)) : [],
		latestUpdatedAt: typeof item.latestUpdatedAt === 'string' ? item.latestUpdatedAt : '',
		lastError: typeof item.lastError === 'string' ? item.lastError : null,
		retryable: item.retryable === true,
	}));
}

/** The runtime facts in an /api/app/status body, or null when there is no body. */
export function projectBackendStatus(appStatus: unknown): SystemProjection | null {
	if (!appStatus || typeof appStatus !== 'object' || Array.isArray(appStatus)) return null;
	const backendStatus = appStatus as Record<string, unknown>;
	const config = asRecord(backendStatus.config);
	const services = asRecord(backendStatus.services);
	const qdrant = asRecord(services.qdrant);
	const ollama = asRecord(services.ollama);
	const jobs = asRecord(backendStatus.jobs);
	const wiki = asRecord(backendStatus.wiki);
	const ollamaRequired = config.wikiEmbedProvider === 'ollama' || config.memoryEmbeddingProvider === 'ollama';
	const vaultAttention = numberField(wiki.vaultStale) + numberField(wiki.vaultMissing);
	// A never-built vector index is expected with automatic indexing off. Stale ones still need attention.
	const indexAttention = numberField(wiki.indexStale) + (config.wikiAutoIndexStoryVaults === false ? 0 : numberField(wiki.indexMissing));
	const backendProjection = {
		runtimeOk: backendStatus.ok === true && qdrant.ok === true && (!ollamaRequired || ollama.ok === true),
		qdrantOk: qdrant.ok === true,
		ollamaOk: ollama.ok === true,
		ollamaRequired,
		dataRoot: typeof config.dataRoot === 'string' ? config.dataRoot : 'Data root unavailable',
		failedJobs: numberField(jobs.failed),
		vaultAttention,
		indexAttention,
		wikiAttention: vaultAttention + indexAttention,
	};
	const embeddingProvider = [config.memoryEmbeddingProvider, config.wikiEmbedProvider].find((value): value is string => typeof value === 'string' && value.length > 0) ?? null;
	return {
		...backendProjection,
		embeddingProvider,
		ollamaLabel: backendProjection.ollamaOk ? 'ok' : backendProjection.ollamaRequired ? 'down' : 'optional',
		queued: numberField(jobs.queued),
		running: numberField(jobs.running),
		failureClasses: readFailureClasses(jobs.failureClasses),
	};
}

/**
 * One state for the status dot. A runtime that is down or an unconfigured or failing /api/health is an
 * error; failed jobs or wiki items needing repair are a warning; no data at all is unknown.
 */
export function verdict(
	projection: SystemProjection | null,
	health: Record<string, unknown> | null,
	cache: EngineCacheStatus | null = null,
): SystemVerdict {
	if (!projection && !health && !cache) return { state: 'unknown', attentionCount: 0 };
	let errors = 0;
	let warnings = 0;
	if (projection && !projection.runtimeOk) errors += 1;
	if (health && (health.ok === false || health.configured === false)) errors += 1;
	if (projection && projection.failedJobs > 0) warnings += 1;
	if (projection && projection.wikiAttention > 0) warnings += 1;
	if (!projection && !errors) return { state: 'unknown', attentionCount: 0 };
	return { state: errors ? 'error' : warnings ? 'warn' : 'ok', attentionCount: errors + warnings };
}

/** Short status text for the More menu and the System page header. */
export function verdictLabel(value: SystemVerdict): string {
	if (value.state === 'ok') return 'All systems ready';
	if (value.state === 'unknown') return 'Not checked yet';
	if (value.state === 'error') return 'Service problem';
	return value.attentionCount === 1 ? '1 item needs attention' : `${value.attentionCount} items need attention`;
}

/** The message LibraryPanel showed after 'Repair wiki now'. */
export function wikiRepairMessage(response: { result?: unknown } | null | undefined): string {
	const count = numberField(asRecord(response?.result).queued);
	return count > 0
		? `Ran ${count} wiki repair ${count === 1 ? 'job' : 'jobs'}.`
		: 'No wiki repair jobs needed.';
}
