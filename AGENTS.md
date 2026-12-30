# AGENTS.md — Woopla Studio

Single source of truth for Woopla Studio's vision, stack, architecture, and engineering conventions.

## Vision
**Woopla Studio** (`woopla-studio`, CLI command: `woopla`) is a zero-cost, local-first, model-agnostic AI coding agent CLI. It runs 100% locally with Bring Your Own Key (BYOK) and pre-configured support for free-tier and OpenAI-compatible endpoints (Google AI Studio / Gemini, OpenRouter `:free`, Groq, and local Ollama), plus optional commercial providers (Anthropic Claude, OpenAI GPT).

No paid servers. No cloud databases. No telemetry.

## Tech Stack
- **Runtime:** Node.js v20+ (ESM, `"type": "module"`)
- **Language:** TypeScript (strict mode)
- **AI SDK:** Vercel AI SDK (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/google`)
- **Validation & Env:** `zod`, `dotenv`
- **Dev Runner:** `tsx`
- **CLI Entry:** `woopla` (configured via `package.json` `bin` field)

## Repository Layout
```text
woopla-studio/
├── AGENTS.md           # Single source of truth for conventions & architecture
├── README.md           # Project overview & roadmap
├── LICENSE             # MIT License (2026)
├── package.json        # Project metadata, scripts, dependencies, bin: { woopla }
├── tsconfig.json       # Strict ESM TypeScript configuration
├── .env.example        # API key & endpoint placeholders (never real secrets)
├── .gitignore          # Ignores node_modules, dist, .env, .agent-backup, .DS_Store, local snapshots
├── src/                # Core TypeScript source modules
│   ├── model.ts        # Unified provider/model factory (Phase 1)
│   ├── safety.ts       # Modes, path lock, blocklist, backups, loop breaker (Phase 2)
│   ├── resilience.ts   # 3-tier fuzzy edit matcher, shell cap, glob filter (Phase 3)
│   ├── cost.ts         # Token/cost tracker & context limits (Phase 4)
│   ├── context.ts      # AGENTS.md loader, static prompt, compaction (Phase 4)
│   ├── router.ts       # Role-based routing & 429 rate-limit failover (Phase 5)
│   ├── auth.ts         # OpenRouter OAuth PKCE flow (localhost:4321 + fallback)
│   ├── config.ts       # Local ~/.woopla/config.json & numbered setup wizard
│   ├── onboarding.ts   # Ollama auto-discovery & OpenRouter live :free models
│   ├── sessions.ts     # Per-repo session persistence & /resume (v1.1.0)
│   ├── tools.ts        # 5 Zod-typed agent tools (Phase 1–3, diff preview Phase 6)
│   ├── ui/             # Ink + React terminal UI (Phase 6)
│   │   ├── diff.ts     # Compact inline diff line builder
│   │   └── App.tsx     # Minimal Ink UI with header, tool rows & approvals
│   └── index.ts        # CLI entrypoint (Ink TUI + --plain readline fallback)
└── test-repo/          # Safe JS calculator sandbox with 2 intentional bugs & failing test.js
```

## Working Rules
1. **Plan Before Code:** Produce a concise implementation plan artifact for review before writing code for a phase.
2. **One Phase at a Time:** Execute strictly one phase per cycle, run verification tests, summarize changes, and wait for user approval before advancing.
3. **Keep `AGENTS.md` Current:** Update this file whenever architecture, conventions, commands, or module boundaries change.
4. **Zero-Cost & Local-First:** Never introduce paid cloud dependencies, hosted services, or databases.
5. **Security & Secrets:** Never hardcode API keys, read real secrets, or commit `.env`. Only commit `.env.example` with empty/placeholder values.
6. **Modularity & Strict Typing:** Keep modules small, focused, and strictly typed. Validate external and tool inputs with `zod`. Avoid `any`.
7. **Git Workflow:** After every verified phase or action, create a clean Git commit and push it directly to `origin main`.

## Roadmap & Status
- **Phase 0 — Foundations:** `AGENTS.md`, TS project setup, dependencies, `bin` entry for `woopla`, `.env.example`, `.gitignore`, and `test-repo/` sandbox. *(Done — verified)*
- **Phase 1 — Core Engine:** `src/model.ts`, `src/tools.ts`, `src/index.ts`. *(Done — verified & pushed)*
- **Phase 2 — Safety & Undo:** Permission modes (`read-only`, `ask`, `auto`), hidden backups & `/undo`, blocklist, path lock, loop breaker. *(Done — verified & pushed)*
- **Phase 3 — Multi-Model Resilience:** 3-tier fuzzy `edit_file`, read-before-edit guard, shell output truncation, `search_code` tool. *(Done — verified & pushed)*
- **Phase 4 — Memory, Context & Cost:** Auto-load `AGENTS.md`, cache-friendly static prompt layout, token/cost tracking, auto-compaction. *(Done — verified & pushed)*
- **Phase 5 — Differentiators:** Role-based model routing (`planner`, `explorer`, `coder`, `summarizer`), `429` rate-limit failover. *(Done — verified & pushed)*
- **Phase 6 — Polish & Productization:** Ink TUI, first-run wizard (`~/.woopla/config.json`), npm packaging (`woopla-studio`). *(Done — v1.0.0 ready)*

## Commands
- `npm run typecheck` (`npx tsc --noEmit`) — Strict TypeScript check with no emit.
- `npm run build` (`tsc`) — Compile `src/` to `dist/` (powers the `woopla` bin entry at `./dist/index.js`).
- `npm run dev` (`tsx src/index.ts`) — Run the CLI directly from TypeScript.
- `npm start` (`node dist/index.js`) — Run the compiled CLI (`--model <provider>`, `--mode <read-only|ask|auto>`, `--help`, `--version`).
- `npm run test:sandbox` (`node test-repo/test.js`) — Run the calculator sandbox tests (intentionally fails on 2 bugs until tested with Woopla Studio).

## Phase 1 Module Notes
- `src/model.ts`: Exports `getModel(choice)`, `resolveModelInfo(choice)`, `isModelChoice`, `SUPPORTED_MODELS`. Uses `.chat(modelId)` for OpenAI-compatible hosts (`openrouter`, `groq`, `ollama`) so Chat Completions endpoints work cleanly with `@ai-sdk/openai` v4.
- `src/tools.ts`: Exports `createAgentTools(cwd)`, `MAX_READ_CHARS` (`15_000`), and `COMMAND_TIMEOUT_MS` (`60_000`) with 4 Zod-validated tools (`list_files`, `read_file`, `edit_file`, `run_command`). `run_command` enforces `CI=true`, `PAGER=cat`, and a 60s timeout.
- `src/index.ts`: Interactive `readline/promises` CLI loop using `generateText` (`ai` v7) with `stopWhen: stepCountIs(15)` and live `[tool]` / `[result]` step logging.

## Phase 2 Module Notes
- `src/safety.ts`: Exports `EXECUTION_MODES`, `normalizeExecutionMode`, `resolveSafePath` (path-traversal & symlink-escape lock), `checkSensitivePath` (blocks `.env`, `.env.*` except `.env.example`, `.ssh/`, `.git/config`, `*.pem`, `id_rsa`), `BackupManager` (`.agent-backup/` + `manifest.json` stack, max 50 entries, `undo()`), and `LoopBreaker` (trips after 3 identical consecutive errors).
- `src/tools.ts`: Accepts `{ mode, confirm, backupManager }`. Enforces `read-only` blocks, `ask` approval prompts (fail-closed if no `confirm` callback), path lock, hard blocklist, and pre-edit backup snapshots. Validates unique matches before prompting or backing up.
- `src/index.ts`: Adds `--mode <read-only|ask|auto>`, `Approve? (y/n)` terminal prompt, `/undo`, and `LoopBreaker` integrated via `stopWhen: [stepCountIs(15), () => trippedStatus !== null]`.

## Phase 3 Module Notes
- `src/resilience.ts`: Exports `applyFuzzyEdit` (Tier 1 exact → Tier 2 EOL/trailing-space & flexible-indentation match with re-indentation → Tier 3 closest-line hint error), `truncateShellOutput` (`8_000` cap preserving `3_000` head + `4_000` tail), and `matchFilePattern` (zero-dependency glob filter).
- `src/tools.ts`: Now provides 5 tools (`list_files`, `read_file`, `search_code`, `edit_file`, `run_command`). Enforces session `readFiles` guard (`Error: You must call read_file on <path> before editing it.`), refreshes `readMeta` after edits, caps shell output, and adds `search_code` (`file:line: snippet`, max 50 matches, blocklist/ignore aware).
- `src/index.ts`: Wires shared `readFiles`/`readMeta` state (reset on `/clear`), adds `search_code` to `SYSTEM_PROMPT`, and formats search/truncation summaries.

## Phase 4 Module Notes
- `src/cost.ts`: Exports `CostTracker`, `getModelPricing`, `getContextLimit`, `DEFAULT_CONTEXT_LIMIT` (`128_000`), and `DEFAULT_OLLAMA_CONTEXT_LIMIT` (`32_000`). Tracks AI SDK v7 `inputTokens`/`outputTokens` (with legacy fallback), reports `$0.0000` for free-tier/local providers, and formats `/cost` summaries.
- `src/context.ts`: Exports `loadRepoAgentsMd` (safe `AGENTS.md` loader capped at `15_000` chars), `buildSystemPrompt` (locks static core + tool + safety + `AGENTS.md` sections at the top for prompt caching), `estimateContextTokens`, `shouldCompact` (75% threshold), and `compactMessages` (structured summary + recent 4–6 intact messages, tool-role boundary safe).
- `src/index.ts`: Loads repo `AGENTS.md` once at startup, tracks step usage via `CostTracker`, adds `/cost` and `/compact`, and triggers auto-compaction at 75% estimated context usage.

## Phase 5 Module Notes
- `src/router.ts`: Exports `ModelRouter`, `MODEL_ROLES` (`planner`, `explorer`, `coder`, `summarizer`), `isRateLimitError`, `isProviderConfigured`, `selectRoleForInput`, and `DEFAULT_FALLBACK_CHAIN`. Supports env overrides (`WOOPLA_<ROLE>_MODEL`, `WOOPLA_FALLBACK_CHAIN`), mid-session role swapping, and capped `429` failover across configured providers.
- `src/index.ts`: Adds `/models`, `/model <role> <provider>`, and wraps `generateText` in `router.runWithFailover(...)` with live `[Failover]` logging while preserving conversation history and tool state.

## Phase 6 Module Notes
- `src/auth.ts`: Exports `generatePkcePair`, `buildOpenRouterAuthUrl`, `exchangeOpenRouterCode`, `signInWithOpenRouter` (OAuth PKCE with temporary `http://localhost:4321/callback` server and automatic free-port fallback).
- `src/config.ts`: Exports `wooplaConfigSchema`, `getConfigPath`, `configExists`, `loadConfig`, `saveConfig` (`mode: 0o600`), `applyConfigToEnv`, and numbered `runSetupWizard` (OpenRouter PKCE, Local Ollama, manual BYOK key) saved to `~/.woopla/config.json`.
- `src/onboarding.ts`: Exports `detectOllamaModels` (`http://localhost:11434/api/tags` probe) and `fetchOpenRouterFreeModels` (live `https://openrouter.ai/api/v1/models` filter with `openrouter/free` fallback); re-exports `src/auth.ts`.
- `src/ui/diff.ts`: Exports `buildDiffLines` generating compact unified-style `context` / `removed` / `added` lines for `edit_file` inline colored diffs.
- `src/ui/App.tsx`: Ink + React terminal UI with compact status header (model, mode, live token/cost), styled message feed, collapsible tool-call indicators (`Ctrl+O`), green/red inline diffs, and single-keypress `y/n` approval prompts.
- `src/index.ts`: Bumped to `1.1.0`, loads `~/.woopla/config.json` defaults, runs first-run setup wizard when missing, adds `/setup`, `/resume`, headless `woopla exec "<task>"` (exit `0`/`1`, clean stdout), and `--plain` (plus automatic non-TTY fallback).
- `src/sessions.ts`: Exports `saveSession`, `listRepoSessions`, `loadSession`, `formatSessionList`, `createSessionId`, and `getRepoSessionsDir` storing per-repo conversation history & `readFiles` inside `~/.woopla/sessions/<repoHash>/` (capped at 30 sessions per repo).
