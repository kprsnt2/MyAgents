// Cloud/Serverless runtime handler for MyAgents (Vercel Serverless Functions & Cloudflare Workers).
// Uses zero Node-only fs/child_process APIs; relies strictly on Web Standards (Request, Response, fetch, crypto.subtle).
import {
  PROVIDERS,
  API_PROVIDER_IDS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  BUZZ_MAX_OUTPUT_TOKENS,
  isApiProvider,
  resolveApiKey,
  resolveMaxOutputTokens,
  resolveAgentModel,
  defaultModelFor,
  providerStatusSummary,
  runAgentLoop,
  safeWebFetch,
  timingSafeEqualStr,
} from './providers.mjs';
import {
  DEFAULT_TEAM_NAME,
  DEFAULT_ME_TEMPLATE,
  STANDING_RULES,
  parseStatus,
  buildTeamConfig,
  buildManual,
  buildModes,
  buildAgentConfigEntry,
  slugifyAgentKey,
} from './defaults.mjs';
import { route, inferMode, titleFor } from './router.mjs';

const VERSION = '0.2.0';
const MAX_STORED_MESSAGES = 120;
const MAX_STORED_TASKS = 80;

// Warm in-memory fallback when no KV/Upstash binding is configured
let memoryState = null;

function nowIso() {
  return new Date().toISOString();
}

function uid(prefix = 'id') {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function truncate(s, n) {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, Math.max(0, n - 1)) + '…' : str;
}

const CLOUD_DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const CLOUD_CHAT_MAX_OUTPUT_TOKENS = 1024;
const CLOUD_BUZZ_MAX_OUTPUT_TOKENS = 300;
const CLOUD_BUZZ_REASONING_MAX_OUTPUT_TOKENS = 450;
const CLOUD_DEFAULT_MAX_TURNS = 4;

function detectDefaultProvider(env = {}) {
  if (env.MYAGENTS_PROVIDER && isApiProvider(env.MYAGENTS_PROVIDER)) return env.MYAGENTS_PROVIDER;
  for (const id of API_PROVIDER_IDS) {
    if (resolveApiKey(id, { env }).key) return id;
  }
  return 'groq';
}

export function createInitialCloudState(env = {}) {
  const provider = detectDefaultProvider(env);
  const tier = env.MYAGENTS_TIER === 'paid' ? 'paid' : 'free';
  const model = env.MYAGENTS_MODEL || '';
  const maxOutputTokens = resolveMaxOutputTokens(env.MYAGENTS_MAX_OUTPUT_TOKENS || CLOUD_DEFAULT_MAX_OUTPUT_TOKENS, env);
  const built = buildTeamConfig({
    teamName: DEFAULT_TEAM_NAME,
    provider,
    tier,
    model,
    runner: provider,
    maxOutputTokens,
    useDefaults: true,
    setupCompleted: false,
  });
  built.provider.max_turns = Math.max(1, Math.min(20, Number(env.MYAGENTS_MAX_TURNS) || CLOUD_DEFAULT_MAX_TURNS));
  built.chat.max_agent_hops = 2;
  const specs = built._specs || [];
  delete built._specs;

  const files = {};
  for (const spec of specs) {
    files[spec.key] = {
      'AGENTS.md': buildManual(spec),
      'modes.md': buildModes({ isChief: spec.isChief, isBuzz: spec.isBuzz }),
      'lessons.md': `# Lessons (${spec.name}'s journal)\n\n`,
    };
  }

  const rooms = [
    { id: 'team', name: 'team', kind: 'team', messages: [] },
    ...Object.entries(built.agents).map(([k, a]) => ({ id: `dm-${k}`, name: a.name || k, kind: 'dm', agent: k, messages: [] })),
  ];
  rooms[0].messages.push({
    id: uid('m'),
    room: 'team',
    from: 'hub',
    kind: 'system',
    at: nowIso(),
    text: `👋 **Welcome to ${built.setup.team_name}.** Your 4 default agents (Chief, Scout, Maker, Buzz) are ready — or run the Setup Wizard to customize count, aims, and API providers.`,
  });

  return {
    version: VERSION,
    config: built,
    meText: DEFAULT_ME_TEMPLATE,
    rooms,
    tasks: [],
    files,
  };
}

// ---------------------------------------------------------------- Storage (KV / Upstash / Memory)

function migrateLegacyModels(state, env = {}) {
  const c = state?.config;
  if (!c) return state;
  // Clear legacy baked-in gemini-2.5-flash defaults so env MYAGENTS_MODEL or gemini-flash-latest takes effect.
  if (c.provider?.model === 'gemini-2.5-flash') c.provider.model = '';
  for (const a of Object.values(c.agents || {})) {
    if (a && a.model === 'gemini-2.5-flash') a.model = '';
  }
  if (env.MYAGENTS_MODEL && c.provider && !c.provider.model) {
    c.provider.model = String(env.MYAGENTS_MODEL).trim();
  }
  return state;
}

async function loadCloudState(env = {}) {
  const key = 'myagents:workspace:v1';
  if (env.MYAGENTS_KV && typeof env.MYAGENTS_KV.get === 'function') {
    try {
      const saved = await env.MYAGENTS_KV.get(key, 'json');
      if (saved && saved.config?.agents) return migrateLegacyModels(saved, env);
    } catch {}
  }
  const restUrl = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const restToken = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (restUrl && restToken) {
    try {
      const r = await fetch(`${restUrl.replace(/\/$/, '')}/get/${encodeURIComponent(key)}`, {
        headers: { authorization: `Bearer ${restToken}` },
      });
      if (r.ok) {
        const d = await r.json();
        if (d?.result) {
          const parsed = typeof d.result === 'string' ? JSON.parse(d.result) : d.result;
          if (parsed?.config?.agents) return migrateLegacyModels(parsed, env);
        }
      }
    } catch {}
  }
  if (!memoryState) memoryState = createInitialCloudState(env);
  return migrateLegacyModels(memoryState, env);
}

