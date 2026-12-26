import { exec } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';

export const MAX_READ_CHARS = 15_000;
export const COMMAND_TIMEOUT_MS = 60_000;
const COMMAND_MAX_BUFFER = 5 * 1024 * 1024;
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist']);

function resolveTarget(cwd: string, targetPath: string): string {
  return path.resolve(cwd, targetPath);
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
      results.push(`${relativePath}/`);
      if (recursive && !IGNORED_DIRS.has(entry.name)) {
        await collectFiles(rootDir, fullPath, true, results);
      }
    } else {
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

/**
 * Builds the 4 orthogonal Phase 1 agent tools bound to the given working directory.
 */
export function createAgentTools(cwd: string = process.cwd()) {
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
            'When true, recurse into subdirectories (skips node_modules, .git, dist).',
          ),
      }),
      execute: async ({ dir, recursive }) => {
        try {
          const targetDir = resolveTarget(cwd, dir);
          const entries: string[] = [];
          await collectFiles(cwd, targetDir, recursive, entries);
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
          const fullPath = resolveTarget(cwd, filePath);
          const content = await readFile(fullPath, 'utf8');
          const truncated = content.length > MAX_READ_CHARS;
          return {
            ok: true as const,
            path: filePath,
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
        'Apply an exact search-and-replace patch to an existing file. The search block must match exactly once.',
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
          const fullPath = resolveTarget(cwd, filePath);
          const original = await readFile(fullPath, 'utf8');
          const firstIndex = original.indexOf(search);

          if (firstIndex === -1) {
            return {
              ok: false as const,
              error: `Search block not found in "${filePath}". Ensure exact whitespace and indentation match.`,
            };
          }

          const secondIndex = original.indexOf(search, firstIndex + search.length);
          if (secondIndex !== -1) {
            return {
              ok: false as const,
              error: `Search block matched multiple locations in "${filePath}". Provide more surrounding context so it matches once.`,
            };
          }

          const updated =
            original.slice(0, firstIndex) +
            replace +
            original.slice(firstIndex + search.length);

          await writeFile(fullPath, updated, 'utf8');
          return {
            ok: true as const,
            path: filePath,
            message: `Updated "${filePath}" (replaced ${search.length} chars with ${replace.length} chars).`,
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
        return executeShellCommand(command, cwd);
      },
    }),
  };
}
