import type { LanguageModel } from 'ai';
import {
  getModel,
  isModelChoice,
  resolveModelInfo,
  SUPPORTED_MODELS,
  type ModelChoice,
  type ModelInfo,
} from './model.js';

export const MODEL_ROLES = [
  'planner',
  'explorer',
  'coder',
  'summarizer',
] as const;

export type ModelRole = (typeof MODEL_ROLES)[number];

export const DEFAULT_FALLBACK_CHAIN: readonly ModelChoice[] = [
  'gemini',
  'groq',
  'openrouter',
  'ollama',
];

export const DEFAULT_MAX_FAILOVER_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 400;

const ROLE_DESCRIPTIONS: Record<ModelRole, string> = {
  planner: 'Architecture & multi-step planning',
  explorer: 'Fast list_files / read_file / search_code',
  coder: 'Code edits, bug fixes & verification',
  summarizer: 'Context compaction & /compact summaries',
};

const PROVIDER_API_KEY_ENV: Record<ModelChoice, string | null> = {
  gemini: 'GEMINI_API_KEY',
  claude: 'ANTHROPIC_API_KEY',
  gpt: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  groq: 'GROQ_API_KEY',
  ollama: null, // Local Ollama requires no API key
};

export function isModelRole(value: string): value is ModelRole {
  return (MODEL_ROLES as readonly string[]).includes(value);
}

export function normalizeModelRole(value: string): ModelRole {
  const normalized = value.trim().toLowerCase();
  if (!isModelRole(normalized)) {
    throw new Error(
      `Unsupported role "${value}". Valid roles: ${MODEL_ROLES.join(', ')}.`,
    );
  }
  return normalized;
}

export function isProviderConfigured(provider: ModelChoice): boolean {
  const keyEnv = PROVIDER_API_KEY_ENV[provider];
  if (keyEnv === null) {
    return true;
  }
  return Boolean(process.env[keyEnv]?.trim());
}

function parseConfiguredFallbackChain(): ModelChoice[] {
  const raw = process.env.WOOPLA_FALLBACK_CHAIN?.trim();
  if (!raw) {
    return [...DEFAULT_FALLBACK_CHAIN];
  }

  const parsed: ModelChoice[] = [];
  for (const part of raw.split(',')) {
    const candidate = part.trim().toLowerCase();
    if (isModelChoice(candidate) && !parsed.includes(candidate)) {
      parsed.push(candidate);
    }
  }

  return parsed.length > 0 ? parsed : [...DEFAULT_FALLBACK_CHAIN];
}

function extractStatusCode(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) {
    return null;
  }
  const record = err as Record<string, unknown>;
  if (typeof record.statusCode === 'number') {
    return record.statusCode;
  }
  if (typeof record.status === 'number') {
    return record.status;
  }
  return null;
}

/**
 * Detects HTTP 429 / rate-limit / quota-exhausted errors, inspecting
 * nested `cause` errors when wrapped by the AI SDK.
 */
export function isRateLimitError(err: unknown, depth = 0): boolean {
  if (depth > 4 || err === null || err === undefined) {
    return false;
  }

  const statusCode = extractStatusCode(err);
  if (statusCode === 429) {
    return true;
  }

  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const lower = message.toLowerCase();
  if (
    /\b429\b/.test(lower) ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('too many requests') ||
    lower.includes('quota exceeded') ||
    lower.includes('resource_exhausted')
  ) {
    return true;
  }

  if (typeof err === 'object' && 'cause' in err) {
    return isRateLimitError((err as { cause?: unknown }).cause, depth + 1);
  }

  return false;
}

function sleepWithJitter(baseMs: number): Promise<void> {
  const jitter = Math.floor(Math.random() * Math.max(50, Math.floor(baseMs * 0.4)));
  return new Promise((resolve) => setTimeout(resolve, baseMs + jitter));
}

export interface FailoverEvent {
  role: ModelRole;
  from: ModelChoice;
  to: ModelChoice;
  attempt: number;
  maxAttempts: number;
  sameProviderRetry: boolean;
  reason: string;
}

