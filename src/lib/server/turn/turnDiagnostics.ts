import type { WindowReceipt } from './continuityWindow';
import type { TurnInputCapReport } from './inputCap';
import { ServerGenerationError, type ServerGenerationResult } from './provider';
import { recordGenerationApiCalls } from '$lib/server/engine/generationAccounting';
import type { EngineCacheDebug } from './debugSnapshot';
import type { TimingEntry } from '$lib/server/performance/timing';
import type { TurnContext } from './context';
import type { ContextSelection } from '$lib/contracts/memory';
import { type ProviderProfile, type GenerationTiming, asRecord, sourceIds, sumNullable } from './turnValues';


export interface TurnPerformanceSummary {
	preparedCacheHit: boolean;
	prompt: {
		tokenEstimate: number;
		totalChars: number;
		messageCount: number;
	};
	cache: {
		hitCount: number;
		missCount: number;
		tokenEstimate: number;
		segmentCount: number;
	} | null;
	generation: {
		operationCount: number;
		durationMs: number;
		requestTokens: number | null;
		responseTokens: number | null;
		totalTokens: number | null;
		cachedInputTokens: number | null;
		cacheWriteTokens: number | null;
		providerCostUsd: number | null;
	};
	waterfall: {
		turnId: string | null;
		storyId: string | null;
		model: string | null;
		profile: string | null;
		totalMs: number;
		frontendOutboxFlushMs: number | null;
		commandRouterMs: number | null;
		resolveNarrativeMs: number;
		retrieveMemoryPacketMs: number;
		loadDbContextMs: number;
		loadTimelineBriefMs: number;
		loadWikiContextMs: number;
		buildPromptMs: number;
		inputTokens: number | null;
		outputTokens: number | null;
		promptBytes: number;
		recentMessageCount: number;
		wikiChunkCount: number;
		memoryItemCount: number;
		providerTimeToFirstTokenMs: number | null;
		providerTotalMs: number;
		providerRetries: number;
		providerTimeoutHit: boolean;
		persistMs: number;
		stateExtractionMode: 'deferred' | 'sync' | 'none';
		stateExtractionMs: number;
		vaultAppendMs: number;
		projectionBuildMs: number;
		cacheHit: boolean;
		stablePromptHash: string | null;
		dynamicContextHash: string | null;
	};
	topSpans: Array<{
		operation: string;
		durationMs: number;
	}>;
	slowTimings: Array<{
		operation: string;
		durationMs: number;
	}>;
}

export interface TurnContextReceipt {
	turnId: string;
	storyId: string;
	truncated: boolean;
	selection?: ContextSelection;
	included: {
		recentEntries: number;
		memoryNodes: number;
		wikiChunks: number;
		timelineEvents: number;
		chapters: number;
		arcs: number;
		chaptersSuppressedByArcs: number;
		chaptersSent: number;
		arcsSent: number;
		chaptersSuppressedByArc: number;
		memoryNodesSent: number;
		totalChars: number;
		totalTokens: number | null;
		facts: number;
		patchProposals: number;
		unresolvedCharacterReferences: number;
		continuityWarnings: number;
		factionSheets: string[];
	};
	skipped: Array<{
		source: string;
		reason: string;
	}>;
	unresolvedCharacterReferences: Array<{
		proposalId: string;
		name: string;
		contextLabel: string;
		reason: string;
		sourceEntryIds: string[];
	}>;
	continuityLedger: {
		facts: Array<{
			id: string;
			statement: string;
			sourceEntryIds: string[];
			sourcePatchIds: string[];
		}>;
		patchProposals: Array<{
			id: string;
			status: string;
			proposalType: string;
			targetTable: string;
			targetRecordId: string;
			reason: string;
			sourceEntryIds: string[];
			sourcePatchIds: string[];
		}>;
		warnings: Array<{
			id: string;
			level: string;
			status: string;
			title: string;
			sourceEntryIds: string[];
			sourcePatchIds: string[];
		}>;
	};
	cacheSegments: Array<{
		kind: string;
		cacheKey: string;
		contentHash: string;
		hit: boolean;
		invalidated: boolean;
		tokenEstimate: number;
		dependencyCount: number;
	}>;
	budgets: {
		dynamicContextTokensMax?: number;
		recentDialogueTokensMax?: number;
		recentDialogueTurnsMax?: number;
		memoryTokensUsed: number;
		memoryTokensMax: number;
		wikiCharsUsed: number;
		wikiCharsMax: number;
		/** What the input cap measured and left out of this request (inputCap.ts). */
		inputCap?: TurnInputCapReport;
		continuity?: WindowReceipt;
	};
}

