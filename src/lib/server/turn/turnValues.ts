import { createHash } from 'node:crypto';
import type { TurnRequest, TurnResponse } from '$lib/contracts/memory';
import type { buildTurnPrompt } from './promptPacket';
import type { resolveServiceGeneration } from '$lib/server/engine/llmSettings';
export { nowIso, asRecord, asStringArray, asNumber } from '$lib/server/values';

export function monotonicNow(): number {
	return globalThis.performance?.now?.() ?? Date.now();
}

export function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`);
		return `{${entries.join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

export function hashText(value: string): string {
	return createHash('sha256').update(value).digest('hex');
}

export type ProviderProfile = NonNullable<TurnRequest['providerProfile']>;
export type GenerationTiming = NonNullable<TurnResponse['generationTimings']>[number];
export type ResolvedGenerationService = Awaited<ReturnType<typeof resolveServiceGeneration>>;
export type TurnPrompt = ReturnType<typeof buildTurnPrompt>;

export function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	throw signal.reason instanceof Error ? signal.reason : new Error('Turn request was cancelled.');
}

export function sourceIds(...values: Array<string | null | undefined>): string[] {
	return [...new Set(values.map((value) => value?.trim() ?? '').filter(Boolean))];
}

export function sumNullable(values: Array<number | null | undefined>): number | null {
	let total = 0;
	let found = false;
	for (const value of values) {
		if (typeof value !== 'number' || !Number.isFinite(value)) continue;
		total += value;
		found = true;
	}
	return found ? total : null;
}

export function clampInt(value: number | null | undefined, min: number, max: number, fallback: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

export async function withBudget<T>(
	fn: () => Promise<T>,
	budgetMs: number,
	fallback: T,
): Promise<T> {
	if (!Number.isFinite(budgetMs) || budgetMs <= 0) return fn();
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	const guarded = fn().catch((error) => {
		if (timedOut) return fallback;
		throw error;
	});
	const timeoutPromise = new Promise<T>((resolve) => {
		timeout = setTimeout(() => {
			timedOut = true;
			resolve(fallback);
		}, budgetMs);
	});
	try {
		return await Promise.race([guarded, timeoutPromise]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

export async function withBudgetStatus<T>(
	fn: () => Promise<T>,
	budgetMs: number,
	fallback: T,
): Promise<{ value: T; budgetExceeded: boolean }> {
	type BudgetStatus = { value: T; budgetExceeded: boolean };
	return withBudget<BudgetStatus>(
		async () => ({ value: await fn(), budgetExceeded: false }),
		budgetMs,
		{ value: fallback, budgetExceeded: true },
	);
}
