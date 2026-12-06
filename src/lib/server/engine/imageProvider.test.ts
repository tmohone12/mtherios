import { expect, test, vi } from 'vitest';
import { generateOpenAiImage } from './imageProvider';
import { geminiNativeFetch, resetGeminiProjects } from '$lib/server/ai/geminiNative';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');

test('requests one image and returns validated bytes and usage without fetching a returned URL', async () => {
  const fetchImpl = vi.fn(async (_url: URL, init: RequestInit) => {
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'gpt-image-1', n: 1, size: '1024x1024', output_format: 'png' });
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test-key' });
    return Response.json({ data: [{ b64_json: png.toString('base64'), url: 'https://example.com/untrusted' }], usage: { total_tokens: 7 } });
  });
  const result = await generateOpenAiImage({ apiKey: 'test-key', model: 'gpt-image-1', prompt: 'A castle', fetchImpl: fetchImpl as typeof fetch });
  expect(result.bytes).toEqual(png);
  expect(result.usage).toEqual({ total_tokens: 7 });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test('cancels an oversized response without waiting for upstream cleanup', async () => {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(16_000_001)); },
    cancel,
  });
  const fetchImpl = vi.fn(async () => new Response(stream));

  await expect(generateOpenAiImage({ apiKey: 'test-key', model: 'gpt-image-1',
    prompt: 'A castle', fetchImpl: fetchImpl as typeof fetch }))
    .rejects.toThrow('Image provider response exceeded 16 MB.');
  expect(cancel).toHaveBeenCalledOnce();
});

test('rejects bad responses and unsupported models before persisting', async () => {
  const fetchImpl = vi.fn(async () => Response.json({ data: [{ url: 'https://example.com/image.png' }] }));
  await expect(generateOpenAiImage({ apiKey: 'test-key', model: 'gpt-image-1', prompt: 'A castle', fetchImpl: fetchImpl as typeof fetch })).rejects.toThrow('base64');
  await expect(generateOpenAiImage({ apiKey: 'test-key', model: 'gpt-4.1', prompt: 'A castle', fetchImpl: fetchImpl as typeof fetch })).rejects.toThrow('not an image model');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test('explains content-filter rejections without exposing provider text or retrying', async () => {
  const fetchImpl = vi.fn(async () => Response.json({ error: {
    message: 'The response was filtered due to the prompt triggering our content management policy. secret-test-key',
  } }, { status: 400 }));
  await expect(generateOpenAiImage({ apiKey: 'secret-test-key', provider: 'openrouter', model: 'meta/muse-image',
    prompt: 'A character', fetchImpl: fetchImpl as typeof fetch }))
    .rejects.toThrow('Image provider returned HTTP 400. The provider content filter rejected the prompt.');
  expect(fetchImpl).toHaveBeenCalledOnce();
});

test('OpenRouter uses its dedicated Images API with the configured image model', async () => {
  const fetchImpl = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.href).toBe('https://openrouter.ai/api/v1/images');
    expect(JSON.parse(String(init.body))).toEqual({ model: 'qwen/qwen-image-3-pro', prompt: 'A castle' });
    return Response.json({ data: [{ b64_json: png.toString('base64') }], usage: { cost: 0.04 } });
  });
  const result = await generateOpenAiImage({ apiKey: 'test-key', provider: 'openrouter', model: 'qwen/qwen-image-3-pro', prompt: 'A castle', fetchImpl: fetchImpl as typeof fetch });
  expect(result.bytes).toEqual(png);
  expect(result.usage).toEqual({ cost: 0.04 });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

test('NanoGPT checks its live image catalog and price before the paid request', async () => {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: URL, init?: RequestInit) => {
    calls.push(url.pathname);
    if (url.pathname.endsWith('/images/models')) return Response.json({ data: [{
      id: 'z-image-base', capabilities: { image_generation: true },
      pricing: { currency: 'USD', per_image: { auto: 0.017, '1024*1024': 0.017 } },
    }] });
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ model: 'z-image-base', response_format: 'b64_json', n: 1 });
    expect(body).not.toHaveProperty('size');
    return Response.json({ data: [{ b64_json: png.toString('base64') }] });
  });
  const input = { apiKey: 'test-key', model: 'z-image-base', prompt: 'A castle', provider: 'nanogpt' as const, fetchImpl: fetchImpl as typeof fetch };
  await expect(generateOpenAiImage({ ...input, maxCostUsd: 0.01 })).rejects.toThrow('exceeds');
  expect(calls).toEqual(['/api/v1/images/models']);
  const result = await generateOpenAiImage({ ...input, maxCostUsd: 0.02 });
  expect(result.bytes).toEqual(png);
  expect(result.usage).toMatchObject({ estimatedCostUsd: 0.017 });
  expect(calls).toEqual(['/api/v1/images/models', '/api/v1/images/models', '/api/v1/images/generations']);
  await expect(generateOpenAiImage({ ...input, model: 'zai-org/glm-5:thinking', maxCostUsd: 0.02 })).rejects.toThrow('not an image model');
  expect(calls).toHaveLength(3);
  await expect(generateOpenAiImage({ ...input, model: 'zai-org/glm-5', maxCostUsd: 0.02 })).rejects.toThrow('verifiable image capability');
  expect(calls).toEqual(['/api/v1/images/models', '/api/v1/images/models', '/api/v1/images/generations', '/api/v1/images/models']);
});

