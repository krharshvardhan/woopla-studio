import { exec } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';
import {
  BACKUP_DIR_NAME,
  BackupManager,
  checkSensitivePath,
  resolveSafePath,
  type ExecutionMode,
} from './safety.js';

export const MAX_READ_CHARS = 15_000;
export const COMMAND_TIMEOUT_MS = 60_000;
const COMMAND_MAX_BUFFER = 5 * 1024 * 1024;
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', BACKUP_DIR_NAME]);

export interface ApprovalRequest {
  toolName: 'edit_file' | 'run_command';
  target: string;
  preview: string;
}

export interface AgentToolOptions {
  mode?: ExecutionMode;
  confirm?: (request: ApprovalRequest) => Promise<boolean>;
  backupManager?: BackupManager;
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

interface ExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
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
        if (!error) {
          resolve({ ok: true, exitCode: 0, stdout, stderr, timedOut: false });
          return;
        }

        const exitCode = typeof error.code === 'number' ? error.code : null;
        const timedOut = Boolean(error.killed);
        resolve({
          ok: false,
          exitCode,
          stdout,
          stderr: stderr || error.message,
          timedOut,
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
 * Builds the 4 orthogonal agent tools bound to `cwd` with Phase 2 safety guards:
 * execution modes, hard blocklist, path-traversal lock, and backup snapshots.
 */
export function createAgentTools(
  cwd: string = process.cwd(),
  options: AgentToolOptions = {},
) {
  const mode: ExecutionMode = options.mode ?? 'ask';
  const backupManager = options.backupManager ?? new BackupManager(cwd);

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
      description: `Read a UTF-8 text file. Output is capped at ${MAX_READ_CHARS} characters.`,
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

    edit_file: tool({
      description:
        'Apply an exact search-and-replace patch to an existing file. The search block must match exactly once. Creates a backup in .agent-backup/ before writing.',
      inputSchema: z.object({
        path: z
          .string()
          .min(1)
          .describe('File path relative to the workspace root.'),
        search: z
          .string()
          .min(1)
          .describe('Exact existing text block to replace (must appear once).'),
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

          const original = await readFile(safe.resolved, 'utf8');
          const firstIndex = original.indexOf(search);

          if (firstIndex === -1) {
            return {
              ok: false as const,
              error: `Search block not found in "${safe.relativePath}". Ensure exact whitespace and indentation match.`,
            };
          }

          const secondIndex = original.indexOf(search, firstIndex + search.length);
          if (secondIndex !== -1) {
            return {
              ok: false as const,
              error: `Search block matched multiple locations in "${safe.relativePath}". Provide more surrounding context so it matches once.`,
            };
          }

          if (mode === 'ask') {
            const approved = await requestApproval({
              toolName: 'edit_file',
              target: safe.relativePath,
              preview: `replace "${truncatePreview(search)}" -> "${truncatePreview(replace)}"`,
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

          const updated =
            original.slice(0, firstIndex) +
            replace +
            original.slice(firstIndex + search.length);

          await writeFile(safe.resolved, updated, 'utf8');
          return {
            ok: true as const,
            path: safe.relativePath,
            backupId: backup.id,
            message: `Updated "${safe.relativePath}" (replaced ${search.length} chars with ${replace.length} chars; backup saved).`,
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
        'Run a shell command in the workspace root (60s timeout, CI=true, PAGER=cat).',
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
