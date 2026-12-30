#!/usr/bin/env node
import 'dotenv/config';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { generateText, stepCountIs, type ModelMessage } from 'ai';
import { render } from 'ink';
import React from 'react';
import {
  applyConfigToEnv,
  configExists,
  loadConfig,
  runSetupWizard,
  type WooplaConfig,
} from './config.js';
import {
  detectOllamaModels,
  fetchOpenRouterFreeModels,
} from './onboarding.js';
import {
  buildSystemPrompt,
  compactMessages,
  estimateContextTokens,
  loadRepoAgentsMd,
  shouldCompact,
} from './context.js';
import { CostTracker } from './cost.js';
import {
  getModel,
  isModelChoice,
  resolveModelInfo,
  SUPPORTED_MODELS,
  type ModelChoice,
} from './model.js';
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
  createSessionId,
  formatSessionList,
  listRepoSessions,
  loadSession,
  saveSession,
} from './sessions.js';
import {
  createAgentTools,
  type ApprovalRequest,
  type FileReadMeta,
} from './tools.js';
import { App, type TurnCallbacks, type UiStats } from './ui/App.js';
import type { DiffLine } from './ui/diff.js';

const MAX_STEPS = 15;
const VERSION = '1.1.0';

interface CliOptions {
  modelChoice?: string;
  modeRaw?: string;
  plain: boolean;
  help: boolean;
  version: boolean;
  execTask?: string;
}

function parseArgs(argv: string[]): CliOptions {
  let modelChoice: string | undefined;
  let modeRaw: string | undefined;
  let plain = false;
  let help = false;
  let version = false;
  let execTask: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version' || arg === '-v') {
      version = true;
    } else if (arg === '--plain') {
      plain = true;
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
    } else if (arg === 'exec') {
      // Collect remaining non-flag tokens (or flags before task) as the headless task
      const taskParts: string[] = [];
      for (let j = i + 1; j < argv.length; j += 1) {
        const token = argv[j];
        if (!token) {
          continue;
        }
        if (token === '--model' || token === '-m') {
          const next = argv[j + 1];
          if (!next) {
            throw new Error(`Flag ${token} requires a model choice.`);
          }
          modelChoice = next;
          j += 1;
        } else if (token.startsWith('--model=')) {
          modelChoice = token.slice('--model='.length);
        } else if (token === '--mode') {
          const next = argv[j + 1];
          if (!next) {
            throw new Error(`Flag ${token} requires a mode.`);
          }
          modeRaw = next;
          j += 1;
        } else if (token.startsWith('--mode=')) {
          modeRaw = token.slice('--mode='.length);
        } else if (token === '--help' || token === '-h') {
          help = true;
        } else if (token === '--plain') {
          plain = true;
        } else {
          taskParts.push(token);
        }
      }
      execTask = taskParts.join(' ').trim();
      if (!help && !execTask) {
        throw new Error(
          'Usage: woopla exec [--model <provider>] [--mode <mode>] "<task>"',
        );
      }
      break;
    } else if (arg && !arg.startsWith('-') && isModelChoice(arg.toLowerCase())) {
      // Allow shorthand such as `woopla --plain gemini`
      modelChoice = arg.toLowerCase();
    } else if (arg) {
      throw new Error(
        `Unknown argument "${arg}". Run "woopla --help" for usage.`,
      );
    }
  }

  return { modelChoice, modeRaw, plain, help, version, execTask };
}

