#!/usr/bin/env node
import 'dotenv/config';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { generateText, stepCountIs, type ModelMessage } from 'ai';
import {
  buildSystemPrompt,
  compactMessages,
  estimateContextTokens,
  loadRepoAgentsMd,
  shouldCompact,
} from './context.js';
import { CostTracker } from './cost.js';
import { getModel, resolveModelInfo, SUPPORTED_MODELS } from './model.js';
import {
  isProviderConfigured,
  MODEL_ROLES,
  ModelRouter,
  selectRoleForInput,
} from './router.js';
import {
  BackupManager,
  EXECUTION_MODES,
  LOOP_BREAKER_THRESHOLD,
  LoopBreaker,
  normalizeExecutionMode,
  type ExecutionMode,
  type LoopBreakerStatus,
} from './safety.js';
import {
  createAgentTools,
  type ApprovalRequest,
  type FileReadMeta,
} from './tools.js';

const MAX_STEPS = 15;
const VERSION = '0.1.0';

interface CliOptions {
  modelChoice: string;
  mode: ExecutionMode;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  let modelChoice = process.env.WOOPLA_MODEL ?? 'gemini';
  let modeRaw = process.env.WOOPLA_MODE ?? 'ask';
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version' || arg === '-v') {
      version = true;
    } else if (arg === '--model' || arg === '-m') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(
          `Flag ${arg} requires a model choice (${SUPPORTED_MODELS.join(', ')}).`,
        );
      }
      modelChoice = next;
      i += 1;
    } else if (arg?.startsWith('--model=')) {
      modelChoice = arg.slice('--model='.length);
    } else if (arg === '--mode') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(
          `Flag ${arg} requires a mode (${EXECUTION_MODES.join(', ')}).`,
        );
      }
      modeRaw = next;
      i += 1;
    } else if (arg?.startsWith('--mode=')) {
      modeRaw = arg.slice('--mode='.length);
    } else if (arg) {
      throw new Error(
        `Unknown argument "${arg}". Run "woopla --help" for usage.`,
      );
    }
  }

  return {
    modelChoice,
    mode: normalizeExecutionMode(modeRaw),
    help,
    version,
  };
}

function printHelp(): void {
  console.log(`Woopla Studio v${VERSION} — Local-first, model-agnostic AI coding agent CLI

Usage:
  woopla [options]

Options:
  -m, --model <provider>  Model provider (${SUPPORTED_MODELS.join(' | ')})
  --mode <mode>           Execution mode (${EXECUTION_MODES.join(' | ')}, default: ask)
  -v, --version           Print version and exit
  -h, --help              Show this help message

In-session commands:
  /models                 Show role-based model routing & fallback chain
  /model <role> <prov>    Swap a role's provider mid-session (${MODEL_ROLES.join(' | ')})
  /undo                   Restore the last edited file from .agent-backup/
  /cost                   Show session token usage, estimated cost, and tool calls
  /compact                Summarize older turns to free context window
  /clear                  Clear conversation history
  /exit, exit, quit       Exit Woopla Studio`);
}

function formatCompactJson(value: unknown, maxLen = 140): string {
  const serialized = JSON.stringify(value) ?? '';
  if (serialized.length <= maxLen) {
    return serialized;
  }
  return `${serialized.slice(0, maxLen)}…`;
}

function extractToolError(output: unknown): string | null {
  if (typeof output !== 'object' || output === null) {
    return null;
  }
  const record = output as Record<string, unknown>;
  if (record.denied === true) {
    return null;
  }
  if (record.ok === false) {
    if (typeof record.error === 'string') {
      return record.error;
    }
    const stderr = typeof record.stderr === 'string' ? record.stderr.trim() : '';
    const exitLabel = `exitCode=${String(record.exitCode ?? 'unknown')}`;
    return stderr ? `${exitLabel}: ${stderr.slice(0, 200)}` : exitLabel;
  }
  return null;
}

