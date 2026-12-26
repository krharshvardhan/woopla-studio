#!/usr/bin/env node
import 'dotenv/config';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { generateText, stepCountIs, type ModelMessage } from 'ai';
import { getModel, resolveModelInfo, SUPPORTED_MODELS } from './model.js';
import { createAgentTools } from './tools.js';

const MAX_STEPS = 15;
const VERSION = '0.1.0';

const SYSTEM_PROMPT = [
  'You are Woopla Studio, a local-first AI coding agent running inside the user workspace.',
  'Use the provided tools (list_files, read_file, edit_file, run_command) to inspect files, make minimal targeted edits, and verify your changes.',
  'Always read a file before editing it. After making edits, run relevant tests or checks when appropriate and summarize what changed.',
].join('\n');

interface CliOptions {
  modelChoice: string;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  let modelChoice = process.env.WOOPLA_MODEL ?? 'gemini';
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
        throw new Error(`Flag ${arg} requires a model choice (${SUPPORTED_MODELS.join(', ')}).`);
      }
      modelChoice = next;
      i += 1;
    } else if (arg?.startsWith('--model=')) {
      modelChoice = arg.slice('--model='.length);
    } else if (arg) {
      throw new Error(`Unknown argument "${arg}". Run "woopla --help" for usage.`);
    }
  }

  return { modelChoice, help, version };
}

function printHelp(): void {
  console.log(`Woopla Studio v${VERSION} — Local-first, model-agnostic AI coding agent CLI

Usage:
  woopla [options]

Options:
  -m, --model <provider>  Model provider (${SUPPORTED_MODELS.join(' | ')})
  -v, --version           Print version and exit
  -h, --help              Show this help message

In-session commands:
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

function formatToolResultSummary(output: unknown): string {
  if (typeof output !== 'object' || output === null) {
    return formatCompactJson(output);
  }

  const record = output as Record<string, unknown>;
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

  if (typeof record.count === 'number') {
    return `${record.count} entries`;
  }

  if (typeof record.totalChars === 'number') {
    return `${record.totalChars} chars${record.truncated ? ' (truncated)' : ''}`;
  }

  if (typeof record.exitCode === 'number') {
    return `exit ${record.exitCode}`;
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
  const model = getModel(options.modelChoice);
  const cwd = process.cwd();
  const tools = createAgentTools(cwd);
  const messages: ModelMessage[] = [];

  console.log(
    `Woopla Studio v${VERSION} | model: ${modelInfo.provider} (${modelInfo.modelId}) | cwd: ${cwd}`,
  );
  console.log('Type your task, "/clear" to reset context, or "exit" to quit.\n');

  const rl = createInterface({ input: stdin, output: stdout });
  const closeHandler = () => {
    rl.close();
  };
  process.once('SIGINT', closeHandler);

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
        console.log('Conversation cleared.\n');
        continue;
      }

      messages.push({ role: 'user', content: input });

      try {
        const result = await generateText({
          model,
          system: SYSTEM_PROMPT,
          messages,
          tools,
          stopWhen: stepCountIs(MAX_STEPS),
          onStepFinish: (step) => {
            for (const call of step.toolCalls) {
              console.log(
                `  [tool] ${call.toolName}(${formatCompactJson(call.input)})`,
              );
            }
            for (const res of step.toolResults) {
              console.log(
                `  [result] ${res.toolName} -> ${formatToolResultSummary(res.output)}`,
              );
            }
          },
        });

        messages.push(...result.response.messages);

        if (result.text.trim()) {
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
