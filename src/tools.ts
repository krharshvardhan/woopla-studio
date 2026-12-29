import { exec } from 'node:child_process';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';
import {
  applyFuzzyEdit,
  matchFilePattern,
  truncateShellOutput,
} from './resilience.js';
import {
  BACKUP_DIR_NAME,
  BackupManager,
  checkSensitivePath,
  resolveSafePath,
  type ExecutionMode,
} from './safety.js';
import { buildDiffLines, type DiffLine } from './ui/diff.js';

export const MAX_READ_CHARS = 15_000;
export const COMMAND_TIMEOUT_MS = 60_000;
export const MAX_SEARCH_MATCHES = 50;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const MAX_SNIPPET_CHARS = 200;
const COMMAND_MAX_BUFFER = 5 * 1024 * 1024;
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', BACKUP_DIR_NAME]);

export interface FileReadMeta {
  mtimeMs: number;
  size: number;
  updatedAt: number;
}

export interface ApprovalRequest {
  toolName: 'edit_file' | 'run_command';
  target: string;
  preview: string;
  diff?: DiffLine[];
}

export interface AgentToolOptions {
  mode?: ExecutionMode;
  confirm?: (request: ApprovalRequest) => Promise<boolean>;
  backupManager?: BackupManager;
  readFiles?: Set<string>;
  readMeta?: Map<string, FileReadMeta>;
}

async function collectFiles(
  rootDir: string,
  currentDir: string,
  recursive: boolean,
  results: string[],
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const relativePath = path.relative(rootDir, fullPath).replaceAll('\\', '/');

    if (entry.isDirectory()) {
      if (entry.name === BACKUP_DIR_NAME) {
        continue;
      }
      if (checkSensitivePath(relativePath).blocked) {
        continue;
      }
      results.push(`${relativePath}/`);
      if (recursive && !IGNORED_DIRS.has(entry.name)) {
        await collectFiles(rootDir, fullPath, true, results);
      }
    } else {
      if (checkSensitivePath(relativePath).blocked) {
        continue;
      }
      results.push(relativePath);
    }
  }
}

function isProbablyBinary(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 8_192);
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

