import { imageMediaType } from './imageAssets';
import { currentServerProviderHooks, normalizeServerProviderUsage } from '$lib/server/turn/provider';
import { countTokens } from '$lib/utils/tokens';
import type { ImageProviderType } from '$lib/contracts/modelTasks';
import { GEMINI_NATIVE_DEFAULT_BASE, geminiModelId, geminiNativeHeaders, requestGeminiNative, usesGeminiNative } from '$lib/server/ai/geminiNative';
import { isSogniImageModel } from '$lib/contracts/sogniImage';
import { generateSogniImage, sogniCapacityLimit } from './sogniImageProvider';
import { OPENROUTER_FIXED_IMAGE_MODEL, OPENROUTER_IMAGE_CHAT_MAX_TOKENS, openRouterChatImageCost, openRouterDedicatedImageCost } from './openRouterImagePricing';

export type ImageProviderResult = { bytes: Uint8Array; usage: Record<string, unknown> | null };

type ImageProvider = ImageProviderType;

export function imageCostLimitError(provider: string, maxCostUsd: number | undefined): string | null {
  if ((provider !== 'openrouter' && provider !== 'nanogpt') || (Number.isFinite(maxCostUsd) && (maxCostUsd ?? 0) > 0)) return null;
  const name = provider === 'openrouter' ? 'OpenRouter' : 'NanoGPT';
  return `Set MYTHENGINE_IMAGE_MAX_COST_USD to a positive number before requesting ${name} images.`;
}

export function isImageProfile(provider: string, model: string): boolean {
  if (provider === 'openai') return /^(?:gpt-image-[a-zA-Z0-9.-]+|dall-e-[23])$/.test(model);
  if (provider === 'sogni') return isSogniImageModel(model);
  if (provider === 'openrouter') return /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9/._-]{0,199}$/.test(model);
  if (provider === 'google-ai-studio' || provider === 'google-vertex') {
    const clean = geminiModelId(model);
    return /^(?:imagen-[a-zA-Z0-9._-]+|gemini-[a-zA-Z0-9._-]*image[a-zA-Z0-9._-]*|gemini-2\.0-flash-exp(?:-image-generation)?)$/.test(clean);
  }
  // The live NanoGPT catalog is checked again immediately before the paid call.
  return provider === 'nanogpt' && /^[a-zA-Z0-9][a-zA-Z0-9/._-]{0,199}$/.test(model) && !model.includes(':');
}

function extractBase64FromDataUri(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value.trim());
  return match ? match[1] : null;
}

function extractOpenRouterChatImageB64(result: Record<string, unknown>): string | null {
  const choices = Array.isArray(result.choices) ? result.choices : [];
  const first = choices[0] && typeof choices[0] === 'object' ? choices[0] as Record<string, unknown> : null;
  const message = first?.message && typeof first.message === 'object' ? first.message as Record<string, unknown> : null;
  if (!message) return null;
  // OpenRouter returns generated images in message.images: [{ type: 'image_url', image_url: { url: 'data:image/...' } }]
  const images = Array.isArray(message.images) ? message.images : [];
  for (const item of images) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const urlObj = rec.image_url && typeof rec.image_url === 'object' ? rec.image_url as Record<string, unknown> : null;
    const b64 = extractBase64FromDataUri(urlObj?.url ?? rec.url) ?? (typeof rec.b64_json === 'string' ? rec.b64_json : null);
    if (b64) return b64;
  }
  // Some models return multipart content blocks with image_url or inline_data
  const content = Array.isArray(message.content) ? message.content : [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    const urlObj = rec.image_url && typeof rec.image_url === 'object' ? rec.image_url as Record<string, unknown> : null;
    const b64 = extractBase64FromDataUri(urlObj?.url ?? rec.url);
    if (b64) return b64;
  }
  return null;
}

