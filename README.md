# MyAgents

[![CI](https://github.com/kprsnt2/MyAgents/actions/workflows/ci.yml/badge.svg)](https://github.com/kprsnt2/MyAgents/actions/workflows/ci.yml)

**MyAgents** is a zero-dependency, generalized multi-agent team hub that runs **locally on Node.js 20+** or deploys directly to **Vercel** and **Cloudflare Workers**.

Chat with your agents in `#team` or private DMs, assign tasks, let **Chief** delegate and hire new specialist agents dynamically, and have **Buzz** react to every action with warm, upbeat humor.

---

## One-Click Cloud Deploy

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fkprsnt2%2FMyAgents&env=GROQ_API_KEY,MYAGENTS_PROVIDER,MYAGENTS_TIER,MYAGENTS_MAX_OUTPUT_TOKENS,MYAGENTS_ACCESS_KEY&envDescription=Add%20at%20least%20one%20AI%20provider%20API%20key%20and%20an%20optional%20access%20password.&project-name=myagents&repository-name=MyAgents)
[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Fkprsnt2%2FMyAgents)

> **Important for public deployments:** Set `MYAGENTS_ACCESS_KEY` in your Vercel or Cloudflare environment variables so strangers cannot access your hub or spend your API quota.

---

## Core Features

- **First-Time Setup Wizard**: On first launch, choose **how many agents** you want (1–16), set each agent's **name, icon, and aim**, pick your **AI provider & tier**, and set cost limits — or click **Skip & Use Default 4 Agents** to start immediately.
- **Default 4 Agents** (created automatically if you skip customization):
  | Agent | Handle | Role & Authority |
  |---|---|---|
  | 🧭 **Chief** | `@chief` | **Complete authority team lead.** Orchestrates any request, delegates tasks to teammates, hires new specialist sub-agents dynamically, or executes directly. |
  | 🔭 **Scout** | `@scout` | **Universal researcher & analyst.** Searches/fetches links, analyzes documents, compares options, and writes evidence-backed briefs. |
  | 🛠️ **Maker** | `@maker` | **Universal builder & executor.** Writes code, scripts, drafts, plans, and deliverables. |
  | 🤪 **Buzz** | `@buzz` | **Constructive counter-voice.** Counters proposals and replies in `#team` by spotting blind spots, trade-offs, and edge cases in 1–2 sharp, warm, non-hurting sentences. |
- **Autonomous Can-Do Sub-Agents**: Agents fulfill requests directly without artificial role refusals. If an external step genuinely requires your personal login/payment/click, they complete 100% of the preparation and note the final step under `Your move:`.
- **Cost Protection (8K Output Cap)**: Every API call enforces `MYAGENTS_MAX_OUTPUT_TOKENS` (default **`8192`** tokens, configurable lower in Settings or deployment env) plus tool-turn (`MYAGENTS_MAX_TURNS`) and chat-hop limits.
- **Zero External NPM Dependencies**: Pure Node.js 20+ and Web Standards (`fetch`, `Request`, `Response`, `crypto.subtle`).

---

## Supported AI Providers (Free & Paid Tiers)

Add one or more provider API keys in your deployment environment variables (or locally in **Settings → AI Providers**).

| Provider | Env Variable | Free Tier Option | Paid Tier Option | Data & Training Notes |
|---|---|---|---|---|
| **Groq** *(default)* | `GROQ_API_KEY` | `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`, `qwen/qwen3-32b` | `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`, `qwen/qwen3-32b` | **Free tier:** Rate-limited; review Groq privacy terms before sending secrets. **Paid/Enterprise:** Commercial API privacy / ZDR options. |
| **Google Gemini** | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | `gemini-flash-latest`, `gemini-3.5-flash-lite`, `gemini-2.5-flash`, `gemini-2.5-pro` | `gemini-flash-latest`, `gemini-3.5-flash-lite`, `gemini-2.5-flash`, `gemini-2.5-pro` | **Free tier:** Google uses AI Studio free prompts/outputs for product improvement & training. **Paid tier:** Not used for training. |
| **OpenRouter** | `OPENROUTER_API_KEY` | `:free` models (`llama-3.3-70b-instruct:free`, `deepseek-chat-v3-0324:free`, etc.) | Any paid OpenRouter model (`openai/gpt-4.1-mini`, `anthropic/claude-sonnet-4`, etc.) | **Free tier:** `:free` upstream endpoints frequently log and train on prompts. **Paid tier:** Follows commercial/ZDR policies. |
| **NVIDIA NIM** | `NVIDIA_API_KEY` | Developer trial credits (`meta/llama-3.3-70b-instruct`, `qwen/qwen2.5-coder-32b-instruct`, `deepseek-ai/deepseek-r1`) | NVIDIA NIM Production / Enterprise | **Free tier:** Developer preview endpoints may log telemetry/prompts. **Paid/Enterprise:** Private boundary. |
| **OpenAI** | `OPENAI_API_KEY` | Complimentary eval credits (opt-in data sharing) | `gpt-4.1-mini`, `gpt-4.1`, `gpt-4o-mini`, `gpt-4o`, `o4-mini` | **Free credits:** Require opting in to share data for training. **Paid API:** Not used for training by default. |
| **Anthropic** | `ANTHROPIC_API_KEY` | Limited starter credits only | `claude-sonnet-4-5`, `claude-haiku-4-5`, `claude-opus-4-1` | **Commercial API:** Prompts & outputs are not used for training by default. |
| **DeepSeek** | `DEEPSEEK_API_KEY` | Trial credits / low-cost | `deepseek-chat`, `deepseek-reasoner` | **Standard API:** Check DeepSeek privacy terms if strict zero-data-retention is required. |
| **Local CLIs** *(local only)* | — | Uses local CLI auth | Uses local CLI auth | `claude`, `agy`, `opencode`, `codex`, `gemini-cli` (`gemini`), `copilot`, and `aider` are supported when running locally. |

> **Tip:** Never paste passwords, private keys, or sensitive personal secrets when using Free tiers.

---

## Deployment Guides

### 1. Run Locally (Windows / macOS / Linux)

Requires **Node.js 20+**. No `npm install` is needed.

```bash
git clone https://github.com/kprsnt2/MyAgents.git
cd MyAgents
node hub/server.mjs
```

On Windows, you can also double-click `start-hub.cmd`.

- Opens `http://127.0.0.1:8790` with the First-Time Setup Wizard.
- API keys entered in the local UI are saved only in `data/secrets.json` (gitignored).
- Local mode also supports CLI usage:
  ```bash
  node hub/cli.mjs say "@chief Plan a weekend project"
  node hub/cli.mjs room team
  node hub/cli.mjs add "Build a script to rename photos" --agent maker
  node hub/cli.mjs status
  ```
- Optional local features in **Settings**: LAN/phone access, Cloudflare quick tunnel (`cloudflared`), Telegram bot bridge, and local git commit history.

---

### 2. Deploy on Vercel

Vercel serves `hub/public/` via CDN and runs `/api/*` through `api/index.mjs` (configured in `vercel.json` with a 60s function timeout).

1. Click **Deploy with Vercel** above, or go to **Vercel → Add New Project → Import** your fork of `MyAgents`.
2. Open **Project Settings → Environment Variables** and add:
   - At least one API key, e.g. `GROQ_API_KEY` or `GEMINI_API_KEY`
   - `MYAGENTS_PROVIDER` (e.g. `groq`, `gemini`, `openrouter`, `nvidia`, `openai`, `anthropic`, `deepseek`)
   - `MYAGENTS_TIER` (`free` or `paid`)
   - `MYAGENTS_MAX_OUTPUT_TOKENS` (`8192` default — lower e.g. `2048` or `4096` to reduce costs)
   - `MYAGENTS_ACCESS_KEY` (recommended password to lock public access)
3. **Optional Persistence (Recommended for multi-device sync):**
   - Without a database, MyAgents works out of the box by persisting workspace state in your browser's `localStorage` and syncing automatically on reconnect.
   - To persist state server-side across devices, attach **Upstash Redis / Vercel KV** (`KV_REST_API_URL` and `KV_REST_API_TOKEN` or `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`).
4. Click **Deploy** and open your `.vercel.app` URL to complete the Setup Wizard.

---

### 3. Deploy on Cloudflare Workers

Cloudflare Workers serves `hub/public/` via `[assets]` and routes `/api/*` to `cloudflare/worker.mjs` (configured in `wrangler.toml`).

1. Authenticate Wrangler and clone your repo:
   ```bash
   git clone https://github.com/kprsnt2/MyAgents.git
   cd MyAgents
   npx wrangler login
   ```
2. Add your API key(s) and optional access password as Cloudflare secrets:
   ```bash
   npx wrangler secret put GROQ_API_KEY
   npx wrangler secret put MYAGENTS_ACCESS_KEY
   ```
   *(You can also set `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `NVIDIA_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `DEEPSEEK_API_KEY` via `wrangler secret put` or the Cloudflare Dashboard → **Workers & Pages → Settings → Variables and Secrets**.)*
3. **Optional Persistence (Recommended for multi-device sync):**
   Create a KV namespace and add it to `wrangler.toml`:
   ```bash
   npx wrangler kv namespace create MYAGENTS_KV
   ```
   Uncomment the `[[kv_namespaces]]` block in `wrangler.toml` and paste your namespace `id`:
   ```toml
   [[kv_namespaces]]
   binding = "MYAGENTS_KV"
   id = "your-kv-namespace-id"
   ```
   *(Without KV, browser `localStorage` sync still works out of the box.)*
4. Deploy:
   ```bash
   npx wrangler deploy
   ```
   *(If using **Cloudflare Dashboard Git Integration**: set **Build command** = empty, **Deploy command** = `npx wrangler deploy`, and **Root directory** = `/`.)*

---

### 4. Host / Share Your Own Copy on GitHub

1. Fork or use `https://github.com/kprsnt2/MyAgents` as your template.
2. `.gitignore` already excludes `data/`, `.env*`, `agents/_retired/`, `shared/me.md`, and local runtime directories so personal profiles and API keys are never pushed.
3. GitHub Actions CI (`.github/workflows/ci.yml`) automatically runs the test suite on pushes and pull requests.

---

## Environment Variables Reference

See `.env.example` for a copy-ready template:

| Variable | Default | Description |
|---|---|---|
| `MYAGENTS_PROVIDER` | Auto-detected / `groq` | Default provider (`groq`, `gemini`, `openrouter`, `nvidia`, `openai`, `anthropic`, `deepseek`) |
| `MYAGENTS_TIER` | `free` | Default tier (`free` or `paid`) |
| `MYAGENTS_MODEL` | Provider default | Optional default model ID override |
| `MYAGENTS_MAX_OUTPUT_TOKENS` | `8192` | Max output tokens per agent response (cost guard) |
| `MYAGENTS_MAX_OUTPUT_CAP` | `8192` | Hard server ceiling on output tokens (cannot be raised above this in UI) |
| `MYAGENTS_MAX_TURNS` | `6` | Max tool-calling turns per task run |
| `MYAGENTS_ACCESS_KEY` | *(empty)* | Optional password required to sign in to cloud deployments |
| `GROQ_API_KEY` | — | Groq API key (default provider) |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | — | Google Gemini API key |
| `OPENROUTER_API_KEY` | — | OpenRouter API key |
| `NVIDIA_API_KEY` | — | NVIDIA NIM API key |
| `OPENAI_API_KEY` | — | OpenAI API key |
| `ANTHROPIC_API_KEY` | — | Anthropic API key |
| `DEEPSEEK_API_KEY` | — | DeepSeek API key |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | — | Optional Upstash / Vercel KV REST credentials |

---

## Folder Structure

```text
api/index.mjs             Vercel Serverless Function entrypoint
cloudflare/worker.mjs     Cloudflare Workers entrypoint
hub/
  cloud-handler.mjs       Stateless/KV serverless API + agent loop
  providers.mjs           7 API provider adapters + 8K output cap
  defaults.mjs            Default 4 agents, manuals, modes, setup config builder
  server.mjs              Local Node.js HTTP + SSE server
  worker.mjs              Local task queue runner (CLI + API providers)
  conversation.mjs        #team & DM chat engine + Buzz action commentary
  scaffold.mjs            Dynamic agent creation & local setup scaffolding
  public/                 Zero-build web UI (Setup Wizard, Chat, Tasks, Settings)
  tests/                  Unit & integration tests
agents/                   Default 4 agent workspaces (chief, scout, maker, buzz)
vercel.json               Vercel routing & static assets config
wrangler.toml             Cloudflare Workers & Assets config
.env.example              Deployment environment variables template
```

## Running Tests

```bash
node --test "hub/tests/*.test.mjs"
```