test('explains an OpenRouter refusal for a provider the account does not allow', async () => {
  const fetchImpl = vi.fn(async () => Response.json({ error: { code: 404,
    message: "No allowed providers are available for the selected model. Providers serving x: seed, but your account's allowed-providers setting permits only: openai.",
  } }, { status: 404 }));
  const failure = generateOpenAiImage({ apiKey: 'secret-test-key', provider: 'openrouter', model: 'bytedance-seed/seedream-5-5', prompt: 'A character', fetchImpl: fetchImpl as typeof fetch });
  await expect(failure).rejects.toThrow('Image provider returned HTTP 404. Your OpenRouter account does not allow the provider that serves this image model.');
  await expect(failure).rejects.not.toThrow('permits only');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test('OpenRouter falls back to chat completions with image modality when /images returns 404', async () => {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: URL, init?: RequestInit) => {
    calls.push(url.pathname);
    if (url.pathname.endsWith('/images')) {
      return Response.json({ error: { message: 'Route not found' } }, { status: 404 });
    }
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      model: 'google/gemini-2.5-flash-image-preview',
      messages: [{ role: 'user', content: 'A misty harbor' }],
      modalities: ['image', 'text'],
    });
    return Response.json({
      choices: [{ message: { images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }] } }],
      usage: { cost: 0.02 },
    });
  });
  const result = await generateOpenAiImage({
    apiKey: 'test-key', provider: 'openrouter', model: 'google/gemini-2.5-flash-image-preview',
    prompt: 'A misty harbor', fetchImpl: fetchImpl as typeof fetch,
  });
  expect(calls).toEqual(['/api/v1/images', '/api/v1/chat/completions']);
  expect(result.bytes).toEqual(png);
  expect(result.usage).toEqual({ cost: 0.02 });
});

test('Google AI Studio and Vertex support Gemini image models and Imagen', async () => {
  const fetchImpl = vi.fn(async (url: URL, init?: RequestInit) => {
    expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('g-key');
    if (url.pathname.endsWith(':generateContent')) {
      expect(url.href).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image-preview:generateContent');
      const body = JSON.parse(String(init?.body));
      expect(body.generationConfig).toEqual({ responseModalities: ['IMAGE', 'TEXT'] });
      return Response.json({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] } }],
        usageMetadata: { totalTokenCount: 42 },
      });
    }
    expect(url.pathname).toContain('/publishers/google/models/imagen-3.0-generate-002:predict');
    return Response.json({ predictions: [{ bytesBase64Encoded: png.toString('base64') }] });
  });
  const studio = await generateOpenAiImage({
    apiKey: 'g-key', provider: 'google-ai-studio', model: 'gemini-2.5-flash-image-preview',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    prompt: 'A brass astrolabe', fetchImpl: fetchImpl as typeof fetch,
  });
  expect(studio.bytes).toEqual(png);
  expect(studio.usage).toEqual({ totalTokenCount: 42 });

  const vertex = await generateOpenAiImage({
    apiKey: 'g-key', provider: 'google-vertex', model: 'imagen-3.0-generate-002',
    prompt: 'A stone bridge', fetchImpl: fetchImpl as typeof fetch,
  });
  expect(vertex.bytes).toEqual(png);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test('rejects the saved Vertex OpenAI-compatible endpoint without sending a request', async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  await expect(generateOpenAiImage({ provider: 'google-vertex', apiKey: 'test-key', model: 'gemini-2.5-flash-image',
    baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/demo/locations/us-central1/endpoints/openapi/',
    prompt: 'A bridge', fetchImpl })).rejects.toThrow('Vertex image generation requires a native endpoint');
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('discovers the Vertex project from a regional 404, retries globally, and shares the project with text', async () => {
  const baseUrl = 'https://us-central1-aiplatform.googleapis.com/v1';
  const model = 'gemini-2.5-flash-image';
  const key = 'test-vertex-project';
  const calls: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    calls.push(String(url));
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(key);
    if (calls.length === 1) return Response.json({ error: {
      message: `Publisher model projects/demo/locations/us-central1/publishers/google/models/${model} was not found`,
    } }, { status: 404 });
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: png.toString('base64') } }] } }] });
  });
  vi.stubGlobal('fetch', fetchImpl);
  try {
    const result = await generateOpenAiImage({ provider: 'google-vertex', apiKey: key, model, baseUrl, prompt: 'A bridge', fetchImpl });
    expect(result.bytes).toEqual(png);
    expect((await geminiNativeFetch({ baseUrl, apiKey: key, body: { model: 'gemini-2.5-flash' } })).status).toBe(200);
    expect(calls).toEqual([
      'https://us-central1-aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash-image:generateContent',
      'https://aiplatform.googleapis.com/v1/projects/demo/locations/global/publishers/google/models/gemini-2.5-flash-image:generateContent',
      'https://aiplatform.googleapis.com/v1/projects/demo/locations/global/publishers/google/models/gemini-2.5-flash:generateContent',
    ]);
  } finally {
    vi.unstubAllGlobals();
    resetGeminiProjects();
  }
});