function timingMs(timings: TimingEntry[], phase: string): number {
	return Math.max(0, Math.trunc(timings.find((timing) => timing.phase === phase)?.durationMs ?? 0));
}

function sumTimingMs(timings: TimingEntry[], phases: string[]): number {
	return phases.reduce((sum, phase) => sum + timingMs(timings, phase), 0);
}

function sortedTimingSpans(timings: TimingEntry[], thresholdMs = 0, limit = Number.POSITIVE_INFINITY): Array<{ operation: string; durationMs: number }> {
	return timings
		.filter((timing) => timing.durationMs >= thresholdMs)
		.map((timing) => ({
			operation: timing.phase,
			durationMs: Math.max(0, Math.trunc(timing.durationMs)),
		}))
		.sort((a, b) => b.durationMs - a.durationMs || a.operation.localeCompare(b.operation))
		.slice(0, limit);
}

function generationDuration(generationTimings: GenerationTiming[], operation: string): number {
	const timing = generationTimings.find((item) => item.operation === operation);
	return Math.max(0, Math.trunc(timing?.durationMs ?? 0));
}

function generationTimeToFirstToken(generationTimings: GenerationTiming[], operation: string): number | null {
	const timing = generationTimings.find((item) => item.operation === operation);
	return typeof timing?.timeToFirstTokenMs === 'number'
		? Math.max(0, Math.trunc(timing.timeToFirstTokenMs))
		: null;
}

export function countUnresolvedCharacterReferences(patchProposals: TurnContext['patchProposals']): number {
	const seen = new Set<string>();
	for (const proposal of patchProposals) {
		if (proposal.proposalType !== 'character_reference_review') continue;
		if (!['pending', 'needs_review'].includes(proposal.status)) continue;
		const metadata = asRecord(proposal.metadata);
		const sourceName = typeof metadata.sourceName === 'string' ? metadata.sourceName.trim() : '';
		const operations = Array.isArray(proposal.operations) ? proposal.operations : [];
		const operationName = operations
			.map((operation) => asRecord(asRecord(operation).value))
			.map((value) => typeof value.name === 'string' ? value.name.trim() : '')
			.find(Boolean) ?? '';
		const name = sourceName || operationName || proposal.targetRecordId;
		if (name) seen.add(name.toLowerCase());
	}
	return seen.size;
}

function unresolvedCharacterReferenceContextLabel(metadata: Record<string, unknown>): string {
	const referenceContext = typeof metadata.referenceContext === 'string' ? metadata.referenceContext.trim() : '';
	if (!referenceContext) return '';
	const detail = typeof metadata.agreementCategory === 'string' && metadata.agreementCategory.trim()
		? metadata.agreementCategory.trim()
		: typeof metadata.factionName === 'string' && metadata.factionName.trim()
			? metadata.factionName.trim()
			: typeof metadata.timelineTitle === 'string' && metadata.timelineTitle.trim()
				? metadata.timelineTitle.trim()
				: '';
	return detail ? `${referenceContext}/${detail.slice(0, 60)}` : referenceContext;
}

function unresolvedCharacterReferenceNameAndReason(proposal: TurnContext['patchProposals'][number]): { name: string; reason: string } {
	const metadata = asRecord(proposal.metadata);
	const operations = Array.isArray(proposal.operations) ? proposal.operations : [];
	const operationValue = operations
		.map((operation) => asRecord(asRecord(operation).value))
		.find((value) => typeof value.name === 'string' && value.name.trim().length > 0);
	const sourceName = typeof metadata.sourceName === 'string' ? metadata.sourceName.trim() : '';
	const operationName = typeof operationValue?.name === 'string' ? operationValue.name.trim() : '';
	const operationDescription = typeof operationValue?.description === 'string' ? operationValue.description.trim() : '';
	return {
		name: sourceName || operationName || proposal.targetRecordId,
		reason: operationDescription || proposal.reason,
	};
}

