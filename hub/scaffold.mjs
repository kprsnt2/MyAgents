// "Hire" or scaffold agents: create workspaces (manual, modes, lessons, skills), update config.json,
// open chat rooms, and support full team setup from the first-time Setup Wizard.
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, nowIso, isPlainObject } from './lib/util.mjs';
import { buildManual, buildModes, buildAgentConfigEntry, buildTeamConfig, DEFAULT_ME_TEMPLATE } from './defaults.mjs';
import { isApiProvider } from './providers.mjs';

const RESERVED = new Set(['all', 'team', 'everyone', 'agents', 'user', 'hub', 'you', 'me', 'shared', 'data', 'constructor', 'prototype']);

export function scaffoldAgentFiles(root, spec, { hiredBy = null, role = '', why = '' } = {}) {
  const dir = path.join(root, 'agents', spec.key);
  for (const d of ['notes', 'outputs', 'skills', 'inbox', 'outbox']) ensureDir(path.join(dir, d));
  const extra = hiredBy
    ? `\n## Assigned by @${hiredBy}\n${role || '(Work autonomously from your aim above.)'}\n\nWhy created: ${why || '(not given)'}\n`
    : '';
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), buildManual({ ...spec, role }) + extra);
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '@AGENTS.md\n');
  fs.writeFileSync(path.join(dir, 'modes.md'), buildModes({ isChief: spec.isChief || spec.key === 'chief', isBuzz: spec.isBuzz || spec.key === 'buzz' }));
  if (!fs.existsSync(path.join(dir, 'lessons.md'))) {
    fs.writeFileSync(path.join(dir, 'lessons.md'), `# Lessons (${spec.name}'s journal)\n\n> Format: \`- YYYY-MM-DD [task id]: lesson\`\n\n`);
  }
  fs.writeFileSync(path.join(dir, 'notes', 'README.md'), `# notes/\n\n${spec.name}'s working notes.\n`);
  fs.writeFileSync(path.join(dir, 'outputs', 'README.md'), `# outputs/\n\nDeliverables ${spec.name} prepared for you.\n`);
  return dir;
}

export function scaffoldAgent(hub, { key, name, icon, purpose, runner, provider, model, role, hiredBy, why } = {}) {
  key = String(key || '').trim().toLowerCase();
  name = String(name || '').replace(/[\u0000-\u001f\u007f<>`]/g, '').trim().slice(0, 40);
  purpose = String(purpose || '').trim().slice(0, 600);
  role = String(role || '').trim().slice(0, 4000);
  why = String(why || '').trim().slice(0, 400);
  icon = String(icon || '🤖').replace(/[\u0000-\u001f\u007f<>&"'`\\]/g, '').trim().slice(0, 8) || '🤖';
  const fail = (msg, status = 400) => {
    const err = new Error(msg);
    err.status = status;
    throw err;
  };
  if (!/^[a-z][a-z0-9-]{1,19}$/.test(key) || RESERVED.has(key)) fail('The handle must be 2–20 lowercase letters/digits/dashes, start with a letter, and not be a reserved word.');
  if (!name) fail('Give the agent a name.');
  if (purpose.length < 6) fail('Describe what the agent should do (at least a few words).');
  const cfg = hub.config();
  if (Object.hasOwn(cfg.agents, key)) fail(`An agent called "${key}" already exists.`, 409);
  const dir = path.join(hub.root, 'agents', key);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) fail(`The folder agents/${key} already exists and is not empty.`, 409);

  const spec = { key, name, icon, purpose, isChief: key === 'chief', isBuzz: key === 'buzz' };
  scaffoldAgentFiles(hub.root, spec, { hiredBy, role, why });

  const next = JSON.parse(JSON.stringify(cfg));
  const chosenRunner = runner || cfg.queue?.default_runner || cfg.provider?.default || 'gemini';
  const chosenProvider = provider || (isApiProvider(chosenRunner) ? chosenRunner : cfg.provider?.default || 'gemini');
  next.agents[key] = {
    ...buildAgentConfigEntry(spec, {
      runner: chosenRunner,
      provider: chosenProvider,
      tier: cfg.provider?.tier || 'free',
      model: model || '',
    }),
    created_at: nowIso(),
    ...(hiredBy ? { hired_by: hiredBy, hire_why: why } : {}),
  };
  if (!isPlainObject(next.agents[key])) fail('Could not build the config entry.', 500);
  if (!hiredBy) {
    next.schedules = [
      ...(next.schedules || []).filter((s) => s.id !== `${key}-weekly-evolve`),
      { id: `${key}-weekly-evolve`, enabled: true, title: `${name}: weekly self-improvement`, every: 'weekly', day: 'sun', at: '21:30', agent: key, mode: 'evolve', only_if_changed: true, input: 'Weekly self-improvement pass.' },
    ];
  }
  hub.saveConfig(next);
  hub.conversation.ensureRooms();
  return next.agents[key];
}

/**
 * Apply a full First-Time Setup payload (or reset to defaults) on a local hub instance.
 */
export function applySetupToLocalHub(hub, payload = {}) {
  const cur = hub.config();
  const built = buildTeamConfig({
    teamName: payload.team_name ?? cur.setup?.team_name,
    provider: payload.provider ?? cur.provider?.default ?? 'gemini',
    tier: payload.tier ?? cur.provider?.tier ?? 'free',
    model: payload.model || process.env.MYAGENTS_MODEL || '',
    runner: payload.runner ?? '',
    maxOutputTokens: payload.max_output_tokens ?? cur.provider?.max_output_tokens,
    useDefaults: payload.use_defaults !== false && !(Array.isArray(payload.agents) && payload.agents.length > 0),
    customAgents: payload.agents || [],
    count: payload.count,
    setupCompleted: true,
  });
  const specs = built._specs || [];
  delete built._specs;

  // Move any agents no longer in the selected team to agents/_retired/ so nothing is lost.
  const nextKeys = new Set(Object.keys(built.agents));
  for (const oldKey of Object.keys(cur.agents || {})) {
    if (!nextKeys.has(oldKey)) {
      const from = path.resolve(hub.root, cur.agents[oldKey].dir || `agents/${oldKey}`);
      if (fs.existsSync(from)) {
        const to = path.join(hub.root, 'agents', '_retired', `${oldKey}-${nowIso().slice(0, 10)}-${Date.now() % 100000}`);
        ensureDir(path.dirname(to));
        try {
          fs.renameSync(from, to);
        } catch {}
      }
    }
  }

  for (const spec of specs) {
    scaffoldAgentFiles(hub.root, spec);
  }

  // Update shared/me.md if user provided profile text
  const sharedDir = ensureDir(path.join(hub.root, 'shared'));
  if (typeof payload.me_text === 'string' && payload.me_text.trim()) {
    fs.writeFileSync(path.join(sharedDir, 'me.md'), payload.me_text.trim() + '\n');
  } else if (!fs.existsSync(path.join(sharedDir, 'me.md'))) {
    fs.writeFileSync(path.join(sharedDir, 'me.md'), DEFAULT_ME_TEMPLATE);
  }

  const next = {
    ...cur,
    setup: built.setup,
    provider: built.provider,
    queue: { ...cur.queue, default_runner: built.queue.default_runner },
    chat: { ...cur.chat, default_agent: built.chat.default_agent },
    agents: built.agents,
  };
  hub.saveConfig(next);
  hub.conversation.ensureRooms();
  return next;
}
