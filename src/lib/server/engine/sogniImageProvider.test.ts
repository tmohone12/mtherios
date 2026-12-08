import { expect, test, vi } from 'vitest';
import { generateOpenAiImage, isImageProfile } from './imageProvider';
import { generateSogniImage, sogniCapacityLimit } from './sogniImageProvider';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
const KEY = 'sogni-secret-test-key';
const ROOT = 'https://api.sogni.ai/v1/creative-agent/workflows';
const ARTIFACT = 'https://media.sogni.example/out/image1.png';

type Call = { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | null };

const snapshot = (status: string, extra: Record<string, unknown> = {}) => Response.json({ status: 'success', data: { workflow: { workflowId: 'wf_1', status, ...extra } } });
const completed = (url = ARTIFACT) => snapshot('completed', { steps: [{ id: 'image', artifacts: [{ url }] }] });

/** Answers each request from the first matching route; records every call. */
function sogniFetch(routes: Array<[method: string, url: string, respond: () => Response]>) {
  const calls: Call[] = [];
  const pending = [...routes];
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, headers: { ...(init?.headers as Record<string, string> | undefined) }, body: init?.body ? JSON.parse(String(init.body)) : null });
    const index = pending.findIndex(route => route[0] === method && route[1] === url);
    if (index < 0) throw new Error(`Unexpected request: ${method} ${url}`);
    return pending.splice(index, 1)[0][2]();
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

const base = { apiKey: KEY, model: 'krea-2-turbo', prompt: 'A castle at dusk', maxCapacityUnits: 10, pollMs: 0 };

