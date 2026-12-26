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
├── src/                # Planned source modules (Phase 1+)
│   ├── model.ts        # Unified provider/model factory (Phase 1)
│   ├── tools.ts        # Orthogonal Zod-typed agent tools (Phase 1)
│   └── index.ts        # CLI entrypoint & readline loop (Phase 1)
└── test-repo/          # Safe JS calculator sandbox with 2 intentional bugs & failing test.js
```

## Working Rules
1. **Plan Before Code:** Produce a concise implementation plan artifact for review before writing code for a phase.
2. **One Phase at a Time:** Execute strictly one phase per cycle, run verification tests, summarize changes, and wait for user approval before advancing.
3. **Keep `AGENTS.md` Current:** Update this file whenever architecture, conventions, commands, or module boundaries change.
4. **Zero-Cost & Local-First:** Never introduce paid cloud dependencies, hosted services, or databases.
5. **Security & Secrets:** Never hardcode API keys, read real secrets, or commit `.env`. Only commit `.env.example` with empty/placeholder values.
6. **Modularity & Strict Typing:** Keep modules small, focused, and strictly typed. Validate external and tool inputs with `zod`. Avoid `any`.
7. **Git Workflow:** After every verified phase, create a clean Git commit and ask the user before pushing to `origin main`.

## Roadmap & Status
- **Phase 0 — Foundations:** `AGENTS.md`, TS project setup, dependencies, `bin` entry for `woopla`, `.env.example`, `.gitignore`, and `test-repo/` sandbox. *(Planned — awaiting approval)*
- **Phase 1 — Core Engine:** `src/model.ts`, `src/tools.ts`, `src/index.ts`. *(Not started)*
- **Phase 2 — Safety & Undo:** Permission modes (`read-only`, `ask`, `auto`), hidden backups & `/undo`, blocklist, path lock, loop breaker. *(Not started)*
- **Phase 3 — Multi-Model Resilience:** 3-tier fuzzy `edit_file`, read-before-edit guard, shell output truncation, `search_code` tool. *(Not started)*
- **Phase 4 — Memory, Context & Cost:** Auto-load `AGENTS.md`, cache-friendly static prompt layout, token/cost tracking, auto-compaction. *(Not started)*
- **Phase 5 — Differentiators:** Role-based model routing (`planner`, `explorer`, `coder`, `summarizer`), `429` rate-limit failover. *(Not started)*
- **Phase 6 — Polish & Productization:** Ink TUI, first-run wizard (`~/.woopla/config.json`), npm packaging (`woopla-studio`). *(Not started)*

## Commands (Updated as Phase 0 completes)
- *To be finalized upon Phase 0 implementation (`build`, `dev`, `test:sandbox`, etc.).*
