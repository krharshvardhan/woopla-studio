import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Interface as ReadlineInterface } from 'node:readline/promises';
import { z } from 'zod';
import { isModelChoice, SUPPORTED_MODELS, type ModelChoice } from './model.js';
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
  defaultProvider: modelChoiceSchema.default('gemini'),
  defaultMode: executionModeSchema.default('ask'),
  roles: rolesSchema.optional(),
  fallbackChain: z.array(modelChoiceSchema).min(1).default([...DEFAULT_FALLBACK_CHAIN]),
});

export type WooplaConfig = z.infer<typeof wooplaConfigSchema>;

export function getConfigPath(homeDir: string = homedir()): string {
  return path.join(homeDir, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
}

export function getDefaultConfig(): WooplaConfig {
  return {
    version: 1,
    defaultProvider: 'gemini',
    defaultMode: 'ask',
    fallbackChain: [...DEFAULT_FALLBACK_CHAIN],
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

function buildFallbackChain(defaultProvider: ModelChoice): ModelChoice[] {
  const ordered: ModelChoice[] = [defaultProvider];
  for (const candidate of DEFAULT_FALLBACK_CHAIN) {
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
}

/**
 * Short interactive first-run / `/setup` wizard saving user preferences
 * locally to `~/.woopla/config.json`.
 */
export async function runSetupWizard(
  options: SetupWizardOptions,
): Promise<WooplaConfig> {
  const { rl, defaults, homeDir } = options;
  const fallbackProvider: ModelChoice = defaults?.defaultProvider ?? 'gemini';
  const fallbackMode: ExecutionMode = defaults?.defaultMode ?? 'ask';

  console.log('\nWelcome to Woopla Studio — Quick Setup');
  console.log(`Preferences will be saved locally to ${getConfigPath(homeDir)}\n`);
  console.log('Available providers:');
  console.log('  1. gemini      (Google AI Studio free tier)');
  console.log('  2. groq        (Fast free tier)');
  console.log('  3. openrouter  (:free models available)');
  console.log('  4. ollama      (Local, no API key required)');
  console.log('  5. claude      (Anthropic commercial)');
  console.log('  6. gpt         (OpenAI commercial)\n');

  const providerAnswer = (
    await rl.question(`Default provider [${fallbackProvider}]: `)
  )
    .trim()
    .toLowerCase();

  let defaultProvider: ModelChoice = fallbackProvider;
  const indexMap: Record<string, ModelChoice> = {
    '1': 'gemini',
    '2': 'groq',
    '3': 'openrouter',
    '4': 'ollama',
    '5': 'claude',
    '6': 'gpt',
  };
  if (providerAnswer && indexMap[providerAnswer]) {
    defaultProvider = indexMap[providerAnswer];
  } else if (providerAnswer && isModelChoice(providerAnswer)) {
    defaultProvider = providerAnswer;
  } else if (providerAnswer) {
    console.log(
      `  Unrecognized provider "${providerAnswer}", keeping "${fallbackProvider}".`,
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
    roles[role] = defaults?.roles?.[role] ?? defaultProvider;
  }

  const config: WooplaConfig = {
    version: 1,
    defaultProvider,
    defaultMode,
    roles,
    fallbackChain: defaults?.fallbackChain ?? buildFallbackChain(defaultProvider),
  };

  const savedPath = await saveConfig(config, homeDir);
  console.log(
    `\nSaved config to ${savedPath} (provider: ${defaultProvider}, mode: ${defaultMode}).\n`,
  );
  return config;
}
