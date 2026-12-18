#!/usr/bin/env node
// MyAgents hub: local web UI + JSON API + live updates (SSE) + the task worker.
// Start: node hub/server.mjs [--port 8790] [--no-open]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DEFAULT_ROOT, HUB_DIR, ensureDir, readJson, readText, writeJson, safeJoin, toPosix, isPlainObject, deepMerge, nowIso } from './lib/util.mjs';
import { createHub } from './hub.mjs';
import { route } from './router.mjs';
import { listSkills, promoteSkill } from './skills.mjs';
import { loadPrograms, setApproval, activeApproval } from './lib/scope.mjs';
import { scaffoldAgent, applySetupToLocalHub } from './scaffold.mjs';
import { CHAT_DEFAULTS } from './conversation.mjs';
import { RemoteAccess, LOGIN_PAGE } from './remote.mjs';
import { API_PROVIDER_IDS, isApiProvider, providerStatusSummary, resolveMaxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS } from './providers.mjs';
import { CLI_RUNNERS } from './runners.mjs';

const VERSION = '0.2.0';
const PUBLIC_DIR = path.join(HUB_DIR, 'public');
const MAX_BODY = 32 * 1024 * 1024;
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const RAW_TYPES = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const TEXT_EXT = /\.(md|markdown|txt|json|jsonl|ya?ml|toml|csv|tsv|log|mjs|cjs|js|ts|tsx|jsx|py|sh|ps1|bat|cmd|css|html?|xml|svg|ini|cfg|conf|env\.example|sql|go|rs|java|rb|php|c|cpp|h|cs|kt|swift|ipynb|gitignore)$/i;

/** A connection from this machine itself (the laptop listener serves nobody else; phones use the remote listener). */
export const isLoopback = (addr) => /^(127\.|::1$|::ffff:127\.)/.test(String(addr || ''));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') out.port = Number(argv[++i]);
    else if (argv[i] === '--no-open') out.noOpen = true;
    else if (argv[i] === '--root') out.root = argv[++i];
  }
  return out;
}

