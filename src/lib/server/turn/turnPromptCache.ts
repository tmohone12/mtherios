import { eq } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { stories } from '$lib/server/db/schema';
import type { TurnRequest } from '$lib/contracts/memory';
import { chaptersForPromptContinuity } from './promptPacket';
import type { ServerGenerationOptions } from './provider';
import { resolveServiceGeneration } from '$lib/server/engine/llmSettings';
import { unsettledTurnStateExtractions } from '$lib/server/jobs/outbox';
import type { TurnContext } from './context';
import { countTokens, truncateToTokenBudget } from '$lib/utils/tokens';
import { sliceWellFormedText, toWellFormedText } from './wellFormedText';
import { loadAuthoredGmContext } from './authoredContext';
import type { RetainedMapping, RetainedRange } from './promptReceipt';
import { serviceTierOption } from '$lib/contracts/modelTasks';
import { resolveStoryNarrativePreset } from '$lib/server/engine/promptPresets';
import { stableJson, hashText, type ResolvedGenerationService, asRecord } from './turnValues';
import { unsettledStateNotice } from './turnRecovery';
import type { PreparedTurnContext } from './turnContext';


const CONTINUITY_CACHE_SAGA_SUMMARY_CHAR_LIMIT = 2400;
const CONTINUITY_CACHE_LIST_LIMIT = 12;
const CONTINUITY_CACHE_LIST_ITEM_CHAR_LIMIT = 180;

function compactContinuityCacheText(value: string | null | undefined, max: number): string {
	const text = toWellFormedText(value ?? '').trim();
	if (text.length <= max) return text;
	return `${sliceWellFormedText(text, max - 3).trimEnd()}...`;
}

function compactContinuityCacheList(values: string[], limit = CONTINUITY_CACHE_LIST_LIMIT): string[] {
	return values
		.slice(0, limit)
		.map((value) => compactContinuityCacheText(value, CONTINUITY_CACHE_LIST_ITEM_CHAR_LIMIT))
		.filter(Boolean);
}

export function buildCampaignContinuityCachePayload(ctx: Pick<TurnContext, 'chapters' | 'arcs' | 'sagas'>) {
	const chapters = chaptersForPromptContinuity(ctx.chapters, ctx.arcs);
	return {
		chapters: chapters.map((chapter) => ({
			id: chapter.id,
			number: chapter.number,
			title: chapter.title,
			sceneOutcome: chapter.sceneOutcome,
			openThreads: chapter.openThreads,
			updatedAt: chapter.updatedAt,
		})),
		arcs: ctx.arcs.map((arc) => ({
			id: arc.id,
			number: arc.number,
			title: arc.title,
			summary: arc.summary,
			chapterIds: arc.chapterIds,
			openThreadIds: arc.openThreadIds,
			updatedAt: arc.updatedAt,
		})),
		sagas: ctx.sagas.map((saga) => ({
			id: saga.id,
			number: saga.number,
			title: saga.title,
			summary: compactContinuityCacheText(saga.summary, CONTINUITY_CACHE_SAGA_SUMMARY_CHAR_LIMIT),
			arcIds: saga.arcIds,
			keyFactionShifts: compactContinuityCacheList(saga.keyFactionShifts),
			majorPowerChanges: compactContinuityCacheList(saga.majorPowerChanges),
			lingeringThreads: compactContinuityCacheList(saga.lingeringThreads),
			overallTone: compactContinuityCacheText(saga.overallTone, CONTINUITY_CACHE_LIST_ITEM_CHAR_LIMIT),
			updatedAt: saga.updatedAt,
		})),
	};
}

export function buildProviderPromptCacheKey(input: {
	providerType: string;
	model: string | null | undefined;
	storyId: string;
	stablePromptHash: string;
	storyStaticHash?: string | null;
}): string {
	return [
		'mtherios',
		'v3',
		input.providerType || 'unknown',
		input.model || 'default',
		input.storyId,
		input.stablePromptHash.slice(0, 16),
		input.storyStaticHash?.slice(0, 16) || null,
	].filter(Boolean).join(':');
}

