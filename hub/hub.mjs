// Wires the hub together: config, task store, chat rooms, conversation engine, usage tracking, worker,
// scheduler, git history, Telegram bridge and notifications.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { DEFAULT_ROOT, ensureDir, readJson, writeJson, nowIso, safeJoin, truncate } from './lib/util.mjs';
import { requestKey, duplicateReason } from './lib/dedupe.mjs';
import { APPROVAL_TEXT } from './prompts.mjs';
import { Store } from './store.mjs';
import { Usage } from './usage.mjs';
import { Worker } from './worker.mjs';
import { Scheduler, newestLearning } from './scheduler.mjs';
import { Rooms } from './rooms.mjs';
import { Conversation } from './conversation.mjs';
import { TelegramBridge } from './telegram.mjs';
import { GitHistory } from './gitlog.mjs';
import { writeTeamSnapshot, writeAgentFeedback } from './snapshot.mjs';
import { loadModes } from './prompts.mjs';
import { route, inferMode, titleFor } from './router.mjs';
import { scaffoldAgent } from './scaffold.mjs';
import { isApiProvider } from './providers.mjs';

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

function windowsToast(title, body) {
  if (process.platform !== 'win32') return;
  // Text is passed through environment variables and XML-escaped inside PowerShell: no string injection.
  const script = [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$t = [Security.SecurityElement]::Escape($env:PRASH_TOAST_TITLE)',
    '$b = [Security.SecurityElement]::Escape($env:PRASH_TOAST_BODY)',
    '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '$x.LoadXml("<toast><visual><binding template=\'ToastGeneric\'><text>$t</text><text>$b</text></binding></visual></toast>")',
    "$n = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe')",
    '$n.Show([Windows.UI.Notifications.ToastNotification]::new($x))',
  ].join('; ');
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      env: { ...process.env, PRASH_TOAST_TITLE: truncate(title, 120), PRASH_TOAST_BODY: truncate(body, 240) },
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Autonomy (config.json "queue"): agents work on their own and only come to the user when they are blocked.
//  - max_asks_per_task: questions an agent may ask in one task; the next one closes the task (as done)
//  - max_parked_per_agent / parked_expire_days: follow-ups beyond the daily limit wait ("parked") and start by
//    themselves when the limit resets; a full backlog drops new ones, and stale ones expire
//  - auto_continue / max_auto_continues: a run stopped by a limit (time, budget, usage, a hub restart) continues
//    by itself once the limit allows it, this many times per task
export const AUTONOMY_DEFAULTS = { max_asks_per_task: 2, max_parked_per_agent: 10, parked_expire_days: 7, auto_continue: true, max_auto_continues: 2 };
// Self-evolution (config.json "evolve", overridable per agent with agents.<key>.evolve) is ONE policy per agent with two
// ways in that share one clock, the agent's last evolve pass (whatever started it), so they never double up:
//  - after `after_tasks` finished tasks (at most every `min_hours`): busy agents improve sooner (maybeAutoEvolve);
//  - at the agent's weekly slot (its enabled "evolve" schedule, spread over the week in Settings → Schedules), when
//    something is new since the last pass: finished work, or changed lessons/skills (evolveSkipReason);
//  - agents without a weekly slot (e.g. hired ones) evolve weekly (`max_days`) when active instead.
export const EVOLVE_DEFAULTS = { auto: true, after_tasks: 8, min_hours: 24, max_days: 7 };

export function createHub({ root = DEFAULT_ROOT, configOverride = null } = {}) {
  const dataDir = ensureDir(path.join(root, 'data'));
  const configFile = path.join(root, 'config.json');
  const logFile = path.join(ensureDir(path.join(dataDir, 'logs')), 'hub.log');

  const loadConfig = () => {
    const cfg = configOverride ?? readJson(configFile, null);
    if (!cfg || !cfg.agents) throw new Error(`config.json is missing or invalid at ${configFile}`);
    cfg.queue ||= {};
    cfg.runners ||= {};
    cfg.schedules ||= [];
    cfg.notify ||= {};
    return cfg;
  };
  let config = loadConfig();

  const hub = new EventEmitter();
  hub.setMaxListeners(100);
  hub.root = root;
  hub.dataDir = dataDir;
  hub.configFile = configFile;
  hub.config = () => config;
  hub.saveConfig = (next) => {
    if (!configOverride) writeJson(configFile, next);
    else Object.assign(configOverride, next);
    config = next;
    hub.emit('config', config);
  };
  hub.log = (msg) => {
    try {
      fs.appendFileSync(logFile, `${nowIso()} ${msg}\n`);
    } catch {}
  };

  hub.store = new Store(dataDir);
  hub.rooms = new Rooms(dataDir);
  hub.usage = new Usage(dataDir, (u) => hub.emit('usage', u));
  hub.worker = new Worker(hub);
  hub.scheduler = new Scheduler(hub);
  hub.git = new GitHistory(hub);

  // Own keys only, so "constructor" or "__proto__" (from a URL, an outbox file…) never count as an agent.
  hub.hasAgent = (key) => typeof key === 'string' && Object.hasOwn(config.agents, key);
  hub.agentDir = (key) => {
    if (!hub.hasAgent(key)) throw httpError(404, `Unknown agent "${key}"`);
    return path.resolve(root, config.agents[key].dir);
  };
  hub.modes = (key) => loadModes(hub.agentDir(key));
  hub.knownModes = () => Object.fromEntries(Object.keys(config.agents).map((k) => [k, hub.modes(k).map((m) => m.key)]));

  // ---------------------------------------------------------------- autonomy: duplicates, daily limits, parking

  hub.autonomy = () => {
    const q = config.queue || {};
    const out = { ...AUTONOMY_DEFAULTS };
    for (const [k, def] of Object.entries(AUTONOMY_DEFAULTS)) {
      if (q[k] === undefined || q[k] === null || q[k] === '') continue;
      out[k] = typeof def === 'boolean' ? !!q[k] : Math.max(0, Number(q[k]) || 0);
    }
    return out;
  };
  hub.proposalKey = requestKey;

  /**
   * An earlier task that the request repeats ({task, reason}), or null. Looks at the last 30 days of the same
   * agent and mode (see lib/dedupe.mjs for what counts). `forRun`: the check right before a proposed task
   * starts, where only work that was really done or is under way counts, plus older queued copies.
   */
  hub.findDuplicate = (agent, mode, input, { title = '', excludeId = null, forRun = false, createdAt = null } = {}) => {
    const since = Date.now() - 30 * 86400000;
    const next = { agent, mode, input, title: title || titleFor(mode, input) };
    for (const t of hub.store.list()) {
      if (t.id === excludeId || t.kind === 'chat' || t.agent !== agent || t.mode !== mode) continue;
      if (Date.parse(t.created_at) < since) continue;
      if (forRun) {
        const committed = ['running', 'done', 'needs_you'].includes(t.status) || (t.status === 'queued' && createdAt && String(t.created_at) < String(createdAt));
        if (!committed) continue;
      } else if (['cancelled', 'failed', 'interrupted'].includes(t.status)) continue;
      const reason = duplicateReason(next, t);
      if (reason) return { task: t, reason };
    }
    return null;
  };
  /** Follow-ups an agent may start on its own per day (agent setting, else the queue setting); "unlimited" (or -1): no limit. */
  hub.dailyCap = (proposer) => {
    const v = config.agents[proposer]?.auto_approve_daily_cap ?? config.queue.auto_approve_daily_cap ?? 20;
    return v === 'unlimited' || Number(v) < 0 ? Infinity : Math.max(0, Number(v) || 0);
  };
  hub.autoApprovedToday = (proposer, now = new Date()) => {
    const today = new Date(now).toDateString();
    return hub.store.list().filter((t) => t.auto_approved && !t.for_user && t.proposed_by === proposer && new Date(t.auto_approved_at || t.created_at).toDateString() === today).length;
  };
  hub.parkedCount = (proposer) => hub.store.list().filter((t) => t.status === 'parked' && (t.proposed_by || t.agent) === proposer).length;

  /**
   * Start parked follow-ups whose proposer is under its daily limit again (i.e. after midnight), oldest first,
   * and drop ones that waited too long. Called every minute by the scheduler.
   */
  hub.releaseParked = (now = new Date()) => {
    const A = hub.autonomy();
    const parked = hub.store
      .list()
      .filter((t) => t.status === 'parked')
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const started = [];
    for (const t of parked) {
      if (now - Date.parse(t.parked_at || t.created_at) > A.parked_expire_days * 86400000) {
        hub.store.update(t.id, (x) => {
          x.status = 'dismissed';
          x.messages.push({ role: 'system', text: `Dropped: it stayed parked for more than ${A.parked_expire_days} days.`, at: nowIso() });
        });
        continue;
      }
      if (!config.queue.auto_approve_proposals) continue;
      const proposer = t.proposed_by || t.agent;
      if (hub.autoApprovedToday(proposer, now) >= hub.dailyCap(proposer)) continue;
      hub.store.update(t.id, (x) => {
        x.status = 'queued';
        x.auto_approved = true;
        x.auto_approved_at = nowIso();
        x.queued_at = nowIso();
        x.cap_reached = false;
        x.messages.push({ role: 'system', text: 'Started automatically: the daily limit has reset.', at: nowIso() });
      });
      started.push(t);
    }
    if (started.length) {
      const by = {};
      for (const t of started) by[t.proposed_by || t.agent] = (by[t.proposed_by || t.agent] || 0) + 1;
      if (hub.rooms.has('team')) {
        const who = Object.entries(by)
          .map(([k, n]) => `${config.agents[k]?.icon || '🤖'} ${config.agents[k]?.name || k}: ${n}`)
          .join(', ');
        hub.rooms.post('team', { from: 'hub', kind: 'system', text: `▶ Daily limits reset: ${started.length} parked follow-up${started.length === 1 ? '' : 's'} started on ${started.length === 1 ? 'its' : 'their'} own (${who}).` });
      }
      hub.log(`released ${started.length} parked task(s)`);
      hub.worker.tick();
    }
    return started;
  };

  // ---------------------------------------------------------------- self-evolution for every agent

  hub.evolveSettings = (key) => {
    const s = { ...EVOLVE_DEFAULTS, ...(config.evolve || {}), ...(config.agents[key]?.evolve || {}) };
    return { auto: s.auto !== false, after_tasks: Math.max(1, Number(s.after_tasks) || 8), min_hours: Math.max(0, Number(s.min_hours) || 0), max_days: Math.max(1, Number(s.max_days) || 7) };
  };

  /** What an agent did since its last self-improvement pass (used for auto-evolve and Chief's team status). */
  hub.evolveState = (key, tasks = hub.store.list()) => {
    const mine = tasks.filter((t) => t.agent === key);
    const evolves = mine.filter((t) => t.mode === 'evolve' && t.kind !== 'chat');
    const open = evolves.find((t) => ['proposed', 'parked', 'queued', 'running', 'needs_you'].includes(t.status)) || null;
    const last = evolves.filter((t) => !['cancelled', 'dismissed'].includes(t.status)).reduce((m, t) => Math.max(m, Date.parse(t.created_at) || 0), 0);
    const tasksSince = mine.filter((t) => t.kind !== 'chat' && t.mode !== 'evolve' && t.status === 'done' && Date.parse(t.updated_at) > last).length;
    const chatsSince = mine.filter((t) => t.kind === 'chat').reduce((n, t) => n + t.runs.filter((r) => r.ok && Date.parse(r.finished_at || 0) > last).length, 0);
    // The clock for "weekly when active" starts at the last pass, or (never evolved) at the agent's first activity.
    const first = mine.reduce((m, t) => Math.min(m, Date.parse(t.created_at) || Infinity), Infinity);
    const since = last || (Number.isFinite(first) ? first : Date.now());
    // When the latest finished pass ended (what "learned something new since" is measured against).
    const lastFinished = evolves
      .filter((t) => t.status === 'done')
      .reduce((m, t) => Math.max(m, Date.parse(t.runs?.[t.runs.length - 1]?.finished_at || t.updated_at) || 0), 0);
    return { last: last || null, lastFinished: lastFinished || null, since, open, tasksSince, chatsSince, activity: tasksSince + Math.floor(chatsSince / 5) };
  };

  /** The agent's weekly evolve slot: its enabled "evolve" schedule (Settings → Schedules), or null. */
  hub.weeklyEvolveSlot = (key) => (config.schedules || []).find((s) => s?.enabled && s.agent === key && s.mode === 'evolve') || null;

  /** Why the weekly slot should not run an evolve pass now (or null: run it). Shares the clock with maybeAutoEvolve. */
  hub.evolveSkipReason = (key, now = new Date()) => {
    if (!hub.hasAgent(key)) return 'unknown agent';
    const s = hub.evolveSettings(key);
    if (!s.auto) return 'self-evolution is switched off for it';
    const st = hub.evolveState(key);
    if (st.open) return `an evolve pass is already ${st.open.status}`;
    if (!st.lastFinished) return null; // never evolved yet
    if (now - st.lastFinished < s.min_hours * 3600000) return 'it evolved recently';
    if (st.tasksSince > 0 || newestLearning(hub.agentDir(key)) > st.lastFinished) return null;
    return 'it learned nothing new since its last pass';
  };

  /**
   * Queue an `evolve` run for every agent that is due (see EVOLVE_DEFAULTS): enough new work since its last pass,
   * or a week of activity. Low priority, so real work goes first. Called every minute by the scheduler.
   */
  hub.maybeAutoEvolve = (now = new Date()) => {
    const made = [];
    const all = hub.store.list();
    for (const key of Object.keys(config.agents)) {
      const s = hub.evolveSettings(key);
      if (!s.auto) continue;
      let modes = [];
      try {
        modes = hub.modes(key).map((m) => m.key);
      } catch {
        continue;
      }
      if (!modes.includes('evolve')) continue;
      const st = hub.evolveState(key, all);
      if (st.open) continue;
      const hours = (now - st.since) / 3600000;
      // Weekly cadence comes from the agent's weekly slot (the scheduler); only agents without one use max_days here.
      const weekly = !hub.weeklyEvolveSlot(key) && st.activity >= 1 && hours >= s.max_days * 24;
      const due = (st.activity >= s.after_tasks && hours >= s.min_hours) || weekly;
      if (!due) continue;
      const what = [st.tasksSince ? `${st.tasksSince} finished task${st.tasksSince === 1 ? '' : 's'}` : '', st.chatsSince ? `${st.chatsSince} chat repl${st.chatsSince === 1 ? 'y' : 'ies'}` : '']
        .filter(Boolean)
        .join(' and ');
      try {
        made.push(
          hub.createTask({
            text:
              `Automatic self-improvement pass (${what} since your last one). Fold the new lessons into your skills: merge duplicates, turn repeated ` +
              'lessons into rules, and fix what went wrong recently (questions you asked the user, repeated or rejected proposals, blocked actions, ' +
              'failures and limit stops). Add a dated entry to skills/CHANGELOG.md.',
            agent: key,
            mode: 'evolve',
            source: 'auto',
            title: `Evolve: self-improvement after ${what}`,
            priority: -1,
            why: 'Agents improve themselves automatically when they have new lessons to fold in (Settings → Autonomy).',
          }),
        );
      } catch (err) {
        hub.log(`auto-evolve for ${key} failed: ${err.message}`);
      }
    }
    return made;
  };

  /** Create a work task from free text, routing it to an agent/mode unless they are given. */
  // `forUser`: a hand-off an agent made while answering the user, i.e. the user's own request; it starts at once and
  // does not count against the agent's daily limit for self-started work.
  hub.createTask = ({ text, agent, mode, runner, model, title, source = 'ui', attachments = [], parent = null, why = '', proposedBy = null, schedule_id = null, priority = 0, status, room = null, room_msg = null, context = '', forUser = false } = {}) => {
    const raw = String(text || '').trim();
    if (!raw && !attachments.length) throw httpError(400, 'Please write a task or paste a link.');
    const modes = hub.knownModes();
    const r = route(raw, { agents: Object.keys(config.agents), modes });
    const agentKey = agent && agent !== 'auto' ? agent : r.agent;
    if (!hub.hasAgent(agentKey)) throw httpError(400, `Unknown agent "${agentKey}"`);
    // The model name ends up on the CLI/API call: plain model names (including provider/model:tag).
    if (model && model !== 'default' && !/^[\w.[\]][\w.[\]/:-]{0,119}$/.test(String(model))) throw httpError(400, 'That is not a valid model name.');
    const agentModes = modes[agentKey];
    let modeKey = mode && mode !== 'auto' ? mode : agentKey === r.agent ? r.mode : inferMode(agentKey, r.input);
    if (!agentModes.includes(modeKey)) modeKey = agentModes.includes('chat') ? 'chat' : agentModes[0];
    const agentCfg = config.agents[agentKey];
    const runnerKey = runner && runner !== 'default' ? runner : null;
    const allowedRunners = agentCfg.runners_allowed || ['claude'];
    const runnerOk = !runnerKey || allowedRunners.includes(runnerKey) || (isApiProvider(runnerKey) && allowedRunners.includes('api'));
    if (!runnerOk) throw httpError(400, `Runner "${runnerKey}" is not allowed for ${agentKey}`);
    const input = r.input || raw || '(see attached files)';
    const parentTask = parent ? hub.store.get(parent) : null;
    const taskTitle = truncate(title || titleFor(modeKey, input), 110);
    let autoApproved = false;
    let capReached = false;
    let parked = false;
    if (source === 'handoff') {
      // Work agents hand to each other: repeats are rejected right away; the rest starts without the user, up to
      // the proposer's daily limit; beyond it, it is parked until the limit resets (no approval click needed).
      const dup = hub.findDuplicate(agentKey, modeKey, input, { title: taskTitle });
      if (dup) throw Object.assign(httpError(409, `Duplicate of task ${dup.task.id} ("${truncate(dup.task.title, 60)}", ${dup.task.status}): ${dup.reason}`), { duplicate: dup.task.id });
      if (!status && forUser) autoApproved = true;
      else if (!status && config.queue.auto_approve_proposals) {
        const proposer = proposedBy || agentKey;
        const cap = hub.dailyCap(proposer);
        if (hub.autoApprovedToday(proposer) < cap) autoApproved = true;
        else {
          capReached = true;
          if (cap > 0) {
            const max = hub.autonomy().max_parked_per_agent;
            if (hub.parkedCount(proposer) >= max) {
              throw Object.assign(httpError(429, `${config.agents[proposer]?.name || proposer} already has ${max} follow-ups parked until its daily limit resets, so this one was dropped. Keep the idea in your own notes and propose it again later.`), { backlogFull: true });
            }
            parked = true;
          }
        }
      }
    }
    const initialStatus = status || (source === 'handoff' ? (autoApproved ? 'queued' : parked ? 'parked' : 'proposed') : 'queued');
    const task = hub.store.create({
      title: taskTitle,
      agent: agentKey,
      mode: modeKey,
      input,
      runner: runnerKey,
      model: model && model !== 'default' ? model : null,
      status: initialStatus,
      source,
      parent,
      why: why || (proposedBy ? `Proposed by ${config.agents[proposedBy]?.name || proposedBy}` : ''),
      proposed_by: proposedBy,
      schedule_id,
      priority,
      room: room || parentTask?.room || (hub.rooms.has('team') ? 'team' : null),
      room_msg,
      context,
      auto_approved: autoApproved,
      auto_approved_at: autoApproved ? nowIso() : null,
      cap_reached: capReached,
      parked_at: parked ? nowIso() : null,
      for_user: source === 'handoff' && !!forUser,
    });
    if (attachments.length) {
      const agentDir = hub.agentDir(agentKey);
      const saved = [];
      for (const a of attachments.slice(0, 10)) {
        const name = path.basename(String(a.name || 'file')).replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'file';
        const buf = Buffer.from(String(a.data || ''), 'base64');
        if (buf.length > MAX_ATTACHMENT_BYTES) continue;
        const rel = `inbox/${task.id}/${name}`;
        const dest = safeJoin(agentDir, rel);
        ensureDir(path.dirname(dest));
        fs.writeFileSync(dest, buf);
        saved.push(rel);
      }
      hub.store.update(task.id, { attachments: saved });
    }
    hub.log(`task ${task.id} created (${agentKey}/${modeKey}, ${source})`);
    const created = hub.store.get(task.id);
    hub.emit('task-created', created);
    return created;
  };

  /** Shared by the web UI, the CLI and Telegram buttons. */
  hub.taskAction = (id, action, { text = '' } = {}) => {
    const t = hub.store.require(id);
    const requeue = (x, note) => {
      x.status = 'queued';
      x.needs = null;
      x.queued_at = nowIso();
      x.archived = false;
      if (note) x.messages.push({ role: 'user', text: note, at: nowIso() });
    };
    switch (action) {
      case 'cancel':
        if (t.status === 'running') hub.worker.cancel(t.id);
        else if (['queued', 'proposed', 'parked', 'needs_you', 'interrupted'].includes(t.status)) hub.store.update(t.id, { status: 'cancelled' });
        break;
      case 'retry':
        if (!['failed', 'cancelled', 'interrupted', 'done', 'dismissed'].includes(t.status)) throw httpError(409, `Cannot retry a ${t.status} task`);
        hub.store.update(t.id, (x) => {
          requeue(x);
          x.auto_continues = 0;
          x.not_before = null;
        });
        break;
      case 'approve':
        if (t.status === 'proposed' || t.status === 'parked') {
          // "Run now": the user's click, so it doesn't count against the agent's daily limit.
          hub.store.update(t.id, (x) => {
            requeue(x);
            x.cap_reached = false;
          });
        } else if (t.status === 'needs_you') {
          // A bare approval carries no new information: the agent must finish with its own recommendations
          // (prompts.buildFollowupPrompt), and if it asks again anyway the worker closes the task.
          const body = String(text || '').trim();
          hub.store.update(t.id, (x) => {
            requeue(x);
            x.auto_continues = 0;
            x.messages.push(body ? { role: 'user', text: body, at: nowIso() } : { role: 'user', text: APPROVAL_TEXT, at: nowIso(), approval: true });
          });
        } else throw httpError(409, `Nothing to approve: the task is ${t.status}`);
        break;
      case 'dismiss':
        if (!['proposed', 'parked'].includes(t.status)) throw httpError(409, `Only proposals can be dismissed (this one is ${t.status})`);
        hub.store.update(t.id, { status: 'dismissed' });
        break;
      case 'done':
        if (t.status === 'running') throw httpError(409, 'Task is running');
        hub.store.update(t.id, { status: 'done', needs: null });
        break;
      case 'archive':
        hub.store.update(t.id, { archived: !t.archived });
        break;
      case 'delete':
        if (t.status === 'running') throw httpError(409, 'Cancel the task first');
        hub.store.remove(t.id);
        return null;
      default:
        throw httpError(400, `Unknown action "${action}"`);
    }
    hub.worker.tick();
    return hub.store.get(t.id);
  };

  hub.replyToTask = (id, text) => {
    const body = String(text || '').trim();
    if (!body) throw httpError(400, 'Empty reply');
    const t = hub.store.require(id);
    if (t.status === 'running') throw httpError(409, 'The agent is still working on this task. Wait for it to finish or cancel it.');
    hub.store.update(t.id, (x) => {
      x.messages.push({ role: 'user', text: body, at: nowIso() });
      x.status = 'queued';
      x.needs = null;
      x.queued_at = nowIso();
      x.archived = false;
      x.auto_continues = 0;
      x.not_before = null;
    });
    hub.worker.tick();
    return hub.store.get(t.id);
  };

  hub.setQueuePaused = (paused) => {
    const next = JSON.parse(JSON.stringify(config));
    next.queue.paused = !!paused;
    hub.saveConfig(next);
    hub.worker.tick();
  };

  // ---------------------------------------------------------------- Claude usage limit: continue on agy, or wait?

  const holdFile = path.join(dataDir, 'usage-hold.json');
  hub.usageHold = readJson(holdFile, null);
  const saveHold = () => writeJson(holdFile, hub.usageHold);
  const activeHold = () => (hub.usageHold && Date.now() < hub.usageHold.until ? hub.usageHold : null);
  const resetText = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const agyAllowed = (agentKey) => (config.agents[agentKey]?.runners_allowed || ['claude']).includes('agy');

  hub.usageHoldState = () => {
    const h = activeHold();
    return h ? { until: h.until, decision: h.decision, reason: h.reason } : null;
  };

  /**
   * Called by the worker when a Claude task is held by the usage limit. Records the hold window, asks the user
   * once per window (or applies the saved policy), and returns 'agy', 'wait' or null (still waiting for an answer).
   */
  hub.claudeLimitDecision = (gate) => {
    const policy = config.queue.on_claude_limit || 'ask';
    const until = Number(gate.until) || Date.now() + 3600000;
    let h = activeHold();
    if (!h || Math.abs(h.until - until) > 60000) {
      h = hub.usageHold = { runner: 'claude', until, reason: gate.reason, decision: policy === 'ask' ? null : policy, asked_at: nowIso(), msg: null };
      const held = hub.store.list().filter((t) => t.status === 'queued' && (t.session_runner || t.runner || config.agents[t.agent]?.runner || config.queue?.default_runner || 'claude') === 'claude');
      const movable = held.filter((t) => agyAllowed(t.agent)).length;
      const pct = gate.utilization ? `${Math.round(gate.utilization * 100)}%` : 'its limit';
      const agy = hub.usage.get().agy;
      const agyLeft = agy?.weekly ? ` (${Math.round(agy.weekly.remaining * 100)}% of agy's weekly quota left)` : '';
      if (hub.rooms.has('team')) {
        const text =
          policy === 'ask'
            ? `⏸ **Claude reached ${pct} of its ${gate.window || ''} usage window** (your limit is ${Math.round((gate.limit || 0.85) * 100)}%). ${held.length} task${held.length === 1 ? ' is' : 's are'} waiting.\nContinue on **agy (Gemini)**${agyLeft}, or **wait** until about ${resetText(until)} when Claude's window resets?${held.length - movable > 0 ? `\n(${held.length - movable} of them can only run on Claude and will wait either way.)` : ''}\n_No answer needed: if you don't choose, everything continues on its own when the window resets._`
            : policy === 'agy'
              ? `⏸ Claude reached ${pct} of its ${gate.window || ''} window: switching work to **agy** until about ${resetText(until)} (your setting).`
              : `⏸ Claude reached ${pct} of its ${gate.window || ''} window: waiting until about ${resetText(until)} (your setting).`;
        h.msg = hub.rooms.post('team', { from: 'hub', kind: 'usage', text, hold: { until, decision: h.decision } }).id;
      }
      saveHold();
    }
    return h.decision;
  };

  /** Move a queued task to agy (fresh agy session; the task brief is re-sent in full). */
  hub.switchToAgy = (taskId) => {
    hub.store.update(taskId, (t) => {
      const hadClaudeSession = t.session_runner === 'claude' && t.runs.some((r) => r.session_started);
      t.runner = 'agy';
      t.fallback_until = hub.usageHold?.until || null;
      if (t.session_runner && t.session_runner !== 'agy') {
        t.session_id = null;
        t.session_runner = null;
        for (const r of t.runs) r.session_started = false;
      }
      t.hold_reason = null;
      if (hadClaudeSession && t.kind !== 'chat') t.messages.push({ role: 'system', text: 'Continuing on agy (Gemini) because Claude could not be used (usage limit or billing). The agent starts a fresh session with the full task.', at: nowIso() });
    });
  };

  hub.decideUsage = (choice, { always = false } = {}) => {
    if (!['agy', 'wait'].includes(choice)) throw httpError(400, 'Choose "agy" or "wait".');
    let h = activeHold();
    if (!h) h = hub.usageHold = { runner: 'claude', until: Date.now() + 5 * 3600000, reason: 'chosen in advance', decision: null, asked_at: nowIso(), msg: null };
    h.decision = choice;
    h.decided_at = nowIso();
    saveHold();
    if (always) {
      const next = JSON.parse(JSON.stringify(config));
      next.queue.on_claude_limit = choice;
      hub.saveConfig(next);
    }
    if (h.msg && hub.rooms.has('team')) hub.rooms.edit('team', h.msg, { hold: { until: h.until, decision: choice } });
    const held = hub.store.list().filter((t) => t.status === 'queued' && (t.session_runner || t.runner || config.agents[t.agent]?.runner || config.queue?.default_runner || 'claude') === 'claude');
    const stuck = held.filter((t) => !agyAllowed(t.agent)).length;
    if (hub.rooms.has('team')) {
      hub.rooms.post('team', {
        from: 'hub',
        kind: 'system',
        text:
          choice === 'agy'
            ? `▶ Continuing on **agy** until Claude's window resets (about ${resetText(h.until)}).${stuck ? ` ${stuck} Claude-only task${stuck === 1 ? '' : 's'} (e.g. Bounty) will wait.` : ''}${always ? ' I will do this automatically from now on (change it in Settings).' : ''}`
            : `⏳ Waiting for Claude's window to reset (about ${resetText(h.until)}).${always ? ' I will always wait from now on (change it in Settings).' : ''}`,
      });
    }
    hub.worker.tick();
    return hub.usageHoldState();
  };

  /**
   * An agent with "can_hire" (Chief) creates a new agent from an outbox "hire" item. Limits: hires per 7 days and a
   * team-size cap. The new agent gets the safe default policy (no guard changes, no sharing, no schedules), the
   * hiring agent's role text in its manual, and optionally a first task. The user can undo with `retire`.
   */
  hub.hireAgent = (spec, { by }) => {
    const rule = config.agents[by]?.can_hire;
    if (!rule) throw httpError(403, `${by} is not allowed to hire agents.`);
    const perWeek = Number(rule.per_week ?? 999);
    const maxAgents = Number(rule.max_agents ?? 25);
    const weekAgo = Date.now() - 7 * 86400000;
    const recent = Object.values(config.agents).filter((a) => a.hired_by && Date.parse(a.created_at) > weekAgo).length;
    if (recent >= perWeek) throw httpError(429, `Hiring limit reached (${perWeek} new agents per 7 days). Ask the user instead.`);
    if (Object.keys(config.agents).length >= maxAgents) throw httpError(429, `The team is at its maximum size (${maxAgents} agents). Ask the user instead.`);
    const entry = scaffoldAgent(hub, { key: spec.key, name: spec.name, icon: spec.icon, purpose: spec.purpose, role: spec.role, why: spec.why, hiredBy: by });
    const key = String(spec.key).trim().toLowerCase();
    const hirer = config.agents[by];
    const hireMsg = hub.rooms.post('team', {
      from: 'hub',
      kind: 'system',
      text: `${hirer.icon || '🤖'} **${hirer.name || by}** hired ${entry.icon} **${entry.name}** (@${key}).${spec.why ? ` Why: ${truncate(String(spec.why), 300)}` : ''}\nNot needed? Say so, or run \`node hub/cli.mjs retire ${key}\`.`,
    });
    hub.conversation?.queueActionComment?.('team', hireMsg?.id, by);
    hub.log(`${by} hired agent ${key}`);
    let first = null;
    const firstTask = typeof spec.first_task === 'string' ? spec.first_task.trim() : '';
    if (firstTask) {
      try {
        first = hub.createTask({ text: truncate(firstTask, 6000), agent: key, mode: 'task', source: 'handoff', why: `First task from ${hirer.name || by}`, proposedBy: by });
      } catch (err) {
        hub.log(`first task for ${key} failed: ${err.message}`);
      }
    }
    return { key, agent: entry, first_task: first?.id || null };
  };

  /** Remove a hired agent from the team. Its folder moves to agents/_retired/ (nothing is deleted). */
  hub.retireAgent = (key) => {
    key = String(key || '').toLowerCase();
    const a = hub.hasAgent(key) ? config.agents[key] : null;
    if (!a) throw httpError(404, `No agent called "${key}".`);
    if (!a.hired_by) throw httpError(400, `${a.name || key} was not hired by an agent; remove it from config.json by hand if you really want to.`);
    for (const t of hub.store.list()) {
      if (t.agent !== key) continue;
      if (t.status === 'running') hub.worker.cancel(t.id);
      if (['queued', 'running', 'proposed', 'needs_you', 'interrupted'].includes(t.status)) {
        hub.store.update(t.id, (x) => {
          x.status = 'cancelled';
        });
      }
    }
    const next = JSON.parse(JSON.stringify(config));
    delete next.agents[key];
    next.schedules = (next.schedules || []).filter((s) => s.agent !== key);
    hub.saveConfig(next);
    const from = path.resolve(root, a.dir);
    const to = path.join(root, 'agents', '_retired', `${key}-${nowIso().slice(0, 10)}-${Date.now() % 100000}`);
    try {
      ensureDir(path.dirname(to));
      fs.renameSync(from, to);
    } catch (err) {
      hub.log(`retire ${key}: could not move the folder (${err.message})`);
    }
    hub.rooms.post('team', { from: 'hub', kind: 'system', text: `👋 ${a.icon || '🤖'} **${a.name || key}** (@${key}) left the team. Its work is kept in \`agents/_retired/\`.` });
    return { key, retired: true };
  };

  hub.beforeRun = (task, agentKey, agentDir) => {
    const a = config.agents[agentKey] || {};
    if (a.team_snapshot) writeTeamSnapshot(hub, agentDir);
    if (task.kind !== 'chat') writeAgentFeedback(hub, agentKey, agentDir);
    // Don't swap sources/ under another run of the same agent (e.g. a chat turn during a task); its copy is fresh enough.
    const otherRun = [...(hub.worker?.running?.values() || [])].some((r) => r.agent === agentKey);
    if (a.mirror_from?.length && !otherRun) mirrorSources(agentDir, a.mirror_from);
  };

  /**
   * Read-only copies of other agents' work in <agent>/sources/<from-agent>/…, refreshed before each run, e.g.
   * Writer reads Learner's digests. Only small text files are copied; confidential folders are never copied
   * unless listed explicitly.
   */
  const TEXT_FILE = /\.(md|markdown|txt|json|jsonl|csv|ya?ml|py|mjs|js|ts|ipynb)$/i;
  // Never walked into (bug bounty findings and evidence are confidential; the rest is noise or private).
  const NEVER = new Set(['.git', 'node_modules', '.claude', '.agents', '.hub', 'inbox', 'outbox', 'src', 'evidence', 'findings', 'sources', 'state', 'processed']);
  function mirrorSources(agentDir, entries) {
    const dest = path.join(agentDir, 'sources');
    fs.rmSync(dest, { recursive: true, force: true });
    ensureDir(dest);
    let total = 0;
    const lines = ['# sources/ (read-only)', '', "Copies of other agents' work, refreshed by the hub before each of your runs. Edits here are lost.", ''];
    for (const e of entries) {
      if (!config.agents[e.agent]) continue;
      const fromDir = path.resolve(root, config.agents[e.agent].dir);
      let copied = 0;
      const copyFile = (abs, rel) => {
        if (copied >= 400 || total >= 1500 || !TEXT_FILE.test(abs)) return;
        if (e.only && !e.only.includes(path.basename(abs))) return; // e.g. only scope.json + brief.md per program
        const st = fs.statSync(abs);
        if (st.size > 300 * 1024) return;
        const out = path.join(dest, e.agent, rel);
        ensureDir(path.dirname(out));
        fs.copyFileSync(abs, out);
        copied++;
        total++;
      };
      const walk = (abs, rel) => {
        let st;
        try {
          st = fs.lstatSync(abs);
        } catch {
          return;
        }
        // Links (and Windows junctions, which lstat reports as links) are never followed: one in an agent's folder
        // could point into another agent's private files (Bounty's findings) or anywhere else on the laptop.
        if (st.isSymbolicLink()) return;
        if (st.isFile()) return copyFile(abs, rel);
        if (!st.isDirectory()) return;
        for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
          if (d.isDirectory() && NEVER.has(d.name)) continue;
          walk(path.join(abs, d.name), path.join(rel, d.name));
        }
      };
      for (const p of e.paths || []) {
        try {
          walk(safeJoin(fromDir, p), p);
        } catch {}
      }
      lines.push(`- \`${e.agent}/\`: ${(e.paths || []).join(', ')}${e.only ? ` (only ${e.only.join(', ')})` : ''}: ${copied} files`);
    }
    fs.writeFileSync(path.join(dest, 'README.md'), lines.join('\n') + '\n');
  }

  hub.notify = (task) => {
    if (!task || task.kind === 'chat') return;
    const label = { done: 'Done', needs_you: task.needs === 'approval' ? 'Needs your approval' : 'Needs your input', failed: 'Failed', interrupted: 'Interrupted', proposed: 'New proposal' }[task.status];
    if (!label) return;
    const agentName = config.agents[task.agent]?.name || task.agent;
    hub.emit('notify', { id: task.id, title: `${agentName}: ${label}`, body: task.title, status: task.status });
    const on = config.notify.on || ['needs_you', 'done', 'failed'];
    if (config.notify.windows_toast !== false && on.includes(task.status) && !process.env.PRASH_NO_TOAST) windowsToast(`${agentName}: ${label}`, task.title);
  };

  // Proposals that only waited because their agent had reached its daily limit (how older versions handled it)
  // are parked instead: they start by themselves when the limit resets, without a click.
  if (config.queue.auto_approve_proposals) {
    for (const t of hub.store.list()) {
      if (t.status !== 'proposed' || !t.cap_reached || t.kind === 'chat' || hub.dailyCap(t.proposed_by || t.agent) <= 0) continue;
      hub.store.update(t.id, (x) => {
        x.status = 'parked';
        x.parked_at = x.created_at;
        x.messages.push({ role: 'system', text: 'Parked: it starts by itself when the daily limit resets (no approval needed).', at: nowIso() });
      });
    }
  }

  // Anything still "running" from a previous hub process was interrupted: it continues by itself (within the
  // auto-continue limit), otherwise it waits for a Retry.
  const restartRules = hub.autonomy();
  for (const t of hub.store.list()) {
    if (t.status !== 'running') continue;
    hub.store.update(t.id, (x) => {
      if (x.kind === 'chat') {
        x.status = x.pending_turn || x.turn_running ? 'queued' : 'idle';
        x.turn = x.pending_turn || x.turn_running || null;
        x.pending_turn = null;
        x.turn_running = null;
      } else if (restartRules.auto_continue && (x.auto_continues || 0) < restartRules.max_auto_continues) {
        x.status = 'queued';
        x.auto_continues = (x.auto_continues || 0) + 1;
        x.queued_at = nowIso();
        x.messages.push({ role: 'system', text: `The hub restarted while this task was running; it continues on its own (${x.auto_continues} of ${restartRules.max_auto_continues}).`, at: nowIso() });
      } else {
        x.status = 'interrupted';
        x.messages.push({ role: 'system', text: 'The hub stopped while this task was running. Retry to continue.', at: nowIso() });
      }
    });
  }

  hub.conversation = new Conversation(hub);
  hub.conversation.ensureRooms();
  hub.telegram = new TelegramBridge(hub);
  hub.on('run-finished', (info) => {
    hub.git.afterRun(info)?.catch?.((err) => hub.log(`git: ${err.message}`));
  });
  hub.on('config', () => {
    hub.conversation.ensureRooms();
    if (hub.started) {
      if (config.telegram?.enabled) hub.telegram.start();
      else hub.telegram.stop();
    }
  });

  hub.store.on('task', (t) => hub.emit('task', t));
  hub.store.on('activity', (a) => hub.emit('activity', a));
  hub.store.on('removed', (id) => hub.emit('removed', id));
  hub.rooms.on('message', (m, meta) => hub.emit('message', m, meta));

  hub.start = () => {
    hub.started = true;
    hub.worker.start();
    hub.scheduler.start();
    hub.telegram.start();
  };
  hub.stop = () => {
    hub.started = false;
    hub.worker.stop();
    hub.scheduler.stop();
    hub.telegram.stop();
  };
  return hub;
}