export function summarizeUnresolvedCharacterReferences(patchProposals: TurnContext['patchProposals']): TurnContextReceipt['unresolvedCharacterReferences'] {
	const seen = new Set<string>();
	const references: TurnContextReceipt['unresolvedCharacterReferences'] = [];
	for (const proposal of patchProposals) {
		if (proposal.proposalType !== 'character_reference_review') continue;
		if (!['pending', 'needs_review'].includes(proposal.status)) continue;
		const { name, reason } = unresolvedCharacterReferenceNameAndReason(proposal);
		if (!name) continue;
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		references.push({
			proposalId: proposal.id,
			name: name.slice(0, 120),
			contextLabel: unresolvedCharacterReferenceContextLabel(asRecord(proposal.metadata)),
			reason: reason.slice(0, 180),
			sourceEntryIds: proposal.sourceEntryIds.slice(0, 3),
		});
		if (references.length >= 12) break;
	}
	return references;
}

function sanitizeContinuityLedger(input?: Partial<TurnContextReceipt['continuityLedger']>): TurnContextReceipt['continuityLedger'] {
	return {
		facts: (input?.facts ?? [])
			.map((fact) => ({
				id: fact.id.trim(),
				statement: fact.statement.trim().slice(0, 180),
				sourceEntryIds: sourceIds(...fact.sourceEntryIds).slice(0, 3),
				sourcePatchIds: sourceIds(...fact.sourcePatchIds).slice(0, 3),
			}))
			.filter((fact) => fact.id && fact.statement)
			.slice(0, 6),
		patchProposals: (input?.patchProposals ?? [])
			.map((proposal) => ({
				id: proposal.id.trim(),
				status: proposal.status.trim(),
				proposalType: proposal.proposalType.trim(),
				targetTable: proposal.targetTable.trim(),
				targetRecordId: proposal.targetRecordId.trim(),
				reason: proposal.reason.trim().slice(0, 180),
				sourceEntryIds: sourceIds(...proposal.sourceEntryIds).slice(0, 3),
				sourcePatchIds: sourceIds(...proposal.sourcePatchIds).slice(0, 3),
			}))
			.filter((proposal) => proposal.id && proposal.proposalType)
			.slice(0, 6),
		warnings: (input?.warnings ?? [])
			.map((warning) => ({
				id: warning.id.trim(),
				level: warning.level.trim(),
				status: warning.status.trim(),
				title: warning.title.trim().slice(0, 120),
				sourceEntryIds: sourceIds(...warning.sourceEntryIds).slice(0, 3),
				sourcePatchIds: sourceIds(...warning.sourcePatchIds).slice(0, 3),
			}))
			.filter((warning) => warning.id && warning.title)
			.slice(0, 6),
	};
}

export function summarizeContinuityLedger(ctx: TurnContext): TurnContextReceipt['continuityLedger'] {
	return sanitizeContinuityLedger({
		facts: ctx.facts.slice(0, 6).map((fact) => ({
			id: fact.id,
			statement: fact.statement,
			sourceEntryIds: fact.sourceEntryIds,
			sourcePatchIds: fact.sourcePatchIds,
		})),
		patchProposals: ctx.patchProposals.slice(0, 6).map((proposal) => ({
			id: proposal.id,
			status: proposal.status,
			proposalType: proposal.proposalType,
			targetTable: proposal.targetTable,
			targetRecordId: proposal.targetRecordId,
			reason: proposal.reason,
			sourceEntryIds: proposal.sourceEntryIds,
			sourcePatchIds: proposal.sourcePatchIds,
		})),
		warnings: ctx.continuityWarnings.slice(0, 6).map((warning) => ({
			id: warning.id,
			level: warning.level,
			status: warning.status,
			title: warning.title,
			sourceEntryIds: warning.sourceEntryIds,
			sourcePatchIds: warning.sourcePatchIds,
		})),
	});
}