function extractGoogleImageB64(result: Record<string, unknown>): string | null {
  // Imagen :predict response
  const predictions = Array.isArray(result.predictions) ? result.predictions : [];
  for (const pred of predictions) {
    if (pred && typeof pred === 'object' && typeof (pred as Record<string, unknown>).bytesBase64Encoded === 'string') {
      return (pred as Record<string, unknown>).bytesBase64Encoded as string;
    }
  }
  // Gemini :generateContent response
  const candidates = Array.isArray(result.candidates) ? result.candidates : [];
  for (const cand of candidates) {
    const content = cand && typeof cand === 'object' ? (cand as Record<string, unknown>).content : null;
    const parts = content && typeof content === 'object' && Array.isArray((content as Record<string, unknown>).parts)
      ? (content as Record<string, unknown>).parts as unknown[] : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as Record<string, unknown>;
      const inline = (rec.inlineData ?? rec.inline_data) as Record<string, unknown> | undefined;
      if (inline && typeof inline.data === 'string' && inline.data.length > 0) return inline.data;
    }
  }
  return null;
}

function classifyProviderError(status: number, detail: string): string {
  if (/content.management.policy|content[_ -]?filter|moderation|safety.system|SAFETY|PROHIBITED_CONTENT/i.test(detail))
    return ' The provider content filter rejected the prompt.';
  if (status === 402 || /insufficient[_ ]?credits|more credits|billing/i.test(detail))
    return ' Your image provider account needs more credits or billing enabled.';
  if (/allowed[ -]providers/i.test(detail))
    return ' Your OpenRouter account does not allow the provider that serves this image model. Allow it under OpenRouter Settings, Privacy, or choose an image model from a provider you allow.';
  if (/no endpoints found/i.test(detail))
    return ' No provider is serving this image model right now. Choose another image model.';
  return '';
}

async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  const limit = 16_000_000;
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Image provider returned an empty response.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        // Start cleanup before releasing the reader, but don't wait on the provider.
        void reader.cancel().catch(() => {});
        throw new Error('Image provider response exceeded 16 MB.');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Image provider returned an invalid response.');
  return parsed as Record<string, unknown>;
}

