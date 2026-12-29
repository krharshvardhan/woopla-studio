import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Interface as ReadlineInterface } from 'node:readline/promises';
import { z } from 'zod';
import { isModelChoice, SUPPORTED_MODELS, type ModelChoice } from './model.js';
import {
  detectOllamaModels,
  signInWithOpenRouter,
  type OpenRouterOAuthOptions,
} from './onboarding.js';
import { DEFAULT_FALLBACK_CHAIN, MODEL_ROLES, type ModelRole } from './router.js';
import {
  EXECUTION_MODES,
  isExecutionMode,
  type ExecutionMode,
} from './safety.js';

export const CONFIG_DIR_NAME = '.woopla';
export const CONFIG_FILE_NAME = 'config.json';

const modelChoiceSchema = z.enum(SUPPORTED_MODELS);
const executionModeSchema = z.enum(EXECUTION_MODES);
const rolesSchema = z
  .object({
    planner: modelChoiceSchema.optional(),
    explorer: modelChoiceSchema.optional(),
    coder: modelChoiceSchema.optional(),
    summarizer: modelChoiceSchema.optional(),
  })
  .partial();

export const wooplaConfigSchema = z.object({
  version: z.literal(1).default(1),
  defaultProvider: modelChoiceSchema.default('openrouter'),
  defaultMode: executionModeSchema.default('ask'),
  openrouterApiKey: z.string().min(1).optional(),
  ollamaModel: z.string().min(1).optional(),
  roles: rolesSchema.optional(),
  fallbackChain: z
    .array(modelChoiceSchema)
    .min(1)
    .default([...DEFAULT_FALLBACK_CHAIN]),
});

export type WooplaConfig = z.infer<typeof wooplaConfigSchema>;