export function buildTurnContextReceipt(input: {
	turnId: string;
	storyId: string;
	truncated?: boolean;
	selection?: ContextSelection;
	recentEntryCount?: number | null;
	memoryNodeCount?: number | null;
	wikiChunkCount?: number | null;
	timelineEventCount?: number | null;
	chapterCount?: number | null;
	arcCount?: number | null;
	chaptersSuppressedByArcs?: number | null;
	promptChars?: number | null;
	promptTokens?: number | null;
	factCount?: number | null;
	patchProposalCount?: number | null;
	unresolvedCharacterReferenceCount?: number | null;
	continuityWarningCount?: number | null;
	factionIds?: string[];
	skipped?: Array<{ source: string; reason: string }>;
	unresolvedCharacterReferences?: Array<{
		proposalId?: string | null;
		name?: string | null;
		contextLabel?: string | null;
		reason?: string | null;
		sourceEntryIds?: string[] | null;
	}>;
	continuityLedger?: Partial<TurnContextReceipt['continuityLedger']>;
	cacheSegments?: Array<{
		kind?: string | null;
		cacheKey?: string | null;
		contentHash?: string | null;
		hit?: boolean | null;
		invalidated?: boolean | null;
		tokenEstimate?: number | null;
		dependencyCount?: number | null;
	}>;
	budgets?: Partial<TurnContextReceipt['budgets']>;
}): TurnContextReceipt {
	const clampCount = (value: number | null | undefined) => Math.max(0, Math.trunc(Number.isFinite(value) ? Number(value) : 0));
	const factionSheets = [...new Set((input.factionIds ?? []).map((id) => id.trim()).filter(Boolean))];
	const skipped = (input.skipped ?? [])
		.map((item) => ({ source: item.source.trim(), reason: item.reason.trim() }))
		.filter((item) => item.source && item.reason);
	const unresolvedCharacterReferences = (input.unresolvedCharacterReferences ?? [])
		.map((reference) => ({
			proposalId: (reference.proposalId ?? '').trim(),
			name: (reference.name ?? '').trim(),
			contextLabel: (reference.contextLabel ?? '').trim(),
			reason: (reference.reason ?? '').trim(),
			sourceEntryIds: [...new Set((reference.sourceEntryIds ?? []).map((id) => id.trim()).filter(Boolean))].slice(0, 3),
		}))
		.filter((reference) => reference.proposalId && reference.name)
		.slice(0, 12);
	const continuityLedger = sanitizeContinuityLedger(input.continuityLedger);
	const cacheSegments = (input.cacheSegments ?? [])
		.map((segment) => ({
			kind: (segment.kind ?? '').trim(),
			cacheKey: (segment.cacheKey ?? '').trim(),
			contentHash: (segment.contentHash ?? '').trim(),
			hit: segment.hit === true,
			invalidated: segment.invalidated === true,
			tokenEstimate: clampCount(segment.tokenEstimate),
			dependencyCount: clampCount(segment.dependencyCount),
		}))
		.filter((segment) => segment.kind && segment.cacheKey && segment.contentHash)
		.slice(0, 12);
	const budgets = input.budgets ?? {};
	return {
		turnId: input.turnId,
		storyId: input.storyId,
		truncated: input.truncated === true || skipped.some((item) => item.reason.includes('truncated')),
		...(input.selection ? { selection: input.selection } : {}),
		included: {
			recentEntries: clampCount(input.recentEntryCount),
			memoryNodes: clampCount(input.memoryNodeCount),
			wikiChunks: clampCount(input.wikiChunkCount),
			timelineEvents: clampCount(input.timelineEventCount),
			chapters: clampCount(input.chapterCount),
			arcs: clampCount(input.arcCount),
			chaptersSuppressedByArcs: clampCount(input.chaptersSuppressedByArcs),
			chaptersSent: clampCount(input.chapterCount),
			arcsSent: clampCount(input.arcCount),
			chaptersSuppressedByArc: clampCount(input.chaptersSuppressedByArcs),
			memoryNodesSent: clampCount(input.memoryNodeCount),
			totalChars: clampCount(input.promptChars),
			totalTokens: input.promptTokens == null ? null : clampCount(input.promptTokens),
			facts: clampCount(input.factCount),
			patchProposals: clampCount(input.patchProposalCount),
			unresolvedCharacterReferences: clampCount(input.unresolvedCharacterReferenceCount),
			continuityWarnings: clampCount(input.continuityWarningCount),
			factionSheets,
		},
		skipped,
		unresolvedCharacterReferences,
		continuityLedger,
		cacheSegments,
		budgets: {
			...(budgets.dynamicContextTokensMax == null ? {} : { dynamicContextTokensMax: clampCount(budgets.dynamicContextTokensMax) }),
			...(budgets.recentDialogueTokensMax == null ? {} : { recentDialogueTokensMax: clampCount(budgets.recentDialogueTokensMax) }),
			...(budgets.recentDialogueTurnsMax == null ? {} : { recentDialogueTurnsMax: clampCount(budgets.recentDialogueTurnsMax) }),
			memoryTokensUsed: clampCount(budgets.memoryTokensUsed),
			memoryTokensMax: clampCount(budgets.memoryTokensMax),
			wikiCharsUsed: clampCount(budgets.wikiCharsUsed),
			wikiCharsMax: clampCount(budgets.wikiCharsMax),
			...(budgets.continuity ? { continuity: budgets.continuity } : {}),
			...(budgets.inputCap ? { inputCap: budgets.inputCap } : {}),
		},
	};
}

