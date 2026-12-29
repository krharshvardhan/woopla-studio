import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const OPENROUTER_AUTH_URL = 'https://openrouter.ai/auth';
export const OPENROUTER_KEY_EXCHANGE_URL = 'https://openrouter.ai/api/v1/auth/keys';
export const DEFAULT_OLLAMA_HOST = 'http://localhost:11434';
export const OLLAMA_DETECT_TIMEOUT_MS = 1_500;
const OAUTH_TIMEOUT_MS = 120_000;

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: 'S256';
}

function toBase64Url(buffer: Buffer): string {
  return buffer
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

/**
 * Generates an RFC 7636 PKCE verifier and SHA-256 challenge pair.
 */
export function generatePkcePair(): PkcePair {
  const verifier = toBase64Url(randomBytes(32));
  const challenge = toBase64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge, method: 'S256' };
}

export function buildOpenRouterAuthUrl(
  callbackUrl: string,
  challenge: string,
): string {
  const url = new URL(OPENROUTER_AUTH_URL);
  url.searchParams.set('callback_url', callbackUrl);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export function openInBrowser(url: string): boolean {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return true;
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(opener, [url], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface ExchangeCodeOptions {
  code: string;
  verifier: string;
  exchangeUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Exchanges an OpenRouter OAuth PKCE authorization code for a user API key.
 */
export async function exchangeOpenRouterCode(
  options: ExchangeCodeOptions,
): Promise<string> {
  const fetchFn = options.fetchImpl ?? fetch;
  const endpoint = options.exchangeUrl ?? OPENROUTER_KEY_EXCHANGE_URL;

  const response = await fetchFn(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: options.code,
      code_verifier: options.verifier,
      code_challenge_method: 'S256',
    }),
  });

  if (!response.ok) {
    throw new Error(
      `OpenRouter key exchange failed (HTTP ${response.status}).`,
    );
  }

  const data: unknown = await response.json();
  if (
    typeof data !== 'object' ||
    data === null ||
    typeof (data as { key?: unknown }).key !== 'string' ||
    !(data as { key: string }).key.trim()
  ) {
    throw new Error('OpenRouter key exchange response did not contain a valid key.');
  }

  return (data as { key: string }).key.trim();
}

export interface OpenRouterOAuthOptions {
  onAuthUrl?: (url: string, opened: boolean) => void;
  openBrowser?: boolean;
  timeoutMs?: number;
  exchangeUrl?: string;
  fetchImpl?: typeof fetch;
}

const CALLBACK_SUCCESS_HTML = `<!doctype html>
<html>
  <body style="font-family: system-ui, sans-serif; padding: 2rem; text-align: center;">
    <h2>Woopla Studio connected!</h2>
    <p>OpenRouter sign-in succeeded. You can close this browser tab and return to your terminal.</p>
  </body>
</html>`;

const CALLBACK_ERROR_HTML = `<!doctype html>
<html>
  <body style="font-family: system-ui, sans-serif; padding: 2rem; text-align: center;">
    <h2>Sign-in incomplete</h2>
    <p>No authorization code was received. Please return to your terminal and try again.</p>
  </body>
</html>`;

/**
 * Runs OpenRouter's OAuth PKCE flow with a temporary localhost callback server
 * and returns the issued API key (never logged).
 */
export async function signInWithOpenRouter(
  options: OpenRouterOAuthOptions = {},
): Promise<string> {
  const pkce = generatePkcePair();
  const timeoutMs = options.timeoutMs ?? OAUTH_TIMEOUT_MS;

  const code = await new Promise<string>((resolve, reject) => {
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      server.close(() => fn());
    };

    const server = createServer((req, res) => {
      const address = server.address() as AddressInfo | null;
      const port = address?.port ?? 0;
      const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);

      if (reqUrl.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }

      const authCode = reqUrl.searchParams.get('code')?.trim();
      const errParam = reqUrl.searchParams.get('error')?.trim();

      if (errParam) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(CALLBACK_ERROR_HTML);
        finish(() => reject(new Error(`OpenRouter sign-in cancelled: ${errParam}`)));
        return;
      }

      if (!authCode) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(CALLBACK_ERROR_HTML);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(CALLBACK_SUCCESS_HTML);
      finish(() => resolve(authCode));
    });

    const timer = setTimeout(() => {
      finish(() =>
        reject(new Error('OpenRouter sign-in timed out waiting for browser callback.')),
      );
    }, timeoutMs);

    server.on('error', (err) => {
      finish(() => reject(err));
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo | null;
      const port = address?.port;
      if (!port) {
        finish(() => reject(new Error('Failed to bind localhost callback server.')));
        return;
      }

      const callbackUrl = `http://127.0.0.1:${port}/callback`;
      const authUrl = buildOpenRouterAuthUrl(callbackUrl, pkce.challenge);
      const opened =
        options.openBrowser === false ? false : openInBrowser(authUrl);
      options.onAuthUrl?.(authUrl, opened);
    });
  });

  return exchangeOpenRouterCode({
    code,
    verifier: pkce.verifier,
    exchangeUrl: options.exchangeUrl,
    fetchImpl: options.fetchImpl,
  });
}

function resolveOllamaRootUrl(): string {
  const configured = process.env.OLLAMA_BASE_URL?.trim();
  if (!configured) {
    return DEFAULT_OLLAMA_HOST;
  }
  return configured.replace(/\/v1\/?$/, '').replace(/\/+$/, '');
}

export interface OllamaDetectionResult {
  reachable: boolean;
  models: string[];
}

/**
 * Probes local Ollama (`GET /api/tags`) with a short timeout and returns
 * installed model names for zero-login `[LOCAL - FREE]` selection.
 */
export async function detectOllamaModels(
  baseHost?: string,
  timeoutMs: number = OLLAMA_DETECT_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<OllamaDetectionResult> {
  const host = (baseHost ?? resolveOllamaRootUrl()).replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(`${host}/api/tags`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      return { reachable: false, models: [] };
    }

    const data: unknown = await response.json();
    const rawModels =
      typeof data === 'object' &&
      data !== null &&
      Array.isArray((data as { models?: unknown }).models)
        ? (data as { models: unknown[] }).models
        : [];

    const models: string[] = [];
    for (const item of rawModels) {
      if (
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { name?: unknown }).name === 'string'
      ) {
        const name = (item as { name: string }).name.trim();
        if (name && !models.includes(name)) {
          models.push(name);
        }
      }
    }

    return { reachable: true, models };
  } catch {
    return { reachable: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}
