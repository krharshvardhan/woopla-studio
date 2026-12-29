import { readFile } from 'node:fs/promises';
import type { ModelMessage } from 'ai';
import { checkSensitivePath, resolveSafePath } from './safety.js';

export const MAX_AGENTS_MD_CHARS = 15_000;
export const COMPACTION_THRESHOLD = 0.75;
export const DEFAULT_KEEP_RECENT_MESSAGES = 6;
const CHARS_PER_TOKEN = 4;

export interface RepoAgentsMdResult {
  found: boolean;
  path: string;
  content: string;
  truncated: boolean;
}

/**
 * Safely loads `AGENTS.md` from the target repository root if it exists
 * and passes workspace safety checks.
 */
export async function loadRepoAgentsMd(
  cwd: string,
): Promise<RepoAgentsMdResult> {
  const safe = await resolveSafePath(cwd, 'AGENTS.md');
  if (!safe.ok) {
    return { found: false, path: 'AGENTS.md', content: '', truncated: false };
  }

  const sensitive = checkSensitivePath(safe.relativePath);
  if (sensitive.blocked) {
    return { found: false, path: 'AGENTS.md', content: '', truncated: false };
  }

  try {
    const raw = await readFile(safe.resolved, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) {
      return { found: false, path: safe.relativePath, content: '', truncated: false };
    }

    const truncated = trimmed.length > MAX_AGENTS_MD_CHARS;
    const content = truncated
      ? `${trimmed.slice(0, MAX_AGENTS_MD_CHARS)}\n\n[Truncated AGENTS.md at ${MAX_AGENTS_MD_CHARS} chars]`
      : trimmed;

    return {
      found: true,
      path: safe.relativePath,
      content,
      truncated,
    };
  } catch {
    return { found: false, path: safe.relativePath, content: '', truncated: false };
  }
}

const STATIC_CORE_PROMPT = [
  'You are Woopla Studio, a local-first AI coding agent running inside the user workspace.',
  '',
  '## Tool & Editing Rules',
  '- Available tools: list_files, read_file, search_code, edit_file, run_command.',
  '- Always call read_file on a file before calling edit_file on it.',
  '- Make minimal, targeted edits and verify changes with relevant tests or checks.',
  '- Summarize what changed clearly and concisely.',
  '',
  '## Safety Rules',
  '- Sensitive files (.env, .env.* except .env.example, .ssh/, .git/config, *.pem, id_rsa) and paths outside the workspace are strictly blocked.',
  '- Never ask the user to bypass safety checks or hardcode secrets.',
].join('\n');

/**
 * Builds the immutable static system prompt with cache-friendly ordering:
 * core instructions, tool rules, safety rules, and target repo AGENTS.md
 * stay locked at the top and are never mutated mid-session.
 */
export function buildSystemPrompt(repoAgentsMd?: string): string {
  const sections = [STATIC_CORE_PROMPT];

  if (repoAgentsMd && repoAgentsMd.trim().length > 0) {
    sections.push(
      [
        '## Repository Instructions (AGENTS.md)',
        repoAgentsMd.trim(),
      ].join('\n'),
    );
  }

  return sections.join('\n\n');
}

export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function messageContentToText(message: ModelMessage): string {
  const { content } = message;
  if (typeof content === 'string') {
    return content;
  }
  try {
    return JSON.stringify(content) ?? '';
  } catch {
    return String(content);
  }
}

export function estimateMessagesTokens(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const message of messages) {
    // Small per-message framing overhead
    total += 4 + estimateTokens(messageContentToText(message));
  }
  return total;
}

export function estimateContextTokens(
  systemPrompt: string,
  messages: readonly ModelMessage[],
): number {
  return estimateTokens(systemPrompt) + estimateMessagesTokens(messages);
}

export function shouldCompact(
  systemPrompt: string,
  messages: readonly ModelMessage[],
  contextLimit: number,
  threshold: number = COMPACTION_THRESHOLD,
): boolean {
  if (contextLimit <= 0 || messages.length <= DEFAULT_KEEP_RECENT_MESSAGES) {
    return false;
  }
  const used = estimateContextTokens(systemPrompt, messages);
  return used / contextLimit >= threshold;
}

function shorten(text: string, maxLen = 140): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) {
    return single;
  }
  return `${single.slice(0, maxLen)}…`;
}