/**
 * What the input cap sets aside for text the prompt builder does not see: the GM instruction that closes the
 * system prompt and the turn's own message with its tool observations. A constant, so the dialogue budget does
 * not move with the length of what the player typed.
 */
export const TURN_INPUT_CAP_RESERVED_CHARS = 9_000;

/** Narrator cache markers on Claude outlive the 5-60 minute pauses between turns. */
export const NARRATOR_CACHE_TTL = '1h' as const;

type NarratorPrefixSource = Pick<PreparedTurnContext, 'oocMode' | 'narrativeProfile' | 'narrativeGeneration' | 'narrativeSystem'
	| 'narrativeSystemCacheBoundary' | 'narrativeSystemCacheBoundaries' | 'narrativeSystemHistory' | 'narrativePromptCacheKey'>;

/**
 * Settings every narrator request shares. The GM investigation and the final narration both render
 * their prefix from these (tools, system blocks, transcript), so the narration pass reads the
 * investigation's prompt cache; only the tail after the transcript differs.
 */
export function narratorGenerationOptions(prepared: NarratorPrefixSource) {
	return {
		profile: prepared.narrativeProfile,
		model: prepared.narrativeGeneration.model,
		temperature: prepared.narrativeGeneration.temperature,
		reasoningEffort: prepared.narrativeGeneration.reasoningEffort,
		...serviceTierOption(prepared.narrativeGeneration),
		system: prepared.narrativeSystem,
		systemCacheBoundary: prepared.narrativeSystemCacheBoundary ?? undefined,
		systemCacheBoundaries: prepared.narrativeSystemCacheBoundaries,
		...(prepared.narrativeSystemHistory ? { systemHistory: prepared.narrativeSystemHistory } : {}),
		contextAfterDialogue: !prepared.oocMode,
		cache: { key: prepared.narrativePromptCacheKey, retention: 'in_memory' as const },
		cacheTtl: NARRATOR_CACHE_TTL,
	} satisfies Partial<ServerGenerationOptions>;
}

/** The final narration request without its callbacks. */
export function narrationGenerationOptions(prepared: NarratorPrefixSource & Pick<PreparedTurnContext, 'prompt'>,
	input: { systemDynamic: string; prompt: string }): ServerGenerationOptions {
	return {
		...narratorGenerationOptions(prepared),
		maxTokens: prepared.narrativeGeneration.maxTokens,
		providerOutputLimit: true,
		timeoutMs: 240_000,
		systemDynamic: input.systemDynamic,
		messages: prepared.prompt.messages,
		prompt: input.prompt,
	};
}

/**
 * Scene-context tokens a final narration request has left: model capacity minus the output
 * allowance, the provider's 512-token framing reserve with a small margin, the request's fixed text,
 * and the tool definitions it sends (a Pi narration repeats the investigation's for its cached prefix).
 */
export function narrationContextBudget(input: { capacityTokens: number; maxTokens?: number; fixedTokens: number; toolTokens?: number }): number {
	return Math.max(0, input.capacityTokens - (input.maxTokens ?? 4096) - 544 - input.fixedTokens - (input.toolTokens ?? 0));
}

function preparedTurnCacheKey(storyId: string, clientTurnId: string): string {
	return `${storyId}:${clientTurnId}`;
}

function preparedTurnFingerprint(request: TurnRequest): string {
	return hashText(stableJson({
		sceneEvidence: process.env.MYTHENGINE_SCENE_EVIDENCE === '1',
		storyId: request.storyId,
		clientTurnId: request.clientTurnId,
		playerText: request.playerText,
		actionType: request.actionType ?? null,
		providerProfile: request.providerProfile ?? null,
		generation: request.generation ?? null,
		clientContext: request.clientContext ?? null,
	}));
}

