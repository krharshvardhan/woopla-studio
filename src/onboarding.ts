export {
  buildOpenRouterAuthUrl,
  DEFAULT_CALLBACK_PORT,
  exchangeOpenRouterCode,
  generatePkcePair,
  OPENROUTER_AUTH_URL,
  OPENROUTER_KEY_EXCHANGE_URL,
  openInBrowser,
  signInWithOpenRouter,
  type ExchangeCodeOptions,
  type OpenRouterOAuthOptions,
  type PkcePair,
} from './auth.js';

export const DEFAULT_OLLAMA_HOST = 'http://localhost:11434';
export const OLLAMA_DETECT_TIMEOUT_MS = 1_500;
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
export const OPENROUTER_MODELS_TIMEOUT_MS = 2_000;
const MAX_DISPLAYED_FREE_MODELS = 12;

export interface OpenRouterFreeModelsResult {
  live: boolean;
  models: string[];
}

/**
 * Fetches live free models (`pricing.prompt === "0"` and `pricing.completion === "0"`)
 * from `https://openrouter.ai/api/v1/models`, safely falling back to `["openrouter/free"]`
 * when offline or unreachable.
 */
export async function fetchOpenRouterFreeModels(
  timeoutMs: number = OPENROUTER_MODELS_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<OpenRouterFreeModelsResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(OPENROUTER_MODELS_URL, {
      signal: controller.signal,
    });
    if (!response.ok) {
      return { live: false, models: ['openrouter/free'] };
    }

    const payload: unknown = await response.json();
    const rawData =
      typeof payload === 'object' &&
      payload !== null &&
      Array.isArray((payload as { data?: unknown }).data)
        ? (payload as { data: unknown[] }).data
        : [];

    const models: string[] = ['openrouter/free'];
    for (const item of rawData) {
      if (typeof item !== 'object' || item === null) {
        continue;
      }
      const record = item as {
        id?: unknown;
        pricing?: { prompt?: unknown; completion?: unknown };
      };
      if (
        typeof record.id === 'string' &&
        record.pricing?.prompt === '0' &&
        record.pricing?.completion === '0'
      ) {
        const id = record.id.trim();
        if (id && !models.includes(id)) {
          models.push(id);
        }
      }
      if (models.length >= MAX_DISPLAYED_FREE_MODELS) {
        break;
      }
    }

    return { live: true, models };
  } catch {
    return { live: false, models: ['openrouter/free'] };
  } finally {
    clearTimeout(timer);
  }
}

function resolveOllamaRootUrl(): string {
  const configured = process.env.OLLAMA_BASE_URL?.trim();
  if (!configured) {
    return DEFAULT_OLLAMA_HOST;
  }
  return configured.replace(/\/v1\/?$/, '').replace(/\/+$/, '');
}

export interface OllamaDetectionResult {
  reachable: boolean;
  models: string[];
}

/**
 * Probes local Ollama (`GET /api/tags`) with a short timeout (~1.5s) and returns
 * installed model names for zero-login `[LOCAL - FREE]` selection.
 */
export async function detectOllamaModels(
  baseHost?: string,
  timeoutMs: number = OLLAMA_DETECT_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<OllamaDetectionResult> {
  const host = (baseHost ?? resolveOllamaRootUrl()).replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(`${host}/api/tags`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      return { reachable: false, models: [] };
    }

    const data: unknown = await response.json();
    const rawModels =
      typeof data === 'object' &&
      data !== null &&
      Array.isArray((data as { models?: unknown }).models)
        ? (data as { models: unknown[] }).models
        : [];

    const models: string[] = [];
    for (const item of rawModels) {
      if (
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { name?: unknown }).name === 'string'
      ) {
        const name = (item as { name: string }).name.trim();
        if (name && !models.includes(name)) {
          models.push(name);
        }
      }
    }

    return { reachable: true, models };
  } catch {
    return { reachable: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}