async function saveCloudState(state, env = {}) {
  // Trim old messages/tasks to keep payload compact for KV & browser sync
  for (const r of state.rooms || []) {
    if (Array.isArray(r.messages) && r.messages.length > MAX_STORED_MESSAGES) {
      r.messages = r.messages.slice(-MAX_STORED_MESSAGES);
    }
  }
  if (Array.isArray(state.tasks) && state.tasks.length > MAX_STORED_TASKS) {
    state.tasks = state.tasks.slice(0, MAX_STORED_TASKS);
  }
  memoryState = state;
  const key = 'myagents:workspace:v1';
  const json = JSON.stringify(state);
  if (env.MYAGENTS_KV && typeof env.MYAGENTS_KV.put === 'function') {
    await env.MYAGENTS_KV.put(key, json).catch(() => {});
  }
  const restUrl = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const restToken = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (restUrl && restToken) {
    await fetch(`${restUrl.replace(/\/$/, '')}/set/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${restToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(json),
    }).catch(() => {});
  }
  return state;
}

function hasKvConfigured(env = {}) {
  return !!(env.MYAGENTS_KV || ((env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL) && (env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN)));
}

// ---------------------------------------------------------------- Auth (optional MYAGENTS_ACCESS_KEY)

async function hmacHex(secret, value) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(value));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const AUTH_MAX_AGE_MS = 30 * 86400000;

async function isAuthorized(req, env = {}) {
  const accessKey = String(env.MYAGENTS_ACCESS_KEY || '').trim();
  if (!accessKey) return true;
  const headerKey = String(req.headers.get('x-access-key') || '').trim();
  if (headerKey && timingSafeEqualStr(headerKey, accessKey)) return true;
  const cookie = parseCookies(req.headers.get('cookie')).myagents_auth;
  if (!cookie) return false;
  const [payload, sig] = cookie.split('.');
  if (!payload || !sig) return false;
  const m = payload.match(/^ok_(\d+)$/);
  if (!m) return false;
  const age = Date.now() - Number(m[1]);
  if (!Number.isFinite(age) || age < -60000 || age > AUTH_MAX_AGE_MS) return false;
  const expected = await hmacHex(accessKey, payload);
  return timingSafeEqualStr(sig, expected);
}

// ---------------------------------------------------------------- Helpers

function jsonRes(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function agentsInfo(state) {
  const c = state.config;
  return Object.entries(c.agents || {}).map(([key, a]) => ({
    key,
    name: a.name || key,
    icon: a.icon || '🤖',
    tagline: a.tagline || '',
    runner: a.runner || c.provider?.default || 'groq',
    runners_allowed: a.runners_allowed || API_PROVIDER_IDS,
    provider: a.provider || c.provider?.default || 'groq',
    model: a.model || '',
    max_output_tokens: a.max_output_tokens || c.provider?.max_output_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
    max_minutes: a.max_minutes || 20,
    key_files: a.key_files || ['lessons.md'],
    dir: `agents/${key}`,
    modes: [
      { key: 'task', label: 'Task', hint: 'Do a task' },
      { key: 'research', label: 'Research', hint: 'Research & analyze' },
      { key: 'build', label: 'Build', hint: 'Write code or deliverables' },
      { key: 'chat', label: 'Chat', hint: 'Ask anything' },
    ],
    busy: false,
    evolve_auto: a.evolve?.auto !== false,
    chime_in: !!a.chime_in,
    can_hire: !!a.can_hire,
  }));
}

function roomsSummary(state) {
  return (state.rooms || [])
    .filter((r) => r.kind !== 'dm' || state.config.agents[r.agent])
    .map((r) => {
      const lastMsg = r.messages?.[r.messages.length - 1];
      return {
        id: r.id,
        name: r.name,
        kind: r.kind,
        agent: r.agent,
        last: lastMsg ? { id: lastMsg.id, at: lastMsg.at, from: lastMsg.from, kind: lastMsg.kind, preview: truncate(lastMsg.text, 140) } : null,
      };
    });
}

function publicState(state, env, { includeCloud = false } = {}) {
  const c = state.config;
  return {
    version: VERSION,
    root: 'cloud',
    runtime: {
      mode: 'cloud',
      has_kv: hasKvConfigured(env),
      auth_required: !!String(env.MYAGENTS_ACCESS_KEY || '').trim(),
      max_output_cap: resolveMaxOutputTokens(env.MYAGENTS_MAX_OUTPUT_CAP || env.MYAGENTS_MAX_OUTPUT_TOKENS, env),
    },
    setup: c.setup || { completed: false, team_name: DEFAULT_TEAM_NAME },
    provider: c.provider || { default: detectDefaultProvider(env), tier: 'free', model: '', max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS, max_turns: 6 },
    providers: providerStatusSummary({ env }),
    agents: agentsInfo(state),
    tasks: (state.tasks || []).map(({ activity, messages, ...rest }) => ({
      ...rest,
      runs: rest.runs || [],
    })),
    usage: {},
    queue: { ...(c.queue || {}), running: [] },
    evolve: c.evolve || { auto: true, after_tasks: 8, min_hours: 24 },
    schedules: [],
    notify: { windows_toast: false },
    rooms: roomsSummary(state),
    chat: c.chat || { default_agent: 'chief', max_agent_hops: 4 },
    telegram: { configured: false, enabled: false, running: false },
    git: { repo: false, auto_commit: false },
    usage_hold: null,
    client: { remote: false, cloud: true },
    ...(includeCloud ? { _cloudState: state } : {}),
  };
}

function ensureRoomsExist(state) {
  const rooms = state.rooms || [];
  if (!rooms.some((r) => r.id === 'team')) rooms.unshift({ id: 'team', name: 'team', kind: 'team', messages: [] });
  for (const [k, a] of Object.entries(state.config.agents || {})) {
    if (!rooms.some((r) => r.id === `dm-${k}`)) {
      rooms.push({ id: `dm-${k}`, name: a.name || k, kind: 'dm', agent: k, messages: [] });
    }
  }
  state.rooms = rooms;
}

function sanitizeCloudRelPath(raw) {
  const rel = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!rel || rel.length > 200) return null;
  const segs = rel.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..' || s === '__proto__' || s === 'constructor' || s === 'prototype')) return null;
  return segs.join('/');
}

function isPlainObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ---------------------------------------------------------------- Cloud Agent Execution

async function executeCloudAgent(state, env, { agentKey, prompt, mode = 'task', isChat = false, byokKeys = {}, roomId = 'team' }) {
  const cfg = state.config;
  const agentCfg = cfg.agents[agentKey];
  if (!agentCfg) throw new Error(`Unknown agent "${agentKey}"`);

  const globalProvider = cfg.provider?.default || detectDefaultProvider(env);
  const candidateProvider = isApiProvider(agentCfg.runner) ? agentCfg.runner : isApiProvider(agentCfg.provider) ? agentCfg.provider : globalProvider;
  let providerId = candidateProvider;
  let { key: apiKey } = resolveApiKey(providerId, { env, overrideKey: byokKeys[providerId] });
  if (!apiKey) {
    // Fallback to any configured provider in env or BYOK
    for (const p of API_PROVIDER_IDS) {
      const r = resolveApiKey(p, { env, overrideKey: byokKeys[p] });
      if (r.key) {
        providerId = p;
        apiKey = r.key;
        break;
      }
    }
  }
  if (!apiKey) {
    const envHint = PROVIDERS[candidateProvider]?.envKeys?.[0] || 'GROQ_API_KEY';
    throw new Error(`No API key found for ${candidateProvider}. Add ${envHint} in your Vercel/Cloudflare project deployment settings (or enter a key in Settings).`);
  }

  const tier = cfg.provider?.tier || (env.MYAGENTS_TIER === 'paid' ? 'paid' : 'free');
  const envCap = resolveMaxOutputTokens(env.MYAGENTS_MAX_OUTPUT_CAP || env.MYAGENTS_MAX_OUTPUT_TOKENS, env);
  const teamCap = cfg.provider?.max_output_tokens ? resolveMaxOutputTokens(cfg.provider.max_output_tokens, { ...env, maxOutputCap: envCap }) : envCap;
  const configuredCap = resolveMaxOutputTokens(agentCfg.max_output_tokens || teamCap, { ...env, maxOutputCap: Math.min(envCap, teamCap) });
  const isBuzzAgent = !!(agentCfg.chime_in || agentKey === 'buzz');
  const model = resolveAgentModel({ agentCfg, providerConfig: cfg.provider, providerId, env });
  const effectiveModel = model || defaultModelFor(providerId, tier);
  const isGptOss = providerId === 'groq' && /^openai\/gpt-oss/i.test(effectiveModel);
  const maxOutputTokens = isBuzzAgent
    ? isGptOss
      ? Math.min(Math.min(envCap, teamCap), CLOUD_BUZZ_REASONING_MAX_OUTPUT_TOKENS)
      : Math.min(configuredCap, BUZZ_MAX_OUTPUT_TOKENS, CLOUD_BUZZ_MAX_OUTPUT_TOKENS)
    : isChat
      ? Math.min(configuredCap, CLOUD_CHAT_MAX_OUTPUT_TOKENS)
      : configuredCap;
  const reasoningEffort = isChat || isBuzzAgent ? 'low' : '';

  state.files[agentKey] ||= {};
  const agentFiles = state.files[agentKey];
  const manual = agentFiles['AGENTS.md'] || buildManual({ key: agentKey, name: agentCfg.name, purpose: agentCfg.tagline, isChief: agentKey === 'chief', isBuzz: !!agentCfg.chime_in });

  const teamRoster = Object.entries(cfg.agents)
    .map(([k, a]) => `- @${k} (${a.name || k}${k === agentKey ? ', you' : ''}): ${a.tagline || ''}`)
    .join('\n');

  const chatGuide = isBuzzAgent
    ? [
        `# ${agentCfg.name || 'Buzz'} (@${agentKey}): constructive counter-voice`,
        `Role: ${agentCfg.tagline || 'Counter assumptions and spot blind spots constructively.'}`,
        '- Reply in 1–2 short, punchy sentences. Never give empty cheerleading.',
        '- Surface the sharpest blind spot, edge case, trade-off, or simpler alternative with warm, non-hurting wit.',
        '- If the user sounds stressed or stuck, skip the counter and give crisp, practical encouragement.',
        '- Never @mention other agents.',
      ].join('\n')
    : [
        `# ${agentCfg.name || agentKey} (@${agentKey}) — Cloud Team Chat`,
        `Role: ${agentCfg.tagline || 'Autonomous team agent.'}`,
        '- Reply directly, concisely, and practically (lead with the answer; no filler or local file-path instructions like outbox/ or skills/).',
        agentCfg.can_hire ? '- Use `delegate_task` or `hire_agent` only when multi-step background work or a new specialist is genuinely needed.' : '- Solve directly or give clear, actionable steps.',
      ].join('\n');

  const system = [
    isChat ? chatGuide : manual,
    '',
    '## Standing rules',
    ...STANDING_RULES,
    '',
    '## Team roster',
    teamRoster,
    '',
    '## User profile',
    truncate(state.meText || '(not provided yet)', isChat ? 800 : 1200),
  ].join('\n');

  const delegated = [];
  const activity = [];
  const tools = isChat
    ? agentCfg.can_hire
      ? [
          {
            name: 'delegate_task',
            description: 'Delegate a concrete task to a teammate agent.',
            parameters: {
              type: 'object',
              properties: {
                agent: { type: 'string', description: 'Agent handle (e.g. scout, maker)' },
                title: { type: 'string', description: 'Short task title' },
                input: { type: 'string', description: 'Clear task instructions' },
              },
              required: ['agent', 'input'],
            },
          },
          {
            name: 'hire_agent',
            description: 'Create a new specialist sub-agent in the team.',
            parameters: {
              type: 'object',
              properties: {
                key: { type: 'string', description: 'Lowercase handle (2-20 chars)' },
                name: { type: 'string', description: 'Display name' },
                icon: { type: 'string', description: 'Emoji icon' },
                purpose: { type: 'string', description: 'What this agent does' },
              },
              required: ['key', 'name', 'purpose'],
            },
          },
        ]
      : []
    : [
        {
          name: 'workspace_read',
          description: 'Read a file from your virtual workspace (e.g. lessons.md, outputs/note.md).',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
        {
          name: 'workspace_write',
          description: 'Save a deliverable or note into your workspace (e.g. outputs/result.md, notes/research.md, lessons.md).',
          parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
        },
        {
          name: 'workspace_list',
          description: 'List files in your workspace.',
          parameters: { type: 'object', properties: {} },
        },
        {
          name: 'web_fetch',
          description: 'Fetch text from a public http(s) URL.',
          parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
        },
        ...(agentCfg.can_hire
          ? [
              {
                name: 'delegate_task',
                description: 'Delegate a subtask to a teammate agent (runs right away).',
                parameters: {
                  type: 'object',
                  properties: {
                    agent: { type: 'string' },
                    title: { type: 'string' },
                    input: { type: 'string' },
                  },
                  required: ['agent', 'input'],
                },
              },
              {
                name: 'hire_agent',
                description: 'Create a new specialist sub-agent in the team.',
                parameters: {
                  type: 'object',
                  properties: {
                    key: { type: 'string' },
                    name: { type: 'string' },
                    icon: { type: 'string' },
                    purpose: { type: 'string' },
                  },
                  required: ['key', 'name', 'purpose'],
                },
              },
            ]
          : []),
      ];

  const executeTool = tools.length
    ? async (name, args) => {
        if (name === 'workspace_read') {
          const p = sanitizeCloudRelPath(args.path);
          if (!p || !Object.hasOwn(agentFiles, p)) return '(file not found)';
          return truncate(agentFiles[p], 6000);
        }
        if (name === 'workspace_write') {
          const p = sanitizeCloudRelPath(args.path || 'outputs/note.md');
          if (!p) return 'Blocked: invalid workspace path.';
          agentFiles[p] = String(args.content ?? '');
          return `Saved ${p} (${agentFiles[p].length} chars).`;
        }
        if (name === 'workspace_list') return Object.keys(agentFiles).join('\n') || '(empty)';
        if (name === 'web_fetch') {
          return safeWebFetch(args.url, { maxChars: 5000 });
        }
        if (name === 'delegate_task') {
          const target = String(args.agent || '').toLowerCase();
          if (!Object.hasOwn(cfg.agents, target)) return `Unknown agent "${target}".`;
          delegated.push({ agent: target, title: args.title || `Task from ${agentCfg.name}`, input: String(args.input || '') });
          return `Scheduled delegation to @${target}.`;
        }
        if (name === 'hire_agent' && agentCfg.can_hire) {
          const key = slugifyAgentKey(args.key || args.name);
          if (Object.hasOwn(cfg.agents, key)) return `Agent @${key} already exists.`;
          const spec = { key, name: String(args.name || key).slice(0, 40), icon: String(args.icon || '🤖').slice(0, 8), purpose: String(args.purpose || '').slice(0, 500) };
          cfg.agents[key] = buildAgentConfigEntry(spec, { runner: providerId, provider: providerId, tier, model });
          state.files[key] = { 'AGENTS.md': buildManual(spec), 'modes.md': buildModes(), 'lessons.md': `# Lessons (${spec.name})\n\n` };
          ensureRoomsExist(state);
          const room = state.rooms.find((r) => r.id === roomId) || state.rooms[0];
          room.messages.push({ id: uid('m'), room: room.id, from: 'hub', kind: 'system', at: nowIso(), text: `${agentCfg.icon || '🧭'} **${agentCfg.name}** hired ${spec.icon} **${spec.name}** (@${key}): ${spec.purpose}` });
          return `Hired @${key}.`;
        }
        return `Unknown tool ${name}`;
      }
    : null;

  const maxTurns = isChat ? (tools.length ? 2 : 1) : Math.min(Number(cfg.provider?.max_turns) || CLOUD_DEFAULT_MAX_TURNS, CLOUD_DEFAULT_MAX_TURNS);
  const res = await runAgentLoop({
    provider: providerId,
    apiKey,
    model,
    tier,
    system,
    prompt,
    tools,
    executeTool,
    maxOutputTokens,
    maxTurns,
    reasoningEffort,
    onEvent: (ev) => activity.push({ at: nowIso(), ...ev }),
  });

  return { text: res.text, usage: res.usage, provider: providerId, model, delegated, activity };
}

async function runBuzzComment(state, env, room, byokKeys, contextSummary) {
  const buzzEntry = Object.entries(state.config.agents || {}).find(([, a]) => a.chime_in && a.comment_on_actions !== false);
  if (!buzzEntry) return null;
  const [buzzKey, buzzCfg] = buzzEntry;
  const recent = (room.messages || []).slice(-4).map((m) => `${m.from}: ${truncate(m.text, 200)}`).join('\n');
  const prompt = [
    `Recent messages in #${room.name}:`,
    recent,
    contextSummary ? `\nLatest action: ${contextSummary}` : '',
    '',
    `Reply as ${buzzCfg.name || 'Buzz'} in 1–2 short, punchy sentences. Skip generic praise—counter effectively by spotting a blind spot, edge case, hidden cost, or sharper alternative with warm, non-hurting wit (if the user seems stressed, give crisp encouragement instead). Never @mention anyone.`,
  ]
    .filter(Boolean)
    .join('\n');
  try {
    const out = await executeCloudAgent(state, env, { agentKey: buzzKey, prompt, isChat: true, byokKeys, roomId: room.id });
    if (out.text && !/^\(?\s*no reply\s*\)?\.?$/i.test(out.text.trim())) {
      const m = { id: uid('m'), room: room.id, from: buzzKey, kind: 'chat', at: nowIso(), text: out.text.trim() };
      room.messages.push(m);
      return m;
    }
  } catch {}
  return null;
}

// ---------------------------------------------------------------- Request Router

export async function handleCloudRequest(req, env = {}) {
  const url = new URL(req.url, 'https://myagents.local');
  const p = url.pathname;
  const method = req.method.toUpperCase();

  if (p === '/api/health' && method === 'GET') {
    return jsonRes({ ok: true, mode: 'cloud', version: VERSION, providers: providerStatusSummary({ env }) });
  }

  if (p === '/api/auth/login' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const expected = String(env.MYAGENTS_ACCESS_KEY || '').trim();
    if (!expected) return jsonRes({ ok: true });
    if (!timingSafeEqualStr(String(body.key || '').trim(), expected)) return jsonRes({ error: 'Invalid access key' }, 401);
    const payload = `ok_${Date.now()}`;
    const sig = await hmacHex(expected, payload);
    const secure = url.protocol === 'https:' ? '; Secure' : '';
    return jsonRes(
      { ok: true },
      200,
      { 'set-cookie': `myagents_auth=${payload}.${sig}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}` },
    );
  }

  if (p === '/api/auth/logout' && method === 'POST') {
    return jsonRes({ ok: true }, 200, { 'set-cookie': 'myagents_auth=; HttpOnly; Path=/; Max-Age=0' });
  }

  if (p.startsWith('/api/')) {
    const authed = await isAuthorized(req, env);
    if (!authed) return jsonRes({ error: 'Access key required', auth_required: true }, 401);
  } else {
    return new Response('Not found', { status: 404 });
  }

  let state = await loadCloudState(env);
  let byokKeys = {};
  const byokHeader = req.headers.get('x-provider-keys');
  if (byokHeader) {
    try {
      byokKeys = JSON.parse(byokHeader);
    } catch {}
  }

  if (p === '/api/sync' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    if (isPlainObj(body?.state) && isPlainObj(body.state.config) && isPlainObj(body.state.config.agents) && Object.keys(body.state.config.agents).length && !hasKvConfigured(env)) {
      state = migrateLegacyModels({
        version: VERSION,
        config: body.state.config,
        meText: typeof body.state.meText === 'string' ? body.state.meText : DEFAULT_ME_TEMPLATE,
        rooms: Array.isArray(body.state.rooms) ? body.state.rooms : [],
        tasks: Array.isArray(body.state.tasks) ? body.state.tasks : [],
        files: isPlainObj(body.state.files) ? body.state.files : {},
      }, env);
      ensureRoomsExist(state);
      await saveCloudState(state, env);
    }
    return jsonRes(publicState(state, env));
  }

  if (p === '/api/state' && method === 'GET') {
    return jsonRes(publicState(state, env));
  }

  if (p === '/api/providers' && method === 'GET') {
    return jsonRes({ config: state.config.provider || {}, providers: providerStatusSummary({ env }) });
  }

  if (p === '/api/providers' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    if (isPlainObj(body.provider)) {
      const pr = state.config.provider || {};
      if (isApiProvider(body.provider.default)) pr.default = body.provider.default;
      if (['free', 'paid'].includes(body.provider.tier)) pr.tier = body.provider.tier;
      if (typeof body.provider.model === 'string') pr.model = body.provider.model.trim();
      if (body.provider.max_output_tokens) pr.max_output_tokens = resolveMaxOutputTokens(body.provider.max_output_tokens, env);
      if (Number.isFinite(Number(body.provider.max_turns))) pr.max_turns = Math.max(1, Math.min(20, Math.round(Number(body.provider.max_turns))));
      state.config.provider = pr;
      await saveCloudState(state, env);
    }
    return jsonRes({ config: state.config.provider, providers: providerStatusSummary({ env }), _cloudState: state });
  }

  if (p === '/api/setup' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const built = buildTeamConfig({
      teamName: body.team_name ?? state.config.setup?.team_name,
      provider: body.provider ?? state.config.provider?.default ?? detectDefaultProvider(env),
      tier: body.tier ?? state.config.provider?.tier ?? 'free',
      model: body.model || env.MYAGENTS_MODEL || '',
      runner: body.provider ?? state.config.provider?.default ?? detectDefaultProvider(env),
      maxOutputTokens: resolveMaxOutputTokens(body.max_output_tokens ?? state.config.provider?.max_output_tokens ?? CLOUD_DEFAULT_MAX_OUTPUT_TOKENS, env),
      useDefaults: body.use_defaults !== false && !(Array.isArray(body.agents) && body.agents.length > 0),
      customAgents: body.agents || [],
      count: body.count,
      setupCompleted: true,
    });
    built.provider.max_turns = Math.max(1, Math.min(20, Number(env.MYAGENTS_MAX_TURNS ?? state.config.provider?.max_turns) || CLOUD_DEFAULT_MAX_TURNS));
    built.chat.max_agent_hops = state.config.chat?.max_agent_hops ?? 2;
    const specs = built._specs || [];
    delete built._specs;
    state.config = { ...state.config, setup: built.setup, provider: built.provider, chat: built.chat, queue: built.queue, agents: built.agents };
    if (typeof body.me_text === 'string' && body.me_text.trim()) state.meText = body.me_text.trim();
    state.files = state.files || {};
    for (const s of specs) {
      state.files[s.key] = {
        ...(state.files[s.key] || {}),
        'AGENTS.md': buildManual(s),
        'modes.md': buildModes({ isChief: s.isChief, isBuzz: s.isBuzz }),
      };
    }
    ensureRoomsExist(state);
    const teamRoom = state.rooms.find((r) => r.id === 'team');
    if (teamRoom) {
      teamRoom.messages.push({
        id: uid('m'),
        room: 'team',
        from: 'hub',
        kind: 'system',
        at: nowIso(),
        text: `🚀 **${built.setup.team_name}** configured (${Object.keys(built.agents).length} agents, provider: **${built.provider.default}** · ${built.provider.tier} tier · max ${built.provider.max_output_tokens} output tokens).`,
      });
    }
    await saveCloudState(state, env);
    return jsonRes({ ok: true, ...publicState(state, env, { includeCloud: true }) });
  }

  if (p === '/api/config' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const c = state.config;
    if (isPlainObj(body.provider)) {
      c.provider ||= {};
      if (isApiProvider(body.provider.default)) c.provider.default = body.provider.default;
      if (['free', 'paid'].includes(body.provider.tier)) c.provider.tier = body.provider.tier;
      if (typeof body.provider.model === 'string') c.provider.model = body.provider.model.trim();
      if (body.provider.max_output_tokens) c.provider.max_output_tokens = resolveMaxOutputTokens(body.provider.max_output_tokens, env);
      if (Number.isFinite(Number(body.provider.max_turns))) c.provider.max_turns = Math.max(1, Math.min(20, Math.round(Number(body.provider.max_turns))));
    }
    if (isPlainObj(body.chat)) {
      c.chat ||= {};
      if (Number.isFinite(Number(body.chat.max_agent_hops))) c.chat.max_agent_hops = Math.max(0, Math.min(10, Math.round(Number(body.chat.max_agent_hops))));
      if (typeof body.chat.default_agent === 'string' && Object.hasOwn(c.agents, body.chat.default_agent)) c.chat.default_agent = body.chat.default_agent;
      if (typeof body.chat.model === 'string') c.chat.model = body.chat.model.trim();
      if (['low', 'medium', 'high'].includes(body.chat.effort)) c.chat.effort = body.chat.effort;
    }
    if (isPlainObj(body.agents)) {
      for (const [k, patch] of Object.entries(body.agents)) {
        if (!Object.hasOwn(c.agents, k) || !isPlainObj(patch)) continue;
        if (typeof patch.runner === 'string' && isApiProvider(patch.runner)) {
          c.agents[k].runner = patch.runner;
          if (!patch.provider) c.agents[k].provider = patch.runner;
        }
        if (patch.provider && isApiProvider(patch.provider)) c.agents[k].provider = patch.provider;
        if (typeof patch.model === 'string') c.agents[k].model = patch.model;
        if (patch.max_output_tokens) c.agents[k].max_output_tokens = resolveMaxOutputTokens(patch.max_output_tokens, env);
        if (Number.isFinite(Number(patch.max_minutes)) && Number(patch.max_minutes) >= 1 && Number(patch.max_minutes) <= 240) c.agents[k].max_minutes = Number(patch.max_minutes);
        if (isPlainObj(patch.evolve) && 'auto' in patch.evolve) c.agents[k].evolve = { ...(c.agents[k].evolve || {}), auto: !!patch.evolve.auto };
      }
    }
    await saveCloudState(state, env);
    return jsonRes({ ...c, _cloudState: state });
  }

  if (p === '/api/agents' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const key = slugifyAgentKey(body.key || body.name, Object.keys(state.config.agents).length + 1);
    if (Object.hasOwn(state.config.agents, key)) return jsonRes({ error: `Agent "${key}" already exists.` }, 409);
    const spec = {
      key,
      name: String(body.name || key).trim().slice(0, 40) || key,
      icon: String(body.icon || '🤖').trim().slice(0, 8) || '🤖',
      purpose: String(body.purpose || 'Help the user with any task autonomously.').trim().slice(0, 600),
    };
    const requestedRunner = typeof body.runner === 'string' && isApiProvider(body.runner) ? body.runner : '';
    const prov = requestedRunner || state.config.provider?.default || detectDefaultProvider(env);
    state.config.agents[key] = buildAgentConfigEntry(spec, { runner: prov, provider: prov, tier: state.config.provider?.tier || 'free' });
    state.files[key] = { 'AGENTS.md': buildManual(spec), 'modes.md': buildModes(), 'lessons.md': `# Lessons (${spec.name})\n\n` };
    ensureRoomsExist(state);
    const team = state.rooms.find((r) => r.id === 'team');
    team?.messages.push({ id: uid('m'), room: 'team', from: 'hub', kind: 'system', at: nowIso(), text: `👋 ${spec.icon} **${spec.name}** (@${key}) joined the team: ${spec.purpose}` });
    await saveCloudState(state, env);
    return jsonRes({ key, ...state.config.agents[key], _cloudState: state }, 201);
  }

  let m;
  if ((m = p.match(/^\/api\/agents\/([\w-]+)\/retire$/)) && method === 'POST') {
    const key = m[1];
    if (!Object.hasOwn(state.config.agents, key)) return jsonRes({ error: 'Unknown agent' }, 404);
    if (Object.keys(state.config.agents).length <= 1) return jsonRes({ error: 'Cannot retire the last remaining agent.' }, 400);
    const name = state.config.agents[key].name || key;
    delete state.config.agents[key];
    delete state.files[key];
    state.rooms = state.rooms.filter((r) => r.id !== `dm-${key}`);
    if (state.config.chat?.default_agent === key) {
      state.config.chat.default_agent = Object.hasOwn(state.config.agents, 'chief') ? 'chief' : Object.keys(state.config.agents)[0];
    }
    const team = state.rooms.find((r) => r.id === 'team');
    team?.messages.push({ id: uid('m'), room: 'team', from: 'hub', kind: 'system', at: nowIso(), text: `👋 **${name}** (@${key}) retired from the team.` });
    await saveCloudState(state, env);
    return jsonRes({ retired: true, key, _cloudState: state });
  }

  if (p === '/api/rooms' && method === 'GET') {
    return jsonRes(roomsSummary(state));
  }

  if ((m = p.match(/^\/api\/rooms\/([\w-]+)\/messages$/)) && method === 'GET') {
    const room = (state.rooms || []).find((r) => r.id === m[1]);
    if (!room) return jsonRes({ error: 'Unknown room' }, 404);
    return jsonRes(room.messages || []);
  }

  if ((m = p.match(/^\/api\/rooms\/([\w-]+)\/messages$/)) && method === 'POST') {
    const room = (state.rooms || []).find((r) => r.id === m[1]);
    if (!room) return jsonRes({ error: 'Unknown room' }, 404);
    const body = await req.json().catch(() => ({}));
    const text = String(body.text || '').trim();
    if (!text) return jsonRes({ error: 'Write a message first.' }, 400);

    const userMsg = { id: uid('m'), room: room.id, from: 'user', kind: 'chat', at: nowIso(), text, reply_to: body.reply_to || undefined };
    room.messages.push(userMsg);

    const agents = state.config.agents || {};
    const keys = Object.keys(agents);
    const mentionMatches = [...text.matchAll(/@([a-z][\w-]*)/gi)].map((x) => x[1].toLowerCase());
    let targets = [];
    if (room.kind === 'dm' && Object.hasOwn(agents, room.agent)) targets = [room.agent];
    else if (mentionMatches.includes('all')) targets = keys.filter((k) => !agents[k].chime_in);
    else {
      for (const mk of mentionMatches) {
        if (Object.hasOwn(agents, mk) && !targets.includes(mk)) targets.push(mk);
      }
    }
    if (!targets.length) {
      const def = state.config.chat?.default_agent;
      targets = [def && Object.hasOwn(agents, def) ? def : route(text, { agents: keys }).agent];
    }

    const history = room.messages.slice(-8).map((x) => `${x.from}: ${truncate(x.text, 400)}`).join('\n');
    const createdTasks = [];

    for (const agentKey of targets.slice(0, 3)) {
      const a = agents[agentKey];
      const prompt = [
        `Recent chat in #${room.name}:`,
        history,
        '',
        `Respond directly and concisely as ${a.name || agentKey} (no filler). Challenge weak assumptions when useful, and only call delegate_task if multi-step work is clearly needed.`,
      ].join('\n');
      try {
        const res = await executeCloudAgent(state, env, { agentKey, prompt, isChat: true, byokKeys, roomId: room.id });
        if (res.text) {
          room.messages.push({ id: uid('m'), room: room.id, from: agentKey, kind: 'chat', at: nowIso(), text: res.text, reply_to: userMsg.id });
        }
        // Execute any delegated sub-agent tasks synchronously in cloud mode
        for (const d of (res.delegated || []).slice(0, 1)) {
          const taskId = uid('t');
          const taskRec = {
            id: taskId,
            title: truncate(d.title || titleFor('task', d.input), 100),
            agent: d.agent,
            mode: 'task',
            input: d.input,
            status: 'running',
            source: 'handoff',
            room: room.id,
            created_at: nowIso(),
            updated_at: nowIso(),
            runs: [],
            messages: [{ role: 'user', text: d.input, at: nowIso() }],
          };
          state.tasks.unshift(taskRec);
          try {
            const subRes = await executeCloudAgent(state, env, { agentKey: d.agent, prompt: d.input, mode: 'task', isChat: false, byokKeys, roomId: room.id });
            const parsed = parseStatus(subRes.text);
            taskRec.status = parsed.status;
            taskRec.needs = parsed.needs;
            taskRec.updated_at = nowIso();
            taskRec.messages.push({ role: 'agent', text: parsed.text, at: nowIso(), status: parsed.status });
            taskRec.activity = subRes.activity;
            taskRec.runs.push({ n: 1, runner: subRes.provider, ok: true, tokens: subRes.usage.totalTokens, finished_at: nowIso() });
            room.messages.push({ id: uid('m'), room: room.id, from: d.agent, kind: 'report', task: taskId, status: parsed.status, at: nowIso(), text: truncate(parsed.text || 'Done.', 3000) });
          } catch (err) {
            taskRec.status = 'failed';
            taskRec.updated_at = nowIso();
            room.messages.push({ id: uid('m'), room: room.id, from: 'hub', kind: 'error', at: nowIso(), text: `⚠️ @${d.agent} failed: ${err.message}` });
          }
          createdTasks.push(taskRec);
        }
      } catch (err) {
        room.messages.push({ id: uid('m'), room: room.id, from: 'hub', kind: 'error', at: nowIso(), text: `⚠️ ${a?.name || agentKey} error: ${err.message}` });
      }
    }

    if (room.kind !== 'dm' && !targets.every((k) => agents[k]?.chime_in)) {
      await runBuzzComment(state, env, room, byokKeys, createdTasks.length ? `${createdTasks.length} sub-task(s) finished` : '');
    }

    await saveCloudState(state, env);
    return jsonRes({ msg: userMsg, messages: room.messages, state: publicState(state, env, { includeCloud: true }) }, 201);
  }

  if (p === '/api/tasks' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const text = String(body.text || '').trim();
    if (!text) return jsonRes({ error: 'Write a task first.' }, 400);
    const keys = Object.keys(state.config.agents || {});
    const r = route(text, { agents: keys });
    const agentKey = body.agent && body.agent !== 'auto' && Object.hasOwn(state.config.agents || {}, body.agent) ? body.agent : r.agent;
    const mode = body.mode && body.mode !== 'auto' ? body.mode : inferMode(agentKey, text);
    const taskId = uid('t');
    const task = {
      id: taskId,
      title: truncate(body.title || titleFor(mode, text), 110),
      agent: agentKey,
      mode,
      input: text,
      status: 'running',
      source: 'ui',
      room: 'team',
      created_at: nowIso(),
      updated_at: nowIso(),
      runs: [],
      messages: [{ role: 'user', text, at: nowIso() }],
    };
    state.tasks.unshift(task);
    const team = state.rooms.find((x) => x.id === 'team');
    try {
      const res = await executeCloudAgent(state, env, { agentKey, prompt: text, mode, isChat: false, byokKeys, roomId: 'team' });
      const parsed = parseStatus(res.text);
      task.status = parsed.status;
      task.needs = parsed.needs;
      task.updated_at = nowIso();
      task.messages.push({ role: 'agent', text: parsed.text, at: nowIso(), status: parsed.status });
      task.activity = res.activity;
      task.runs.push({ n: 1, runner: res.provider, ok: true, tokens: res.usage.totalTokens, finished_at: nowIso() });
      team?.messages.push({ id: uid('m'), room: 'team', from: agentKey, kind: 'report', task: taskId, status: parsed.status, at: nowIso(), text: truncate(parsed.text || 'Done.', 3000) });
      if (team) await runBuzzComment(state, env, team, byokKeys, `Task "${task.title}" completed by ${agentKey}`);
    } catch (err) {
      task.status = 'failed';
      task.updated_at = nowIso();
      task.messages.push({ role: 'system', text: err.message, at: nowIso() });
    }
    await saveCloudState(state, env);
    return jsonRes({ ...task, _cloudState: state }, 201);
  }

  if ((m = p.match(/^\/api\/tasks\/([\w-]+)$/)) && method === 'GET') {
    const task = (state.tasks || []).find((t) => t.id === m[1]);
    if (!task) return jsonRes({ error: 'Task not found' }, 404);
    return jsonRes({ task, activity: task.activity || [], run: 1 });
  }

  if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/reply$/)) && method === 'POST') {
    const task = (state.tasks || []).find((t) => t.id === m[1]);
    if (!task) return jsonRes({ error: 'Task not found' }, 404);
    const body = await req.json().catch(() => ({}));
    const text = String(body.text || '').trim();
    if (!text) return jsonRes({ error: 'Empty reply' }, 400);
    task.messages.push({ role: 'user', text, at: nowIso() });
    const history = task.messages.slice(-8).map((x) => `${x.role}: ${truncate(x.text, 600)}`).join('\n\n');
    try {
      const res = await executeCloudAgent(state, env, { agentKey: task.agent, prompt: history, mode: task.mode, isChat: false, byokKeys, roomId: task.room || 'team' });
      const parsed = parseStatus(res.text);
      task.status = parsed.status;
      task.needs = parsed.needs;
      task.updated_at = nowIso();
      task.messages.push({ role: 'agent', text: parsed.text, at: nowIso(), status: parsed.status });
      task.activity = [...(task.activity || []), ...(res.activity || [])];
      task.runs = [...(task.runs || []), { n: (task.runs?.length || 0) + 1, runner: res.provider, ok: true, tokens: res.usage.totalTokens, finished_at: nowIso() }];
    } catch (err) {
      task.status = 'failed';
      task.updated_at = nowIso();
      task.messages.push({ role: 'system', text: err.message, at: nowIso() });
    }
    await saveCloudState(state, env);
    return jsonRes({ ...task, _cloudState: state });
  }

  if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/action$/)) && method === 'POST') {
    const task = (state.tasks || []).find((t) => t.id === m[1]);
    if (!task) return jsonRes({ error: 'Task not found' }, 404);
    const body = await req.json().catch(() => ({}));
    if (body.action === 'delete') {
      state.tasks = state.tasks.filter((t) => t.id !== m[1]);
      await saveCloudState(state, env);
      return jsonRes({ ok: true, _cloudState: state });
    }
    if (body.action === 'done') task.status = 'done';
    if (body.action === 'archive') task.archived = !task.archived;
    task.updated_at = nowIso();
    await saveCloudState(state, env);
    return jsonRes({ ...task, _cloudState: state });
  }

  if ((m = p.match(/^\/api\/agents\/([\w-]+)\/tree$/)) && method === 'GET') {
    if (!Object.hasOwn(state.config.agents || {}, m[1])) return jsonRes({ error: 'Unknown agent' }, 404);
    const files = Object.hasOwn(state.files || {}, m[1]) ? state.files[m[1]] : {};
    const dir = String(url.searchParams.get('dir') || '').replace(/^\/+|\/+$/g, '');
    const entries = Object.keys(files)
      .filter((k) => !dir || k.startsWith(dir + '/'))
      .map((k) => ({ name: k.split('/').pop(), dir: false, size: files[k].length, mtime: nowIso(), path: k }));
    return jsonRes({ dir, entries });
  }

  if ((m = p.match(/^\/api\/agents\/([\w-]+)\/file$/)) && method === 'GET') {
    if (!Object.hasOwn(state.config.agents || {}, m[1])) return jsonRes({ error: 'Unknown agent' }, 404);
    const files = Object.hasOwn(state.files || {}, m[1]) ? state.files[m[1]] : null;
    const rel = sanitizeCloudRelPath(url.searchParams.get('path') || '');
    const content = files && rel && Object.hasOwn(files, rel) ? files[rel] : undefined;
    if (content === undefined) return jsonRes({ error: 'File not found' }, 404);
    return jsonRes({ path: rel, content, truncated: false, size: content.length, mtime: nowIso() });
  }

  if ((m = p.match(/^\/api\/agents\/([\w-]+)\/skills$/)) && method === 'GET') {
    return jsonRes([]);
  }

  return jsonRes({ error: 'Not found' }, 404);
}