export function buildTurnPerformanceSummary(input: {
	turnId?: string | null;
	storyId?: string | null;
	totalMs?: number | null;
	model?: string | null;
	profile?: string | null;
	stateExtractionMode?: 'deferred' | 'sync' | 'none';
	stablePromptHash?: string | null;
	dynamicContextHash?: string | null;
	recentMessageCount?: number | null;
	wikiChunkCount?: number | null;
	memoryItemCount?: number | null;
	preparedCacheHit: boolean;
	prompt: {
		tokenEstimate: number;
		totalChars: number;
		messageCount: number;
	};
	cache: EngineCacheDebug | null;
	generationTimings: GenerationTiming[];
	timings: TimingEntry[];
	slowTimingThresholdMs?: number;
}): TurnPerformanceSummary {
	const slowTimingThresholdMs = Math.max(0, Math.trunc(input.slowTimingThresholdMs ?? 500));
	const generation = {
		operationCount: input.generationTimings.length,
		durationMs: input.generationTimings.reduce((sum, timing) => sum + Math.max(0, Math.trunc(timing.durationMs)), 0),
		requestTokens: sumNullable(input.generationTimings.map((timing) => timing.requestTokens)),
		responseTokens: sumNullable(input.generationTimings.map((timing) => timing.responseTokens)),
		totalTokens: sumNullable(input.generationTimings.map((timing) => timing.totalTokens)),
		cachedInputTokens: sumNullable(input.generationTimings.map((timing) => timing.cachedInputTokens)),
		cacheWriteTokens: sumNullable(input.generationTimings.map((timing) => timing.cacheWriteTokens)),
		providerCostUsd: sumNullable(input.generationTimings.map((timing) => timing.providerCostUsd)),
	};
	const cacheHit = input.preparedCacheHit || (input.cache?.hitCount ?? 0) > 0;
	const waterfall = {
		turnId: input.turnId ?? null,
		storyId: input.storyId ?? null,
		model: input.model ?? null,
		profile: input.profile ?? null,
		totalMs: Math.max(0, Math.trunc(input.totalMs ?? 0)),
		frontendOutboxFlushMs: null,
		commandRouterMs: null,
		resolveNarrativeMs: timingMs(input.timings, 'turn.service_config.narrative'),
		retrieveMemoryPacketMs: timingMs(input.timings, 'turn.memory_retrieval'),
		loadDbContextMs: timingMs(input.timings, 'turn.context_load'),
		loadTimelineBriefMs: timingMs(input.timings, 'turn.gm_timeline_brief'),
		loadWikiContextMs: timingMs(input.timings, 'turn.wiki_context'),
		buildPromptMs: timingMs(input.timings, 'turn.prompt_assembly'),
		inputTokens: generation.requestTokens,
		outputTokens: generation.responseTokens,
		promptBytes: Math.max(0, Math.trunc(input.prompt.totalChars)),
		recentMessageCount: Math.max(0, Math.trunc(input.recentMessageCount ?? input.prompt.messageCount)),
		wikiChunkCount: Math.max(0, Math.trunc(input.wikiChunkCount ?? 0)),
		memoryItemCount: Math.max(0, Math.trunc(input.memoryItemCount ?? 0)),
		providerTimeToFirstTokenMs: generationTimeToFirstToken(input.generationTimings, 'turn.narration'),
		providerTotalMs: generationDuration(input.generationTimings, 'turn.narration'),
		providerRetries: input.generationTimings.reduce((sum, timing) => sum + Math.max(0, Math.trunc(timing.retryCount ?? 0)), 0),
		providerTimeoutHit: false,
		persistMs: sumTimingMs(input.timings, [
			'turn.persistence.allocate_position_version',
			'turn.persistence.entries',
		]),
		stateExtractionMode: input.stateExtractionMode ?? 'none',
		stateExtractionMs: sumTimingMs(input.timings, [
			'turn.llm.state_extraction',
			'turn.state_extraction.enqueue',
		]),
		vaultAppendMs: timingMs(input.timings, 'turn.campaign_vault.append_evidence'),
		projectionBuildMs: timingMs(input.timings, 'turn.final_response.readback'),
		cacheHit,
		stablePromptHash: input.stablePromptHash ?? null,
		dynamicContextHash: input.dynamicContextHash ?? null,
	} satisfies TurnPerformanceSummary['waterfall'];
	return {
		preparedCacheHit: input.preparedCacheHit,
		prompt: {
			tokenEstimate: Math.max(0, Math.trunc(input.prompt.tokenEstimate)),
			totalChars: Math.max(0, Math.trunc(input.prompt.totalChars)),
			messageCount: Math.max(0, Math.trunc(input.prompt.messageCount)),
		},
		cache: input.cache ? {
			hitCount: Math.max(0, Math.trunc(input.cache.hitCount)),
			missCount: Math.max(0, Math.trunc(input.cache.missCount)),
			tokenEstimate: Math.max(0, Math.trunc(input.cache.tokenEstimate ?? 0)),
			segmentCount: input.cache.segments.length,
		} : null,
		generation,
		waterfall,
		topSpans: sortedTimingSpans(input.timings, 0, 8),
		slowTimings: sortedTimingSpans(input.timings, slowTimingThresholdMs),
	};
}