export interface FailoverOptions<T> {
  role: ModelRole;
  task: (model: LanguageModel, info: ModelInfo) => Promise<T>;
  maxAttempts?: number;
  retryDelayMs?: number;
  onFailover?: (event: FailoverEvent) => void;
  modelFactory?: (provider: ModelChoice) => LanguageModel;
}

export interface FailoverResult<T> {
  value: T;
  usedInfo: ModelInfo;
  attempts: number;
  failovers: number;
}

/**
 * Lightweight input heuristic selecting the most suitable role for a user turn.
 */
export function selectRoleForInput(input: string): ModelRole {
  const lower = input.toLowerCase();
  if (
    /\b(plan|architect|architecture|design|roadmap|strategy|break down)\b/.test(
      lower,
    )
  ) {
    return 'planner';
  }
  if (
    /\b(list|find|search|grep|where is|locate|inspect|read|explain|summarize)\b/.test(
      lower,
    ) &&
    !/\b(edit|fix|update|change|refactor|patch|implement|add|create|delete)\b/.test(
      lower,
    )
  ) {
    return 'explorer';
  }
  return 'coder';
}

/**
 * Manages role-based model routing and automatic `429` rate-limit failover
 * across configured BYOK / free-tier / local providers.
 */
export class ModelRouter {
  private readonly roles: Record<ModelRole, ModelChoice>;
  private readonly fallbackOrder: ModelChoice[];

  constructor(
    defaultProvider: ModelChoice,
    overrides: Partial<Record<ModelRole, ModelChoice>> = {},
    fallbackOrder?: readonly ModelChoice[],
  ) {
    const loadRole = (role: ModelRole): ModelChoice => {
      if (overrides[role]) {
        return overrides[role];
      }
      const envName = `WOOPLA_${role.toUpperCase()}_MODEL`;
      const envVal = process.env[envName]?.trim().toLowerCase();
      if (envVal && isModelChoice(envVal)) {
        return envVal;
      }
      return defaultProvider;
    };

    this.roles = {
      planner: loadRole('planner'),
      explorer: loadRole('explorer'),
      coder: loadRole('coder'),
      summarizer: loadRole('summarizer'),
    };
    this.fallbackOrder = fallbackOrder
      ? [...fallbackOrder]
      : parseConfiguredFallbackChain();
  }

  getRoleProvider(role: ModelRole): ModelChoice {
    return this.roles[role];
  }

  setRoleProvider(role: string, provider: string): ModelInfo {
    const validRole = normalizeModelRole(role);
    const normalizedProvider = provider.trim().toLowerCase();
    if (!isModelChoice(normalizedProvider)) {
      throw new Error(
        `Unsupported model "${provider}". Valid choices: ${SUPPORTED_MODELS.join(', ')}.`,
      );
    }
    this.roles[validRole] = normalizedProvider;
    return resolveModelInfo(normalizedProvider);
  }

  getAllRoles(): Record<ModelRole, ModelInfo> {
    return {
      planner: resolveModelInfo(this.roles.planner),
      explorer: resolveModelInfo(this.roles.explorer),
      coder: resolveModelInfo(this.roles.coder),
      summarizer: resolveModelInfo(this.roles.summarizer),
    };
  }

  /**
   * Returns an ordered, deduplicated fallback chain starting with `primary`,
   * followed by configured providers (API key present or local `ollama`).
   */
  getFallbackChain(primary: ModelChoice): ModelChoice[] {
    const chain: ModelChoice[] = [primary];
    for (const candidate of this.fallbackOrder) {
      if (candidate === primary) {
        continue;
      }
      if (isProviderConfigured(candidate) && !chain.includes(candidate)) {
        chain.push(candidate);
      }
    }
    return chain;
  }

