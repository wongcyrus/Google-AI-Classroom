import { describe, it, expect, vi } from 'vitest';
import { calculateCost, estimateCost, extractUsageTokens, MODEL_PRICING } from './cost.js';

describe('calculateCost', () => {
  it('should return 0 when usageMetadata is missing or null', () => {
    expect(calculateCost(null)).toBe(0);
    expect(calculateCost(undefined)).toBe(0);
  });

  it('should correctly compute exact USD cost for default gemini-3.5-flash-lite', () => {
    const usage = {
      promptTokenCount: 1000000, // 1M tokens @ $0.15
      candidatesTokenCount: 1000000, // 1M tokens @ $1.25
    };
    const cost = calculateCost(usage, 'gemini-3.5-flash-lite');
    expect(cost).toBeCloseTo(1.40, 4);
  });

  it('should include thoughtsTokenCount / thoughtsTokens at output rate', () => {
    const usage = {
      inputTokens: 1000000, // 1M @ $0.75 = $0.75
      outputTokens: 500000, // 0.5M @ $3.75 = $1.875
      thoughtsTokens: 500000, // 0.5M @ $3.75 = $1.875
    };
    const cost = calculateCost(usage, 'gemini-3.8-flash');
    expect(cost).toBeCloseTo(4.50, 4);

    const extracted = extractUsageTokens({
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 20,
        thoughtsTokenCount: 80,
      },
    });
    expect(extracted).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      thoughtsTokens: 80,
      totalTokens: 200,
    });
  });

  it('should correctly compute exact USD cost for gemini-3.8-flash', () => {
    const usage = {
      promptTokenCount: 1000000, // 1M tokens @ $0.75
      candidatesTokenCount: 1000000, // 1M tokens @ $3.75
    };
    const cost = calculateCost(usage, 'gemini-3.8-flash');
    expect(cost).toBeCloseTo(4.50, 4);
  });

  it('should correctly compute exact USD cost for gemini-4-argon', () => {
    const usage = {
      promptTokenCount: 1000000, // 1M tokens @ $2.00
      candidatesTokenCount: 1000000, // 1M tokens @ $10.00
    };
    const cost = calculateCost(usage, 'gemini-4-argon');
    expect(cost).toBeCloseTo(12.00, 4);
  });

  it('should handle small token amounts with high precision', () => {
    const usage = {
      promptTokenCount: 1000,
      candidatesTokenCount: 500,
    };
    // Input: (1000 / 1M) * 0.15 = 0.00015
    // Output: (500 / 1M) * 1.25 = 0.000625
    // Total = 0.000775
    const cost = calculateCost(usage);
    expect(cost).toBeCloseTo(0.000775, 6);
  });

  it('should correctly handle Genkit format (inputTokens / outputTokens)', () => {
    const usage = {
      inputTokens: 1000000,
      outputTokens: 1000000,
    };
    const cost = calculateCost(usage, 'gemini-3.5-flash-lite');
    expect(cost).toBeCloseTo(1.40, 4);
  });

  it('should correctly compute audio transcription cost for gemini-3.5-transcribe', () => {
    const usage = {
      inputTokens: 2000000, // 2M @ $2.00 = $4.00
      outputTokens: 1000000, // 1M @ $12.00 = $12.00
    };
    const cost = calculateCost(usage, 'gemini-3.5-transcribe');
    expect(cost).toBeCloseTo(16.00, 4);
  });

  it('should correctly compute audio transcription cost for gemini-3.5-transcribe-live', () => {
    const usage = {
      inputTokens: 1000000, // 1M @ $3.50 = $3.50
      outputTokens: 1000000, // 1M @ $21.00 = $21.00
    };
    const cost = calculateCost(usage, 'gemini-3.5-transcribe-live');
    expect(cost).toBeCloseTo(24.50, 4);
  });

  it('should safely handle negative or malformed token counts', () => {
    const usage = {
      inputTokens: -50,
      outputTokens: 'invalid',
    };
    const cost = calculateCost(usage);
    expect(cost).toBe(0);
  });
});

describe('estimateCost', () => {
  it('should estimate cost for text prompt with specified model', () => {
    const prompt = 'a'.repeat(400); // 400 chars / 4 = 100 tokens
    const costLite = estimateCost(prompt, [], 'gemini-3.5-flash-lite');
    // (100 / 1M) * 0.15 = 0.000015
    expect(costLite).toBeCloseTo(0.000015, 7);

    const costFlash = estimateCost(prompt, [], 'gemini-3.8-flash');
    // (100 / 1M) * 0.75 = 0.000075
    expect(costFlash).toBeCloseTo(0.000075, 7);
  });

  it('should estimate cost including multimodal image/video tokens', () => {
    const prompt = 'Analyze this video frame';
    const media = [{ url: 'gs://bucket/test.mp4' }, { url: 'gs://bucket/test2.mp4' }];
    const cost = estimateCost(prompt, media, 'gemini-3.8-flash');
    expect(cost).toBeGreaterThan(0);
  });
});

describe('dynamic pricing cache and getModelPricing', () => {
  it('updates pricing cache and retrieves custom pricing', async () => {
    const { setDynamicPricingCache, getModelPricing } = await import('./cost.js');
    setDynamicPricingCache({
      'custom-model': { input: 1.0, output: 5.0 },
    });
    expect(getModelPricing('custom-model')).toEqual({ input: 1.0, output: 5.0 });
    // Fails safe to max-tier model pricing (never cheapest tier) when model is not found
    expect(getModelPricing('non-existent')).toEqual(MODEL_PRICING['gemini-4-carbon']);
  });

  it('correctly resolves rates for Gemini 4, transcribe, and composite model pipelines', async () => {
    const { getModelPricing } = await import('./cost.js');
    expect(getModelPricing('gemini-4-hydrogen')).toEqual({ input: 1.50, output: 7.50 });
    expect(getModelPricing('gemini-4-neon')).toEqual({ input: 3.00, output: 15.00 });
    expect(getModelPricing('gemini-4-carbon')).toEqual({ input: 4.00, output: 20.00 });

    // Composite model test: (2.00 + 0.15)/2 = 1.075 input, (12.00 + 1.25)/2 = 6.625 output
    const compositeRate = getModelPricing('gemini-3.5-transcribe + gemini-3.5-flash-lite');
    expect(compositeRate.input).toBeCloseTo(1.075, 3);
    expect(compositeRate.output).toBeCloseTo(6.625, 3);
  });

  it('syncs dynamic pricing from Firestore system_config/pricing', async () => {
    const { syncPricingFromFirestore, getModelPricing } = await import('./cost.js');
    const mockDb = {
      collection: vi.fn().mockReturnValue({
        doc: vi.fn().mockReturnValue({
          get: vi.fn().mockResolvedValue({
            exists: true,
            data: () => ({
              'synced-model': { input: 0.88, output: 4.22 },
            }),
          }),
        }),
      }),
    };
    const res = await syncPricingFromFirestore(mockDb);
    expect(res).toBeDefined();
    expect(getModelPricing('synced-model')).toEqual({ input: 0.88, output: 4.22 });
  });
});

