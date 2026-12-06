export const OPENROUTER_IMAGE_CHAT_MAX_TOKENS = 2048;

// Gemini 2.5 Flash Image's square output is at most 1024², billed at 1290 tokens per image.
// https://ai.google.dev/gemini-api/docs/pricing#gemini-2.5-flash-image
export const OPENROUTER_FIXED_IMAGE_MODEL = 'google/gemini-2.5-flash-image';
const FLASH_IMAGE_TOKENS = 1290;

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};

function rate(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))) return null;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : null;
}

// Use a byte-based upper estimate for the text, with room for chat wrappers/special tokens.
const promptTokenBound = (prompt: string) => Buffer.byteLength(prompt, 'utf8') + 128;

function maxEndpointCost(endpoints: unknown, quote: (endpoint: Record<string, unknown>) => number | null): number | null {
  if (!Array.isArray(endpoints) || !endpoints.length) return null;
  let max = 0;
  for (const endpoint of endpoints) {
    const cost = quote(record(endpoint));
    if (cost == null || !Number.isFinite(cost)) return null;
    max = Math.max(max, cost);
  }
  return max;
}

export function openRouterDedicatedImageCost(catalog: Record<string, unknown>, model: string, prompt: string): number | null {
  if (catalog.id !== model) return null;
  return maxEndpointCost(catalog.endpoints, endpoint => {
    if (!Array.isArray(endpoint.pricing)) return null;
    let hasImageOutput = false;
    let cost = 0;
    for (const value of endpoint.pricing) {
      const line = record(value);
      // The request contains no input images or references.
      if (line.billable === 'input_image' || line.billable === 'input_reference') continue;
      const price = rate(line.cost_usd);
      if (price == null) return null;
      if (line.billable === 'output_image') {
        hasImageOutput = true;
        if (line.unit === 'image') cost += price;
        else if (line.unit === 'token' && model === OPENROUTER_FIXED_IMAGE_MODEL) cost += price * FLASH_IMAGE_TOKENS;
        else if (price !== 0) return null;
      } else if (line.billable === 'input_text' && line.unit === 'token') cost += price * promptTokenBound(prompt);
      else if (price !== 0) return null;
    }
    return hasImageOutput ? cost : null;
  });
}

export function openRouterChatImageCost(catalog: Record<string, unknown>, model: string, prompt: string): number | null {
  const data = record(catalog.data);
  if (data.id !== model) return null;
  return maxEndpointCost(data.endpoints, endpoint => {
    if (!Array.isArray(endpoint.supported_parameters) || !endpoint.supported_parameters.includes('max_tokens')) return null;
    const pricing = record(endpoint.pricing);
    if (pricing.overrides != null && (!Array.isArray(pricing.overrides) || pricing.overrides.length > 0)) return null;
    const input = rate(pricing.prompt);
    const completion = rate(pricing.completion);
    const output = rate(pricing.image_output); // `image` is input pricing, not generation.
    const imageToken = rate(pricing.image_token ?? 0);
    const request = rate(pricing.request ?? 0);
    const reasoning = rate(pricing.internal_reasoning ?? 0);
    if (input == null || completion == null || output == null || request == null || imageToken == null || reasoning == null) return null;
    // Some providers report token rates in image_output. Don't use an unbounded or ambiguous billable unit.
    const fixed = model === OPENROUTER_FIXED_IMAGE_MODEL;
    if (!fixed && (imageToken > 0 || (/^google\/gemini-.*image/.test(model) && output > 0))) return null;
    const imageCost = fixed ? Math.max(output, imageToken) * FLASH_IMAGE_TOKENS : output;
    return request + input * promptTokenBound(prompt) + Math.max(completion, reasoning) * OPENROUTER_IMAGE_CHAT_MAX_TOKENS + imageCost;
  });
}