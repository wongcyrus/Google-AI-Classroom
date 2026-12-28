// Default baseline pricing lookup table for Gemini models in USD per 1 million tokens (Input / Output)
export const MODEL_PRICING = {
  'gemini-4-carbon': { input: 4.00, output: 20.00 },
  'gemini-4-neon': { input: 3.00, output: 15.00 },
  'gemini-4-hydrogen': { input: 1.50, output: 7.50 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75 },
  'gemini-3.5-flash-lite': { input: 0.15, output: 1.25 },
  'gemini-3.5-transcribe': { input: 2.00, output: 12.00 },
  'gemini-3.5-transcribe-live': { input: 3.50, output: 21.00 },
  // Legacy / preview aliases kept for historical aiJobs cost lookups
  'gemini-4-argon': { input: 2.00, output: 10.00 },
  'gemini-3.5-transcribe-preview': { input: 2.00, output: 12.00 },
  'gemini-3.5-transcribe-live-preview': { input: 3.50, output: 21.00 },
};

export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
export const MAX_TIER_FALLBACK_MODEL = 'gemini-4-carbon';

export const ALLOWED_AI_MODELS = new Set([
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-4-argon', // normalized to gemini-4-hydrogen at invocation time
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.5-transcribe',
  'gemini-3.5-transcribe-preview',
  'gemini-3.5-transcribe-live',
  'gemini-3.5-transcribe-live-preview',
]);

/**
 * Validates a model identifier against the strict server-side allowlist.
 * Returns normalized model name or throws on unrecognized models.
 */
export function assertAllowedAiModel(model, fallback = DEFAULT_MODEL) {
  const candidate = (model == null || model === '') ? fallback : String(model).trim();
  const normalized = candidate === 'gemini-4-argon' ? 'gemini-4-hydrogen' : candidate;
  if (!ALLOWED_AI_MODELS.has(normalized)) {
    throw new Error(`Unsupported or unauthorized AI model: "${candidate}".`);
  }
  return normalized;
}

// In-memory warm cache to avoid network round-trips on hot invocations
let dynamicPricingCache = null;
let lastCacheFetchTime = 0;
const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export function setDynamicPricingCache(pricingData) {
  if (pricingData && typeof pricingData === 'object') {
    dynamicPricingCache = pricingData;
    lastCacheFetchTime = Date.now();
  }
}

/**
 * Loads dynamic pricing from Firestore system_config/pricing if available.
 * @param {object} [dbInstance] - Firestore instance.
 * @returns {Promise<object|null>}
 */
export async function syncPricingFromFirestore(dbInstance) {
  if (!dbInstance) return null;
  try {
    const docSnap = await dbInstance.collection('system_config').doc('pricing').get();
    if (docSnap.exists) {
      const data = docSnap.data();
      setDynamicPricingCache(data);
      return data;
    }
  } catch (err) {
    console.warn('Could not sync dynamic pricing from system_config/pricing:', err?.message || err);
  }
  return null;
}

export function getModelPricing(model = DEFAULT_MODEL) {
  if (dynamicPricingCache && dynamicPricingCache[model]) {
    return dynamicPricingCache[model];
  }
  if (MODEL_PRICING[model]) {
    return MODEL_PRICING[model];
  }

  // Handle composite two-stage pipeline models (e.g. 'gemini-3.5-transcribe-preview + gemini-3.5-flash-lite')
  if (typeof model === 'string' && model.includes('+')) {
    const parts = model.split('+').map(p => p.trim()).filter(Boolean);
    if (parts.length > 0) {
      let sumInput = 0;
      let sumOutput = 0;
      for (const p of parts) {
        const pRate = getModelPricing(p);
        sumInput += pRate.input;
        sumOutput += pRate.output;
      }
      return {
        input: Number((sumInput / parts.length).toFixed(4)),
        output: Number((sumOutput / parts.length).toFixed(4)),
      };
    }
  }

  // Handle aliases with/without -preview
  if (typeof model === 'string') {
    const withoutPreview = model.replace(/-preview$/, '');
    if (dynamicPricingCache && dynamicPricingCache[withoutPreview]) return dynamicPricingCache[withoutPreview];
    if (MODEL_PRICING[withoutPreview]) return MODEL_PRICING[withoutPreview];
    const withPreview = `${model}-preview`;
    if (dynamicPricingCache && dynamicPricingCache[withPreview]) return dynamicPricingCache[withPreview];
    if (MODEL_PRICING[withPreview]) return MODEL_PRICING[withPreview];
  }

  // Fail-safe billing: never underbill an unrecognized model at the cheapest tier;
  // bill at the highest-tier rate so quota cannot be bypassed via unknown model aliases.
  return MODEL_PRICING[MAX_TIER_FALLBACK_MODEL];
}

