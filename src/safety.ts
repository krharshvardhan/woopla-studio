import {
  copyFile,
  mkdir,
  readFile,
  realpath,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

export const EXECUTION_MODES = ['read-only', 'ask', 'auto'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const BACKUP_DIR_NAME = '.agent-backup';
export const MAX_BACKUPS = 50;
export const LOOP_BREAKER_THRESHOLD = 3;

const MANIFEST_FILE_NAME = 'manifest.json';

export function isExecutionMode(value: string): value is ExecutionMode {
  return (EXECUTION_MODES as readonly string[]).includes(value);
}

export function normalizeExecutionMode(value: string): ExecutionMode {
  const normalized = value.trim().toLowerCase();
  if (!isExecutionMode(normalized)) {
    throw new Error(
      `Unsupported mode "${value}". Valid modes: ${EXECUTION_MODES.join(', ')}.`,
    );
  }
  return normalized;
}

export interface SafePathResult {
  ok: true;
  resolved: string;
  relativePath: string;
}

export interface SafetyBlockResult {
  ok: false;
  error: string;
}

function isOutsideRoot(rootDir: string, candidate: string): boolean {
  const relative = path.relative(rootDir, candidate);
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

async function resolveNearestExistingRealPath(
  targetPath: string,
): Promise<string | null> {
  let current = targetPath;
  while (true) {
    try {
      return await realpath(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      current = parent;
    }
  }
}

/**
 * Resolves a target path relative to `cwd` and blocks path traversal (`../`),
 * cross-drive absolute paths, and symlink escapes outside the workspace root.
 */
export async function resolveSafePath(
  cwd: string,
  targetPath: string,
): Promise<SafePathResult | SafetyBlockResult> {
  const rootDir = path.resolve(cwd);
  const resolved = path.resolve(rootDir, targetPath);

  if (isOutsideRoot(rootDir, resolved)) {
    return {
      ok: false,
      error: `Blocked path traversal: "${targetPath}" escapes the workspace root.`,
    };
  }

  // Guard against symlinks inside the workspace pointing outside root.
  try {
    const rootReal = await realpath(rootDir);
    const targetReal = await resolveNearestExistingRealPath(resolved);
    if (targetReal && isOutsideRoot(rootReal, targetReal)) {
      return {
        ok: false,
        error: `Blocked symlink escape: "${targetPath}" resolves outside the workspace root.`,
      };
    }
  } catch {
    // If root itself cannot be realpath'd, lexical check above already ran.
  }

  const relativePath = path
    .relative(rootDir, resolved)
    .replaceAll('\\', '/');

  return { ok: true, resolved, relativePath };
}

export type SensitiveCheckResult =
  | { blocked: false }
  | { blocked: true; reason: string };

/**
 * Hard blocklist for sensitive files and directories.
 * Blocks `.env`, `.env.*` (except `.env.example`), `.ssh/`, `.git/config`,
 * `*.pem`, and `id_rsa` with case-insensitive matching.
 */
export function checkSensitivePath(relativePath: string): SensitiveCheckResult {
  const normalized = relativePath.replaceAll('\\', '/').toLowerCase();
  const segments = normalized.split('/').filter((seg) => seg && seg !== '.');

  if (segments.length === 0) {
    return { blocked: false };
  }

  if (segments.includes('.ssh')) {
    return {
      blocked: true,
      reason: `Blocked sensitive path "${relativePath}" (matches .ssh/ blocklist).`,
    };
  }

  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i] === '.git' && segments[i + 1] === 'config') {
      return {
        blocked: true,
        reason: `Blocked sensitive path "${relativePath}" (matches .git/config blocklist).`,
      };
    }
  }

  const baseName = segments[segments.length - 1] ?? '';

  if (baseName === '.env') {
    return {
      blocked: true,
      reason: `Blocked sensitive path "${relativePath}" (matches .env blocklist).`,
    };
  }

  if (baseName.startsWith('.env.') && baseName !== '.env.example') {
    return {
      blocked: true,
      reason: `Blocked sensitive path "${relativePath}" (matches .env.* blocklist; only .env.example is allowed).`,
    };
  }

  if (baseName.endsWith('.pem')) {
    return {
      blocked: true,
      reason: `Blocked sensitive path "${relativePath}" (matches *.pem private key blocklist).`,
    };
  }

  if (baseName === 'id_rsa') {
    return {
      blocked: true,
      reason: `Blocked sensitive path "${relativePath}" (matches id_rsa private key blocklist).`,
    };
  }

  return { blocked: false };
}

export interface BackupEntry {
  id: string;
  relativePath: string;
  backupFile: string;
  timestamp: string;
}

export type UndoResult =
  | {
      ok: true;
      restoredPath: string;
      backupId: string;
      timestamp: string;
      remaining: number;
    }
  | { ok: false; error: string };

/**
 * Manages hidden file snapshots inside `<cwd>/.agent-backup/` so `/undo`
 * can restore previous states across edits (and even across CLI restarts).
 */
export class BackupManager {
  private readonly cwd: string;
  private readonly backupDir: string;
  private readonly manifestPath: string;
  private sequence = 0;
  private loaded = false;
  private stack: BackupEntry[] = [];

  constructor(cwd: string) {
    this.cwd = path.resolve(cwd);
    this.backupDir = path.join(this.cwd, BACKUP_DIR_NAME);
    this.manifestPath = path.join(this.backupDir, MANIFEST_FILE_NAME);
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    try {
      const raw = await readFile(this.manifestPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.stack = parsed.filter(
          (item): item is BackupEntry =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as BackupEntry).id === 'string' &&
            typeof (item as BackupEntry).relativePath === 'string' &&
            typeof (item as BackupEntry).backupFile === 'string' &&
            typeof (item as BackupEntry).timestamp === 'string',
        );
      }
    } catch {
      this.stack = [];
    }
  }

  private async saveManifest(): Promise<void> {
    await mkdir(this.backupDir, { recursive: true });
    await writeFile(
      this.manifestPath,
      `${JSON.stringify(this.stack, null, 2)}\n`,
      'utf8',
    );
  }

  async backupFile(
    relativePath: string,
    absolutePath: string,
  ): Promise<BackupEntry> {
    await this.ensureLoaded();
    await mkdir(this.backupDir, { recursive: true });

    this.sequence += 1;
    const timestamp = new Date().toISOString();
    const id = `${Date.now()}-${this.sequence}`;
    const safeName = relativePath.replace(/[^a-zA-Z0-9._-]/g, '_');
    const backupFile = `${id}-${safeName}`;
    const backupPath = path.join(this.backupDir, backupFile);

    await copyFile(absolutePath, backupPath);

    const entry: BackupEntry = { id, relativePath, backupFile, timestamp };
    this.stack.push(entry);

    while (this.stack.length > MAX_BACKUPS) {
      const evicted = this.stack.shift();
      if (evicted) {
        await unlink(path.join(this.backupDir, evicted.backupFile)).catch(
          () => undefined,
        );
      }
    }

    await this.saveManifest();
    return entry;
  }

  async undo(): Promise<UndoResult> {
    await this.ensureLoaded();
    const entry = this.stack.pop();
    if (!entry) {
      return { ok: false, error: 'Nothing to undo (no backup snapshots found).' };
    }

    const safeTarget = await resolveSafePath(this.cwd, entry.relativePath);
    if (!safeTarget.ok) {
      this.stack.push(entry);
      return { ok: false, error: safeTarget.error };
    }

    const sensitive = checkSensitivePath(safeTarget.relativePath);
    if (sensitive.blocked) {
      this.stack.push(entry);
      return { ok: false, error: sensitive.reason };
    }

    const backupPath = path.join(this.backupDir, entry.backupFile);
    try {
      const previousContent = await readFile(backupPath);
      await mkdir(path.dirname(safeTarget.resolved), { recursive: true });
      await writeFile(safeTarget.resolved, previousContent);
    } catch (err) {
      this.stack.push(entry);
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: `Failed to restore "${entry.relativePath}": ${message}`,
      };
    }

    await unlink(backupPath).catch(() => undefined);
    await this.saveManifest();

    return {
      ok: true,
      restoredPath: entry.relativePath,
      backupId: entry.id,
      timestamp: entry.timestamp,
      remaining: this.stack.length,
    };
  }

  async count(): Promise<number> {
    await this.ensureLoaded();
    return this.stack.length;
  }
}