function trimPreparedTurnCache(now = Date.now()): void {
	for (const [key, entry] of preparedTurnCache) {
		if (entry.expiresAt <= now) preparedTurnCache.delete(key);
	}
	while (preparedTurnCache.size > PREPARED_TURN_CACHE_MAX) {
		const oldest = preparedTurnCache.keys().next().value;
		if (!oldest) break;
		preparedTurnCache.delete(oldest);
	}
}

function preparedNarrativeSettingFingerprint(setting: ResolvedGenerationService['setting']): string {
	if (!setting) return 'missing';
	return hashText(stableJson({
		serviceId: setting.serviceId,
		providerType: setting.providerType,
		model: setting.model,
		baseUrl: setting.baseUrl,
		temperature: setting.temperature,
		maxTokens: setting.maxTokens,
		topP: setting.topP,
		frequencyPenalty: setting.frequencyPenalty,
		presencePenalty: setting.presencePenalty,
		reasoningEffort: setting.reasoningEffort,
		...(setting.serviceTier ? { serviceTier: setting.serviceTier } : {}),
		contextBudget: setting.contextBudget,
		enabled: setting.enabled,
		systemPromptOverride: setting.systemPromptOverride,
		updatedAt: setting.updatedAt,
	}));
}

function preparedSceneSelectionFingerprint(story: Pick<typeof stories.$inferSelect, 'metadata' | 'currentLocationId' | 'currentTurn'>): string {
	const metadata = asRecord(story.metadata);
	return hashText(stableJson({ currentLocationId: story.currentLocationId, currentTurn: story.currentTurn,
		plotBrain: metadata.plotBrain ?? null, strategicWorldFrame: metadata.strategicWorldFrame ?? null,
		factionPresentation: metadata.factionPresentation ?? null }));
}

function preparedTurnFreshness(prepared: PreparedTurnContext): PreparedCacheEntry['freshness'] {
	return {
		storyServerVersion: prepared.ctxWithTimeline.story.serverVersion,
		sceneCheckpointFingerprint: hashText(stableJson(asRecord(prepared.ctxWithTimeline.story.metadata).sceneCheckpoint ?? null)),
		sceneSelectionFingerprint: preparedSceneSelectionFingerprint(prepared.ctxWithTimeline.story),
		narrativeSettingFingerprint: preparedNarrativeSettingFingerprint(prepared.narrativeService.setting),
		authoredContextFingerprint: prepared.authoredContext.fingerprint,
		narrativePresetFingerprint: stableJson(prepared.narrativePresetUse),
		gameplayNotice: prepared.ctxWithTimeline.gameplayNotice ?? null,
	};
}

async function isPreparedTurnFresh(entry: PreparedCacheEntry): Promise<boolean> {
	const db = getDb();
	const [[story], narrative] = await Promise.all([
		db.select({ serverVersion: stories.serverVersion, metadata: stories.metadata,
			currentLocationId: stories.currentLocationId, currentTurn: stories.currentTurn, currentWorldTime: stories.currentWorldTime }).from(stories).where(eq(stories.id, entry.prepared.request.storyId)).limit(1),
		resolveServiceGeneration('narrative'),
	]);
	const setting = narrative.setting;
	const authoredContext = await loadAuthoredGmContext(entry.prepared.ctxWithTimeline);
	const preset = entry.prepared.oocMode ? null : await resolveStoryNarrativePreset(entry.prepared.request.storyId);
	const gameplayNotice = unsettledStateNotice(await unsettledTurnStateExtractions(entry.prepared.request.storyId).catch(() => []));
	return Boolean(story)
		&& gameplayNotice === entry.freshness.gameplayNotice
		&& stableJson(preset?.use ?? null) === entry.freshness.narrativePresetFingerprint
		&& hashText(stableJson(asRecord(story.metadata).sceneCheckpoint ?? null)) === entry.freshness.sceneCheckpointFingerprint
		&& preparedSceneSelectionFingerprint(story) === entry.freshness.sceneSelectionFingerprint
		&& authoredContext.fingerprint === entry.freshness.authoredContextFingerprint
		&& story.serverVersion === entry.freshness.storyServerVersion
		&& preparedNarrativeSettingFingerprint(setting ? {
			...setting,
			serviceId: setting.serviceId,
		} : null) === entry.freshness.narrativeSettingFingerprint;
}

