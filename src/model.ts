import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';

export const SUPPORTED_MODELS = [
  'gemini',
  'claude',
  'gpt',
  'openrouter',
  'groq',
  'ollama',
] as const;

export type ModelChoice = (typeof SUPPORTED_MODELS)[number];

export interface ModelInfo {
  provider: ModelChoice;
  modelId: string;
}

const DEFAULT_MODEL_IDS: Record<ModelChoice, string> = {
  gemini: 'gemini-2.5-flash',
  claude: 'claude-sonnet-4-20250514',
  gpt: 'gpt-4o-mini',
  openrouter: 'meta-llama/llama-3.3-70b-instruct:free',
  groq: 'llama-3.3-70b-versatile',
  ollama: 'qwen2.5-coder:7b',
};

const DEFAULT_BASE_URLS = {
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
  ollama: 'http://localhost:11434/v1',
} as const;

export function isModelChoice(value: string): value is ModelChoice {
  return (SUPPORTED_MODELS as readonly string[]).includes(value);
}

function normalizeChoice(choice: string): ModelChoice {
  const normalized = choice.trim().toLowerCase();
  if (!isModelChoice(normalized)) {
    throw new Error(
      `Unsupported model "${choice}". Valid choices: ${SUPPORTED_MODELS.join(', ')}.`,
    );
  }
  return normalized;
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. Add it to your .env file (see .env.example).`,
    );
  }
  return value;
}

export function resolveModelInfo(
  choice: string = process.env.WOOPLA_MODEL ?? 'gemini',
): ModelInfo {
  const provider = normalizeChoice(choice);
  const envModelVar = `${provider.toUpperCase()}_MODEL`;
  const modelId = process.env[envModelVar]?.trim() || DEFAULT_MODEL_IDS[provider];
  return { provider, modelId };
}

/**
 * Returns a Vercel AI SDK LanguageModel for the requested provider choice.
 * Uses `.chat(...)` for OpenAI-compatible endpoints (OpenRouter, Groq, Ollama)
 * because most non-OpenAI hosts implement Chat Completions rather than Responses.
 */
export function getModel(
  choice: string = process.env.WOOPLA_MODEL ?? 'gemini',
): LanguageModel {
  const { provider, modelId } = resolveModelInfo(choice);

  switch (provider) {
    case 'gemini': {
      const google = createGoogleGenerativeAI({
        apiKey: requireEnv('GEMINI_API_KEY'),
      });
      return google(modelId);
    }

    case 'claude': {
      const anthropic = createAnthropic({
        apiKey: requireEnv('ANTHROPIC_API_KEY'),
      });
      return anthropic(modelId);
    }

    case 'gpt': {
      const openai = createOpenAI({
        apiKey: requireEnv('OPENAI_API_KEY'),
      });
      return openai(modelId);
    }

    case 'openrouter': {
      const openrouter = createOpenAI({
        name: 'openrouter',
        baseURL:
          process.env.OPENROUTER_BASE_URL?.trim() ||
          DEFAULT_BASE_URLS.openrouter,
        apiKey: requireEnv('OPENROUTER_API_KEY'),
      });
      return openrouter.chat(modelId);
    }

    case 'groq': {
      const groq = createOpenAI({
        name: 'groq',
        baseURL: process.env.GROQ_BASE_URL?.trim() || DEFAULT_BASE_URLS.groq,
        apiKey: requireEnv('GROQ_API_KEY'),
      });
      return groq.chat(modelId);
    }

    case 'ollama': {
      const ollama = createOpenAI({
        name: 'ollama',
        baseURL:
          process.env.OLLAMA_BASE_URL?.trim() || DEFAULT_BASE_URLS.ollama,
        apiKey: process.env.OLLAMA_API_KEY?.trim() || 'ollama',
      });
      return ollama.chat(modelId);
    }
  }
}
