/**
 * AI Generation — Mtherios
 *
 * The browser's two optional helpers, player suggestions and story setup
 * assistance, ask the server to run them through `ai.helper.generate`. The
 * server picks the task's model, parameters and key, applies its saved prompt
 * override and records the call; this module only sends the text and keeps the
 * Inspector's in-memory log. Story turns, extraction and summaries are server jobs.
 */

import { uuid } from '$lib/utils/uuid';
import { HELPER_TASK_IDS, type HelperTaskId } from '$lib/contracts/modelTasks';
import { helperGenerate } from '$lib/services/modelSettingsClient';

export interface ChatMessage {
	role: 'user' | 'assistant';
	content: string;
}

export interface GenerateOptions {
	/** Default system prompt; the task's saved prompt override on the server replaces it. */
	system: string;
	/** Appended after the system prompt on the server, even when an override replaces it. */
	instructions?: string;
	prompt: string;
	/** Optional conversation history — inserted between system and final user prompt */
	messages?: ChatMessage[];
	/**
	 * If set to `'json_object'`, the server requests a strict-JSON response from
	 * OpenAI-compatible providers. Required by deepseek-reasoner to reliably emit
	 * JSON; recommended for any service whose response is parsed as JSON.
	 */
	responseFormat?: 'json_object';
	/** The helper task the server runs; it picks the model and checks that the task is on. */
	_service: HelperTaskId;
}

// ── API Log ──
export interface APILogEntry {
	id: string;
	timestamp: number;
	service: string;
	model: string;
	system: string;
	prompt: string;
	/** Conversation history messages (if used) */
	conversationHistory?: ChatMessage[];
	response: string;
	/** What the server sent; null when the request failed or (temperature) the model takes none. */
	temperature: number | null;
	maxTokens: number | null;
	durationMs: number;
	error?: string;
	tokenEstimate?: number;
}

// ── Always-on API log (clears on page reload) ──
const _apiLog: APILogEntry[] = [];
const _apiLogListeners: Array<() => void> = [];

export function getApiLog(): APILogEntry[] { return _apiLog; }
export function clearApiLog() { _apiLog.length = 0; _apiLogListeners.forEach(fn => fn()); }
export function onApiLogChange(fn: () => void) { _apiLogListeners.push(fn); return () => { const i = _apiLogListeners.indexOf(fn); if (i >= 0) _apiLogListeners.splice(i, 1); }; }

function addLogEntry(entry: APILogEntry) {
	_apiLog.push(entry);
	_apiLogListeners.forEach(fn => fn());
}

/**
 * Strip `<think>...</think>` blocks (and stray opening tags) that some
 * OpenRouter / aggregator routes leak into `message.content` for reasoning
 * models. The native DeepSeek API keeps reasoning in `reasoning_content`
 * instead, so this is a no-op there. Safe to run on any provider's content.
 */
export function stripThinkTags(text: string): string {
	return text
		.replace(/<think>[\s\S]*?<\/think>/gi, '')
		.replace(/<think>[\s\S]*$/i, '')
		.trim();
}

function isHelperTask(value: unknown): value is HelperTaskId {
	return (HELPER_TASK_IDS as readonly unknown[]).includes(value);
}

/**
 * Generate a complete (non-streaming) response on the server. Only the helper
 * tasks may run here; the model, system prompt, temperature and output limit are
 * the server's, and the Inspector log records what it reports it sent. A failed
 * request reports nothing, so its log entry shows the browser's prompt and null
 * parameters.
 */
export async function generateNarrative(options: GenerateOptions): Promise<string> {
	const service: string = options._service;
	if (!isHelperTask(service)) throw new Error(`"${service}" cannot run from the browser; only ${HELPER_TASK_IDS.join(' and ')} can.`);
	const startTime = Date.now();
	let responseText = '';
	let error: string | undefined;
	let result: Awaited<ReturnType<typeof helperGenerate>> | null = null;

	try {
		result = await helperGenerate({
			taskId: service,
			system: options.system,
			instructions: options.instructions ?? '',
			prompt: options.prompt,
			messages: options.messages ?? [],
			...(options.responseFormat ? { responseFormat: options.responseFormat } : {}),
		});
		responseText = result.text;
		return responseText;
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
		throw err;
	} finally {
		const historyLength = options.messages?.reduce((sum, m) => sum + m.content.length, 0) ?? 0;
		const instructions = options.instructions ? `\n\n${options.instructions}` : '';
		addLogEntry({
			id: uuid(),
			timestamp: Date.now(),
			service,
			model: result?.model ?? '(no reply)',
			// A saved prompt override on the server replaces the browser's default.
			system: result?.system ?? options.system + instructions,
			prompt: options.prompt,
			conversationHistory: options.messages,
			response: responseText,
			temperature: result?.temperature ?? null,
			maxTokens: result?.maxTokens ?? null,
			durationMs: result?.durationMs ?? Date.now() - startTime,
			error,
			tokenEstimate: Math.ceil(((result?.system ?? options.system + instructions).length + historyLength + options.prompt.length + responseText.length) / 4),
		});
	}
}