export async function readPreparedTurn(request: TurnRequest, consume: boolean): Promise<PreparedTurnContext | null> {
	trimPreparedTurnCache();
	const key = preparedTurnCacheKey(request.storyId, request.clientTurnId);
	const entry = preparedTurnCache.get(key);
	if (!entry || entry.fingerprint !== preparedTurnFingerprint(request)) return null;
	if (!(await isPreparedTurnFresh(entry))) {
		preparedTurnCache.delete(key);
		return null;
	}
	if (consume) preparedTurnCache.delete(key);
	return entry.prepared;
}

export function writePreparedTurn(prepared: PreparedTurnContext): void {
	trimPreparedTurnCache();
	preparedTurnCache.set(preparedTurnCacheKey(prepared.request.storyId, prepared.request.clientTurnId), {
		fingerprint: preparedTurnFingerprint(prepared.request),
		expiresAt: Date.now() + PREPARED_TURN_TTL_MS,
		freshness: preparedTurnFreshness(prepared),
		prepared,
	});
	trimPreparedTurnCache();
}

export function calculateDynamicContextBudget(input: {
	contextWindowTokens: number;
	configuredContextBudget?: number | null;
	fixedInputTokens: number;
	outputReserveTokens: number;
	framingReserveTokens?: number;
}): { maxDynamicContextTokens: number; availableTokens: number; clamped: boolean } {
	const framingReserveTokens = Math.max(0, Math.trunc(input.framingReserveTokens ?? 512));
	const availableTokens = Math.max(0, Math.trunc(input.contextWindowTokens)
		- Math.max(0, Math.trunc(input.fixedInputTokens))
		- Math.max(0, Math.trunc(input.outputReserveTokens))
		- framingReserveTokens);
	const configured = typeof input.configuredContextBudget === 'number' && input.configuredContextBudget > 0
		? Math.trunc(input.configuredContextBudget)
		: availableTokens;
	return {
		maxDynamicContextTokens: Math.min(configured, availableTokens),
		availableTokens,
		clamped: configured > availableTokens,
	};
}
const PREPARED_TURN_TTL_MS = 120_000;
const PREPARED_TURN_CACHE_MAX = 48;

type PreparedCacheEntry = {
	fingerprint: string;
	expiresAt: number;
	freshness: {
		storyServerVersion: number;
		sceneCheckpointFingerprint: string;
		sceneSelectionFingerprint: string;
		narrativeSettingFingerprint: string;
		authoredContextFingerprint: string;
		narrativePresetFingerprint: string;
		/** An earlier turn's extraction can finish or fail without changing the story version. */
		gameplayNotice: string | null;
	};
	prepared: PreparedTurnContext;
};

const preparedTurnCache = new Map<string, PreparedCacheEntry>();

export function truncateTailToTokenBudget(value: string, maxTokens: number): string {
	if (!value || maxTokens <= 0) return '';
	if (countTokens(value) <= maxTokens) return value;
	let low = 0;
	let high = value.length;
	while (low < high) {
		const length = Math.floor((low + high + 1) / 2);
		const candidate = toWellFormedText(value.slice(value.length - length));
		if (countTokens(candidate) <= maxTokens) low = length;
		else high = length - 1;
	}
	return toWellFormedText(value.slice(value.length - low));
}