function printHelp(): void {
  console.log(`Woopla Studio v${VERSION} — Local-first, model-agnostic AI coding agent CLI

Usage:
  woopla [options] [provider]
  woopla exec [options] "<task>"

Options:
  -m, --model <provider>  Model provider (${SUPPORTED_MODELS.join(' | ')})
  --mode <mode>           Execution mode (${EXECUTION_MODES.join(' | ')}, default: ask)
  --plain                 Use plain readline loop instead of the Ink TUI
  -v, --version           Print version and exit
  -h, --help              Show this help message

Headless / CI mode:
  woopla exec "Explain package.json"
  woopla exec --mode auto "Fix test.js"

In-session commands:
  /models                 Show role-based model routing & fallback chain
  /model <role> <prov>    Swap a role's provider mid-session (${MODEL_ROLES.join(' | ')})
  /resume                 List and restore a previous session for this repo
  /undo                   Restore the last edited file from .agent-backup/
  /cost                   Show session token usage, estimated cost, and tool calls
  /compact                Summarize older turns to free context window
  /setup                  Re-run setup wizard (~/.woopla/config.json)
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

function formatToolCallLabel(toolName: string, input: unknown): string {
  if (typeof input === 'object' && input !== null) {
    const rec = input as Record<string, unknown>;
    if (typeof rec.path === 'string') {
      return `${toolName}(${rec.path})`;
    }
    if (typeof rec.command === 'string') {
      return `${toolName}(${formatCompactJson(rec.command, 60)})`;
    }
    if (typeof rec.query === 'string') {
      return `${toolName}(${formatCompactJson(rec.query, 40)})`;
    }
    if (typeof rec.dir === 'string') {
      return `${toolName}(${rec.dir})`;
    }
  }
  return `${toolName}(${formatCompactJson(input, 50)})`;
}

function buildStats(
  router: ModelRouter,
  costTracker: CostTracker,
  mode: ExecutionMode,
): UiStats {
  const coder = router.getAllRoles().coder;
  const snap = costTracker.getSnapshot();
  return {
    modelLabel: `${coder.provider} (${coder.modelId})`,
    mode,
    totalTokens: snap.totalTokens,
    estimatedCostUsd: snap.estimatedCostUsd,
    freeTier: snap.freeTier,
  };
}

interface SessionContext {
  cwd: string;
  mode: ExecutionMode;
  systemPrompt: string;
  agentsMdNote?: string;
  router: ModelRouter;
  costTracker: CostTracker;
  backupManager: BackupManager;
  loopBreaker: LoopBreaker;
  readFiles: Set<string>;
  readMeta: Map<string, FileReadMeta>;
  messages: ModelMessage[];
  savedConfig: WooplaConfig | null;
  sessionId: string;
  sessionCreatedAt: string;
}

async function persistSession(ctx: SessionContext): Promise<void> {
  if (ctx.messages.length === 0) {
    return;
  }
  const coder = ctx.router.getAllRoles().coder;
  try {
    await saveSession(ctx.cwd, {
      id: ctx.sessionId,
      model: `${coder.provider}:${coder.modelId}`,
      createdAt: ctx.sessionCreatedAt,
      messages: ctx.messages,
      readFiles: ctx.readFiles,
    });
  } catch {
    // Session persistence should never crash an active agent turn
  }
}

async function restoreSessionByIndex(
  ctx: SessionContext,
  indexOneBased: number,
): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  const summaries = await listRepoSessions(ctx.cwd);
  const chosen = summaries[indexOneBased - 1];
  if (!chosen) {
    return {
      ok: false,
      message: `Invalid session number "${indexOneBased}". Use /resume to list valid sessions.`,
    };
  }

  const loaded = await loadSession(ctx.cwd, chosen.id);
  if (!loaded) {
    return {
      ok: false,
      message: `Failed to load session "${chosen.id}".`,
    };
  }

  ctx.sessionId = loaded.id;
  ctx.sessionCreatedAt = loaded.createdAt;
  ctx.messages.splice(0, ctx.messages.length, ...loaded.messages);
  ctx.readFiles.clear();
  for (const filePath of loaded.readFiles) {
    ctx.readFiles.add(filePath);
  }
  ctx.readMeta.clear();
  ctx.loopBreaker.reset();

  return {
    ok: true,
    message: `Resumed session "${loaded.title}" (${loaded.messages.length} msg(s), ${loaded.readFiles.length} read file(s)).`,
  };
}

async function runExecSession(
  ctx: SessionContext,
  task: string,
): Promise<number> {
  const tools = createAgentTools(ctx.cwd, {
    mode: ctx.mode,
    backupManager: ctx.backupManager,
    readFiles: ctx.readFiles,
    readMeta: ctx.readMeta,
  });

  ctx.messages.push({ role: 'user', content: task });
  ctx.loopBreaker.reset();
  let trippedStatus: LoopBreakerStatus | null = null;
  const activeRole = selectRoleForInput(task);

  try {
    const routed = await ctx.router.runWithFailover({
      role: activeRole,
      onFailover: (event) => {
        console.error(
          event.sameProviderRetry
            ? `[Failover] ${event.from} hit 429 rate limit -> retrying (attempt ${event.attempt}/${event.maxAttempts})...`
            : `[Failover] ${event.from} hit 429 rate limit -> switching to ${event.to}...`,
        );
      },
      task: async (activeModel) => {
        return generateText({
          model: activeModel,
          system: ctx.systemPrompt,
          messages: ctx.messages,
          tools,
          stopWhen: [stepCountIs(MAX_STEPS), () => trippedStatus !== null],
          onStepFinish: (step) => {
            ctx.costTracker.recordStep(step.usage, step.toolCalls.length);
            for (const call of step.toolCalls) {
              console.error(
                `[tool] ${call.toolName}(${formatCompactJson(call.input)})`,
              );
            }
            for (const res of step.toolResults) {
              console.error(
                `[result] ${res.toolName} -> ${formatToolResultSummary(res.output)}`,
              );
              const record =
                typeof res.output === 'object' && res.output !== null
                  ? (res.output as Record<string, unknown>)
                  : null;
              if (record?.denied === true) {
                continue;
              }
              const status = ctx.loopBreaker.recordResult(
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
    ctx.messages.push(...result.response.messages);
    await persistSession(ctx);

    if (trippedStatus !== null) {
      const tripped = trippedStatus as LoopBreakerStatus;
      console.error(
        `[loop-breaker] Stopped after ${tripped.count} identical consecutive errors from "${tripped.toolName}": ${tripped.error}`,
      );
      return 1;
    }

    if (result.text.trim()) {
      console.log(result.text.trim());
    }
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[error] ${message}`);
    return 1;
  }
}

