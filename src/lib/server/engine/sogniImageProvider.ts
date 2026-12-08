import { randomUUID } from 'node:crypto';
import { imageMediaType } from './imageAssets';
import { currentServerProviderHooks, normalizeServerProviderUsage } from '$lib/server/turn/provider';
import { countTokens } from '$lib/utils/tokens';
import { SOGNI_BASE_URL, isSogniImageModel } from '$lib/contracts/sogniImage';

/**
 * Sogni image transport: one `generate_image` workflow step that names the model, so no chat
 * model chooses a tool or a model and no chat tokens are billed. Sogni bills its own tokens,
 * not dollars, so the spend guard is Sogni's own pre-flight estimate: every start carries
 * `max_estimated_capacity_units`, and Sogni rejects a dearer plan before it runs anything.
 * Errors never include response bodies or the key.
 */

const WORKFLOWS = `${SOGNI_BASE_URL}/creative-agent/workflows`;
const DEFAULT_CAPACITY_LIMIT = 10;
const MAX_IMAGE_DOWNLOAD_BYTES = 10_000_000;
const TERMINAL = new Set(['completed', 'failed', 'partial_failure', 'cancelled']);

type Json = Record<string, unknown>;
export type SogniImageResult = { bytes: Uint8Array; usage: Record<string, unknown> | null };

