import type { ModelChoice } from './model.js';

export const DEFAULT_CONTEXT_LIMIT = 128_000;
export const DEFAULT_OLLAMA_CONTEXT_LIMIT = 32_000;

export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  freeTier: boolean;
}

export interface UsageLike {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
  totalTokens?: number | undefined;
}

export interface CostSnapshot {
  provider: ModelChoice;
  modelId: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  freeTier: boolean;
  steps: number;
  toolCalls: number;
  contextLimit: number;
}

const FREE_PRICING: ModelPricing = {
  inputPerMillion: 0,
  outputPerMillion: 0,
  freeTier: true,
};

/**
 * Returns estimated USD pricing per 1M tokens for a provider/model pair.
 * Free-tier and local models (Ollama, Groq free, OpenRouter `:free`, Gemini free tier)
 * report `$0.0000`.
 */
export function getModelPricing(
  provider: ModelChoice,
  modelId: string,
): ModelPricing {
  const normalized = modelId.toLowerCase();

  if (provider === 'ollama' || provider === 'groq' || provider === 'gemini') {
    return FREE_PRICING;
  }

  if (provider === 'openrouter') {
    if (normalized.endsWith(':free') || normalized.includes(':free')) {
      return FREE_PRICING;
    }
    return { inputPerMillion: 0.5, outputPerMillion: 1.5, freeTier: false };
  }

  if (provider === 'claude') {
    if (normalized.includes('haiku')) {
      return { inputPerMillion: 0.8, outputPerMillion: 4.0, freeTier: false };
    }
    if (normalized.includes('opus')) {
      return { inputPerMillion: 15.0, outputPerMillion: 75.0, freeTier: false };
    }
    return { inputPerMillion: 3.0, outputPerMillion: 15.0, freeTier: false };
  }

  // OpenAI GPT
  if (normalized.includes('4o-mini') || normalized.includes('mini')) {
    return { inputPerMillion: 0.15, outputPerMillion: 0.6, freeTier: false };
  }
  if (normalized.includes('gpt-4o') || normalized.includes('gpt-4.1')) {
    return { inputPerMillion: 2.5, outputPerMillion: 10.0, freeTier: false };
  }
  return { inputPerMillion: 0.15, outputPerMillion: 0.6, freeTier: false };
}

/**
 * Returns the configured context window limit for compaction checks.
 * Honors `WOOPLA_CONTEXT_LIMIT` when set to a positive integer.
 */
export function getContextLimit(
  provider: ModelChoice,
  overrideLimit?: number,
): number {
  if (overrideLimit && Number.isFinite(overrideLimit) && overrideLimit > 0) {
    return Math.floor(overrideLimit);
  }

  const envRaw = process.env.WOOPLA_CONTEXT_LIMIT?.trim();
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  if (provider === 'ollama') {
    return DEFAULT_OLLAMA_CONTEXT_LIMIT;
  }

  return DEFAULT_CONTEXT_LIMIT;
}

/**
 * Tracks session token usage, estimated USD cost, steps, and tool calls.
 */
export class CostTracker {
  private readonly provider: ModelChoice;
  private readonly modelId: string;
  private readonly pricing: ModelPricing;
  private readonly contextLimit: number;
  private promptTokens = 0;
  private completionTokens = 0;
  private totalTokens = 0;
  private steps = 0;
  private toolCalls = 0;

  constructor(
    provider: ModelChoice,
    modelId: string,
    contextLimit?: number,
  ) {
    this.provider = provider;
    this.modelId = modelId;
    this.pricing = getModelPricing(provider, modelId);
    this.contextLimit = getContextLimit(provider, contextLimit);
  }

  recordStep(usage: UsageLike | undefined, toolCallCount: number): void {
    const prompt = usage?.inputTokens ?? usage?.promptTokens ?? 0;
    const completion = usage?.outputTokens ?? usage?.completionTokens ?? 0;
    const total = usage?.totalTokens ?? prompt + completion;

    this.promptTokens += Number.isFinite(prompt) ? prompt : 0;
    this.completionTokens += Number.isFinite(completion) ? completion : 0;
    this.totalTokens += Number.isFinite(total) ? total : 0;
    this.steps += 1;
    this.toolCalls += Math.max(0, toolCallCount);
  }

  getEstimatedCostUsd(): number {
    const inputCost = (this.promptTokens / 1_000_000) * this.pricing.inputPerMillion;
    const outputCost =
      (this.completionTokens / 1_000_000) * this.pricing.outputPerMillion;
    return inputCost + outputCost;
  }

  getContextLimit(): number {
    return this.contextLimit;
  }

  getSnapshot(): CostSnapshot {
    return {
      provider: this.provider,
      modelId: this.modelId,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens: this.totalTokens,
      estimatedCostUsd: this.getEstimatedCostUsd(),
      freeTier: this.pricing.freeTier,
      steps: this.steps,
      toolCalls: this.toolCalls,
      contextLimit: this.contextLimit,
    };
  }

  formatSummary(estimatedContextTokens: number): string {
    const snap = this.getSnapshot();
    const costLabel = `$${snap.estimatedCostUsd.toFixed(4)}${snap.freeTier ? ' (free/local tier)' : ' (estimated)'}`;
    const usagePct =
      snap.contextLimit > 0
        ? ((estimatedContextTokens / snap.contextLimit) * 100).toFixed(1)
        : '0.0';

    return [
      `Session Cost & Usage (${snap.provider}: ${snap.modelId})`,
      `  Tokens:  ${snap.totalTokens.toLocaleString()} total (${snap.promptTokens.toLocaleString()} prompt / ${snap.completionTokens.toLocaleString()} completion)`,
      `  Cost:    ${costLabel}`,
      `  Context: ~${estimatedContextTokens.toLocaleString()} / ${snap.contextLimit.toLocaleString()} tokens (${usagePct}%)`,
      `  Calls:   ${snap.steps} step(s), ${snap.toolCalls} tool call(s)`,
    ].join('\n');
  }

  reset(): void {
    this.promptTokens = 0;
    this.completionTokens = 0;
    this.totalTokens = 0;
    this.steps = 0;
    this.toolCalls = 0;
  }
}