test('starts one image step naming the chosen model under the capacity limit, then returns the finished image', async () => {
  const { fetchImpl, calls } = sogniFetch([
    ['POST', ROOT, () => snapshot('queued')],
    ['GET', `${ROOT}/wf_1`, () => snapshot('running')],
    ['GET', `${ROOT}/wf_1`, () => completed()],
    ['GET', ARTIFACT, () => new Response(png)],
  ]);
  const result = await generateSogniImage({ ...base, fetchImpl });
  expect(result.bytes).toEqual(png);
  expect(result.usage).toMatchObject({ pricingSource: 'sogni_capacity_units', maxCapacityUnits: 10, workflowId: 'wf_1' });
  const start = calls[0];
  expect(start.headers.Authorization).toBe(`Bearer ${KEY}`);
  expect(start.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  expect(start.body).toMatchObject({
    input: { steps: [{ toolName: 'generate_image', arguments: { prompt: 'A castle at dusk', model: 'krea-2-turbo' } }] },
    max_estimated_capacity_units: 10, confirm_cost: true,
  });
  expect((start.body!.input as { steps: unknown[] }).steps).toHaveLength(1);
  // No chat model takes part: only the workflow endpoints and the image itself are called.
  expect(calls.every(call => call.url.startsWith(ROOT) || call.url === ARTIFACT)).toBe(true);
});

test('never sends the Sogni key to the host that serves the finished image', async () => {
  const { fetchImpl, calls } = sogniFetch([
    ['POST', ROOT, () => completed()],
    ['GET', ARTIFACT, () => new Response(png)],
  ]);
  await generateSogniImage({ ...base, fetchImpl });
  expect(calls.at(-1)!.url).toBe(ARTIFACT);
  expect(calls.at(-1)!.headers.Authorization).toBeUndefined();
});

test('refuses a model Sogni is not documented to accept before any request', async () => {
  const { fetchImpl, calls } = sogniFetch([]);
  await expect(generateSogniImage({ ...base, model: 'krea2_turbo_fp8_scaled', fetchImpl })).rejects.toThrow('not a Sogni image model');
  await expect(generateSogniImage({ ...base, model: 'qwen4-35b-a3b-gguf-iq4xs', fetchImpl })).rejects.toThrow('not a Sogni image model');
  expect(calls).toHaveLength(0);
});

test('refuses to start without a positive capacity limit', async () => {
  const { fetchImpl, calls } = sogniFetch([]);
  await expect(generateSogniImage({ ...base, maxCapacityUnits: 0, fetchImpl })).rejects.toThrow('MYTHENGINE_SOGNI_MAX_CAPACITY_UNITS');
  expect(calls).toHaveLength(0);
});

test('reports Sogni\'s own estimate when it is over the limit, and starts nothing', async () => {
  const { fetchImpl, calls } = sogniFetch([
    ['POST', ROOT, () => Response.json({ status: 'error', message: `over budget ${KEY}`, details: { estimatedCapacity: 42 } }, { status: 400 })],
  ]);
  const failure = await generateSogniImage({ ...base, fetchImpl }).then(() => new Error('The request did not fail.'), error => error as Error);
  expect(failure.message).toBe('Sogni estimates this image at 42 capacity units, over the limit of 10. Choose a cheaper model or raise MYTHENGINE_SOGNI_MAX_CAPACITY_UNITS.');
  expect(calls).toHaveLength(1);
});

test('explains a rejected key and an account that cannot pay, without echoing the key', async () => {
  for (const [status, text] of [[401, 'rejected the key'], [402, 'balance']] as const) {
    const { fetchImpl } = sogniFetch([['POST', ROOT, () => Response.json({ message: `nope ${KEY}` }, { status })]]);
    const failure = await generateSogniImage({ ...base, fetchImpl }).then(() => new Error('The request did not fail.'), error => error as Error);
    expect(failure.message).toContain(text);
    expect(failure.message).not.toContain(KEY);
  }
});

test('cancels a run that pauses for approval instead of leaving it open', async () => {
  const { fetchImpl, calls } = sogniFetch([
    ['POST', ROOT, () => snapshot('queued')],
    ['GET', `${ROOT}/wf_1`, () => snapshot('waiting_for_user', { waitingReason: 'cost_approval_required' })],
    ['POST', `${ROOT}/wf_1/cancel`, () => snapshot('cancelled')],
  ]);
  await expect(generateSogniImage({ ...base, fetchImpl })).rejects.toThrow('Sogni paused the image for approval (cost_approval_required); it was cancelled.');
  expect(calls.at(-1)).toMatchObject({ method: 'POST', url: `${ROOT}/wf_1/cancel` });
});

test('reports a failed run', async () => {
  for (const status of ['failed', 'partial_failure', 'cancelled']) {
    const { fetchImpl } = sogniFetch([['POST', ROOT, () => snapshot('queued')], ['GET', `${ROOT}/wf_1`, () => snapshot(status)]]);
    await expect(generateSogniImage({ ...base, fetchImpl })).rejects.toThrow(`Sogni image run ended as ${status}.`);
  }
});

test('cancels the run when the caller gives up while it is rendering', async () => {
  const controller = new AbortController();
  const { fetchImpl, calls } = sogniFetch([
    ['POST', ROOT, () => snapshot('queued')],
    ['GET', `${ROOT}/wf_1`, () => { controller.abort(new Error('stopped')); return snapshot('running'); }],
    ['POST', `${ROOT}/wf_1/cancel`, () => snapshot('cancelled')],
  ]);
  await expect(generateSogniImage({ ...base, fetchImpl, signal: controller.signal })).rejects.toThrow('stopped');
  expect(calls.at(-1)).toMatchObject({ method: 'POST', url: `${ROOT}/wf_1/cancel` });
});

test('only downloads a finished image over https from a named host', async () => {
  for (const url of ['http://media.sogni.example/a.png', 'https://127.0.0.1/a.png', 'https://localhost/a.png', 'https://[::1]/a.png', 'not a url']) {
    const { fetchImpl, calls } = sogniFetch([['POST', ROOT, () => completed(url)]]);
    await expect(generateSogniImage({ ...base, fetchImpl })).rejects.toThrow('Sogni did not return a usable image link.');
    expect(calls).toHaveLength(1);
  }
});

test('rejects a download that is not a PNG, JPEG or WebP image', async () => {
  const { fetchImpl } = sogniFetch([['POST', ROOT, () => completed()], ['GET', ARTIFACT, () => new Response('<html>')]]);
  await expect(generateSogniImage({ ...base, fetchImpl })).rejects.toThrow('Only PNG, JPEG, and WebP images are supported.');
});

test('the shared image entry point routes a Sogni profile here with the configured limit', async () => {
  const { fetchImpl, calls } = sogniFetch([['POST', ROOT, () => completed()], ['GET', ARTIFACT, () => new Response(png)]]);
  const result = await generateOpenAiImage({ apiKey: KEY, provider: 'sogni', model: 'z-turbo', prompt: 'A harbor', fetchImpl, sogniMaxCapacityUnits: 7 });
  expect(result.bytes).toEqual(png);
  expect(calls[0].body).toMatchObject({ max_estimated_capacity_units: 7 });
  expect(isImageProfile('sogni', 'z-turbo')).toBe(true);
  expect(isImageProfile('sogni', 'qwen4-35b-a3b-gguf-iq4xs')).toBe(false);
});

test('the capacity limit comes from the environment, with a small default', () => {
  expect(sogniCapacityLimit({ MYTHENGINE_SOGNI_MAX_CAPACITY_UNITS: '4.5' })).toBe(4.5);
  expect(sogniCapacityLimit({})).toBe(10);
  expect(sogniCapacityLimit({ MYTHENGINE_SOGNI_MAX_CAPACITY_UNITS: 'abc' })).toBe(10);
  expect(sogniCapacityLimit({ MYTHENGINE_SOGNI_MAX_CAPACITY_UNITS: '-1' })).toBe(10);
});
