# MyAgents

A generalized, autonomous multi-agent team hub that runs **locally on Node.js 20+** or deploys directly to **Vercel** and **Cloudflare Workers**.

- **First-Time Setup Wizard**: Choose how many agents you want, define each agent's aim, and pick your AI provider & tier — or skip to start immediately with the **Default 4 Agents**.
- **Default 4 Agents**:
  - 🧭 **Chief** (`@chief`): Team lead with **complete authority** — orchestrates any request, delegates to teammates, hires new specialist agents dynamically, or executes directly.
  - 🔭 **Scout** (`@scout`): Universal researcher & analyst — searches/fetches links, compares options, and delivers crisp briefs.
  - 🛠️ **Maker** (`@maker`): Universal builder & executor — writes code, drafts content, creates tools/scripts, and ships complete deliverables.
  - 🤪 **Buzz** (`@buzz`): Fun team commentator — reacts to **every action** and chat message with 1–2 upbeat, witty, strictly non-hurting sentences.
- **Do Anything Without Refusals**: Agents act as dedicated autonomous sub-agents that fulfill any user request instead of punting or refusing due to narrow role boundaries.
- **6 AI Providers + Local CLIs**:
  - **Google Gemini** (`GEMINI_API_KEY`) — Free tier (used by Google for model training) & Paid tier
  - **OpenRouter** (`OPENROUTER_API_KEY`) — Free `:free` models (may train/log) & Paid models
  - **NVIDIA NIM** (`NVIDIA_API_KEY`) — Free developer credits & Paid NIM
  - **OpenAI** (`OPENAI_API_KEY`) — Paid API & complimentary data-sharing credits
  - **Anthropic** (`ANTHROPIC_API_KEY`) — Commercial API
  - **DeepSeek** (`DEEPSEEK_API_KEY`) — Low-cost API
  - **Local CLIs**: `claude` (Claude Code) and `agy` (Antigravity CLI) when running locally
- **Cost Controls**: Server-enforced output token cap (default **8192 / 8K tokens**, configurable via `MYAGENTS_MAX_OUTPUT_TOKENS` and Settings) plus turn/hop limits.

## Quick Start (Local)

```bash
node hub/server.mjs
```

Or double-click `start-hub.cmd` on Windows. Opens `http://127.0.0.1:8790` with the First-Time Setup Wizard.

## Deploy to Vercel

1. Push this repository to GitHub (or import it directly in Vercel).
2. In **Project Settings → Environment Variables**, add at least one API key (for example `GEMINI_API_KEY` or `OPENROUTER_API_KEY`), plus optionally:
   - `MYAGENTS_PROVIDER` (`gemini`, `openrouter`, `nvidia`, `openai`, `anthropic`, or `deepseek`)
   - `MYAGENTS_TIER` (`free` or `paid`)
   - `MYAGENTS_MAX_OUTPUT_TOKENS` (`8192` default)
   - `MYAGENTS_ACCESS_KEY` (recommended password to protect public deployments)
   - `KV_REST_API_URL` / `KV_REST_API_TOKEN` (optional Upstash/Vercel KV for cross-device persistence; without KV, browser localStorage sync works out of the box)
3. Deploy — Vercel uses `vercel.json` (`hub/public` static assets + `api/index.mjs` serverless API).

## Deploy to Cloudflare Workers

1. Set your API key secret(s):
   ```bash
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put MYAGENTS_ACCESS_KEY
   ```
2. Optionally create a KV namespace and add its ID to `wrangler.toml` under `[[kv_namespaces]]` (`binding = "MYAGENTS_KV"`).
3. Deploy:
   ```bash
   npx wrangler deploy
   ```

## Tests

```bash
node --test "hub/tests/*.test.mjs"
```
