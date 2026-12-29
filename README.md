# Woopla Studio

A zero-cost, local-first, model-agnostic AI coding agent CLI (`woopla`) built with Node.js, TypeScript, Ink, and the Vercel AI SDK.

Runs 100% locally with Bring Your Own Key (BYOK) and pre-configured support for free-tier and OpenAI-compatible endpoints (Google AI Studio / Gemini, OpenRouter `:free`, Groq, local Ollama), plus optional commercial providers (Anthropic Claude, OpenAI GPT).

No paid servers. No cloud databases. No telemetry.

## Quickstart

```bash
# Install dependencies & build
npm install
npm run build

# Link globally as `woopla`
npm link

# Copy environment template and add only the keys you use
cp .env.example .env

# Run inside any repository (launches first-run setup wizard automatically)
woopla
```

Or run directly with flags:

```bash
woopla --model gemini --mode ask     # Interactive Ink TUI
woopla --plain gemini                # Plain readline mode (CI / piped stdin)
woopla --model ollama --mode auto    # Local Ollama in auto mode
woopla --help                        # Full CLI usage
```

## Supported Providers

| Provider | Flag | Tier | Default Model | Env Variable |
| --- | --- | --- | --- | --- |
| Google AI Studio (Gemini) | `gemini` | Free tier | `gemini-2.5-flash` | `GEMINI_API_KEY` |
| Groq | `groq` | Free tier | `llama-3.3-70b-versatile` | `GROQ_API_KEY` |
| OpenRouter | `openrouter` | `:free` tier | `meta-llama/llama-3.3-70b-instruct:free` | `OPENROUTER_API_KEY` |
| Ollama (Local) | `ollama` | Local / Free | `qwen2.5-coder:7b` | `OLLAMA_BASE_URL` |
| Anthropic Claude | `claude` | Commercial | `claude-sonnet-4-20250514` | `ANTHROPIC_API_KEY` |
| OpenAI GPT | `gpt` | Commercial | `gpt-4o-mini` | `OPENAI_API_KEY` |

## CLI Flags

- `-m, --model <provider>` — Select active provider (`gemini | claude | gpt | openrouter | groq | ollama`).
- `--mode <mode>` — Execution mode (`read-only | ask | auto`, default: `ask`).
- `--plain` — Use plain `readline` mode instead of the Ink TUI (also used automatically in non-TTY / piped environments).
- `-v, --version` — Print version and exit.
- `-h, --help` — Show help message.

## Slash Commands

- `/undo` — Restore the last edited file from `.agent-backup/`.
- `/cost` — Show session token usage, estimated cost, context %, and tool calls.
- `/compact` — Summarize older turns into a structured memory note to free context.
- `/models` — Show role-based model routing (`planner`, `explorer`, `coder`, `summarizer`) and the active fallback chain.
- `/model <role> <provider>` — Hot-swap a role's provider mid-session without restarting.
- `/setup` — Re-run the setup wizard and update `~/.woopla/config.json`.
- `/clear` — Clear conversation history and read-before-edit tracking.
- `/exit`, `exit`, `quit` — Exit Woopla Studio.

## Key Features

- **Safety & Undo:** `read-only` / `ask` / `auto` modes, hard blocklist (`.env`, `.env.*` except `.env.example`, `.ssh/`, `.git/config`, `*.pem`, `id_rsa`), workspace path-traversal & symlink lock, hidden `.agent-backup/` snapshots with `/undo`, and a 3-strike loop breaker.
- **Multi-Model Resilience:** 3-tier fuzzy `edit_file` (exact → whitespace/EOL/indent-normalized → closest-line hint error), read-before-edit guard, head/tail shell output truncation (`8,000` char cap), and fast `search_code`.
- **Memory, Context & Cost:** Auto-loads target repo `AGENTS.md` into a cache-friendly static system prompt, tracks live tokens/costs, and auto-compacts at ~75% context usage.
- **Routing & Failover:** Role-based routing (`planner`, `explorer`, `coder`, `summarizer`) and automatic capped `429` rate-limit failover across configured providers.
- **Terminal UI:** Ink + React UI with compact header, collapsible tool rows (`Ctrl+O`), colored inline diffs (`+` / `-`), and flicker-free `y/n` approval prompts.

## License

[MIT](./LICENSE) © 2026 krharshvardhan