  formatRoles(
    ollamaModels: readonly string[] = [],
    openrouterFreeModels: readonly string[] = ['openrouter/free'],
  ): string {
    const tierBadge = (provider: ModelChoice, modelId: string): string => {
      if (provider === 'ollama') {
        return '[LOCAL - FREE]';
      }
      if (
        provider === 'gemini' ||
        provider === 'groq' ||
        (provider === 'openrouter' &&
          (modelId === 'openrouter/free' || modelId.includes(':free')))
      ) {
        return '[FREE]';
      }
      return '[PAID - BYOK]';
    };

    const lines = ['Role-Based Model Routing:'];
    for (const role of MODEL_ROLES) {
      const provider = this.roles[role];
      const info = resolveModelInfo(provider);
      const status = isProviderConfigured(provider) ? 'ready' : 'missing key';
      const badge = tierBadge(provider, info.modelId);
      const paddedRole = role.padEnd(11);
      lines.push(
        `  ${paddedRole} -> ${info.provider} (${info.modelId}) ${badge} [${status}] — ${ROLE_DESCRIPTIONS[role]}`,
      );
    }

    lines.push('');
    const orStatus = isProviderConfigured('openrouter')
      ? 'connected'
      : 'run /setup to sign in';
    const freeList =
      openrouterFreeModels.length > 0
        ? openrouterFreeModels
        : ['openrouter/free'];
    lines.push(`OpenRouter Free Models (${orStatus}):`);
    for (const id of freeList) {
      lines.push(`  - ${id} [FREE]`);
    }

    lines.push('');
    lines.push('Local Ollama Models:');
    if (ollamaModels.length > 0) {
      for (const name of ollamaModels) {
        lines.push(`  - ${name} [LOCAL - FREE]`);
      }
    } else {
      lines.push(
        `  - ${resolveModelInfo('ollama').modelId} [LOCAL - FREE] (not currently detected)`,
      );
    }

    lines.push('');
    lines.push('Other Providers:');
    const extras: Array<{ provider: ModelChoice; badge: string }> = [
      { provider: 'gemini', badge: '[FREE]' },
      { provider: 'groq', badge: '[FREE]' },
      { provider: 'claude', badge: '[PAID - BYOK]' },
      { provider: 'gpt', badge: '[PAID - BYOK]' },
    ];
    for (const item of extras) {
      const keyState = isProviderConfigured(item.provider)
        ? 'key set'
        : 'not configured';
      lines.push(`  - ${item.provider.padEnd(7)} ${item.badge} (${keyState})`);
    }

    const activeChain = this.getFallbackChain(this.roles.coder);
    lines.push(`\nFallback chain (from coder): ${activeChain.join(' -> ')}`);
    return lines.join('\n');
  }

  /**
   * Executes an LLM task using the role's configured model, automatically
   * failing over across the configured provider chain on HTTP 429 / rate limits.
   * Caps total attempts to prevent infinite retry loops.
   */
  async runWithFailover<T>(
    options: FailoverOptions<T>,
  ): Promise<FailoverResult<T>> {
    const primary = this.roles[options.role];
    const chain = this.getFallbackChain(primary);
    const maxAttempts = Math.max(
      1,
      options.maxAttempts ?? DEFAULT_MAX_FAILOVER_ATTEMPTS,
    );
    const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const modelFactory = options.modelFactory ?? ((p: ModelChoice) => getModel(p));

    let chainIndex = 0;
    let failovers = 0;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const provider = chain[chainIndex] ?? primary;
      const info = resolveModelInfo(provider);

      try {
        const model = modelFactory(provider);
        const value = await options.task(model, info);
        return { value, usedInfo: info, attempts: attempt, failovers };
      } catch (err) {
        lastError = err;

        if (!isRateLimitError(err) || attempt === maxAttempts) {
          throw err;
        }

        const hasNextProvider = chainIndex + 1 < chain.length;
        const nextIndex = hasNextProvider ? chainIndex + 1 : chainIndex;
        const nextProvider = chain[nextIndex] ?? provider;
        const sameProviderRetry = nextProvider === provider;
        const reason = err instanceof Error ? err.message : String(err);

        failovers += 1;
        options.onFailover?.({
          role: options.role,
          from: provider,
          to: nextProvider,
          attempt,
          maxAttempts,
          sameProviderRetry,
          reason,
        });

        if (sameProviderRetry) {
          await sleepWithJitter(retryDelayMs * attempt);
        } else {
          chainIndex = nextIndex;
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Failover exhausted without a successful response.');
  }
}
