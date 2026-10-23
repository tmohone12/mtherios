import type { z } from 'zod';
import {
	aiHelperGenerateCommandResultSchema,
	modelServiceTiersCommandResultSchema,
	modelSettingsProbeCommandResultSchema,
	type AiHelperGenerateCommandResult,
	type ModelServiceTiersCommandResult,
} from '$lib/contracts/engine';
import type {
	ModelConnectionProbeResult,
	ModelSettingsView,
	helperGenerateArgsSchema,
	modelConnectionProbeArgsSchema,
} from '$lib/contracts/modelTasks';
import {
	intentReplannable,
	planIntent,
	type ModelSettingsIntent,
	type ModelSettingsPlan,
	type PlanOptions,
	type SecretRef,
} from './modelRolePlanner';

/**
 * Browser access to the server's model settings: settings.models.get/save/probe/serviceTiers,
 * ai.helper.generate and the recent-call health lines. Every request is one engine command
 * for storyId '__app__'. A save is never retried by transport, so a key is sent at most once;
 * a revision conflict re-plans the same intent from fresh settings, never resends a plan.
 */

export type { ModelSettingsView } from '$lib/contracts/modelTasks';

export type ModelConnectionProbeInput = z.input<typeof modelConnectionProbeArgsSchema>;
export type HelperGenerateInput = z.input<typeof helperGenerateArgsSchema>;
export type ModelSettingsSaveRequest = ModelSettingsPlan & { expectedRevision?: string };

const APP_STORY_ID = '__app__';
const CONFLICT_PATTERN = /changed since they were loaded/i;

async function runAppCommand(command: string, args: unknown): Promise<unknown> {
	const response = await fetch('/api/engine/command', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ storyId: APP_STORY_ID, command, args }),
	});
	const body = await response.json().catch(() => ({})) as { status?: string; result?: unknown; error?: string | null };
	if (!response.ok || body.status !== 'succeeded') throw new Error(body.error || `${command} failed: HTTP ${response.status}`);
	return body.result;
}

export async function getModelSettings(): Promise<ModelSettingsView> {
	return await runAppCommand('settings.models.get', {}) as ModelSettingsView;
}

/** One revision-checked save; returns the server's settings after it. No automatic retry. */
export async function saveModelSettings(save: ModelSettingsSaveRequest): Promise<ModelSettingsView> {
	return await runAppCommand('settings.models.save', save) as ModelSettingsView;
}

/** Store keys on the server only. No revision and no other field, so it never conflicts or changes a job. */
export async function saveServerKeys(secrets: SecretRef[]): Promise<ModelSettingsView> {
	return saveModelSettings({ secrets });
}

export function isRevisionConflict(error: unknown): boolean {
	return error instanceof Error && CONFLICT_PATTERN.test(error.message);
}

export type SaveIntentOutcome =
	| { status: 'saved'; view: ModelSettingsView; replanned: boolean }
	| { status: 'unchanged' }
	/** Not applied: the view now shows current settings; "Apply my change again" re-plans the intent. */
	| { status: 'conflict'; summary: string; intent: ModelSettingsIntent };

export interface SaveIntentDeps {
	/** Keeps the browser mirror (settings.llm.list) current after a save; errors are ignored. */
	refreshMirror?: () => Promise<void>;
	plan?: PlanOptions;
}

async function refreshTerminalMirror(): Promise<void> {
	const { refreshTerminalLlmSettings } = await import('./terminalSettings');
	await refreshTerminalLlmSettings();
}

/**
 * Plan the intent from the current view and save it with that view's revision. On a
 * revision conflict the view is reloaded and, when intentReplannable allows (no key, no
 * whole list captured from the stale view), the same intent is re-planned from the fresh
 * view and saved once more. A second conflict, or an intent that may not be re-planned,
 * returns 'conflict' for the banner. Other errors throw; nothing here clears drafts.
 */
export async function saveIntent(getView: () => ModelSettingsView, setView: (view: ModelSettingsView) => void,
	intent: ModelSettingsIntent, summary: string, deps: SaveIntentDeps = {}): Promise<SaveIntentOutcome> {
	const attempt = async (view: ModelSettingsView): Promise<ModelSettingsView | null> => {
		const plan = planIntent(view, intent, deps.plan);
		return plan ? saveModelSettings({ expectedRevision: view.revision, ...plan }) : null;
	};
	let saved: ModelSettingsView | null;
	let replanned = false;
	try {
		saved = await attempt(getView());
	} catch (error) {
		if (!isRevisionConflict(error)) throw error;
		const fresh = await getModelSettings();
		setView(fresh);
		if (!intentReplannable(intent)) return { status: 'conflict', summary, intent };
		try {
			replanned = true;
			saved = await attempt(fresh);
		} catch (retryError) {
			if (!isRevisionConflict(retryError)) throw retryError;
			try {
				setView(await getModelSettings());
			} catch {
				// The view from the first reload stays on screen.
			}
			return { status: 'conflict', summary, intent };
		}
	}
	if (!saved) return { status: 'unchanged' };
	setView(saved);
	await (deps.refreshMirror ?? refreshTerminalMirror)().catch(() => undefined);
	return { status: 'saved', view: saved, replanned };
}