async function runPlainSession(ctx: SessionContext): Promise<void> {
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

  const tools = createAgentTools(ctx.cwd, {
    mode: ctx.mode,
    confirm: confirmAction,
    backupManager: ctx.backupManager,
    readFiles: ctx.readFiles,
    readMeta: ctx.readMeta,
  });

  const coderInfo = ctx.router.getAllRoles().coder;
  console.log(
    `Woopla Studio v${VERSION} | model: ${coderInfo.provider} (${coderInfo.modelId}) | mode: ${ctx.mode} | cwd: ${ctx.cwd}`,
  );
  if (ctx.agentsMdNote) {
    console.log(ctx.agentsMdNote);
  }
  console.log(
    'Commands: "/models", "/model", "/resume", "/undo", "/cost", "/compact", "/setup", "/clear", or "exit".\n',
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
        ctx.messages.length = 0;
        ctx.readFiles.clear();
        ctx.readMeta.clear();
        ctx.loopBreaker.reset();
        ctx.sessionId = createSessionId();
        ctx.sessionCreatedAt = new Date().toISOString();
        console.log('Conversation cleared.\n');
        continue;
      }

      if (input === '/resume' || input.startsWith('/resume ')) {
        const arg = input.slice('/resume'.length).trim();
        if (arg) {
          const parsedIndex = Number.parseInt(arg, 10);
          if (!Number.isFinite(parsedIndex) || parsedIndex < 1) {
            console.log('Usage: /resume [session-number]\n');
          } else {
            const restored = await restoreSessionByIndex(ctx, parsedIndex);
            console.log(`${restored.message}\n`);
          }
          continue;
        }

        const summaries = await listRepoSessions(ctx.cwd);
        console.log(formatSessionList(summaries));
        if (summaries.length === 0) {
          console.log('');
          continue;
        }
        let pick = '';
        try {
          pick = (
            await rl.question(
              'Choose session number to resume (or Enter to cancel): ',
            )
          ).trim();
        } catch {
          pick = '';
        }
        if (!pick) {
          console.log('');
          continue;
        }
        const parsedIndex = Number.parseInt(pick, 10);
        if (!Number.isFinite(parsedIndex) || parsedIndex < 1) {
          console.log('Invalid selection.\n');
          continue;
        }
        const restored = await restoreSessionByIndex(ctx, parsedIndex);
        console.log(`${restored.message}\n`);
        continue;
      }

      if (input === '/setup') {
        const updated = await runSetupWizard({
          rl,
          defaults: ctx.savedConfig ?? {
            defaultProvider: ctx.router.getRoleProvider('coder'),
            defaultMode: ctx.mode,
          },
        });
        ctx.savedConfig = updated;
        ctx.router.setRoleProvider('planner', updated.roles?.planner ?? updated.defaultProvider);
        ctx.router.setRoleProvider('explorer', updated.roles?.explorer ?? updated.defaultProvider);
        ctx.router.setRoleProvider('coder', updated.roles?.coder ?? updated.defaultProvider);
        ctx.router.setRoleProvider('summarizer', updated.roles?.summarizer ?? updated.defaultProvider);
        continue;
      }

      if (input === '/models') {
        const [ollama, openrouterFree] = await Promise.all([
          detectOllamaModels(),
          fetchOpenRouterFreeModels(),
        ]);
        console.log(
          `${ctx.router.formatRoles(ollama.models, openrouterFree.models)}\n`,
        );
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
          const updated = ctx.router.setRoleProvider(parts[1], parts[2]);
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
        const ctxTokens = estimateContextTokens(ctx.systemPrompt, ctx.messages);
        console.log(`${ctx.costTracker.formatSummary(ctxTokens)}\n`);
        continue;
      }

      if (input === '/compact') {
        const result = await compactMessages(ctx.messages, {
          readFiles: ctx.readFiles,
        });
        if (result.compacted) {
          ctx.messages.splice(0, ctx.messages.length, ...result.messages);
          console.log(
            `Compacted ${result.removedCount} older message(s) (~${result.beforeTokens.toLocaleString()} -> ~${result.afterTokens.toLocaleString()} tokens; ${ctx.messages.length} messages kept).\n`,
          );
        } else {
          console.log(
            `Nothing to compact yet (${ctx.messages.length} message(s) in history).\n`,
          );
        }
        continue;
      }

      if (input === '/undo') {
        const result = await ctx.backupManager.undo();
        if (result.ok) {
          console.log(
            `Restored "${result.restoredPath}" from backup (${result.remaining} backup(s) remaining).\n`,
          );
        } else {
          console.log(`${result.error}\n`);
        }
        continue;
      }

      ctx.messages.push({ role: 'user', content: input });
      ctx.loopBreaker.reset();

      if (
        shouldCompact(
          ctx.systemPrompt,
          ctx.messages,
          ctx.costTracker.getContextLimit(),
        )
      ) {
        const compacted = await compactMessages(ctx.messages, {
          readFiles: ctx.readFiles,
        });
        if (compacted.compacted) {
          ctx.messages.splice(0, ctx.messages.length, ...compacted.messages);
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
          const routed = await ctx.router.runWithFailover({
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
                system: ctx.systemPrompt,
                messages: ctx.messages,
                tools,
                stopWhen: [stepCountIs(MAX_STEPS), () => trippedStatus !== null],
                onStepFinish: (step) => {
                  ctx.costTracker.recordStep(step.usage, step.toolCalls.length);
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

                    const status = ctx.loopBreaker.recordResult(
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
          ctx.messages.push(...result.response.messages);
          await persistSession(ctx);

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

            ctx.loopBreaker.reset();
            if (followUp) {
              ctx.messages.push({ role: 'user', content: followUp });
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
          ctx.messages.pop();
        }
      }
    }
  } finally {
    process.off('SIGINT', closeHandler);
    rl.close();
  }
}

async function runInkSession(ctx: SessionContext): Promise<void> {
  const handleSubmit = async (
    input: string,
    callbacks: TurnCallbacks,
  ): Promise<void> => {
    if (input === '/clear') {
      ctx.messages.length = 0;
      ctx.readFiles.clear();
      ctx.readMeta.clear();
      ctx.loopBreaker.reset();
      ctx.sessionId = createSessionId();
      ctx.sessionCreatedAt = new Date().toISOString();
      return;
    }

    if (input === '/resume' || input.startsWith('/resume ')) {
      const arg = input.slice('/resume'.length).trim();
      if (!arg) {
        const summaries = await listRepoSessions(ctx.cwd);
        const listing = formatSessionList(summaries);
        callbacks.addEntry({
          kind: 'system',
          text:
            summaries.length > 0
              ? `${listing}\nRun /resume <number> to restore a session.`
              : listing,
        });
        return;
      }

      const parsedIndex = Number.parseInt(arg, 10);
      if (!Number.isFinite(parsedIndex) || parsedIndex < 1) {
        callbacks.addEntry({
          kind: 'system',
          text: 'Usage: /resume [session-number]',
        });
        return;
      }
      const restored = await restoreSessionByIndex(ctx, parsedIndex);
      callbacks.addEntry({ kind: 'system', text: restored.message });
      return;
    }

    if (input === '/setup') {
      callbacks.addEntry({
        kind: 'system',
        text: 'To re-run the interactive setup wizard, restart with: woopla --plain',
      });
      return;
    }

    if (input === '/models') {
      const [ollama, openrouterFree] = await Promise.all([
        detectOllamaModels(),
        fetchOpenRouterFreeModels(),
      ]);
      callbacks.addEntry({
        kind: 'system',
        text: ctx.router.formatRoles(ollama.models, openrouterFree.models),
      });
      return;
    }

    if (input.startsWith('/model ')) {
      const parts = input.split(/\s+/);
      if (parts.length !== 3 || !parts[1] || !parts[2]) {
        callbacks.addEntry({
          kind: 'system',
          text: `Usage: /model <${MODEL_ROLES.join('|')}> <${SUPPORTED_MODELS.join('|')}>`,
        });
        return;
      }
      try {
        const updated = ctx.router.setRoleProvider(parts[1], parts[2]);
        const keyNote = isProviderConfigured(updated.provider)
          ? ''
          : ' (warning: API key not set in .env)';
        callbacks.addEntry({
          kind: 'system',
          text: `Updated role "${parts[1].toLowerCase()}" -> ${updated.provider} (${updated.modelId})${keyNote}`,
        });
        callbacks.updateStats(buildStats(ctx.router, ctx.costTracker, ctx.mode));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        callbacks.addEntry({ kind: 'system', text: `[error] ${message}` });
      }
      return;
    }

    if (input === '/cost') {
      const ctxTokens = estimateContextTokens(ctx.systemPrompt, ctx.messages);
      callbacks.addEntry({
        kind: 'system',
        text: ctx.costTracker.formatSummary(ctxTokens),
      });
      return;
    }

    if (input === '/compact') {
      const result = await compactMessages(ctx.messages, {
        readFiles: ctx.readFiles,
      });
      if (result.compacted) {
        ctx.messages.splice(0, ctx.messages.length, ...result.messages);
        callbacks.addEntry({
          kind: 'system',
          text: `Compacted ${result.removedCount} older message(s) (~${result.beforeTokens.toLocaleString()} -> ~${result.afterTokens.toLocaleString()} tokens).`,
        });
      } else {
        callbacks.addEntry({
          kind: 'system',
          text: `Nothing to compact yet (${ctx.messages.length} message(s) in history).`,
        });
      }
      return;
    }

    if (input === '/undo') {
      const result = await ctx.backupManager.undo();
      callbacks.addEntry({
        kind: 'system',
        text: result.ok
          ? `Restored "${result.restoredPath}" from backup (${result.remaining} backup(s) remaining).`
          : result.error,
      });
      return;
    }

    const tools = createAgentTools(ctx.cwd, {
      mode: ctx.mode,
      confirm: callbacks.requestApproval,
      backupManager: ctx.backupManager,
      readFiles: ctx.readFiles,
      readMeta: ctx.readMeta,
    });

    ctx.messages.push({ role: 'user', content: input });
    ctx.loopBreaker.reset();

    if (
      shouldCompact(
        ctx.systemPrompt,
        ctx.messages,
        ctx.costTracker.getContextLimit(),
      )
    ) {
      const compacted = await compactMessages(ctx.messages, {
        readFiles: ctx.readFiles,
      });
      if (compacted.compacted) {
        ctx.messages.splice(0, ctx.messages.length, ...compacted.messages);
        callbacks.addEntry({
          kind: 'system',
          text: `[compact] Auto-compacted ${compacted.removedCount} older message(s).`,
        });
      }
    }

    let trippedStatus: LoopBreakerStatus | null = null;
    const activeRole = selectRoleForInput(input);

    try {
      const routed = await ctx.router.runWithFailover({
        role: activeRole,
        onFailover: (event) => {
          callbacks.addEntry({
            kind: 'system',
            text: event.sameProviderRetry
              ? `[Failover] ${event.from} hit 429 rate limit -> retrying (attempt ${event.attempt}/${event.maxAttempts})...`
              : `[Failover] ${event.from} hit 429 rate limit -> switching to ${event.to}...`,
          });
        },
        task: async (activeModel) => {
          return generateText({
            model: activeModel,
            system: ctx.systemPrompt,
            messages: ctx.messages,
            tools,
            stopWhen: [stepCountIs(MAX_STEPS), () => trippedStatus !== null],
            onStepFinish: (step) => {
              ctx.costTracker.recordStep(step.usage, step.toolCalls.length);
              callbacks.updateStats(
                buildStats(ctx.router, ctx.costTracker, ctx.mode),
              );

              for (let i = 0; i < step.toolCalls.length; i += 1) {
                const call = step.toolCalls[i];
                const res = step.toolResults[i];
                if (!call) {
                  continue;
                }
                const record =
                  res && typeof res.output === 'object' && res.output !== null
                    ? (res.output as Record<string, unknown>)
                    : null;
                const diff = Array.isArray(record?.diff)
                  ? (record.diff as DiffLine[])
                  : undefined;

                callbacks.addEntry({
                  kind: 'tool',
                  text: formatToolCallLabel(call.toolName, call.input),
                  detail: res ? formatToolResultSummary(res.output) : undefined,
                  ok: record?.ok !== false,
                  denied: record?.denied === true,
                  diff,
                });

                if (res && record?.denied !== true) {
                  const status = ctx.loopBreaker.recordResult(
                    res.toolName,
                    extractToolError(res.output),
                  );
                  if (status.tripped) {
                    trippedStatus = status;
                  }
                }
              }
            },
          });
        },
      });

      const result = routed.value;
      ctx.messages.push(...result.response.messages);
      await persistSession(ctx);

      if (trippedStatus !== null) {
        const tripped = trippedStatus as LoopBreakerStatus;
        callbacks.addEntry({
          kind: 'system',
          text: `[loop-breaker] Paused after ${tripped.count} identical consecutive errors from "${tripped.toolName}": ${tripped.error}. Enter guidance to continue.`,
        });
        ctx.loopBreaker.reset();
      } else if (result.text.trim()) {
        callbacks.addEntry({ kind: 'assistant', text: result.text.trim() });
      } else {
        callbacks.addEntry({
          kind: 'assistant',
          text: '(No text response returned.)',
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      callbacks.addEntry({ kind: 'system', text: `[error] ${message}` });
      ctx.messages.pop();
    }
  };

  const instance = render(
    React.createElement(App, {
      version: VERSION,
      cwd: ctx.cwd,
      initialStats: buildStats(ctx.router, ctx.costTracker, ctx.mode),
      agentsMdNote: ctx.agentsMdNote,
      onSubmit: handleSubmit,
    }),
  );

  await instance.waitUntilExit();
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

  const isInteractiveTty = Boolean(stdin.isTTY && stdout.isTTY);
  const isExecMode = options.execTask !== undefined;
  let savedConfig = await loadConfig();
  applyConfigToEnv(savedConfig);

  // First-run setup wizard when running interactively without ~/.woopla/config.json
  if (
    !isExecMode &&
    isInteractiveTty &&
    !options.plain &&
    !(await configExists())
  ) {
    const wizardRl = createInterface({ input: stdin, output: stdout });
    try {
      savedConfig = await runSetupWizard({ rl: wizardRl });
      applyConfigToEnv(savedConfig);
    } finally {
      wizardRl.close();
    }
  }

  const resolvedModelChoice =
    options.modelChoice ??
    process.env.WOOPLA_MODEL ??
    savedConfig?.defaultProvider ??
    'openrouter';

  const resolvedMode = normalizeExecutionMode(
    options.modeRaw ??
      process.env.WOOPLA_MODE ??
      savedConfig?.defaultMode ??
      'ask',
  );

  const modelInfo = resolveModelInfo(resolvedModelChoice);
  // Fail fast if the initial CLI model is missing its required API key.
  getModel(resolvedModelChoice);

  const roleOverrides: Partial<Record<(typeof MODEL_ROLES)[number], ModelChoice>> =
    options.modelChoice ? {} : (savedConfig?.roles ?? {});
  const router = new ModelRouter(
    modelInfo.provider,
    roleOverrides,
    savedConfig?.fallbackChain,
  );

  const cwd = process.cwd();
  const repoAgents = await loadRepoAgentsMd(cwd);
  // Locked once at startup so static sections stay cache-friendly across turns.
  const systemPrompt = buildSystemPrompt(
    repoAgents.found ? repoAgents.content : undefined,
  );
  const agentsMdNote = repoAgents.found
    ? `Loaded ${repoAgents.path} (${repoAgents.content.length} chars${repoAgents.truncated ? ', truncated' : ''}) into static system prompt.`
    : undefined;

  const ctx: SessionContext = {
    cwd,
    mode: resolvedMode,
    systemPrompt,
    agentsMdNote,
    router,
    costTracker: new CostTracker(modelInfo.provider, modelInfo.modelId),
    backupManager: new BackupManager(cwd),
    loopBreaker: new LoopBreaker(LOOP_BREAKER_THRESHOLD),
    readFiles: new Set<string>(),
    readMeta: new Map<string, FileReadMeta>(),
    messages: [],
    savedConfig,
    sessionId: createSessionId(),
    sessionCreatedAt: new Date().toISOString(),
  };

  if (isExecMode) {
    const exitCode = await runExecSession(ctx, options.execTask ?? '');
    process.exit(exitCode);
  } else if (options.plain || !isInteractiveTty) {
    await runPlainSession(ctx);
  } else {
    await runInkSession(ctx);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[fatal] ${message}`);
  process.exit(1);
});