export function getConfigPath(homeDir: string = homedir()): string {
  return path.join(homeDir, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
}

export function getDefaultConfig(): WooplaConfig {
  return {
    version: 1,
    defaultProvider: 'openrouter',
    defaultMode: 'ask',
    fallbackChain: ['openrouter', 'ollama', 'gemini', 'groq'],
  };
}

export async function configExists(homeDir?: string): Promise<boolean> {
  try {
    await readFile(getConfigPath(homeDir), 'utf8');
    return true;
  } catch {
    return false;
  }
}

export async function loadConfig(homeDir?: string): Promise<WooplaConfig | null> {
  try {
    const raw = await readFile(getConfigPath(homeDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const result = wooplaConfigSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export async function saveConfig(
  config: WooplaConfig,
  homeDir?: string,
): Promise<string> {
  const validated = wooplaConfigSchema.parse(config);
  const configPath = getConfigPath(homeDir);
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(
    configPath,
    `${JSON.stringify(validated, null, 2)}\n`,
    'utf8',
  );
  return configPath;
}

/**
 * Hydrates runtime env vars from `~/.woopla/config.json` without overriding
 * values explicitly set in `.env` or the shell environment.
 */
export function applyConfigToEnv(config: WooplaConfig | null): void {
  if (!config) {
    return;
  }
  if (config.openrouterApiKey && !process.env.OPENROUTER_API_KEY?.trim()) {
    process.env.OPENROUTER_API_KEY = config.openrouterApiKey;
  }
  if (config.ollamaModel && !process.env.OLLAMA_MODEL?.trim()) {
    process.env.OLLAMA_MODEL = config.ollamaModel;
  }
}

function buildFallbackChain(defaultProvider: ModelChoice): ModelChoice[] {
  const ordered: ModelChoice[] = [defaultProvider];
  for (const candidate of ['openrouter', 'ollama', 'gemini', 'groq'] as const) {
    if (!ordered.includes(candidate)) {
      ordered.push(candidate);
    }
  }
  return ordered;
}

export interface SetupWizardOptions {
  rl: ReadlineInterface;
  defaults?: Partial<WooplaConfig>;
  homeDir?: string;
  oauthSignIn?: (options?: OpenRouterOAuthOptions) => Promise<string>;
  detectOllama?: typeof detectOllamaModels;
}

/**
 * Interactive first-run / `/setup` wizard offering:
 *   1. Sign in with OpenRouter (OAuth PKCE — zero copy-paste, `:free` models)
 *   2. Auto-detected local Ollama `[LOCAL - FREE]` models
 *   3. Optional manual BYOK providers (gemini, groq, claude, gpt)
 */
export async function runSetupWizard(
  options: SetupWizardOptions,
): Promise<WooplaConfig> {
  const { rl, defaults, homeDir } = options;
  const detectFn = options.detectOllama ?? detectOllamaModels;
  const oauthFn = options.oauthSignIn ?? signInWithOpenRouter;
  const fallbackMode: ExecutionMode = defaults?.defaultMode ?? 'ask';

  console.log('\nWelcome to Woopla Studio — Zero-Friction Setup');
  console.log(`Preferences will be saved locally to ${getConfigPath(homeDir)}\n`);

  const ollama = await detectFn();
  if (ollama.reachable && ollama.models.length > 0) {
    console.log(
      `Detected local Ollama with ${ollama.models.length} installed model(s) [LOCAL - FREE]:`,
    );
    for (const name of ollama.models) {
      console.log(`  - ${name} [LOCAL - FREE]`);
    }
    console.log('');
  } else if (ollama.reachable) {
    console.log(
      'Detected local Ollama running, but no models are installed yet (e.g. `ollama pull qwen2.5-coder:7b`).\n',
    );
  }

  console.log('Choose your default setup:');
  console.log(
    '  1. Sign in with OpenRouter  (OAuth PKCE — unlocks openrouter/free, no copy-paste)',
  );
  console.log(
    ollama.models.length > 0
      ? `  2. Use local Ollama         [LOCAL - FREE] (${ollama.models.length} installed)`
      : '  2. Use local Ollama         [LOCAL - FREE] (requires Ollama running locally)',
  );
  console.log(
    '  3. Manual BYOK provider     (optional: gemini | groq | claude | gpt)\n',
  );

  const choiceRaw = (await rl.question('Select option [1]: ')).trim().toLowerCase();
  const choice = choiceRaw || '1';

  let defaultProvider: ModelChoice = defaults?.defaultProvider ?? 'openrouter';
  let openrouterApiKey = defaults?.openrouterApiKey;
  let ollamaModel = defaults?.ollamaModel;

  if (choice === '1' || choice === 'openrouter') {
    defaultProvider = 'openrouter';
    console.log('\nStarting OpenRouter OAuth PKCE sign-in...');
    try {
      const apiKey = await oauthFn({
        onAuthUrl: (url, opened) => {
          if (opened) {
            console.log('Opened OpenRouter sign-in in your browser.');
          }
          console.log(`If the browser did not open, visit:\n  ${url}\n`);
          console.log('Waiting for authorization callback...');
        },
      });
      openrouterApiKey = apiKey;
      process.env.OPENROUTER_API_KEY = apiKey;
      console.log('OpenRouter connected! Key saved locally to ~/.woopla/config.json.');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`\nOpenRouter sign-in failed: ${message}`);
      console.warn('You can retry anytime with `/setup` or switch to Ollama/BYOK.\n');
      if (ollama.models.length > 0) {
        defaultProvider = 'ollama';
        ollamaModel = ollama.models[0];
        console.log(`Falling back to local Ollama model: ${ollamaModel} [LOCAL - FREE]`);
      }
    }
  } else if (choice === '2' || choice === 'ollama') {
    defaultProvider = 'ollama';
    if (ollama.models.length === 1 && ollama.models[0]) {
      ollamaModel = ollama.models[0];
      console.log(`Selected ${ollamaModel} [LOCAL - FREE].`);
    } else if (ollama.models.length > 1) {
      console.log('\nInstalled local Ollama models:');
      ollama.models.forEach((name, idx) => {
        console.log(`  ${idx + 1}. ${name} [LOCAL - FREE]`);
      });
      const pick = (await rl.question('Choose model number [1]: ')).trim();
      const idx = pick ? Number.parseInt(pick, 10) - 1 : 0;
      const chosen =
        Number.isFinite(idx) && idx >= 0 && idx < ollama.models.length
          ? ollama.models[idx]
          : ollama.models[0];
      if (chosen) {
        ollamaModel = chosen;
        console.log(`Selected ${ollamaModel} [LOCAL - FREE].`);
      }
    } else {
      const manual = (
        await rl.question('Ollama model name [qwen2.5-coder:7b]: ')
      ).trim();
      ollamaModel = manual || 'qwen2.5-coder:7b';
    }
    if (ollamaModel) {
      process.env.OLLAMA_MODEL = ollamaModel;
    }
  } else if (choice === '3' || isModelChoice(choice)) {
    const manualChoice = isModelChoice(choice)
      ? choice
      : (
          await rl.question(
            'Optional BYOK provider (gemini | groq | claude | gpt) [gemini]: ',
          )
        )
          .trim()
          .toLowerCase() || 'gemini';

    if (isModelChoice(manualChoice)) {
      defaultProvider = manualChoice;
      console.log(
        `Selected "${defaultProvider}". Make sure its API key is set in your .env file.`,
      );
    } else {
      console.log(
        `Unrecognized provider "${manualChoice}", defaulting to "openrouter".`,
      );
      defaultProvider = 'openrouter';
    }
  } else {
    console.log(
      `Unrecognized option "${choice}", defaulting to "${defaultProvider}".`,
    );
  }

  const modeAnswer = (
    await rl.question(
      `Default execution mode (${EXECUTION_MODES.join(' | ')}) [${fallbackMode}]: `,
    )
  )
    .trim()
    .toLowerCase();

  let defaultMode: ExecutionMode = fallbackMode;
  if (modeAnswer && isExecutionMode(modeAnswer)) {
    defaultMode = modeAnswer;
  } else if (modeAnswer) {
    console.log(
      `  Unrecognized mode "${modeAnswer}", keeping "${fallbackMode}".`,
    );
  }

  const roles: Partial<Record<ModelRole, ModelChoice>> = {};
  for (const role of MODEL_ROLES) {
    roles[role] = defaultProvider;
  }

  const config: WooplaConfig = {
    version: 1,
    defaultProvider,
    defaultMode,
    ...(openrouterApiKey ? { openrouterApiKey } : {}),
    ...(ollamaModel ? { ollamaModel } : {}),
    roles,
    fallbackChain: buildFallbackChain(defaultProvider),
  };

  const savedPath = await saveConfig(config, homeDir);
  console.log(
    `\nSaved config to ${savedPath} (provider: ${defaultProvider}, mode: ${defaultMode}).\n`,
  );
  return config;
}