function slowTurnThresholdMs(): number {
	const raw = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.MTHERIOS_SLOW_TURN_MS;
	const parsed = Number.parseInt(raw ?? '', 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 8_000;
}

export function logSlowTurn(
	performance: TurnPerformanceSummary,
	thresholdMs = slowTurnThresholdMs(),
	warn: (message: string, payload: Record<string, unknown>) => void = console.warn,
): void {
	if (performance.waterfall.totalMs < thresholdMs) return;
	warn('[slow-turn]', {
		turnId: performance.waterfall.turnId,
		storyId: performance.waterfall.storyId,
		totalMs: performance.waterfall.totalMs,
		model: performance.waterfall.model,
		topSpans: performance.topSpans.slice(0, 8),
	});
}

export function generationErrorResult(error: unknown): ServerGenerationError['result'] | null {
	return error instanceof ServerGenerationError ? error.result : null;
}

export function timingFromResult(
	operation: string,
	serviceId: string,
	result: ServerGenerationResult | ServerGenerationError['result'],
	status: 'success' | 'error',
): GenerationTiming {
	// Turn timings describe the source generation; API ledger deduplication is separate.
	const usage = result.usage;
	const finishReason = 'finishReason' in result ? result.finishReason ?? null : null;
	return {
		operation,
		serviceId,
		model: result.model ?? null,
		status,
		durationMs: Math.max(0, Math.trunc(result.durationMs)),
		timeToFirstTokenMs: 'timeToFirstTokenMs' in result && typeof result.timeToFirstTokenMs === 'number'
			? Math.max(0, Math.trunc(result.timeToFirstTokenMs))
			: null,
		retryCount: Math.max(0, Math.trunc(result.retryCount ?? 0)),
		finishReason,
		requestTokens: usage?.requestTokens ?? null,
		responseTokens: usage?.responseTokens ?? null,
		totalTokens: usage?.totalTokens ?? null,
		cachedInputTokens: usage?.cachedInputTokens ?? null,
		cacheWriteTokens: usage?.cacheWriteTokens ?? null,
		providerCostUsd: usage?.providerCostUsd ?? null,
	};
}

export function hitMaxOutputLimit(result: ServerGenerationResult, maxTokens: number | undefined): boolean {
	const reason = result.finishReason?.trim().toLowerCase();
	if (reason && ['length', 'max_tokens', 'max_output_tokens', 'token_limit', 'content_filter_length'].includes(reason)) {
		return true;
	}
	const responseTokens = result.usage.responseTokens;
	if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens)) return false;
	if (typeof responseTokens !== 'number' || !Number.isFinite(responseTokens)) return false;
	return Math.trunc(responseTokens) >= Math.trunc(maxTokens);
}

export async function logGenerationCall(options: {
	storyId: string;
	clientTurnId: string;
	serviceId: string;
	operation: string;
	profile: ProviderProfile;
	result: ServerGenerationResult | ServerGenerationError['result'];
	status: 'success' | 'error';
	error?: unknown;
	metadata?: Record<string, unknown>;
}): Promise<void> {
	await recordGenerationApiCalls({ ...options, metadata: { clientTurnId: options.clientTurnId, ...options.metadata } });
}
