import { createHash } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ModelMessage } from 'ai';
import { CONFIG_DIR_NAME } from './config.js';

export const SESSIONS_DIR_NAME = 'sessions';
export const MAX_SESSIONS_PER_REPO = 30;

export interface SavedSession {
  id: string;
  repoPath: string;
  title: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messages: ModelMessage[];
  readFiles: string[];
}

export interface SessionSummary {
  id: string;
  title: string;
  model: string;
  updatedAt: string;
  messageCount: number;
}

export function getSessionsDir(homeDir: string = homedir()): string {
  return path.join(homeDir, CONFIG_DIR_NAME, SESSIONS_DIR_NAME);
}

export function getRepoKey(cwd: string): string {
  const normalized = path.resolve(cwd).replaceAll('\\', '/').toLowerCase();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export function getRepoSessionsDir(
  cwd: string,
  homeDir: string = homedir(),
): string {
  return path.join(getSessionsDir(homeDir), getRepoKey(cwd));
}

export function createSessionId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${suffix}`;
}

export function deriveSessionTitle(messages: readonly ModelMessage[]): string {
  for (const msg of messages) {
    if (msg.role !== 'user') {
      continue;
    }
    const text =
      typeof msg.content === 'string'
        ? msg.content
        : JSON.stringify(msg.content) ?? '';
    const cleaned = text.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.startsWith('[Session Memory — Compacted Summary]')) {
      continue;
    }
    return cleaned.length <= 72 ? cleaned : `${cleaned.slice(0, 72)}…`;
  }
  return 'Untitled session';
}

function getSessionFilePath(
  cwd: string,
  id: string,
  homeDir: string = homedir(),
): string {
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(getRepoSessionsDir(cwd, homeDir), `${safeId}.json`);
}

function isValidSession(data: unknown): data is SavedSession {
  if (typeof data !== 'object' || data === null) {
    return false;
  }
  const s = data as Partial<SavedSession>;
  return (
    typeof s.id === 'string' &&
    typeof s.repoPath === 'string' &&
    typeof s.title === 'string' &&
    typeof s.model === 'string' &&
    typeof s.createdAt === 'string' &&
    typeof s.updatedAt === 'string' &&
    Array.isArray(s.messages) &&
    Array.isArray(s.readFiles)
  );
}

/**
 * Persists the current session history and metadata for `cwd` inside
 * `~/.woopla/sessions/<repoHash>/<id>.json`.
 */
export async function saveSession(
  cwd: string,
  session: {
    id: string;
    model: string;
    createdAt?: string;
    messages: readonly ModelMessage[];
    readFiles: ReadonlySet<string> | readonly string[];
  },
  homeDir: string = homedir(),
): Promise<SavedSession> {
  const repoDir = getRepoSessionsDir(cwd, homeDir);
  await mkdir(repoDir, { recursive: true });

  const now = new Date().toISOString();
  const saved: SavedSession = {
    id: session.id,
    repoPath: path.resolve(cwd),
    title: deriveSessionTitle(session.messages),
    model: session.model,
    createdAt: session.createdAt ?? now,
    updatedAt: now,
    messages: [...session.messages],
    readFiles: Array.from(session.readFiles),
  };

  await writeFile(
    getSessionFilePath(cwd, saved.id, homeDir),
    `${JSON.stringify(saved, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );

  // Prune oldest sessions beyond MAX_SESSIONS_PER_REPO
  const summaries = await listRepoSessions(cwd, homeDir);
  if (summaries.length > MAX_SESSIONS_PER_REPO) {
    for (const stale of summaries.slice(MAX_SESSIONS_PER_REPO)) {
      await unlink(getSessionFilePath(cwd, stale.id, homeDir)).catch(
        () => undefined,
      );
    }
  }

  return saved;
}

/**
 * Lists recent saved sessions for `cwd`, newest first.
 */
export async function listRepoSessions(
  cwd: string,
  homeDir: string = homedir(),
): Promise<SessionSummary[]> {
  const repoDir = getRepoSessionsDir(cwd, homeDir);
  let entries: string[];
  try {
    entries = await readdir(repoDir);
  } catch {
    return [];
  }

  const summaries: SessionSummary[] = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) {
      continue;
    }
    try {
      const raw = await readFile(path.join(repoDir, name), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (isValidSession(parsed)) {
        summaries.push({
          id: parsed.id,
          title: parsed.title,
          model: parsed.model,
          updatedAt: parsed.updatedAt,
          messageCount: parsed.messages.length,
        });
      }
    } catch {
      // Skip corrupt session files cleanly
    }
  }

  summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return summaries;
}

/**
 * Loads a previously saved session by ID for `cwd`.
 */
export async function loadSession(
  cwd: string,
  id: string,
  homeDir: string = homedir(),
): Promise<SavedSession | null> {
  try {
    const raw = await readFile(getSessionFilePath(cwd, id, homeDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isValidSession(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function formatSessionList(summaries: readonly SessionSummary[]): string {
  if (summaries.length === 0) {
    return 'No saved sessions found for this directory yet.';
  }

  const lines = ['Recent sessions for this repo:'];
  summaries.forEach((s, idx) => {
    const when = s.updatedAt.replace('T', ' ').slice(0, 16);
    lines.push(
      `  ${idx + 1}. [${when}] ${s.title} (${s.messageCount} msgs, ${s.model})`,
    );
  });
  return lines.join('\n');
}