function formatToolResultSummary(output: unknown): string {
  if (typeof output !== 'object' || output === null) {
    return formatCompactJson(output);
  }

  const record = output as Record<string, unknown>;
  if (record.denied === true) {
    return `DENIED: ${formatCompactJson(record.error ?? 'cancelled by user', 120)}`;
  }

  if (record.ok === false) {
    const detail =
      typeof record.error === 'string'
        ? record.error
        : `exitCode=${String(record.exitCode ?? 'unknown')}`;
    return `ERR: ${formatCompactJson(detail, 120)}`;
  }

  if (typeof record.message === 'string') {
    return record.message;
  }

  if (Array.isArray(record.matches)) {
    return `${record.matches.length} match${record.matches.length === 1 ? '' : 'es'}${record.truncated ? ' (capped)' : ''}`;
  }

  if (typeof record.count === 'number') {
    return `${record.count} entries`;
  }

  if (typeof record.totalChars === 'number') {
    return `${record.totalChars} chars${record.truncated ? ' (truncated)' : ''}`;
  }

  if (typeof record.exitCode === 'number') {
    return `exit ${record.exitCode}${record.truncated ? ' (output truncated)' : ''}`;
  }

  return 'ok';
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    printHelp();
    return;
  }

  if (options.version) {
    console.log(VERSION);
    return;
  }

  const modelInfo = resolveModelInfo(options.modelChoice);
  // Fail fast if the initial CLI model is missing its required API key.
  getModel(options.modelChoice);
  const router = new ModelRouter(modelInfo.provider);
  const cwd = process.cwd();
  const repoAgents = await loadRepoAgentsMd(cwd);
  // Locked once at startup so static sections stay cache-friendly across turns.
  const systemPrompt = buildSystemPrompt(
    repoAgents.found ? repoAgents.content : undefined,
  );
  const costTracker = new CostTracker(modelInfo.provider, modelInfo.modelId);
  const backupManager = new BackupManager(cwd);
  const loopBreaker = new LoopBreaker(LOOP_BREAKER_THRESHOLD);
  const readFiles = new Set<string>();
  const readMeta = new Map<string, FileReadMeta>();
  const messages: ModelMessage[] = [];

  const rl = createInterface({ input: stdin, output: stdout });
  const closeHandler = () => {
    rl.close();
  };
  process.once('SIGINT', closeHandler);

  const confirmAction = async (request: ApprovalRequest): Promise<boolean> => {
    console.log(`\n  [approval] ${request.toolName} -> ${request.target}`);
    if (request.toolName === 'edit_file') {
      console.log(`             ${request.preview}`);
    }
    try {
      const answer = await rl.question('  Approve? (y/n): ');
      const normalized = answer.trim().toLowerCase();
      return normalized === 'y' || normalized === 'yes';
    } catch {
      return false;
    }
  };

  const tools = createAgentTools(cwd, {
    mode: options.mode,
    confirm: confirmAction,
    backupManager,
    readFiles,
    readMeta,
  });

  console.log(
    `Woopla Studio v${VERSION} | model: ${modelInfo.provider} (${modelInfo.modelId}) | mode: ${options.mode} | cwd: ${cwd}`,
  );
  if (repoAgents.found) {
    console.log(
      `Loaded ${repoAgents.path} (${repoAgents.content.length} chars${repoAgents.truncated ? ', truncated' : ''}) into static system prompt.`,
    );
  }
  console.log(
    'Commands: "/models", "/model <role> <provider>", "/undo", "/cost", "/compact", "/clear", or "exit".\n',
  );

  try {
    while (true) {
      let rawInput: string;
      try {
        rawInput = await rl.question('woopla> ');
      } catch {
        break;
      }

      const input = rawInput.trim();
      if (!input) {
        continue;
      }

      if (input === 'exit' || input === 'quit' || input === '/exit') {
        break;
      }

      if (input === '/clear') {
        messages.length = 0;
        readFiles.clear();
        readMeta.clear();
        loopBreaker.reset();
        console.log('Conversation cleared.\n');
        continue;
      }

      if (input === '/models') {
        console.log(`${router.formatRoles()}\n`);
        continue;
      }

      if (input.startsWith('/model ')) {
        const parts = input.split(/\s+/);
        if (parts.length !== 3 || !parts[1] || !parts[2]) {
          console.log(
            `Usage: /model <${MODEL_ROLES.join('|')}> <${SUPPORTED_MODELS.join('|')}>\n`,
          );
          continue;
        }
        try {
          const updated = router.setRoleProvider(parts[1], parts[2]);
          const keyNote = isProviderConfigured(updated.provider)
            ? ''
            : ' (warning: API key not set in .env)';
          console.log(
            `Updated role "${parts[1].toLowerCase()}" -> ${updated.provider} (${updated.modelId})${keyNote}\n`,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[error] ${message}\n`);
        }
        continue;
      }

      if (input === '/cost') {
        const ctxTokens = estimateContextTokens(systemPrompt, messages);
        console.log(`${costTracker.formatSummary(ctxTokens)}\n`);
        continue;
      }

      if (input === '/compact') {
        const result = await compactMessages(messages, { readFiles });
        if (result.compacted) {
          messages.splice(0, messages.length, ...result.messages);
          console.log(
            `Compacted ${result.removedCount} older message(s) (~${result.beforeTokens.toLocaleString()} -> ~${result.afterTokens.toLocaleString()} tokens; ${messages.length} messages kept).\n`,
          );
        } else {
          console.log(
            `Nothing to compact yet (${messages.length} message(s) in history).\n`,
          );
        }
        continue;
      }

      if (input === '/undo') {
        const result = await backupManager.undo();
        if (result.ok) {
          console.log(
            `Restored "${result.restoredPath}" from backup (${result.remaining} backup(s) remaining).\n`,
          );
        } else {
          console.log(`${result.error}\n`);
        }
        continue;
      }

      messages.push({ role: 'user', content: input });
      loopBreaker.reset();

      if (
        shouldCompact(systemPrompt, messages, costTracker.getContextLimit())
      ) {
        const compacted = await compactMessages(messages, { readFiles });
        if (compacted.compacted) {
          messages.splice(0, messages.length, ...compacted.messages);
          console.log(
            `[compact] Auto-compacted ${compacted.removedCount} older message(s) (~${compacted.beforeTokens.toLocaleString()} -> ~${compacted.afterTokens.toLocaleString()} tokens).\n`,
          );
        }
      }

      let continueTurn = true;
      while (continueTurn) {
        continueTurn = false;
        let trippedStatus: LoopBreakerStatus | null = null;
        const activeRole = selectRoleForInput(input);

        try {
          const routed = await router.runWithFailover({
            role: activeRole,
            onFailover: (event) => {
              if (event.sameProviderRetry) {
                console.warn(
                  `[Failover] ${event.from} hit 429 rate limit -> retrying ${event.from} (attempt ${event.attempt}/${event.maxAttempts})...`,
                );
              } else {
                console.warn(
                  `[Failover] ${event.from} hit 429 rate limit -> switching to ${event.to}...`,
                );
              }
            },
            task: async (activeModel) => {
              return generateText({
                model: activeModel,
                system: systemPrompt,
                messages,
                tools,
                stopWhen: [stepCountIs(MAX_STEPS), () => trippedStatus !== null],
                onStepFinish: (step) => {
                  costTracker.recordStep(step.usage, step.toolCalls.length);
                  for (const call of step.toolCalls) {
                    console.log(
                      `  [tool] ${call.toolName}(${formatCompactJson(call.input)})`,
                    );
                  }
                  for (const res of step.toolResults) {
                    console.log(
                      `  [result] ${res.toolName} -> ${formatToolResultSummary(res.output)}`,
                    );

                    const record =
                      typeof res.output === 'object' && res.output !== null
                        ? (res.output as Record<string, unknown>)
                        : null;
                    if (record?.denied === true) {
                      continue;
                    }

                    const status = loopBreaker.recordResult(
                      res.toolName,
                      extractToolError(res.output),
                    );
                    if (status.tripped) {
                      trippedStatus = status;
                    }
                  }
                },
              });
            },
          });

          const result = routed.value;
          messages.push(...result.response.messages);

          if (trippedStatus !== null) {
            const tripped = trippedStatus as LoopBreakerStatus;
            console.warn(
              `\n[loop-breaker] Paused after ${tripped.count} identical consecutive errors from "${tripped.toolName}": ${tripped.error}\n`,
            );
            let followUp = '';
            try {
              followUp = (
                await rl.question(
                  'How would you like to proceed? (type guidance to continue, or press Enter to pause): ',
                )
              ).trim();
            } catch {
              followUp = '';
            }

            loopBreaker.reset();
            if (followUp) {
              messages.push({ role: 'user', content: followUp });
              continueTurn = true;
            }
          } else if (result.text.trim()) {
            console.log(`\n${result.text.trim()}\n`);
          } else {
            console.log('\n(No text response returned.)\n');
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`\n[error] ${message}\n`);
          messages.pop();
        }
      }
    }
  } finally {
    process.off('SIGINT', closeHandler);
    rl.close();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[fatal] ${message}`);
  process.exit(1);
});