export function startServer({ root = DEFAULT_ROOT, port, open = true, hub: givenHub = null, quiet = false } = {}) {
  const hub = givenHub || createHub({ root });
  const cfg = hub.config();
  const host = cfg.hub?.host || '127.0.0.1';
  const listenPort = port ?? cfg.hub?.port ?? 8790; // 0 = pick a free port (tests)
  const tokenFile = path.join(hub.dataDir, 'hub-token.txt');
  let token = readText(tokenFile).trim();
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(tokenFile, token + '\n');
  }
  const allowedHosts = new Set(cfg.hub?.extra_hosts || []);
  const allowPort = (p) => {
    for (const h of ['127.0.0.1', 'localhost', '[::1]']) allowedHosts.add(`${h}:${p}`);
  };
  const clients = new Set();

  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(payload);
  };
  hub.on('task', (t) => broadcast('task', hub.store.summary(t)));
  hub.on('removed', (id) => broadcast('removed', { id }));
  hub.on('activity', (a) => broadcast('activity', a));
  hub.on('usage', (u) => broadcast('usage', u));
  hub.on('notify', (n) => broadcast('notify', n));
  hub.on('config', () => broadcast('config', {}));
  hub.on('message', (m, meta) => broadcast('chat', { ...m, _edited: !!meta?.edited }));
  hub.on('remote', (s) => broadcast('remote', { ...s, key: undefined }));
  const remoteAccess = new RemoteAccess(hub);
  hub.remote = remoteAccess;
  const httpError = (status, message) => Object.assign(new Error(message), { status });
  const sendHtml = (res, status, html, extra = {}) => {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...extra,
    });
    res.end(html);
  };
  const readRaw = (req, max = 8192) =>
    new Promise((resolve, reject) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        data += c;
        if (data.length > max) {
          reject(httpError(413, 'Request too large'));
          req.destroy();
        }
      });
      req.on('end', () => resolve(data));
      req.on('error', reject);
    });
  const heartbeat = setInterval(() => {
    for (const res of clients) res.write(': ping\n\n');
  }, 25000);

  const tokenOk = (req, url) => {
    const given = String(req.headers['x-hub-token'] || url.searchParams.get('token') || '');
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  const sendJson = (res, status, body) => {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  };

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(Object.assign(new Error('Request too large'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });

  const agentsInfo = () => {
    const c = hub.config();
    return Object.entries(c.agents).map(([key, a]) => {
      const dir = hub.agentDir(key);
      return {
        key,
        name: a.name || key,
        icon: a.icon || '🤖',
        tagline: a.tagline || '',
        runner: a.runner || c.queue?.default_runner || 'claude',
        runners_allowed: a.runners_allowed || ['claude'],
        provider: a.provider || c.provider?.default || 'groq',
        model: a.model || a.claude?.model || '',
        agy_model: a.agy?.model || '',
        max_output_tokens: a.max_output_tokens || c.provider?.max_output_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
        max_minutes: a.max_minutes || 30,
        key_files: a.key_files || [],
        dir: toPosix(dir),
        modes: hub.modes(key).map(({ key: k, label, hint }) => ({ key: k, label, hint })),
        busy: hub.worker.isAgentBusy(key),
        evolve_auto: hub.evolveSettings(key).auto,
        chime_in: !!a.chime_in,
        can_hire: !!a.can_hire,
      };
    });
  };

  const fileInfo = (agentKey, rel) => {
    const dir = hub.agentDir(agentKey);
    const abs = safeJoin(dir, rel);
    const st = fs.statSync(abs);
    return { dir, abs, st };
  };

  const careerTrackerPath = () => path.join(hub.agentDir('career'), 'tracker.json');
  const bountyProgramsDir = () => path.join(hub.agentDir('bounty'), 'programs');
  const approvalsDir = path.join(hub.dataDir, 'approvals', 'bounty');

  // Only these config keys can be changed from the UI; permissions, guards and dirs stay in config.json.
  const sanitizeConfigPatch = (patch) => {
    const c = hub.config();
    const out = {};
    if (isPlainObject(patch.queue)) {
      out.queue = {};
      for (const k of ['paused', 'auto_approve_proposals', 'auto_continue']) if (k in patch.queue) out.queue[k] = !!patch.queue[k];
      for (const k of ['max_parallel', 'claude_pause_at_5h', 'claude_pause_at_7d', 'agy_pause_below_remaining', 'auto_approve_daily_cap']) {
        if (k in patch.queue && Number.isFinite(Number(patch.queue[k]))) out.queue[k] = Number(patch.queue[k]);
      }
      if ('auto_approve_daily_cap' in out.queue) out.queue.auto_approve_daily_cap = Math.max(0, Math.min(200, Math.round(out.queue.auto_approve_daily_cap)));
      if (patch.queue.auto_approve_daily_cap === 'unlimited' || Number(patch.queue.auto_approve_daily_cap) < 0) out.queue.auto_approve_daily_cap = 'unlimited';
      // Autonomy limits (whole numbers in a sane range).
      for (const [k, max] of [['max_asks_per_task', 10], ['max_parked_per_agent', 100], ['parked_expire_days', 60], ['max_auto_continues', 10]]) {
        if (k in patch.queue && Number.isFinite(Number(patch.queue[k]))) out.queue[k] = Math.max(0, Math.min(max, Math.round(Number(patch.queue[k]))));
      }
      if (['ask', 'agy', 'wait'].includes(patch.queue.on_claude_limit)) out.queue.on_claude_limit = patch.queue.on_claude_limit;
      if ([...CLI_RUNNERS, 'api', ...API_PROVIDER_IDS].includes(patch.queue.default_runner)) out.queue.default_runner = patch.queue.default_runner;
    }
    if (isPlainObject(patch.provider)) {
      out.provider = {};
      if (isApiProvider(patch.provider.default)) out.provider.default = patch.provider.default;
      if (['free', 'paid'].includes(patch.provider.tier)) out.provider.tier = patch.provider.tier;
      if (typeof patch.provider.model === 'string' && /^(|[\w.[\]][\w.\-[\]/:]*)$/.test(patch.provider.model)) out.provider.model = patch.provider.model;
      if ('max_output_tokens' in patch.provider && Number.isFinite(Number(patch.provider.max_output_tokens))) {
        out.provider.max_output_tokens = resolveMaxOutputTokens(patch.provider.max_output_tokens, process.env);
      }
      if ('max_turns' in patch.provider && Number.isFinite(Number(patch.provider.max_turns))) {
        out.provider.max_turns = Math.max(1, Math.min(20, Math.round(Number(patch.provider.max_turns))));
      }
    }
    if (isPlainObject(patch.setup)) {
      out.setup = {};
      if ('completed' in patch.setup) out.setup.completed = !!patch.setup.completed;
      if (typeof patch.setup.team_name === 'string') out.setup.team_name = patch.setup.team_name.trim().slice(0, 60) || 'MyAgents';
    }
    if (isPlainObject(patch.evolve)) {
      out.evolve = {};
      if ('auto' in patch.evolve) out.evolve.auto = !!patch.evolve.auto;
      for (const [k, min, max] of [['after_tasks', 1, 100], ['min_hours', 0, 720], ['max_days', 1, 60]]) {
        if (k in patch.evolve && Number.isFinite(Number(patch.evolve[k]))) out.evolve[k] = Math.max(min, Math.min(max, Math.round(Number(patch.evolve[k]))));
      }
    }
    if (isPlainObject(patch.notify) && 'windows_toast' in patch.notify) out.notify = { windows_toast: !!patch.notify.windows_toast };
    if (isPlainObject(patch.agents)) {
      out.agents = {};
      for (const [key, p] of Object.entries(patch.agents)) {
        const a = Object.hasOwn(c.agents, key) ? c.agents[key] : null; // "constructor" is not an agent
        if (!a || !isPlainObject(p)) continue;
        const o = {};
        const allowedRunners = a.runners_allowed || ['claude'];
        if (typeof p.runner === 'string' && (allowedRunners.includes(p.runner) || (isApiProvider(p.runner) && allowedRunners.includes('api')))) {
          o.runner = p.runner;
          if (isApiProvider(p.runner) && !p.provider) o.provider = p.runner;
        }
        if (typeof p.provider === 'string' && isApiProvider(p.provider)) o.provider = p.provider;
        if (typeof p.model === 'string' && /^(|[\w.[\]][\w.\-[\]/:]*)$/.test(p.model)) o.model = p.model;
        if ('max_output_tokens' in p && Number.isFinite(Number(p.max_output_tokens))) {
          o.max_output_tokens = resolveMaxOutputTokens(p.max_output_tokens, process.env);
        }
        if (Number.isFinite(Number(p.max_minutes)) && Number(p.max_minutes) >= 1 && Number(p.max_minutes) <= 240) o.max_minutes = Number(p.max_minutes);
        if (isPlainObject(p.claude)) {
          o.claude = {};
          // Model names go to the CLI as an argument value: never one that starts with a dash.
          if (typeof p.claude.model === 'string' && /^(|[\w.[\]][\w.\-[\]]*)$/.test(p.claude.model)) o.claude.model = p.claude.model;
          if (typeof p.claude.effort === 'string' && /^(|low|medium|high|xhigh|max)$/.test(p.claude.effort)) o.claude.effort = p.claude.effort;
          if (Number.isFinite(Number(p.claude.max_budget_usd)) && Number(p.claude.max_budget_usd) > 0) o.claude.max_budget_usd = Number(p.claude.max_budget_usd);
        }
        if (isPlainObject(p.agy)) {
          o.agy = {};
          if (typeof p.agy.model === 'string' && /^(|[\w.][\w.\-]*)$/.test(p.agy.model)) o.agy.model = p.agy.model;
        }
        if (isPlainObject(p.evolve) && 'auto' in p.evolve) o.evolve = { auto: !!p.evolve.auto };
        out.agents[key] = o;
      }
    }
    if (Array.isArray(patch.schedules)) {
      const byId = new Map((c.schedules || []).map((s) => [s.id, s]));
      out.schedulesEnabled = patch.schedules.filter((s) => s && byId.has(s.id)).map((s) => ({ id: s.id, enabled: !!s.enabled }));
    }
    if (isPlainObject(patch.chat)) {
      out.chat = {};
      if (Number.isFinite(Number(patch.chat.max_agent_hops))) out.chat.max_agent_hops = Math.max(0, Math.min(10, Math.round(Number(patch.chat.max_agent_hops))));
      if (typeof patch.chat.model === 'string' && /^(|[\w.[\]][\w.\-[\]]*)$/.test(patch.chat.model)) out.chat.model = patch.chat.model;
      if (typeof patch.chat.effort === 'string' && /^(|low|medium|high|xhigh|max)$/.test(patch.chat.effort)) out.chat.effort = patch.chat.effort;
      if (typeof patch.chat.default_agent === 'string' && Object.hasOwn(c.agents, patch.chat.default_agent)) out.chat.default_agent = patch.chat.default_agent;
    }
    if (isPlainObject(patch.telegram)) {
      out.telegram = {};
      if ('enabled' in patch.telegram) out.telegram.enabled = !!patch.telegram.enabled;
      if (['all', 'important'].includes(patch.telegram.forward)) out.telegram.forward = patch.telegram.forward;
    }
    if (isPlainObject(patch.git) && 'auto_commit' in patch.git) out.git = { auto_commit: !!patch.git.auto_commit };
    return out;
  };

  async function api(req, res, url, ctx = {}) {
    const p = url.pathname;
    const method = req.method;
    let m;
    const localOnly = (what = 'phone & internet access can only be managed') => {
      if (ctx.remote) throw httpError(403, `For safety, ${what} on the laptop itself.`);
    };

    if (p === '/api/stream' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`event: hello\ndata: ${JSON.stringify({ version: VERSION })}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (p === '/api/state' && method === 'GET') {
      const c = hub.config();
      const secrets = readJson(path.join(hub.dataDir, 'secrets.json'), {}) || {};
      return sendJson(res, 200, {
        version: VERSION,
        root: toPosix(hub.root),
        runtime: { mode: 'local', max_output_cap: resolveMaxOutputTokens(c.provider?.max_output_tokens, process.env) },
        setup: c.setup || { completed: true, team_name: 'MyAgents' },
        provider: c.provider || { default: 'groq', tier: 'free', model: '', max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS, max_turns: 6 },
        providers: providerStatusSummary({ env: process.env, secrets }),
        agents: agentsInfo(),
        tasks: hub.store.list().map((t) => hub.store.summary(t)),
        usage: hub.usage.get(),
        queue: { ...c.queue, ...hub.autonomy(), running: hub.worker.runningIds() },
        evolve: hub.evolveSettings('__defaults__'),
        schedules: c.schedules || [],
        notify: c.notify || {},
        rooms: hub.rooms.list().filter((r) => r.kind !== 'dm' || hub.config().agents[r.agent]), // hide retired agents' chats
        chat: { ...CHAT_DEFAULTS, ...(c.chat || {}) },
        telegram: hub.telegram.status(),
        git: { repo: hub.git.isRepo(), auto_commit: c.git?.auto_commit !== false },
        usage_hold: hub.usageHoldState(),
        client: { remote: !!ctx.remote },
      });
    }
    if (p === '/api/providers' && method === 'GET') {
      const secrets = readJson(path.join(hub.dataDir, 'secrets.json'), {}) || {};
      return sendJson(res, 200, { config: hub.config().provider || {}, providers: providerStatusSummary({ env: process.env, secrets }) });
    }
    if (p === '/api/providers' && method === 'POST') {
      localOnly('API keys can only be saved');
      const body = await readBody(req);
      const secFile = path.join(hub.dataDir, 'secrets.json');
      const secrets = readJson(secFile, {}) || {};
      secrets.api_keys = { ...(secrets.api_keys || {}) };
      if (isPlainObject(body.api_keys)) {
        for (const [k, v] of Object.entries(body.api_keys)) {
          if (!isApiProvider(k)) continue;
          const trimmed = String(v || '').trim();
          if (trimmed) secrets.api_keys[k] = trimmed;
          else if (v === '') delete secrets.api_keys[k];
        }
        writeJson(secFile, secrets);
      }
      if (isPlainObject(body.provider)) {
        const clean = sanitizeConfigPatch({ provider: body.provider });
        const next = JSON.parse(JSON.stringify(hub.config()));
        deepMerge(next, clean);
        hub.saveConfig(next);
      }
      return sendJson(res, 200, { config: hub.config().provider || {}, providers: providerStatusSummary({ env: process.env, secrets }) });
    }
    if (p === '/api/setup' && method === 'POST') {
      localOnly('initial setup can only be run');
      const body = await readBody(req);
      if (isPlainObject(body.api_keys)) {
        const secFile = path.join(hub.dataDir, 'secrets.json');
        const secrets = readJson(secFile, {}) || {};
        secrets.api_keys = { ...(secrets.api_keys || {}) };
        for (const [k, v] of Object.entries(body.api_keys)) {
          if (isApiProvider(k) && String(v || '').trim()) secrets.api_keys[k] = String(v).trim();
        }
        writeJson(secFile, secrets);
      }
      const next = applySetupToLocalHub(hub, body || {});
      return sendJson(res, 200, { ok: true, setup: next.setup, agents: agentsInfo(), provider: next.provider });
    }
    if (p === '/api/usage/decision' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, hub.decideUsage(String(body.choice || ''), { always: !!body.always }));
    }
    if (p === '/api/remote' && method === 'GET') return sendJson(res, 200, { ...remoteAccess.status({ includeKey: !ctx.remote }), client_remote: !!ctx.remote });
    if (p === '/api/remote/enable' && method === 'POST') {
      localOnly();
      const body = await readBody(req);
      const next = JSON.parse(JSON.stringify(hub.config()));
      next.hub = { ...(next.hub || {}), remote: { ...(next.hub?.remote || {}), enabled: !!body.enabled } };
      hub.saveConfig(next);
      if (body.enabled) await remoteAccess.start();
      else remoteAccess.stop();
      return sendJson(res, 200, remoteAccess.status({ includeKey: true }));
    }
    if (p === '/api/remote/regenerate' && method === 'POST') {
      localOnly();
      remoteAccess.regenerateKey();
      return sendJson(res, 200, remoteAccess.status({ includeKey: true }));
    }
    if (p === '/api/remote/signout-all' && method === 'POST') {
      localOnly();
      remoteAccess.revokeAll();
      return sendJson(res, 200, remoteAccess.status({ includeKey: true }));
    }
    if (p === '/api/remote/tunnel' && method === 'POST') {
      localOnly();
      const body = await readBody(req);
      if (body.action === 'install') {
        const install = await remoteAccess.installCloudflared();
        return sendJson(res, 200, { ...remoteAccess.status({ includeKey: true }), install });
      }
      if (body.action === 'start') await remoteAccess.startTunnel();
      else if (body.action === 'stop') remoteAccess.stopTunnel();
      return sendJson(res, 200, remoteAccess.status({ includeKey: true }));
    }
    if (p === '/api/remote/link' && method === 'POST') {
      localOnly();
      const body = await readBody(req);
      if (!remoteAccess.listening) throw httpError(400, 'Turn on phone & internet access first.');
      const st = remoteAccess.status();
      const base = body.target === 'internet' ? st.tunnel.url : st.lan[0]?.url;
      if (!base) throw httpError(400, body.target === 'internet' ? 'Start the internet link first.' : 'No Wi-Fi address found on this laptop.');
      const link = `${base.replace(/\/$/, '')}/auth/magic?t=${remoteAccess.magicToken()}`;
      if (body.telegram) await hub.telegram.sendToAll(`📱 Open your MyAgents hub${body.target === 'internet' ? '' : ' (same Wi-Fi as the laptop)'}:\n${link}\n\nOne-time sign-in link, valid for 10 minutes.`);
      return sendJson(res, 200, { link, sent: !!body.telegram });
    }
    if (p === '/api/rooms' && method === 'GET') return sendJson(res, 200, hub.rooms.list());
    if ((m = p.match(/^\/api\/rooms\/([\w-]+)\/messages$/)) && method === 'GET') {
      hub.rooms.room(m[1]);
      const limit = Math.min(Number(url.searchParams.get('limit')) || 80, 300);
      return sendJson(res, 200, hub.rooms.messages(m[1], { before: url.searchParams.get('before'), limit }));
    }
    if ((m = p.match(/^\/api\/rooms\/([\w-]+)\/messages$/)) && method === 'POST') {
      const body = await readBody(req);
      const msg = hub.conversation.handleUserMessage(m[1], body.text, {
        attachments: Array.isArray(body.attachments) ? body.attachments : [],
        via: body.via === 'cli' ? 'cli' : 'ui',
        replyTo: body.reply_to || null,
      });
      return sendJson(res, 201, msg);
    }
    if (p === '/api/telegram' && method === 'GET') return sendJson(res, 200, hub.telegram.status());
    // Pairing a chat or swapping the bot gives lasting access that outlives "sign out all devices", so, like the
    // remote-access settings, it is managed on the laptop only. (Removing a paired chat works from anywhere.)
    if (p === '/api/telegram/token' && method === 'POST') {
      localOnly('the Telegram bot and pairing can only be set up');
      const body = await readBody(req);
      await hub.telegram.setToken(body.token);
      if (!hub.config().telegram?.enabled) {
        const next = JSON.parse(JSON.stringify(hub.config()));
        next.telegram = { ...(next.telegram || {}), enabled: true };
        hub.saveConfig(next);
      }
      return sendJson(res, 200, hub.telegram.status());
    }
    if (p === '/api/telegram/pair' && method === 'POST') {
      localOnly('the Telegram bot and pairing can only be set up');
      return sendJson(res, 200, hub.telegram.newPairCode());
    }
    if (p === '/api/telegram/remove' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, hub.telegram.removeChat(body.chat_id));
    }
    if (p === '/api/agents' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 201, scaffoldAgent(hub, body));
    }
    if ((m = p.match(/^\/api\/agents\/([\w-]+)\/retire$/)) && method === 'POST') {
      return sendJson(res, 200, hub.retireAgent(m[1]));
    }
    if ((m = p.match(/^\/api\/agents\/([\w-]+)\/history$/)) && method === 'GET') {
      return sendJson(res, 200, await hub.git.history(m[1], url.searchParams.get('path') || '', Number(url.searchParams.get('limit')) || 15));
    }
    if (p === '/api/route' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, route(body.text || '', { agents: Object.keys(hub.config().agents), modes: hub.knownModes() }));
    }
    if (p === '/api/tasks' && method === 'POST') {
      const body = await readBody(req);
      const t = hub.createTask({
        text: body.text,
        agent: body.agent,
        mode: body.mode,
        runner: body.runner,
        model: body.model,
        title: body.title,
        attachments: Array.isArray(body.attachments) ? body.attachments : [],
        source: body.source === 'cli' ? 'cli' : 'ui',
        priority: Number(body.priority) || 0,
      });
      hub.worker.tick();
      return sendJson(res, 201, t);
    }
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)$/)) && method === 'GET') {
      const t = hub.store.require(m[1]);
      const run = Number(url.searchParams.get('run')) || t.runs.length;
      return sendJson(res, 200, { task: t, activity: run ? hub.store.readActivity(t.id, run, 600) : [], run });
    }
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/reply$/)) && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, hub.replyToTask(m[1], body.text));
    }
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/action$/)) && method === 'POST') {
      const body = await readBody(req);
      const t = hub.taskAction(m[1], String(body.action || ''), { text: body.text });
      return sendJson(res, 200, t || { ok: true });
    }
    if ((m = p.match(/^\/api\/agents\/([\w-]+)\/skills$/)) && method === 'GET') {
      return sendJson(res, 200, listSkills(hub.agentDir(m[1]), path.join(hub.root, 'shared', 'skills')));
    }
    if ((m = p.match(/^\/api\/agents\/([\w-]+)\/skills\/promote$/)) && method === 'POST') {
      // Every Claude Code session on the laptop loads ~/.claude/skills, so only the laptop itself may add to it.
      localOnly('skills can only be promoted into ~/.claude/skills');
      const body = await readBody(req);
      return sendJson(res, 200, promoteSkill(hub.agentDir(m[1]), String(body.name || '')));
    }
    if ((m = p.match(/^\/api\/agents\/([\w-]+)\/tree$/)) && method === 'GET') {
      const dir = hub.agentDir(m[1]);
      const rel = url.searchParams.get('dir') || '';
      const abs = safeJoin(dir, rel);
      if (!fs.existsSync(abs)) return sendJson(res, 200, { dir: toPosix(rel), entries: [], missing: true });
      const entries = fs
        .readdirSync(abs, { withFileTypes: true })
        .filter((e) => !['.git', 'node_modules', '.claude', '.agents', '.hub'].includes(e.name))
        .map((e) => {
          let st = null;
          try {
            st = fs.statSync(path.join(abs, e.name));
          } catch {}
          return { name: e.name, dir: e.isDirectory(), size: st?.size || 0, mtime: st?.mtime?.toISOString() || null, path: toPosix(path.relative(dir, path.join(abs, e.name))) };
        })
        .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
      return sendJson(res, 200, { dir: toPosix(rel), entries });
    }
    if ((m = p.match(/^\/api\/agents\/([\w-]+)\/file$/)) && method === 'GET') {
      const rel = url.searchParams.get('path') || '';
      const { abs, st } = fileInfo(m[1], rel);
      if (st.isDirectory()) return sendJson(res, 400, { error: 'That is a folder' });
      const textual = TEXT_EXT.test(abs) || st.size < 200000;
      if (!textual || /\.(pdf|png|jpe?g|gif|webp|zip|exe|dll|docx?|xlsx?|pptx?)$/i.test(abs)) {
        return sendJson(res, 200, { path: rel, binary: true, size: st.size, mtime: st.mtime.toISOString() });
      }
      const limit = 1024 * 1024;
      const fd = fs.openSync(abs, 'r');
      const buf = Buffer.alloc(Math.min(st.size, limit));
      fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      return sendJson(res, 200, { path: rel, content: buf.toString('utf8'), truncated: st.size > limit, size: st.size, mtime: st.mtime.toISOString() });
    }
    if ((m = p.match(/^\/api\/agents\/([\w-]+)\/raw$/)) && method === 'GET') {
      const rel = url.searchParams.get('path') || '';
      const { abs, st } = fileInfo(m[1], rel);
      if (st.isDirectory()) return sendJson(res, 400, { error: 'That is a folder' });
      const ext = path.extname(abs).toLowerCase();
      const type = RAW_TYPES[ext] || 'text/plain; charset=utf-8';
      const headers = { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Length': st.size };
      // Agent-written HTML/SVG is shown in a sandbox: no scripts, and no access to the hub's origin.
      if (/^(text\/html|image\/svg)/.test(type)) headers['Content-Security-Policy'] = "sandbox; default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data:";
      res.writeHead(200, headers);
      fs.createReadStream(abs).pipe(res);
      return;
    }
    if ((m = p.match(/^\/api\/agents\/([\w-]+)\/open$/)) && method === 'POST') {
      const body = await readBody(req);
      const dir = hub.agentDir(m[1]);
      const abs = body.path ? safeJoin(dir, body.path) : dir;
      if (process.platform === 'win32') {
        const isFile = fs.existsSync(abs) && fs.statSync(abs).isFile();
        spawn('explorer.exe', isFile ? [`/select,${abs}`] : [abs], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
      }
      return sendJson(res, 200, { ok: true, path: toPosix(abs) });
    }
    if (p === '/api/career/tracker' && method === 'GET') {
      return sendJson(res, 200, readJson(careerTrackerPath(), []) || []);
    }
    if (p === '/api/career/tracker' && method === 'POST') {
      const body = await readBody(req);
      const statuses = ['lead', 'ready', 'applied', 'interviewing', 'offer', 'rejected', 'archived'];
      if (!statuses.includes(body.status)) return sendJson(res, 400, { error: `status must be one of ${statuses.join(', ')}` });
      const list = readJson(careerTrackerPath(), []) || [];
      const item = list.find((x) => x.id === body.id);
      if (!item) return sendJson(res, 404, { error: 'No such tracker entry' });
      item.status = body.status;
      if (body.status === 'applied' && !item.applied) item.applied = nowIso().slice(0, 10);
      item.updated = nowIso().slice(0, 10);
      writeJson(careerTrackerPath(), list);
      return sendJson(res, 200, item);
    }
    if (p === '/api/bounty/programs' && method === 'GET') {
      const programs = loadPrograms(bountyProgramsDir()).map((pr) => ({
        slug: pr.slug,
        error: pr.error || null,
        program: pr.data?.program || pr.slug,
        platform: pr.data?.platform || '',
        url: pr.data?.url || '',
        in_scope: pr.inScope || [],
        out_of_scope: pr.outOfScope || [],
        rules: pr.data?.rules || {},
        approval: readJson(path.join(approvalsDir, `${pr.slug}.json`), null),
        active: !!activeApproval(approvalsDir, pr.slug),
      }));
      return sendJson(res, 200, programs);
    }
    if (p === '/api/bounty/approval' && method === 'POST') {
      const body = await readBody(req);
      const slug = String(body.slug || '');
      const program = loadPrograms(bountyProgramsDir()).find((pr) => pr.slug === slug);
      if (!program) return sendJson(res, 404, { error: 'Unknown program' });
      // The approval stores the scope as it is now (what you reviewed), and lasts at most 7 days.
      const rec = setApproval(approvalsDir, slug, { active_testing: !!body.active_testing, allow_state_changing: !!body.allow_state_changing, days: body.days, note: String(body.note || '').slice(0, 300), program });
      hub.log(`bounty approval ${slug}: ${JSON.stringify(rec)}`);
      return sendJson(res, 200, rec);
    }
    if (p === '/api/bounty/log' && method === 'GET') {
      const lines = readText(path.join(hub.dataDir, 'logs', 'bounty-guard.jsonl')).split('\n').filter(Boolean).slice(-150);
      return sendJson(res, 200, lines.map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { raw: l };
        }
      }));
    }
    if (p === '/api/config' && method === 'GET') return sendJson(res, 200, hub.config());
    if (p === '/api/config' && method === 'POST') {
      const body = await readBody(req);
      const clean = sanitizeConfigPatch(body || {});
      const next = JSON.parse(JSON.stringify(hub.config()));
      const { schedulesEnabled, ...rest } = clean;
      deepMerge(next, rest);
      if (schedulesEnabled) for (const s of schedulesEnabled) next.schedules.find((x) => x.id === s.id).enabled = s.enabled;
      hub.saveConfig(next);
      hub.worker.tick();
      return sendJson(res, 200, next);
    }
    if (p === '/api/usage/refresh' && method === 'POST') {
      await hub.usage.refreshAgy(hub.config().runners?.agy?.bin || 'agy');
      return sendJson(res, 200, hub.usage.get());
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  // Every request goes through here. `remote` = it arrived on the phone/internet listener, where a signed-in
  // session is required for everything except the sign-in page itself.
  async function handle(req, res, { remote = false } = {}) {
    try {
      const url = new URL(req.url, 'http://hub.local');
      if (remote) {
        const p = url.pathname;
        if (p === '/favicon.svg') {
          res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=3600' });
          return res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'favicon.svg')));
        }
        if (p === '/login' && req.method === 'GET') return sendHtml(res, 200, LOGIN_PAGE());
        if (p === '/auth/login' && req.method === 'POST') {
          if (!remoteAccess.allowAttempt(req)) return sendHtml(res, 429, LOGIN_PAGE('Too many attempts. Wait 10 minutes and try again.'));
          const key = new URLSearchParams(await readRaw(req, 4096)).get('key');
          if (!remoteAccess.keyMatches(key)) {
            hub.log(`remote sign-in failed from ${remoteAccess.clientIp(req)}`);
            return sendHtml(res, 401, LOGIN_PAGE('That key is not right.'));
          }
          const sid = remoteAccess.createSession(req);
          hub.log(`remote sign-in from ${remoteAccess.clientIp(req)}`);
          res.writeHead(303, { Location: '/', 'Set-Cookie': remoteAccess.cookie(req, sid), 'Cache-Control': 'no-store' });
          return res.end();
        }
        if (p === '/auth/magic' && req.method === 'GET') {
          if (!remoteAccess.allowAttempt(req) || !remoteAccess.useMagic(url.searchParams.get('t'))) {
            return sendHtml(res, 401, LOGIN_PAGE('This sign-in link has expired or was already used. Enter the access key instead.'));
          }
          const sid = remoteAccess.createSession(req);
          hub.log(`remote sign-in (one-time link) from ${remoteAccess.clientIp(req)}`);
          res.writeHead(303, { Location: '/', 'Set-Cookie': remoteAccess.cookie(req, sid), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
          return res.end();
        }
        if (p === '/auth/logout' && req.method === 'POST') {
          remoteAccess.endSession(req);
          res.writeHead(303, { Location: '/login', 'Set-Cookie': remoteAccess.cookie(req, '', 0) });
          return res.end();
        }
        if (!remoteAccess.session(req)) {
          if (p.startsWith('/api/')) return sendJson(res, 401, { error: 'Sign in first' });
          res.writeHead(303, { Location: '/login', 'Cache-Control': 'no-store' });
          return res.end();
        }
      } else if (!isLoopback(req.socket?.remoteAddress)) {
        // The laptop listener hands out the hub token to whoever loads the page, so it only ever serves this
        // machine, even if "host" in config.json is changed. Other devices use phone & internet access (sign-in).
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('This address only serves the laptop itself. Use Settings -> Phone & internet access for other devices.');
      } else if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) {
        res.writeHead(421, { 'Content-Type': 'text/plain' });
        return res.end('Misdirected request');
      }
      if (url.pathname.startsWith('/api/')) {
        if (!tokenOk(req, url)) return sendJson(res, 401, { error: 'Missing or wrong hub token' });
        return await api(req, res, url, { remote });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
      if (url.pathname === '/lib/markdown.mjs') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'lib', 'markdown.mjs')));
      }
      const entry = STATIC[url.pathname];
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found');
      }
      let body = fs.readFileSync(path.join(PUBLIC_DIR, entry[0]));
      const headers = { 'Content-Type': entry[1], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
      if (entry[0] === 'index.html') {
        body = Buffer.from(body.toString('utf8').replace('%%HUB_TOKEN%%', token));
        headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
        headers['X-Frame-Options'] = 'DENY';
      }
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (err) {
      const status = err.status || (err.code === 'ENOENT' ? 404 : 500);
      if (status >= 500) hub.log(`HTTP ${req.method} ${req.url} failed: ${err.stack || err}`);
      if (!res.headersSent) sendJson(res, status, { error: err.message });
      else res.end();
    }
  }
  const server = http.createServer((req, res) => handle(req, res));
  remoteAccess.handler = handle;

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(listenPort, host, () => {
      const actualPort = server.address().port;
      allowPort(actualPort);
      hub.start();
      if (remoteAccess.cfg().enabled) {
        remoteAccess.start().then((s) => {
          if (!quiet) console.log(s.listening ? `  Phone:  ${s.lan.map((a) => a.url).join('  ') || `port ${s.port}`} (sign-in required)` : `  Phone access could not start: ${s.error}`);
        });
      }
      const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}/`;
      if (!quiet) {
        console.log(`\n  MyAgents hub ${VERSION}`);
        console.log(`  UI:     ${url}`);
        console.log(`  Data:   ${toPosix(hub.dataDir)}`);
        console.log('  Stop:   Ctrl+C (running agent tasks are stopped and can be retried)\n');
      }
      if (open && process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      resolve({
        hub,
        server,
        url,
        port: actualPort,
        token,
        close: () =>
          new Promise((r) => {
            clearInterval(heartbeat);
            for (const c of clients) c.end();
            hub.stop();
            remoteAccess.stop();
            server.close(() => r());
          }),
      });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(HUB_DIR, 'server.mjs');
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const root = args.root ? path.resolve(args.root) : DEFAULT_ROOT;
  const cfg = readJson(path.join(root, 'config.json'), {});
  startServer({ root, port: args.port, open: !args.noOpen && cfg.hub?.open_browser !== false })
    .then(({ close }) => {
      const shutdown = () => {
        console.log('\n  Stopping hub…');
        close().then(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      if (err.code === 'EADDRINUSE') console.error(`\n  Port already in use — is the hub already running? Open it in your browser, or start with --port <other>.\n`);
      else console.error(err);
      process.exit(1);
    });
}