/** OpenAI-compatible, OpenRouter, NanoGPT, Google Gemini/Imagen and Sogni image transport. Provider errors exclude response bodies and credentials. */
export async function generateOpenAiImage(input: { apiKey: string; model: string; prompt: string; baseUrl?: string; provider?: ImageProvider; maxCostUsd?: number; sogniMaxCapacityUnits?: number; fetchImpl?: typeof fetch; signal?: AbortSignal }): Promise<ImageProviderResult> {
  if (!input.apiKey || !input.model || !input.prompt.trim() || input.prompt.length > 8000) throw new Error('Image provider settings or prompt are incomplete.');
  const provider = input.provider ?? 'openai';
  if (!isImageProfile(provider, input.model)) throw new Error('Configured model is not an image model.');
  // Sogni bills its own tokens: its limit is in Sogni capacity units, not the dollar cap.
  if (provider === 'sogni') return generateSogniImage({ apiKey: input.apiKey, model: input.model, prompt: input.prompt,
    maxCapacityUnits: input.sogniMaxCapacityUnits ?? sogniCapacityLimit(), fetchImpl: input.fetchImpl, signal: input.signal });
  const limitError = imageCostLimitError(provider, input.maxCostUsd);
  if (limitError) throw new Error(limitError);
  const fetchFn = input.fetchImpl ?? fetch;
  const hooks = currentServerProviderHooks();
  const signal = AbortSignal.any([AbortSignal.timeout(120_000), ...(input.signal ? [input.signal] : []), ...(hooks?.signal ? [hooks.signal] : [])]);
  const start = Date.now();

  // Google AI Studio & Google Cloud Vertex native image transport (Gemini image models + Imagen).
  if (provider === 'google-ai-studio' || provider === 'google-vertex') {
    const isVertex = provider === 'google-vertex';
    if (isVertex && !usesGeminiNative(provider, input.baseUrl)) {
      throw new Error('Vertex image generation requires a native endpoint. Use a native Google Cloud Gemini API-key connection instead of /endpoints/openapi.');
    }
    const cleanModel = geminiModelId(input.model);
    const isImagen = /^imagen-/i.test(cleanModel);
    const defaultRoot = isVertex ? GEMINI_NATIVE_DEFAULT_BASE : 'https://generativelanguage.googleapis.com/v1beta';
    const savedRoot = (input.baseUrl?.trim() || defaultRoot).replace(/\/+$/, '');
    const root = isVertex ? savedRoot : savedRoot.replace(/\/openai$/i, '');
    const method = isImagen ? 'predict' : 'generateContent';
    const studioEndpoint = `${root}/models/${encodeURIComponent(cleanModel)}:${method}`;
    const body = isImagen
      ? { instances: [{ prompt: input.prompt }], parameters: { sampleCount: 1 } }
      : { contents: [{ role: 'user', parts: [{ text: input.prompt }] }], generationConfig: { responseModalities: ['IMAGE', 'TEXT'] } };
    const serializedBody = JSON.stringify(body);
    const completeScoped = hooks ? await hooks.beforeRequest({ profile: { providerType: provider, apiKey: input.apiKey, baseUrl: root,
      customModels: [], fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [] },
      model: input.model, system: 'Explicit image generation.', prompt: input.prompt, signal, maxRetries: 0 },
      { body, serializedBody, inputTokens: countTokens(serializedBody), reservedOutputTokens: 0, contextWindowTokens: 32_000 }) : undefined;
    if (signal.aborted) throw signal.reason;
    const send = (endpoint: string) => {
      signal.throwIfAborted();
      const url = new URL(endpoint);
      if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Image provider endpoint must use HTTPS.');
      return fetchFn(url, { method: 'POST', headers: geminiNativeHeaders(input.apiKey), body: serializedBody, signal });
    };
    const { response, endpoint } = isVertex
      ? await requestGeminiNative({ baseUrl: root, apiKey: input.apiKey, model: cleanModel, method, send,
          readError: async res => JSON.stringify(await boundedJson(res)) })
      : { response: await send(studioEndpoint), endpoint: studioEndpoint };
    if (!response.ok) {
      const error = await boundedJson(response).catch(() => ({}));
      const reason = classifyProviderError(response.status, JSON.stringify(error));
      throw new Error(`Image provider returned HTTP ${response.status}.${reason}`);
    }
    const result = await boundedJson(response);
    const b64 = extractGoogleImageB64(result);
    if (typeof b64 !== 'string' || b64.length > 13_400_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      const detail = JSON.stringify(result);
      const reason = classifyProviderError(200, detail);
      throw new Error(reason ? `Image generation was blocked.${reason}` : 'Image provider did not return bounded base64 image data.');
    }
    const bytes = Buffer.from(b64, 'base64');
    imageMediaType(bytes);
    const usageMeta = result.usageMetadata && typeof result.usageMetadata === 'object' && !Array.isArray(result.usageMetadata) ? result.usageMetadata as Record<string, unknown> : null;
    if (signal.aborted) throw signal.reason;
    const normalizedUsage = normalizeServerProviderUsage({ usage: usageMeta }, false);
    await completeScoped?.({ text: 'Image generated.', model: input.model, endpoint: new URL(endpoint).href, durationMs: Date.now() - start,
      promptChars: input.prompt.length, responseChars: b64.length, finishReason: 'stop', usage: normalizedUsage });
    return { bytes, usage: usageMeta };
  }

  const root = (provider === 'openrouter' ? 'https://openrouter.ai/api/v1' : input.baseUrl || (provider === 'nanogpt' ? 'https://nano-gpt.com/api/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
  if (provider === 'nanogpt' && root !== 'https://nano-gpt.com/api/v1') throw new Error('NanoGPT image endpoint must use its official API base URL.');
  const endpoint = new URL(`${root.endsWith('/v1') ? root : `${root}/v1`}/${provider === 'openrouter' ? 'images' : 'images/generations'}`);
  if (endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) throw new Error('Image provider endpoint must use HTTPS.');
  let estimatedCostUsd: number | null = null;
  if (provider === 'nanogpt') {
    const catalogResponse = await fetchFn(new URL(`${root}/images/models`), { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    if (!catalogResponse.ok) throw new Error(`Image model catalog returned HTTP ${catalogResponse.status}.`);
    const catalog = await boundedJson(catalogResponse);
    const models = Array.isArray(catalog.data) ? catalog.data : [];
    const model = models.find((entry) => entry && typeof entry === 'object' && (entry as Record<string, unknown>).id === input.model) as Record<string, unknown> | undefined;
    const capabilities = model?.capabilities as Record<string, unknown> | undefined;
    const pricing = (model?.pricing as Record<string, unknown> | undefined)?.per_image as Record<string, unknown> | undefined;
    const prices = pricing ? Object.values(pricing).filter((price): price is number => typeof price === 'number' && Number.isFinite(price) && price >= 0) : [];
    if (capabilities?.image_generation !== true || (model?.pricing as Record<string, unknown> | undefined)?.currency !== 'USD' || !prices.length)
      throw new Error('NanoGPT model lacks verifiable image capability or USD pricing.');
    estimatedCostUsd = Math.max(...prices);
    if (estimatedCostUsd > input.maxCostUsd!) throw new Error('NanoGPT image price exceeds the configured cost limit.');
  }
  const isOpenRouter = provider === 'openrouter';
  const authorization = { Authorization: `Bearer ${input.apiKey}` };
  const catalog = (prefix: string) => fetchFn(new URL(`${root}/${prefix}/${input.model.split('/').map(encodeURIComponent).join('/')}/endpoints`), {
    headers: authorization, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  const quote = async (route: 'dedicated' | 'chat', res: Response, alreadySpent = 0) => {
    const data = res.ok ? await boundedJson(res).catch(() => null) : null;
    if (!res.ok) void res.body?.cancel().catch(() => {});
    const price = data && (route === 'dedicated' ? openRouterDedicatedImageCost : openRouterChatImageCost)(data, input.model, input.prompt);
    if (price == null) throw new Error(`OpenRouter could not verify ${route} image pricing; no image request was sent on that route.`);
    if (alreadySpent + price > input.maxCostUsd!) throw new Error(`OpenRouter ${route} image price exceeds the configured cost limit.`);
    return price;
  };
  let useChat = false;
  if (isOpenRouter) {
    const res = await catalog('images/models');
    if (res.status === 404 || res.status === 405) {
      // A chat-only model needs no speculative POST against the Images API.
      void res.body?.cancel().catch(() => {});
      useChat = true;
    } else estimatedCostUsd = await quote('dedicated', res);
  }

  const body = {
    model: input.model, prompt: input.prompt,
    n: 1,
    ...(isOpenRouter && input.model === OPENROUTER_FIXED_IMAGE_MODEL ? { aspect_ratio: '1:1' } : {}),
    ...(provider === 'openai' ? { size: '1024x1024' } : {}),
    ...(provider === 'openrouter' ? {} : provider === 'nanogpt' || input.model.startsWith('dall-e-') ? { response_format: 'b64_json' } : { output_format: 'png' }),
  };
  const options = { profile: { providerType: provider, apiKey: input.apiKey, baseUrl: root,
    customModels: [], fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [] },
    model: input.model, system: 'Explicit image generation.', prompt: input.prompt, signal, maxRetries: 0 };
  const dispatch = async (url: URL, requestBody: Record<string, unknown>, cost: number | null, outputTokens = 0) => {
    const serializedBody = JSON.stringify(requestBody);
    signal.throwIfAborted();
    const complete = await hooks?.beforeRequest(options, { body: requestBody, serializedBody, inputTokens: countTokens(serializedBody),
      reservedOutputTokens: outputTokens, contextWindowTokens: 32_000, ...(cost == null ? {} : { reservedCostUsd: cost }) });
    const started = Date.now();
    const finish = (resultUsage: unknown, imageChars = 0, unbilled = false) => {
      const usage = normalizeServerProviderUsage({ usage: unbilled ? { cost: 0, total_tokens: 0 } : resultUsage }, false);
      usage.estimatedCostUsd = unbilled ? 0 : cost;
      return complete?.({ text: imageChars ? 'Image generated.' : '', model: input.model, endpoint: url.href,
        durationMs: Date.now() - started, promptChars: input.prompt.length, responseChars: imageChars,
        finishReason: imageChars ? 'stop' : 'error', usage });
    };
    try {
      signal.throwIfAborted();
      const response = await fetchFn(url, { method: 'POST', headers: { ...authorization, 'Content-Type': 'application/json' }, body: serializedBody, signal });
      return { response, finish };
    } catch (error) {
      // The provider may have charged despite a transport failure; keep the estimate if usage is unknown.
      if (!signal.aborted) await finish(null);
      throw error;
    }
  };
  let attempt = useChat ? null : await dispatch(endpoint, body, estimatedCostUsd);
  let alreadySpent = 0;
  if (attempt && !attempt.response.ok) {
    const { response } = attempt;
    const error = await boundedJson(response).catch(() => ({} as Record<string, unknown>));
    const reason = classifyProviderError(response.status, JSON.stringify(error));
    // Many OpenRouter image models serve image output via /v1/chat/completions with modalities: ['image', 'text']
    // rather than /v1/images. Fall back when /v1/images answers 404/405 without an account-policy refusal.
    if (provider === 'openrouter' && (response.status === 404 || response.status === 405) && !reason) {
      // OpenRouter does not bill failed dedicated image requests. Keep reported cost if supplied.
      const reported = normalizeServerProviderUsage({ usage: error.usage }, false).providerCostUsd;
      alreadySpent = reported ?? 0;
      await attempt.finish(error.usage, 0, reported == null);
      useChat = true;
    } else {
      await attempt.finish(error.usage);
      throw new Error(`Image provider returned HTTP ${response.status}.${reason}`);
    }
  }
  if (useChat) {
    estimatedCostUsd = await quote('chat', await catalog('models'), alreadySpent);
    const outputTokens = OPENROUTER_IMAGE_CHAT_MAX_TOKENS;
    attempt = await dispatch(new URL(`${root}/chat/completions`), {
      model: input.model, messages: [{ role: 'user', content: input.prompt }], modalities: ['image', 'text'],
      max_tokens: outputTokens, provider: { require_parameters: true },
      ...(input.model === OPENROUTER_FIXED_IMAGE_MODEL ? { image_config: { aspect_ratio: '1:1' } } : {}),
    }, estimatedCostUsd, outputTokens);
  }
  if (!attempt) throw new Error('Image request was not sent.');
  const { response, finish } = attempt;
  if (!response.ok) {
    const error = await boundedJson(response).catch(() => ({} as Record<string, unknown>));
    await finish(error.usage);
    throw new Error(`Image provider returned HTTP ${response.status}.${classifyProviderError(response.status, JSON.stringify(error))}`);
  }
  let result: Record<string, unknown>;
  try { result = await boundedJson(response); } catch (error) { await finish(null); throw error; }
  const usage = result.usage && typeof result.usage === 'object' && !Array.isArray(result.usage) ? result.usage as Record<string, unknown> : null;
  let bytes: Buffer;
  let imageChars: number;
  try {
    const data = Array.isArray(result.data) ? result.data[0] : null;
    const b64 = useChat ? extractOpenRouterChatImageB64(result)
      : data && typeof data === 'object' ? (data as Record<string, unknown>).b64_json : null;
    if (typeof b64 !== 'string' || b64.length > 13_400_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error('Image provider did not return bounded base64 image data.');
    bytes = Buffer.from(b64, 'base64');
    imageMediaType(bytes);
    imageChars = b64.length;
  } catch (error) { await finish(usage); throw error; }
  signal.throwIfAborted();
  await finish(usage, imageChars);
  const pricingSource = provider === 'nanogpt' ? 'nanogpt_catalog_max_per_image' : useChat ? 'openrouter_chat_endpoints' : 'openrouter_image_endpoints';
  return { bytes, usage: estimatedCostUsd === null ? usage : { ...(usage ?? {}), estimatedCostUsd, pricingSource } };
}