function formatSnippet(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length <= MAX_SNIPPET_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_SNIPPET_CHARS)}…`;
}

interface SearchState {
  matches: string[];
  truncated: boolean;
}

async function searchDirectory(
  rootDir: string,
  currentDir: string,
  lowerQuery: string,
  filePattern: string | undefined,
  state: SearchState,
): Promise<void> {
  if (state.truncated) {
    return;
  }

  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (state.truncated) {
      return;
    }

    const fullPath = path.join(currentDir, entry.name);
    const relativePath = path.relative(rootDir, fullPath).replaceAll('\\', '/');

    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      if (checkSensitivePath(relativePath).blocked) {
        continue;
      }
      await searchDirectory(rootDir, fullPath, lowerQuery, filePattern, state);
      continue;
    }

    if (checkSensitivePath(relativePath).blocked) {
      continue;
    }
    if (filePattern && !matchFilePattern(relativePath, filePattern)) {
      continue;
    }

    const safe = await resolveSafePath(rootDir, relativePath);
    if (!safe.ok) {
      continue;
    }

    let fileStats;
    try {
      fileStats = await stat(safe.resolved);
    } catch {
      continue;
    }
    if (!fileStats.isFile() || fileStats.size > MAX_SEARCH_FILE_BYTES) {
      continue;
    }

    let buffer: Buffer;
    try {
      buffer = await readFile(safe.resolved);
    } catch {
      continue;
    }
    if (isProbablyBinary(buffer)) {
      continue;
    }

    const content = buffer.toString('utf8');
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (!line.toLowerCase().includes(lowerQuery)) {
        continue;
      }
      if (state.matches.length >= MAX_SEARCH_MATCHES) {
        state.truncated = true;
        return;
      }
      state.matches.push(`${relativePath}:${i + 1}: ${formatSnippet(line)}`);
    }
  }
}

interface ExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

function executeShellCommand(command: string, cwd: string): Promise<ExecResult> {
  return new Promise((resolve) => {
    exec(
      command,
      {
        cwd,
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: COMMAND_MAX_BUFFER,
        env: {
          ...process.env,
          CI: 'true',
          PAGER: 'cat',
        },
      },
      (error, stdout, stderr) => {
        const rawStderr = error ? stderr || error.message : stderr;
        const cappedStdout = truncateShellOutput(stdout);
        const cappedStderr = truncateShellOutput(rawStderr);
        const truncated =
          cappedStdout.length !== stdout.length ||
          cappedStderr.length !== rawStderr.length;

        if (!error) {
          resolve({
            ok: true,
            exitCode: 0,
            stdout: cappedStdout,
            stderr: cappedStderr,
            timedOut: false,
            truncated,
          });
          return;
        }

        const exitCode = typeof error.code === 'number' ? error.code : null;
        const timedOut = Boolean(error.killed);
        resolve({
          ok: false,
          exitCode,
          stdout: cappedStdout,
          stderr: cappedStderr,
          timedOut,
          truncated,
        });
      },
    );
  });
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function truncatePreview(text: string, maxLen = 120): string {
  const singleLine = text.replaceAll('\r\n', '\n').replaceAll('\n', '\\n');
  if (singleLine.length <= maxLen) {
    return singleLine;
  }
  return `${singleLine.slice(0, maxLen)}…`;
}

/**
 * Builds the 5 orthogonal agent tools bound to `cwd` with Phase 2 safety guards
 * and Phase 3 multi-model resilience (3-tier fuzzy edit, read-before-edit guard,
 * head/tail shell truncation, and fast `search_code`).
 */
export function createAgentTools(
  cwd: string = process.cwd(),
  options: AgentToolOptions = {},
) {
  const mode: ExecutionMode = options.mode ?? 'ask';
  const backupManager = options.backupManager ?? new BackupManager(cwd);
  const readFiles = options.readFiles ?? new Set<string>();
  const readMeta = options.readMeta ?? new Map<string, FileReadMeta>();

  const recordReadState = async (
    relativePath: string,
    absolutePath: string,
  ): Promise<void> => {
    readFiles.add(relativePath);
    try {
      const fileStats = await stat(absolutePath);
      readMeta.set(relativePath, {
        mtimeMs: fileStats.mtimeMs,
        size: fileStats.size,
        updatedAt: Date.now(),
      });
    } catch {
      readMeta.set(relativePath, {
        mtimeMs: 0,
        size: 0,
        updatedAt: Date.now(),
      });
    }
  };

  const requestApproval = async (request: ApprovalRequest): Promise<boolean> => {
    if (mode === 'auto') {
      return true;
    }
    if (mode === 'read-only') {
      return false;
    }
    if (!options.confirm) {
      return false;
    }
    return options.confirm(request);
  };

  return {
    list_files: tool({
      description:
        'List files and directories inside a target directory. Directories end with "/".',
      inputSchema: z.object({
        dir: z
          .string()
          .default('.')
          .describe('Directory path relative to the workspace root.'),
        recursive: z
          .boolean()
          .default(false)
          .describe(
            'When true, recurse into subdirectories (skips node_modules, .git, dist, .agent-backup).',
          ),
      }),
      execute: async ({ dir, recursive }) => {
        try {
          const safe = await resolveSafePath(cwd, dir);
          if (!safe.ok) {
            return { ok: false as const, error: safe.error };
          }
          const sensitive = checkSensitivePath(safe.relativePath);
          if (sensitive.blocked) {
            return { ok: false as const, error: sensitive.reason };
          }

          const entries: string[] = [];
          await collectFiles(cwd, safe.resolved, recursive, entries);
          return {
            ok: true as const,
            dir,
            count: entries.length,
            entries,
          };
        } catch (err) {
          return {
            ok: false as const,
            error: formatError(err),
          };
        }
      },
    }),

    read_file: tool({
      description: `Read a UTF-8 text file. Output is capped at ${MAX_READ_CHARS} characters. Required before calling edit_file on a path.`,
      inputSchema: z.object({
        path: z
          .string()
          .min(1)
          .describe('File path relative to the workspace root.'),
      }),
      execute: async ({ path: filePath }) => {
        try {
          const safe = await resolveSafePath(cwd, filePath);
          if (!safe.ok) {
            return { ok: false as const, error: safe.error };
          }
          const sensitive = checkSensitivePath(safe.relativePath);
          if (sensitive.blocked) {
            return { ok: false as const, error: sensitive.reason };
          }

          const content = await readFile(safe.resolved, 'utf8');
          await recordReadState(safe.relativePath, safe.resolved);

          const truncated = content.length > MAX_READ_CHARS;
          return {
            ok: true as const,
            path: safe.relativePath,
            totalChars: content.length,
            truncated,
            content: truncated
              ? `${content.slice(0, MAX_READ_CHARS)}\n\n[Truncated: showing first ${MAX_READ_CHARS} of ${content.length} characters]`
              : content,
          };
        } catch (err) {
          return {
            ok: false as const,
            error: formatError(err),
          };
        }
      },
    }),

    search_code: tool({
      description: `Search text across workspace files (case-insensitive substring). Returns up to ${MAX_SEARCH_MATCHES} "file:line: snippet" matches while respecting safety blocklists.`,
      inputSchema: z.object({
        query: z
          .string()
          .min(1)
          .describe('Text substring to search for (case-insensitive).'),
        dir: z
          .string()
          .default('.')
          .describe('Directory path relative to the workspace root.'),
        filePattern: z
          .string()
          .optional()
          .describe('Optional glob filter (e.g. "*.ts", "*.js", "src/**/*.ts").'),
      }),
      execute: async ({ query, dir, filePattern }) => {
        try {
          const safe = await resolveSafePath(cwd, dir);
          if (!safe.ok) {
            return { ok: false as const, error: safe.error };
          }
          const sensitive = checkSensitivePath(safe.relativePath);
          if (sensitive.blocked) {
            return { ok: false as const, error: sensitive.reason };
          }

          const state: SearchState = { matches: [], truncated: false };
          await searchDirectory(
            cwd,
            safe.resolved,
            query.toLowerCase(),
            filePattern,
            state,
          );

          return {
            ok: true as const,
            query,
            dir,
            count: state.matches.length,
            truncated: state.truncated,
            matches: state.matches,
          };
        } catch (err) {
          return {
            ok: false as const,
            error: formatError(err),
          };
        }
      },
    }),

    edit_file: tool({
      description:
        'Apply a search-and-replace patch to an existing file you have already read with read_file. Uses 3-tier matching (exact, whitespace-normalized, then closest-line hint error) and saves a backup in .agent-backup/.',
      inputSchema: z.object({
        path: z
          .string()
          .min(1)
          .describe('File path relative to the workspace root.'),
        search: z
          .string()
          .min(1)
          .describe('Existing text block to replace (must match uniquely).'),
        replace: z
          .string()
          .describe('Replacement text for the matched block.'),
      }),
      execute: async ({ path: filePath, search, replace }) => {
        try {
          if (mode === 'read-only') {
            return {
              ok: false as const,
              error: 'Blocked: edit_file is disabled in read-only mode.',
            };
          }

          const safe = await resolveSafePath(cwd, filePath);
          if (!safe.ok) {
            return { ok: false as const, error: safe.error };
          }
          const sensitive = checkSensitivePath(safe.relativePath);
          if (sensitive.blocked) {
            return { ok: false as const, error: sensitive.reason };
          }

          if (!readFiles.has(safe.relativePath)) {
            return {
              ok: false as const,
              error: `Error: You must call read_file on ${safe.relativePath} before editing it.`,
            };
          }

          const original = await readFile(safe.resolved, 'utf8');
          const matchResult = applyFuzzyEdit(
            safe.relativePath,
            original,
            search,
            replace,
          );
          if (!matchResult.ok) {
            return { ok: false as const, error: matchResult.error };
          }

          const diff = buildDiffLines(search, replace);

          if (mode === 'ask') {
            const tierLabel =
              matchResult.tier === 'exact' ? 'exact' : 'fuzzy whitespace';
            const approved = await requestApproval({
              toolName: 'edit_file',
              target: safe.relativePath,
              preview: `[${tierLabel} @ line ${matchResult.lineNumber}] replace "${truncatePreview(search)}" -> "${truncatePreview(replace)}"`,
              diff,
            });
            if (!approved) {
              return {
                ok: false as const,
                denied: true as const,
                error: `User denied edit_file on "${safe.relativePath}".`,
              };
            }
          }

          const backup = await backupManager.backupFile(
            safe.relativePath,
            safe.resolved,
          );

          await writeFile(safe.resolved, matchResult.updated, 'utf8');
          await recordReadState(safe.relativePath, safe.resolved);

          return {
            ok: true as const,
            path: safe.relativePath,
            tier: matchResult.tier,
            lineNumber: matchResult.lineNumber,
            backupId: backup.id,
            diff,
            message: `Updated "${safe.relativePath}" via ${matchResult.tier} match at line ${matchResult.lineNumber} (backup saved).`,
          };
        } catch (err) {
          return {
            ok: false as const,
            error: formatError(err),
          };
        }
      },
    }),

    run_command: tool({
      description:
        'Run a shell command in the workspace root (60s timeout, CI=true, PAGER=cat, head/tail output cap at 8,000 chars).',
      inputSchema: z.object({
        command: z.string().min(1).describe('Shell command to execute.'),
      }),
      execute: async ({ command }) => {
        if (mode === 'read-only') {
          return {
            ok: false as const,
            error: 'Blocked: run_command is disabled in read-only mode.',
          };
        }

        if (mode === 'ask') {
          const approved = await requestApproval({
            toolName: 'run_command',
            target: command,
            preview: command,
          });
          if (!approved) {
            return {
              ok: false as const,
              denied: true as const,
              error: `User denied run_command: "${truncatePreview(command)}".`,
            };
          }
        }

        return executeShellCommand(command, cwd);
      },
    }),
  };
}