// A rough estimate of characters per token.
const CHARS_PER_TOKEN_ESTIMATE = 4;
// A rough estimate of tokens per image.
const TOKENS_PER_IMAGE_ESTIMATE = 258;

/**
 * Extracts normalized token counts (including thinking tokens) from a Genkit/Vertex response or usage object.
 * @param {object} responseOrUsage - Genkit response or raw usageMetadata object.
 * @returns {{ inputTokens: number, outputTokens: number, thoughtsTokens: number, totalTokens: number }}
 */
export function extractUsageTokens(responseOrUsage) {
  if (!responseOrUsage || typeof responseOrUsage !== 'object') {
    return { inputTokens: 0, outputTokens: 0, thoughtsTokens: 0, totalTokens: 0 };
  }
  const u =
    responseOrUsage.usage ||
    responseOrUsage.usageMetadata ||
    responseOrUsage.raw?.usageMetadata ||
    responseOrUsage;

  const inputTokens = Math.max(
    0,
    Number(
      u.promptTokenCount ??
      u.inputTokens ??
      u.promptTokens ??
      u.inputTokenCount ??
      0
    ) || 0
  );
  const outputTokens = Math.max(
    0,
    Number(
      u.candidatesTokenCount ??
      u.outputTokens ??
      u.completionTokens ??
      u.candidatesTokens ??
      u.outputTokenCount ??
      0
    ) || 0
  );
  const thoughtsTokens = Math.max(
    0,
    Number(
      u.thoughtsTokens ??
      u.thoughtsTokenCount ??
      u.thinkingTokens ??
      0
    ) || 0
  );
  const rawTotal = Number(u.totalTokens ?? u.totalTokenCount ?? 0) || 0;
  const totalTokens = Math.max(rawTotal, inputTokens + outputTokens + thoughtsTokens);

  return { inputTokens, outputTokens, thoughtsTokens, totalTokens };
}

/**
 * Calculates the actual cost of an AI job based on the usage metadata from the API response.
 * Handles all standard token property names across Genkit, Google GenAI SDK, and Vertex AI,
 * including thinking tokens (thoughtsTokens / thoughtsTokenCount) billed at the output rate.
 * @param {object} usageMetadata - The usage metadata object from the AI response.
 * @param {string} [model] - The AI model identifier.
 * @returns {number} The calculated cost in USD.
 */
export function calculateCost(usageMetadata, model = DEFAULT_MODEL) {
  if (!usageMetadata || typeof usageMetadata !== 'object') {
    return 0;
  }
  const pricing = getModelPricing(model);
  const { inputTokens: promptTokens, outputTokens: candidatesTokens, thoughtsTokens } =
    extractUsageTokens(usageMetadata);
  const inputRate = pricing?.input ?? MODEL_PRICING[DEFAULT_MODEL].input;
  const outputRate = pricing?.output ?? MODEL_PRICING[DEFAULT_MODEL].output;
  const inputCost = (promptTokens / 1000000) * inputRate;
  const outputCost = ((candidatesTokens + thoughtsTokens) / 1000000) * outputRate;
  return Number((inputCost + outputCost).toFixed(6)) || 0;
}

/**
 * Estimates the cost of an AI job before execution.
 * @param {string} prompt - The text prompt.
 * @param {Array<object>} media - An array of media items.
 * @param {string} [model] - The AI model identifier.
 * @returns {number} The estimated cost in USD.
 */
export function estimateCost(prompt, media = [], model = DEFAULT_MODEL) {
  const pricing = getModelPricing(model);
  const inputRate = pricing?.input ?? MODEL_PRICING[DEFAULT_MODEL].input;
  const textTokens = Math.ceil((prompt?.length || 0) / CHARS_PER_TOKEN_ESTIMATE);
  const imageTokens = (Array.isArray(media) ? media.length : 0) * TOKENS_PER_IMAGE_ESTIMATE;
  const totalInputTokens = textTokens + imageTokens;

  const inputCost = (totalInputTokens / 1000000) * inputRate;
  return Number(inputCost.toFixed(6)) || 0;
}
