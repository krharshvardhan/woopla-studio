# Woopla Studio

A zero-cost, local-first, model-agnostic AI coding agent CLI (`woopla`) built with Node.js, TypeScript, Ink, and the Vercel AI SDK.

Runs 100% locally with one-click **OpenRouter OAuth PKCE** login, auto-detected **local Ollama** models (`[LOCAL - FREE]`), and Bring Your Own Key (BYOK) support for Google AI Studio / Gemini, Groq, Anthropic Claude, and OpenAI GPT.

No paid servers. No cloud databases. No telemetry.

## Quickstart

Install globally with one command:

```bash
npm install -g woopla-studio
```

Run inside any repository (launches the numbered first-run setup wizard automatically):

```bash
woopla
```

Or run via `npx` without installing globally:

```bash
npx -p woopla-studio woopla --help
```

Or run with flags:

```bash
woopla --model openrouter --mode ask   # Interactive Ink TUI (default)
woopla --model ollama --mode auto      # Local Ollama in auto mode
woopla --plain gemini                  # Plain readline mode (CI / piped stdin)
woopla --help                          # Full CLI usage
```

### First-Run Setup Wizard

On first run (or anytime with `/setup`), Woopla Studio launches a numbered wizard and stores your preferences locally at `~/.woopla/config.json`:

1. **Sign in with OpenRouter** — One-click browser **OAuth PKCE** flow (`http://localhost:4321/callback`, with automatic free-port fallback). No manual API key copy-paste or backend required; the returned key is saved locally (`mode 0o600`).
2. **Use Local Ollama** — Automatically probes `http://localhost:11434/api/tags` and lists installed models as zero-login **`[LOCAL - FREE]`** options.
3. **Enter an API key manually** — Optional BYOK setup for Gemini, Groq, Claude, or GPT.

### Free Models & Rate Limits

- By default, OpenRouter uses **`openrouter/free`**, which dynamically routes to currently available zero-cost models. `/models` also fetches live free models (`pricing.prompt === "0"` and `pricing.completion === "0"`) from OpenRouter and tags every option clearly as `[FREE]`, `[LOCAL - FREE]`, or `[PAID - BYOK]`.
- OpenRouter's free tier enforces **daily and per-minute rate limits** that can return HTTP `429`. Woopla Studio handles this with automatic capped failover across your configured fallback chain.
- For **unlimited, offline, zero-rate-limit** coding, **local Ollama** (`[LOCAL - FREE]`) is the recommended fallback.

## Supported Providers

| Provider | Flag | Badge | Default Model | Auth / Env Variable |
| --- | --- | --- | --- | --- |
| OpenRouter | `openrouter` | `[FREE]` | `openrouter/free` | OAuth PKCE (`/setup`) or `OPENROUTER_API_KEY` |
| Ollama (Local) | `ollama` | `[LOCAL - FREE]` | `qwen2.5-coder:7b` | Zero login (`OLLAMA_BASE_URL`) |
| Google AI Studio (Gemini) | `gemini` | `[FREE]` | `gemini-2.5-flash` | `GEMINI_API_KEY` |
| Groq | `groq` | `[FREE]` | `llama-3.3-70b-versatile` | `GROQ_API_KEY` |
| Anthropic Claude | `claude` | `[PAID - BYOK]` | `claude-sonnet-4-20250514` | `ANTHROPIC_API_KEY` |
| OpenAI GPT | `gpt` | `[PAID - BYOK]` | `gpt-4o-mini` | `OPENAI_API_KEY` |

## CLI Flags

- `-m, --model <provider>` — Select active provider (`openrouter | ollama | gemini | groq | claude | gpt`).
- `--mode <mode>` — Execution mode (`read-only | ask | auto`, default: `ask`).
- `--plain` — Use plain `readline` mode instead of the Ink TUI (also used automatically in non-TTY / piped environments).
- `-v, --version` — Print version and exit.
- `-h, --help` — Show help message.

## Slash Commands

- `/models` — Show role-based routing (`planner`, `explorer`, `coder`, `summarizer`), live OpenRouter `[FREE]` models, auto-detected Ollama `[LOCAL - FREE]` models, and the active fallback chain.
- `/model <role> <provider>` — Hot-swap a role's provider mid-session without restarting.
- `/undo` — Restore the last edited file from `.agent-backup/`.
- `/cost` — Show session token usage, estimated cost, context %, and tool calls.
- `/compact` — Summarize older turns into a structured memory note to free context.
- `/setup` — Re-run the setup wizard and update `~/.woopla/config.json`.
- `/clear` — Clear conversation history and read-before-edit tracking.
- `/exit`, `exit`, `quit` — Exit Woopla Studio.

## Key Features

- **Safety & Undo:** `read-only` / `ask` / `auto` modes, hard blocklist (`.env`, `.env.*` except `.env.example`, `.ssh/`, `.git/config`, `*.pem`, `id_rsa`), workspace path-traversal & symlink lock, hidden `.agent-backup/` snapshots with `/undo`, and a 3-strike loop breaker.
- **Multi-Model Resilience:** 3-tier fuzzy `edit_file` (exact → whitespace/EOL/indent-normalized → closest-line hint error), read-before-edit guard, head/tail shell output truncation (`8,000` char cap), and fast `search_code`.
- **Memory, Context & Cost:** Auto-loads target repo `AGENTS.md` into a cache-friendly static system prompt, tracks live tokens/costs, and auto-compacts at ~75% context usage.
- **Routing & Failover:** Role-based routing (`planner`, `explorer`, `coder`, `summarizer`) and automatic capped `429` rate-limit failover across configured providers.
- **Terminal UI:** Ink + React UI with compact header, collapsible tool rows (`Ctrl+O`), colored inline diffs (`+` / `-`), and flicker-free `y/n` approval prompts.

## Developing from Source

```bash
npm install
npm run build
npm link
```

## License

[MIT](./LICENSE) © 2026 krharshvardhan