export function applyPromptContextBudget(
	value: string,
	maxTokens: number | null | undefined,
	onRetainedRanges?: (ranges: RetainedRange[]) => void,
	wholeRecords: RetainedRange[] = [],
	requiredRecords: RetainedRange[] = [],
): { value: string; truncated: boolean; mappings: RetainedMapping[] } {
	const cleanValue = toWellFormedText(value);
	if (!maxTokens || maxTokens <= 0 || countTokens(cleanValue) <= maxTokens) {
		onRetainedRanges?.([{ start: 0, end: cleanValue.length }]);
		return { value: cleanValue, truncated: cleanValue !== value, mappings: [{ sourceStart: 0, sourceEnd: cleanValue.length, targetStart: 0, targetEnd: cleanValue.length }] };
	}
	const finalInstruction = 'Return only GM narration prose for the player action. Do not include JSON, ending choices, numbered options, menus, or OOC notes in this response.';
	const hasContextEnvelope = cleanValue.includes('<context_data>');
	const marker = '\n\n[Backend context budget truncated the middle of lower-priority context. Whole records crossing this boundary were omitted. Missing historical context does not mean an event did not happen.]\n\n';
	const closing = hasContextEnvelope ? '\n\n</context_data>\n\n' : '\n\n';
	const reservedTokens = countTokens(marker) + countTokens(closing) + countTokens(finalInstruction);
	if (maxTokens <= reservedTokens + 32 || !cleanValue.endsWith(finalInstruction)) {
		let shortened = truncateToTokenBudget(cleanValue, Math.max(0, maxTokens - countTokens('...')));
		for (const record of wholeRecords) {
			if (record.start < shortened.length && record.end > shortened.length) shortened = cleanValue.slice(0, record.start).trimEnd();
		}
		onRetainedRanges?.([{ start: 0, end: cleanValue.startsWith(shortened) ? shortened.length : Math.max(0, shortened.length - 3) }]);
		return {
			value: shortened,
			truncated: true,
			mappings: [{ sourceStart: 0, sourceEnd: cleanValue.startsWith(shortened) ? shortened.length : Math.max(0, shortened.length - 3), targetStart: 0, targetEnd: cleanValue.startsWith(shortened) ? shortened.length : Math.max(0, shortened.length - 3) }],
		};
	}
	let body = cleanValue.slice(0, -finalInstruction.length).trimEnd();
	if (hasContextEnvelope && body.endsWith('</context_data>')) {
		body = body.slice(0, -'</context_data>'.length).trimEnd();
	}
	const contentBudget = Math.max(2, maxTokens - reservedTokens - 12);
	const requiredEnd = Math.max(0, ...requiredRecords.map(record => record.end));
	const headBudget = Math.min(contentBudget, Math.max(1, Math.floor(contentBudget * 0.65), countTokens(body.slice(0, requiredEnd)) + 1));
	const tailBudget = Math.max(0, contentBudget - headBudget);
	let head = truncateToTokenBudget(body, headBudget).trimEnd();
	let tail = truncateTailToTokenBudget(body, tailBudget).trimStart();
	for (const record of wholeRecords) {
		if (record.start < head.length && record.end > head.length) head = body.slice(0, record.start).trimEnd();
		const tailStart = body.length - tail.length;
		if (record.start < tailStart && record.end > tailStart) tail = body.slice(record.end).trimStart();
	}
	onRetainedRanges?.([{ start: 0, end: body.startsWith(head) ? head.length : Math.max(0, head.length - 3) }, { start: body.length - tail.length, end: body.length }]);
	return {
		value: `${head}${marker}${tail}${closing}${finalInstruction}`,
		truncated: true,
		mappings: [
			{ sourceStart: 0, sourceEnd: body.startsWith(head) ? head.length : Math.max(0, head.length - 3), targetStart: 0, targetEnd: body.startsWith(head) ? head.length : Math.max(0, head.length - 3) },
			{ sourceStart: body.length - tail.length, sourceEnd: body.length, targetStart: head.length + marker.length, targetEnd: head.length + marker.length + tail.length },
		],
	};
}