export interface LoopBreakerStatus {
  tripped: boolean;
  count: number;
  toolName: string | null;
  error: string | null;
}

/**
 * Tracks consecutive identical tool errors and trips when the same error
 * occurs `threshold` times in a row (default: 3).
 */
export class LoopBreaker {
  private readonly threshold: number;
  private lastKey: string | null = null;
  private lastToolName: string | null = null;
  private lastError: string | null = null;
  private consecutiveCount = 0;

  constructor(threshold: number = LOOP_BREAKER_THRESHOLD) {
    this.threshold = threshold;
  }

  recordResult(toolName: string, errorMessage: string | null): LoopBreakerStatus {
    if (errorMessage === null) {
      this.reset();
      return { tripped: false, count: 0, toolName: null, error: null };
    }

    const normalizedError = errorMessage.trim();
    const key = `${toolName}::${normalizedError}`;

    if (key === this.lastKey) {
      this.consecutiveCount += 1;
    } else {
      this.lastKey = key;
      this.lastToolName = toolName;
      this.lastError = normalizedError;
      this.consecutiveCount = 1;
    }

    return {
      tripped: this.consecutiveCount >= this.threshold,
      count: this.consecutiveCount,
      toolName: this.lastToolName,
      error: this.lastError,
    };
  }

  reset(): void {
    this.lastKey = null;
    this.lastToolName = null;
    this.lastError = null;
    this.consecutiveCount = 0;
  }
}