function extractFilesFromOlderMessages(
  older: readonly ModelMessage[],
  readFiles?: ReadonlySet<string>,
): string[] {
  const files = new Set<string>();
  if (readFiles) {
    for (const filePath of readFiles) {
      files.add(filePath);
    }
  }

  for (const message of older) {
    if (!Array.isArray(message.content)) {
      continue;
    }
    for (const part of message.content) {
      if (typeof part !== 'object' || part === null) {
        continue;
      }
      const record = part as Record<string, unknown>;
      if (record.type === 'tool-call' && typeof record.input === 'object' && record.input !== null) {
        const input = record.input as Record<string, unknown>;
        if (typeof input.path === 'string') {
          files.add(input.path);
        }
      }
    }
  }

  return Array.from(files).slice(0, 20);
}

function buildDeterministicSummary(
  older: readonly ModelMessage[],
  readFiles?: ReadonlySet<string>,
): string {
  const goals: string[] = [];
  const findings: string[] = [];

  for (const message of older) {
    if (message.role === 'user') {
      const text = messageContentToText(message).trim();
      if (text && !text.startsWith('[Session Memory — Compacted Summary]')) {
        goals.push(shorten(text, 160));
      } else if (text.startsWith('[Session Memory — Compacted Summary]')) {
        findings.push(shorten(text.replace('[Session Memory — Compacted Summary]', ''), 240));
      }
    } else if (message.role === 'assistant') {
      const text = messageContentToText(message).trim();
      if (text && !text.startsWith('[')) {
        findings.push(shorten(text, 140));
      }
    }
  }

  const touchedFiles = extractFilesFromOlderMessages(older, readFiles);
  const lines = [
    '[Session Memory — Compacted Summary]',
    `Compacted ${older.length} older message(s) to free context window.`,
  ];

  if (goals.length > 0) {
    lines.push(`Active goal(s): ${goals.slice(-3).join(' | ')}`);
  }

  if (touchedFiles.length > 0) {
    lines.push(`Tracked/touched files: ${touchedFiles.join(', ')}`);
  }

  if (findings.length > 0) {
    lines.push(`Key findings: ${findings.slice(-4).join(' | ')}`);
  }

  return lines.join('\n');
}

export interface CompactOptions {
  keepRecent?: number;
  readFiles?: ReadonlySet<string>;
  summarizer?: (older: readonly ModelMessage[]) => Promise<string>;
}

export interface CompactResult {
  compacted: boolean;
  messages: ModelMessage[];
  removedCount: number;
  beforeTokens: number;
  afterTokens: number;
  summary: string;
}

/**
 * Compacts older conversation turns into a crisp structured memory message
 * while keeping the most recent `keepRecent` messages (default: 6) intact.
 * Dynamic summaries live inside `messages` so the static system prompt
 * stays untouched for prompt caching.
 */
export async function compactMessages(
  messages: readonly ModelMessage[],
  options: CompactOptions = {},
): Promise<CompactResult> {
  const keepRecent = Math.max(4, options.keepRecent ?? DEFAULT_KEEP_RECENT_MESSAGES);
  const beforeTokens = estimateMessagesTokens(messages);

  if (messages.length <= keepRecent) {
    return {
      compacted: false,
      messages: [...messages],
      removedCount: 0,
      beforeTokens,
      afterTokens: beforeTokens,
      summary: '',
    };
  }

  let splitIndex = messages.length - keepRecent;
  // Avoid splitting right before a `tool` role message so message pairing stays valid.
  while (splitIndex < messages.length && messages[splitIndex]?.role === 'tool') {
    splitIndex += 1;
  }

  if (splitIndex <= 0 || splitIndex >= messages.length) {
    return {
      compacted: false,
      messages: [...messages],
      removedCount: 0,
      beforeTokens,
      afterTokens: beforeTokens,
      summary: '',
    };
  }

  const older = messages.slice(0, splitIndex);
  const recent = messages.slice(splitIndex);

  let summary = '';
  if (options.summarizer) {
    try {
      const generated = (await options.summarizer(older)).trim();
      if (generated) {
        summary = generated.startsWith('[Session Memory')
          ? generated
          : `[Session Memory — Compacted Summary]\n${generated}`;
      }
    } catch {
      summary = '';
    }
  }

  if (!summary) {
    summary = buildDeterministicSummary(older, options.readFiles);
  }

  const nextMessages: ModelMessage[] = [
    { role: 'user', content: summary },
    ...recent,
  ];
  const afterTokens = estimateMessagesTokens(nextMessages);

  return {
    compacted: true,
    messages: nextMessages,
    removedCount: older.length,
    beforeTokens,
    afterTokens,
    summary,
  };
}