/** Server-side connection test or model list. A typed `secret` is used for this probe only. */
export async function probeConnection(args: ModelConnectionProbeInput): Promise<ModelConnectionProbeResult> {
	return modelSettingsProbeCommandResultSchema.parse(await runAppCommand('settings.models.probe', args)).probe;
}

export type { ModelServiceTierOffer, ModelServiceTiersCommandResult } from '$lib/contracts/engine';

/**
 * The OpenRouter service tiers a model offers, each at its cheapest endpoint's price per million
 * tokens. Read on the server from OpenRouter's public list and cached there for an hour. With no
 * tiers, `status` tells why: OpenRouter lists no prices for this exact model id ('unlisted'), or
 * the lookup failed ('unavailable').
 */
export async function lookupServiceTiers(model: string): Promise<ModelServiceTiersCommandResult> {
	return modelServiceTiersCommandResultSchema.parse(await runAppCommand('settings.models.serviceTiers', { model }));
}

/** Player suggestions and story setup assist, run by the server with its own model and key. */
export async function helperGenerate(args: HelperGenerateInput): Promise<AiHelperGenerateCommandResult> {
	return aiHelperGenerateCommandResultSchema.parse(await runAppCommand('ai.helper.generate', args));
}

/** Tasks that write api_call_logs rows, one per role row that shows a recent-calls line. */
export const RECENT_CALL_TASK_IDS = ['narrative', 'classifier', 'memory', 'actorDecision'] as const;
export type RecentCallTaskId = typeof RECENT_CALL_TASK_IDS[number];
const RECENT_CALL_LIMIT = 20;

export interface RecentCalls {
	count: number;
	failed: number;
	latestAt: string | null;
	latestModel: string | null;
}

function summarizeCalls(logs: unknown): RecentCalls {
	const rows = Array.isArray(logs) ? logs.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object') : [];
	const latest = rows[0];
	return {
		count: rows.length,
		failed: rows.filter(row => row.status === 'error').length,
		latestAt: typeof latest?.createdAt === 'string' ? latest.createdAt : null,
		latestModel: typeof latest?.model === 'string' && latest.model ? latest.model : null,
	};
}

/** The last 20 api_call_logs rows per task, across stories. A failed list is null; it never blocks the others. */
export async function loadRecentCalls(): Promise<Record<RecentCallTaskId, RecentCalls | null>> {
	const results = await Promise.allSettled(RECENT_CALL_TASK_IDS.map(serviceId =>
		runAppCommand('apiCallLogs.list', { serviceId, limit: RECENT_CALL_LIMIT })));
	return Object.fromEntries(RECENT_CALL_TASK_IDS.map((taskId, index) => {
		const result = results[index];
		return [taskId, result.status === 'fulfilled' ? summarizeCalls((result.value as { logs?: unknown } | null)?.logs) : null];
	})) as Record<RecentCallTaskId, RecentCalls | null>;
}

function timeAgo(iso: string, now: number): string {
	const elapsed = Math.max(0, now - Date.parse(iso));
	if (!Number.isFinite(elapsed)) return 'at an unknown time';
	const minutes = Math.floor(elapsed / 60_000);
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	return `${Math.floor(hours / 24)} d ago`;
}

/** "Last 20 calls: 2 failed · latest 3 min ago"; null when the list could not load. Health never changes a status dot. */
export function recentCallsLine(calls: RecentCalls | null, currentModel: string | null, now = Date.now()): string | null {
	if (!calls) return null;
	if (calls.count === 0) return 'No calls recorded yet';
	const parts = [
		`Last ${calls.count === 1 ? 'call' : `${calls.count} calls`}: ${calls.failed ? `${calls.failed} failed` : 'none failed'}`,
		...(calls.latestAt ? [`latest ${timeAgo(calls.latestAt, now)}`] : []),
		...(calls.latestModel && currentModel && calls.latestModel !== currentModel ? [`earlier calls used ${calls.latestModel}`] : []),
	];
	return parts.join(' · ');
}
