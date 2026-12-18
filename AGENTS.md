# MyAgents: guide for AI sessions opened in this folder

This folder is the **MyAgents** generalized multi-agent system:
- Local hub (`hub/server.mjs`, `http://127.0.0.1:8790`) with file-backed tasks, chat rooms, CLI runners (`claude`, `agy`, `opencode`, `codex`, `gemini-cli`, `copilot`, `aider`), and 7 HTTP API providers (`groq`, `gemini`, `openrouter`, `nvidia`, `openai`, `anthropic`, `deepseek`).
- Cloud/serverless adapters (`hub/cloud-handler.mjs`, `api/index.mjs` for Vercel, `cloudflare/worker.mjs` + `wrangler.toml` for Cloudflare Workers).

## Default Team
- `chief` (🧭): Complete authority team lead. Coordinates, executes directly, delegates, and hires new specialist agents dynamically.
- `scout` (🔭): Universal researcher & analyst.
- `maker` (🛠️): Universal builder & executor.
- `buzz` (🤪): Constructive counter-voice who challenges assumptions and reacts to `#team` actions with sharp, warm, non-hurting wit.

## CLI Commands (when local hub is running)
```
node hub/cli.mjs say "<message>"
node hub/cli.mjs room team
node hub/cli.mjs add "<task>" --agent chief
node hub/cli.mjs status
```

## Platform & Tests
- Core engine: `hub/` (zero external npm dependencies, Node.js 20+).
- Provider adapters & 8K output cap: `hub/providers.mjs`.
- Generalized defaults & setup: `hub/defaults.mjs`, `hub/scaffold.mjs`.
- Tests: `node --test "hub/tests/*.test.mjs"`.