/** The most Sogni capacity units one image may be estimated at. */
export function sogniCapacityLimit(env: Record<string, string | undefined> = process.env): number {
  const value = Number(env.MYTHENGINE_SOGNI_MAX_CAPACITY_UNITS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CAPACITY_LIMIT;
}

const record = (value: unknown): Json | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;

async function readJson(response: Response): Promise<Json> {
  const text = await response.text().catch(() => '');
  if (text.length > 2_000_000) return {};
  try { return record(JSON.parse(text)) ?? {}; } catch { return {}; }
}

function workflowOf(body: Json): Json | null {
  return record(record(body.data)?.workflow);
}

function artifactUrl(workflow: Json): URL | null {
  const steps = Array.isArray(workflow.steps) ? workflow.steps : [];
  const lists = [...steps.map(step => record(step)?.artifacts), workflow.artifacts];
  for (const list of lists) {
    for (const artifact of Array.isArray(list) ? list : []) {
      const raw = record(artifact)?.url;
      if (typeof raw !== 'string') continue;
      let url: URL;
      try { url = new URL(raw); } catch { return null; }
      const host = url.hostname;
      // A named https host only: never a loopback or literal address.
      if (url.protocol !== 'https:' || host === 'localhost' || host.endsWith('.localhost') || host.includes(':') || host.startsWith('[') || /^[\d.]+$/.test(host)) return null;
      return url;
    }
  }
  return null;
}

async function boundedBytes(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Sogni returned an empty image.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_IMAGE_DOWNLOAD_BYTES) {
        void reader.cancel().catch(() => {});
        throw new Error('Sogni image exceeded 10 MB.');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

function startFailure(status: number, body: Json, limit: number): Error {
  const estimate = Number(record(body.details)?.estimatedCapacity);
  if (status === 400 && Number.isFinite(estimate)) {
    return new Error(`Sogni estimates this image at ${estimate} capacity units, over the limit of ${limit}. Choose a cheaper model or raise MYTHENGINE_SOGNI_MAX_CAPACITY_UNITS.`);
  }
  if (status === 401 || status === 403) return new Error('Sogni rejected the key. Check SOGNI_API_KEY.');
  if (status === 402) return new Error('Sogni could not bill this image: the account balance is too low, or this model needs Premium Spark.');
  if (status === 409 || status === 429) return new Error(`Sogni is not accepting a new image right now (HTTP ${status}). Try again shortly.`);
  return new Error(`Sogni returned HTTP ${status}.`);
}

export async function generateSogniImage(input: {
  apiKey: string; model: string; prompt: string; maxCapacityUnits: number;
  fetchImpl?: typeof fetch; signal?: AbortSignal; pollMs?: number;
}): Promise<SogniImageResult> {
  if (!input.apiKey || !input.prompt.trim() || input.prompt.length > 8000) throw new Error('Image provider settings or prompt are incomplete.');
  if (!isSogniImageModel(input.model)) throw new Error('Configured model is not a Sogni image model.');
  const limit = input.maxCapacityUnits;
  if (!(Number.isFinite(limit) && limit > 0)) throw new Error('Set MYTHENGINE_SOGNI_MAX_CAPACITY_UNITS to a positive number before requesting Sogni images.');
  const fetchFn = input.fetchImpl ?? fetch;
  const hooks = currentServerProviderHooks();
  const signal = AbortSignal.any([AbortSignal.timeout(120_000), ...(input.signal ? [input.signal] : []), ...(hooks?.signal ? [hooks.signal] : [])]);
  const authorization = { Authorization: `Bearer ${input.apiKey}` };

  const body = {
    input: { title: 'MythEngine image', steps: [{ id: 'image', toolName: 'generate_image', arguments: { prompt: input.prompt, model: input.model } }] },
    token_type: 'auto',
    max_estimated_capacity_units: limit,
    confirm_cost: true,
  };
  const serializedBody = JSON.stringify(body);
  signal.throwIfAborted();
  const complete = await hooks?.beforeRequest({
    profile: { providerType: 'sogni', apiKey: input.apiKey, baseUrl: SOGNI_BASE_URL, customModels: [], fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [] },
    model: input.model, system: 'Explicit image generation.', prompt: input.prompt, signal, maxRetries: 0,
  }, { body, serializedBody, inputTokens: countTokens(serializedBody), reservedOutputTokens: 0, contextWindowTokens: 32_000 });
  const started = Date.now();
  const finish = (imageBytes = 0) => complete?.({
    text: imageBytes ? 'Image generated.' : '', model: input.model, endpoint: WORKFLOWS, durationMs: Date.now() - started,
    promptChars: input.prompt.length, responseChars: imageBytes, finishReason: imageBytes ? 'stop' : 'error',
    usage: normalizeServerProviderUsage({ usage: null }, false),
  });

  let workflowId: string | null = null;
  /** Best effort: a run nobody is waiting for should not keep rendering. */
  const cancel = async () => {
    if (!workflowId) return;
    await fetchFn(`${WORKFLOWS}/${encodeURIComponent(workflowId)}/cancel`, { method: 'POST', headers: authorization, signal: AbortSignal.timeout(10_000) }).catch(() => {});
  };

  try {
    const startResponse = await fetchFn(WORKFLOWS, {
      method: 'POST', headers: { ...authorization, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: serializedBody, signal,
    });
    const startBody = await readJson(startResponse);
    if (!startResponse.ok) throw startFailure(startResponse.status, startBody, limit);
    let workflow = workflowOf(startBody);
    workflowId = typeof workflow?.workflowId === 'string' && workflow.workflowId ? workflow.workflowId : null;
    if (!workflow || !workflowId) throw new Error('Sogni did not return a workflow to follow.');

    const pollMs = input.pollMs ?? 2000;
    while (!TERMINAL.has(String(workflow.status))) {
      if (workflow.status === 'waiting_for_user') {
        const reason = typeof workflow.waitingReason === 'string' && /^[a-z_]{1,60}$/.test(workflow.waitingReason) ? workflow.waitingReason : 'other';
        await cancel();
        workflowId = null;
        throw new Error(`Sogni paused the image for approval (${reason}); it was cancelled.`);
      }
      if (pollMs > 0) await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      signal.throwIfAborted();
      const pollResponse = await fetchFn(`${WORKFLOWS}/${encodeURIComponent(workflowId)}`, { headers: authorization, signal });
      if (!pollResponse.ok) throw new Error(`Sogni returned HTTP ${pollResponse.status} while the image was rendering.`);
      const next = workflowOf(await readJson(pollResponse));
      if (!next) throw new Error('Sogni returned an invalid workflow status.');
      workflow = next;
      signal.throwIfAborted();
    }
    if (workflow.status !== 'completed') {
      workflowId = null;
      throw new Error(`Sogni image run ended as ${String(workflow.status)}.`);
    }
    const finishedId = workflowId;
    workflowId = null;
    const url = artifactUrl(workflow);
    if (!url) throw new Error('Sogni did not return a usable image link.');
    // The link is to Sogni's media store, a different host: the key stays behind.
    const download = await fetchFn(url.href, { signal });
    if (!download.ok) throw new Error(`Sogni image download returned HTTP ${download.status}.`);
    const bytes = await boundedBytes(download);
    imageMediaType(bytes);
    await finish(bytes.byteLength);
    return { bytes, usage: { pricingSource: 'sogni_capacity_units', maxCapacityUnits: limit, workflowId: finishedId } };
  } catch (error) {
    await cancel();
    if (!signal.aborted) await finish();
    throw signal.aborted && signal.reason instanceof Error ? signal.reason : error;
  }
}
