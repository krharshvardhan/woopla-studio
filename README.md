# Woopla Studio

A zero-cost, local-first, model-agnostic AI coding agent CLI (`woopla`) built with Node.js, TypeScript, and the Vercel AI SDK.

Runs 100% locally with Bring Your Own Key (BYOK) and pre-configured support for free-tier and OpenAI-compatible endpoints (Google AI Studio / Gemini, OpenRouter `:free`, Groq, local Ollama), plus optional commercial providers (Anthropic Claude, OpenAI GPT).

No paid servers. No cloud databases. No telemetry.

## Tech Stack
- **Runtime:** Node.js v20+ (ESM)
- **Language:** TypeScript (strict mode)
- **AI SDK:** Vercel AI SDK (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/google`)
- **Validation & Env:** `zod`, `dotenv`
- **Dev Runner:** `tsx`
- **CLI Entry:** `woopla`

## Status
Currently in **Phase 0 (Foundations)** setup. See [AGENTS.md](./AGENTS.md) for architecture, conventions, working rules, and the full phase-wise roadmap.

## Roadmap
- **Phase 0 — Foundations:** TypeScript setup, dependencies, `woopla` CLI `bin` entry, `.env.example`, `test-repo/` sandbox.
- **Phase 1 — Core Engine:** Unified model factory, 4 orthogonal Zod-typed tools, interactive `readline` agent loop.
- **Phase 2 — Safety & Undo:** Permission modes (`read-only`, `ask`, `auto`), backup snapshots & `/undo`, blocklist, path lock, loop breaker.
- **Phase 3 — Multi-Model Resilience:** 3-tier fuzzy `edit_file`, read-before-edit guard, shell output truncation, `search_code`.
- **Phase 4 — Memory, Context & Cost:** Auto-load `AGENTS.md`, cache-friendly prompt layout, token/cost tracking, auto-compaction.
- **Phase 5 — Differentiators:** Role-based model routing and `429` rate-limit failover.
- **Phase 6 — Polish & Productization:** Ink TUI, first-run wizard (`~/.woopla/config.json`), npm packaging (`woopla-studio`).

## License
[MIT](./LICENSE) © 2026 krharshvardhan
