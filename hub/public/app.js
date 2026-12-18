// MyAgents hub UI (vanilla JS, no build step).
import { renderMarkdown, renderInline, escapeHtml as esc } from '/lib/markdown.mjs';

const RAW_TOKEN = document.querySelector('meta[name="hub-token"]')?.content || '';
const TOKEN = RAW_TOKEN === '%%HUB_TOKEN%%' ? '' : RAW_TOKEN;
const TOUCH = window.matchMedia?.('(pointer: coarse)').matches || false;
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  },
};

const S = {
  agents: [],
  tasks: [],
  rooms: [],
  usage: {},
  queue: {},
  schedules: [],
  notify: {},
  chat: {},
  telegram: {},
  git: {},
  runtime: { mode: 'local', max_output_cap: 8192 },
  setup: { completed: true, team_name: 'MyAgents' },
  provider: { default: 'groq', tier: 'free', model: '', max_output_tokens: 8192, max_turns: 6 },
  providers: {},
  authRequired: false,
  byokKeys: store.get('myagents.byokKeys', {}),
  setupDraft: null,
  root: '',
  view: 'chat',
  room: 'team',
  taskId: null,
  agentKey: null,
  filter: 'active',
  detail: null,
  activity: [],
  activityRun: null,
  connected: false,
  replyDrafts: {},
  messages: {},
  hasMore: {},
  chatFiles: [],
  chatDrafts: {},
  replyTo: null,
  lastRead: store.get('myagents.lastRead', store.get('prash.lastRead', {})),
  composer: { agent: 'auto', mode: 'auto', runner: 'default', model: 'default', files: [] },
};

const STATUS = {
  proposed: ['Proposed', 'st-proposed'],
  parked: ['Parked', 'st-parked'],
  queued: ['Queued', 'st-queued'],
  running: ['Running', 'st-running'],
  needs_you: ['Needs you', 'st-needs'],
  done: ['Done', 'st-done'],
  failed: ['Failed', 'st-failed'],
  cancelled: ['Cancelled', 'st-muted'],
  dismissed: ['Dismissed', 'st-muted'],
  interrupted: ['Interrupted', 'st-failed'],
  idle: ['Idle', 'st-muted'],
};

const visible = (t) => !t.hidden && t.kind !== 'chat';
const FILTERS = [
  ['active', 'Active', (t) => visible(t) && !t.archived && ['proposed', 'parked', 'queued', 'running', 'needs_you', 'failed', 'interrupted'].includes(t.status)],
  ['needs', 'Needs you', (t) => visible(t) && !t.archived && (t.status === 'needs_you' || t.status === 'proposed')],
  ['running', 'Running', (t) => visible(t) && ['running', 'queued'].includes(t.status)],
  ['done', 'Done', (t) => visible(t) && !t.archived && t.status === 'done'],
  ['all', 'All', (t) => visible(t) && !t.archived],
  ['archived', 'Archived', (t) => visible(t) && t.archived],
];

const CLAUDE_MODELS = ['sonnet', 'opus', 'haiku', 'fable'];
const AGY_MODELS = ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh'];
const CLI_RUNNERS = ['claude', 'agy', 'opencode', 'codex', 'gemini-cli', 'copilot', 'aider'];
const PROVIDER_ORDER = ['groq', 'gemini', 'openrouter', 'nvidia', 'openai', 'anthropic', 'deepseek'];

// ------------------------------------------------------------------ helpers

async function api(method, path, body) {
  const headers = { 'content-type': 'application/json' };
  if (TOKEN) headers['x-hub-token'] = TOKEN;
  const byok = S.byokKeys && Object.keys(S.byokKeys).length ? S.byokKeys : null;
  if (byok) headers['x-provider-keys'] = JSON.stringify(byok);
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (res.status === 401 && data?.auth_required) {
    S.authRequired = true;
    renderMain();
    throw new Error(data?.error || 'Access key required');
  }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  if (data?._cloudState) store.set('myagents.cloudState', data._cloudState);
  if (data?.state?._cloudState) store.set('myagents.cloudState', data.state._cloudState);
  return data;
}

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.classList.add('out'), 3800);
  setTimeout(() => el.remove(), 4300);
}

const agentOf = (key) => S.agents.find((a) => a.key === key) || { key, name: key, icon: '🤖', modes: [], runners_allowed: ['claude'], tagline: '' };
const taskById = (id) => S.tasks.find((t) => t.id === id);
const roomById = (id) => S.rooms.find((r) => r.id === id);

function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const hhmm = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
const hhmmss = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const short = (s, n) => (String(s || '').length > n ? String(s).slice(0, n - 1) + '…' : String(s || ''));
const money = (n) => (n ? `$${Number(n).toFixed(n < 1 ? 3 : 2)}` : '');
const stripMd = (s) => String(s || '').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ');

function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
}

function pill(status, needs) {
  const [label, cls] = STATUS[status] || [status, 'st-muted'];
  const extra = status === 'needs_you' && needs ? ` · ${needs}` : '';
  return `<span class="pill ${cls}">${status === 'running' ? '<span class="spin"></span>' : ''}${esc(label)}${esc(extra)}</span>`;
}

/** A link from agent-written data (tracker.json, scope.json): only http(s) becomes clickable. Returns it escaped, or ''. */
function webHref(u) {
  const s = String(u || '').trim();
  return /^https?:\/\/[^\s]+$/i.test(s) ? esc(s) : '';
}

function rawUrl(agentKey, rel) {
  return `/api/agents/${encodeURIComponent(agentKey)}/raw?path=${encodeURIComponent(rel)}&token=${encodeURIComponent(TOKEN)}`;
}

function linkOpts(agentKey) {
  return {
    resolveLink(raw) {
      let p = String(raw);
      const agent = agentOf(agentKey);
      if (/^file:/i.test(p)) {
        try {
          p = decodeURIComponent(p.replace(/^file:\/*/i, '')).replace(/\\/g, '/');
        } catch {
          return null;
        }
        const dir = String(agent.dir || '').replace(/\\/g, '/').toLowerCase();
        if (!dir || !p.toLowerCase().startsWith(dir + '/')) return null;
        p = p.slice(dir.length + 1);
      }
      if (p.startsWith('../') || p.startsWith('/')) return null;
      p = p.replace(/^\.\//, '').split('#')[0].split('?')[0];
      if (!p) return null;
      return `#file:${agentKey}:${encodeURIComponent(p)}`;
    },
  };
}

const md = (text, agentKey) => renderMarkdown(text, agentKey && S.agents.some((a) => a.key === agentKey) ? linkOpts(agentKey) : {});

function readFileB64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve({ name: file.name, data: String(r.result).split(',')[1] || '' });
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/** Two-click confirmation for consequential buttons (no blocking dialogs). */
function confirmClick(btn, label = 'Click again to confirm') {
  if (btn.dataset.armed === '1') return true;
  btn.dataset.armed = '1';
  const old = btn.textContent;
  btn.textContent = label;
  btn.classList.add('armed');
  setTimeout(() => {
    btn.dataset.armed = '';
    btn.textContent = old;
    btn.classList.remove('armed');
  }, 3500);
  return false;
}

// ------------------------------------------------------------------ state & routing

async function refreshState({ full = false } = {}) {
  let s = await api('GET', '/api/state');
  if (s.runtime?.mode === 'cloud' && !s.runtime?.has_kv && !s.setup?.completed) {
    const saved = store.get('myagents.cloudState', null);
    if (saved?.config?.setup?.completed) {
      s = await api('POST', '/api/sync', { state: saved });
    }
  }
  S.authRequired = false;
  Object.assign(S, {
    agents: s.agents,
    tasks: s.tasks,
    rooms: s.rooms || [],
    usage: s.usage || {},
    queue: s.queue || {},
    schedules: s.schedules || [],
    notify: s.notify || {},
    chat: s.chat || {},
    telegram: s.telegram || {},
    git: s.git || {},
    runtime: s.runtime || { mode: 'local', max_output_cap: 8192 },
    setup: s.setup || { completed: true, team_name: 'MyAgents' },
    provider: s.provider || { default: 'groq', tier: 'free', model: '', max_output_tokens: 8192, max_turns: 6 },
    providers: s.providers || {},
    usage_hold: s.usage_hold || null,
    client: s.client || {},
    root: s.root,
  });
  if (full || !$('#main').dataset.view) return render();
  renderSidebar();
  if (S.view === 'inbox') {
    renderTaskList();
    refreshComposerSelects();
  } else if (S.view === 'chat') {
    renderIndicators();
  }
}

function parseHash() {
  const raw = location.hash.slice(1);
  if (!raw) return { view: 'chat', room: 'team' };
  if (raw.startsWith('add?')) return { view: 'chat', room: 'team', add: new URLSearchParams(raw.slice(4)) };
  const h = decodeURIComponent(raw);
  let m;
  if (h === 'setup') return { view: 'setup' };
  if ((m = h.match(/^chat\/([\w-]+)(?:\/(t[\w-]+))?$/))) return { view: 'chat', room: m[1], taskId: m[2] || null };
  if (h.startsWith('task/')) return { view: 'inbox', taskId: h.slice(5) };
  if (h === 'inbox' || h === 'tasks') return { view: 'inbox' };
  if (h.startsWith('agent/')) return { view: 'agent', agentKey: h.slice(6) };
  if (h === 'settings') return { view: 'settings' };
  return { view: 'chat', room: 'team' };
}

function mobileTitle() {
  const el = $('#mobiletitle');
  if (!el) return;
  if (S.view === 'chat') {
    const r = roomById(S.room);
    el.textContent = r?.kind === 'dm' ? `${agentOf(r.agent).icon} ${agentOf(r.agent).name}` : '# team';
  } else if (S.view === 'agent') el.textContent = `${agentOf(S.agentKey).icon} ${agentOf(S.agentKey).name}`;
  else el.textContent = S.view === 'settings' ? 'Settings' : 'Tasks';
}

function onRoute() {
  closeDrawer();
  document.body.classList.remove('nav-open');
  const r = parseHash();
  const prev = { view: S.view, room: S.room, agentKey: S.agentKey };
  if (S.view === 'chat' && $('#m-text')) S.chatDrafts[S.room] = $('#m-text').value;
  S.view = r.view;
  S.agentKey = r.agentKey || null;
  if (r.view === 'chat') S.room = S.rooms.some((x) => x.id === r.room) ? r.room : 'team';
  const newTask = r.taskId || null;
  const taskChanged = newTask !== S.taskId;
  S.taskId = newTask;
  if (taskChanged) {
    S.detail = null;
    S.activity = [];
    S.activityRun = null;
  }
  const needMain = prev.view !== S.view || prev.agentKey !== S.agentKey || (S.view === 'chat' && prev.room !== S.room) || !$('#main').dataset.view;
  if (needMain) renderMain();
  else if (S.view === 'inbox') {
    renderTaskList();
    if (taskChanged) renderDetail();
  } else if (S.view === 'chat' && taskChanged) {
    $('.chat')?.classList.toggle('with-thread', !!S.taskId);
    renderDetail();
  }
  renderSidebar();
  mobileTitle();
  if (S.taskId && taskChanged) loadDetail(S.taskId);
  if (r.add) prefillFromBookmarklet(r.add);
  document.body.classList.toggle('has-detail', !!S.taskId);
}

function prefillFromBookmarklet(params) {
  const url = params.get('url') || '';
  const sel = params.get('sel') || '';
  const title = params.get('title') || '';
  history.replaceState(null, '', '#chat/team');
  const box = $('#m-text');
  if (!box) return;
  box.value = [url, sel ? `> ${sel.replace(/\n/g, '\n> ')}` : '', !sel && title ? `(${title})` : ''].filter(Boolean).join('\n');
  box.focus();
}

// ------------------------------------------------------------------ rendering: shell

function render() {
  renderSidebar();
  renderMain();
}

function usageHtml() {
  if (S.runtime?.mode === 'cloud') {
    const p = S.provider || {};
    const info = S.providers?.[p.default] || {};
    return `<div class="usage"><div class="nav-label">Provider</div>
      <div class="small muted">${esc(info.name || p.default || 'groq')} · ${esc(p.tier || 'free')} tier</div>
      <div class="tiny muted">Max output: ${p.max_output_tokens || 8192} tokens</div>
    </div>`;
  }
  const c = S.usage?.claude;
  const a = S.usage?.agy;
  const row = (label, frac, { remaining = false, title = '' } = {}) => {
    const pct = Math.max(0, Math.min(100, Math.round((frac || 0) * 100)));
    const level = remaining ? (pct < 15 ? 'bad' : pct < 35 ? 'warn' : 'ok') : pct >= 85 ? 'bad' : pct >= 60 ? 'warn' : 'ok';
    return `<div class="ubar" title="${esc(title)}"><span class="ul">${label}</span><span class="track"><span class="fill ${level}" style="width:${pct}%"></span></span><span class="uv">${pct}%</span></div>`;
  };
  let html = '<div class="usage"><div class="nav-label">Usage</div>';
  if (c?.five_hour || c?.seven_day) {
    if (c.five_hour) html += row('Claude 5h', c.five_hour.utilization, { title: `used · resets ${c.five_hour.resetsAt ? new Date(c.five_hour.resetsAt * 1000).toLocaleString() : '?'}` });
    if (c.seven_day) html += row('Claude 7d', c.seven_day.utilization, { title: `used · resets ${c.seven_day.resetsAt ? new Date(c.seven_day.resetsAt * 1000).toLocaleString() : '?'}` });
  } else html += '<div class="muted small">Claude: known after the first run</div>';
  if (a?.weekly || a?.five_hour) {
    if (a.weekly) html += row('agy week', a.weekly.remaining, { remaining: true, title: 'remaining' });
    if (a.five_hour) html += row('agy 5h', a.five_hour.remaining, { remaining: true, title: 'remaining' });
  } else html += '<div class="muted small">agy: <button class="linkbtn" data-act-global="refresh-agy">check quota</button></div>';
  return html + '</div>';
}

function unread(r) {
  return !!(r?.last && r.last.from !== 'user' && (!S.lastRead[r.id] || r.last.at > S.lastRead[r.id]));
}

function markRead(roomId) {
  const r = roomById(roomId);
  if (!r?.last) return;
  if (S.lastRead[roomId] === r.last.at) return;
  S.lastRead[roomId] = r.last.at;
  store.set('myagents.lastRead', S.lastRead);
}

function renderSidebar() {
  const tasksActive = S.tasks.filter(FILTERS[0][2]).length;
  const needs = S.tasks.filter(FILTERS[1][2]).length;
  const runningWork = S.tasks.filter((t) => visible(t) && t.status === 'running').length;
  const nav = (href, label, isActive, badge = '', extra = '') => `<a href="${href}" class="nav-item ${isActive ? 'active' : ''}" ${extra}>${label}${badge}</a>`;
  const team = roomById('team');
  const dms = S.agents.map((a) => ({ a, r: roomById(`dm-${a.key}`) })).filter((x) => x.r);
  const dot = (r) => (unread(r) ? '<span class="unread" title="new messages"></span>' : '');
  const brandName = S.setup?.team_name || 'MyAgents';
  const isCloud = S.runtime?.mode === 'cloud';
  $('#sidebar').innerHTML = `
    <div class="brand"><img src="/favicon.svg" alt="" width="26" height="26"><span>${esc(brandName)}</span></div>
    <nav>
      <div class="nav-label">Chat</div>
      ${team ? nav('#chat/team', '<span class="ai">#</span>team', S.view === 'chat' && S.room === 'team', dot(team)) : ''}
      ${dms.map(({ a, r }) => nav(`#chat/dm-${a.key}`, `<span class="ai">${a.icon}</span>${esc(a.name)}`, S.view === 'chat' && S.room === r.id, `${a.busy ? '<span class="dot running" title="working"></span>' : ''}${dot(r)}`)).join('')}
      <div class="nav-label">Work</div>
      ${nav('#inbox', '📥 Tasks', S.view === 'inbox' && S.filter !== 'needs', tasksActive ? `<span class="count">${tasksActive}</span>` : '', 'data-filter="active"')}
      ${nav('#inbox', '🙋 Needs you', S.view === 'inbox' && S.filter === 'needs', needs ? `<span class="count hot">${needs}</span>` : '', 'data-filter="needs"')}
      <div class="nav-label">Agents</div>
      ${S.agents.map((a) => nav(`#agent/${a.key}`, `<span class="ai">${a.icon}</span>${esc(a.name)}`, S.view === 'agent' && S.agentKey === a.key)).join('')}
      <div class="nav-label">Hub</div>
      ${nav('#setup', '🧙 Setup', S.view === 'setup')}
      ${nav('#settings', '⚙️ Settings', S.view === 'settings')}
    </nav>
    ${usageHtml()}
    ${
      isCloud
        ? ''
        : `<div class="queue-box">
      <div class="queue-line"><span class="dot ${S.queue.paused ? 'paused' : runningWork ? 'running' : 'idle'}"></span>
        Work queue ${S.queue.paused ? '<b>paused</b>' : runningWork ? `<b>${runningWork}</b> running` : 'idle'}</div>
      <button class="btn small" data-act-global="toggle-queue">${S.queue.paused ? '▶ Resume queue' : '⏸ Pause queue'}</button>
      ${
        S.usage_hold
          ? `<div class="hold small">⏸ Claude limit until ${hhmm(new Date(S.usage_hold.until).toISOString())}: ${
              S.usage_hold.decision === 'agy' ? 'using agy' : S.usage_hold.decision === 'wait' ? 'waiting' : '<a href="#chat/team">waiting for your choice</a>'
            }</div>`
          : ''
      }
    </div>`
    }
    <div class="conn ${S.connected ? 'ok' : 'bad'}">${isCloud ? '☁️ cloud mode' : S.connected ? '● live' : '○ reconnecting…'}${S.telegram?.running ? ' · 📱 Telegram' : ''}</div>`;
}

function renderMain() {
  const main = $('#main');
  if (S.authRequired) return renderAuthGate();
  if (S.view === 'setup' || (S.setup && S.setup.completed === false && !S.setupDismissed)) {
    main.dataset.view = 'setup';
    return renderSetupWizard();
  }
  main.dataset.view = S.view;
  if (S.view === 'agent') return renderAgentPage();
  if (S.view === 'settings') return renderSettings();
  if (S.view === 'chat') return renderChat();
  main.innerHTML = `
    <div class="inbox">
      <section class="col-list">
        <div id="composer" class="card composer"></div>
        <div class="filters">${FILTERS.map(([k, l]) => `<button class="chip ${S.filter === k ? 'on' : ''}" data-filter="${k}">${l}</button>`).join('')}</div>
        <div id="tasklist" class="tasklist"></div>
      </section>
      <section class="col-detail" id="detail"></section>
    </div>`;
  renderComposer();
  renderTaskList();
  renderDetail();
}

// ------------------------------------------------------------------ chat

function authorOf(m) {
  if (m.from === 'user') return { icon: '🙂', name: 'You', cls: 'a-user' };
  if (m.from === 'hub') return { icon: '◆', name: 'Hub', cls: 'a-hub' };
  const a = agentOf(m.from);
  return { icon: a.icon, name: a.name, cls: 'a-agent', key: m.from };
}

const threadHref = (taskId) => `#chat/${S.room}/${taskId}`;

function msgHtml(m, prev) {
  const kind = m.kind || 'chat';
  const time = hhmm(m.at);
  if (kind === 'system' || kind === 'evolution' || kind === 'error') {
    return `<div class="m-sys k-${kind}" data-mid="${m.id}"><div class="md">${md(m.text)}</div><span class="tiny muted">${time}</span></div>`;
  }
  if (kind === 'usage') {
    const d = m.hold?.decision;
    const live = m.hold && Date.now() < m.hold.until;
    const state = d
      ? `<span class="pill ${d === 'agy' ? 'st-running' : 'st-muted'}">${d === 'agy' ? '▶ continuing on agy' : '⏳ waiting for Claude'}</span>`
      : live
        ? '<span class="pill st-needs">❓ waiting for you</span>'
        : '<span class="pill st-muted">Claude window has reset</span>';
    const buttons =
      !d && live
        ? `<div class="m-actions"><button class="btn small primary" data-usage="agy">▶ Continue on agy</button><button class="btn small" data-usage="wait">⏳ Wait for Claude</button><button class="btn small ghost" data-usage="agy" data-always="1" title="Don't ask again: always switch to agy when Claude is limited (change in Settings)">Always use agy</button></div>`
        : '';
    return `<div class="m-card k-usage" data-mid="${m.id}"><span class="mc-icon">⏸</span><div class="mc-body"><div class="md">${md(m.text)}</div><div class="mc-meta">${state}<span class="tiny muted">${time}</span></div>${buttons}</div></div>`;
  }
  if (kind === 'task' || kind === 'proposal') {
    const t = taskById(m.task);
    const a = agentOf(m.agent);
    const by = kind === 'proposal' && m.from !== 'hub' ? `<span class="tiny muted">from ${esc(agentOf(m.from).name)}</span>` : '';
    const buttons =
      kind === 'proposal' && t?.status === 'proposed'
        ? `<button class="btn small primary" data-act="approve" data-id="${t.id}">✅ Approve</button><button class="btn small" data-act="dismiss" data-id="${t.id}">Dismiss</button>`
        : '';
    return `<div class="m-card k-${kind}" data-mid="${m.id}">
      <span class="mc-icon">${kind === 'proposal' ? '💡' : a.icon}</span>
      <div class="mc-body"><div class="md">${md(m.text, m.agent)}</div>
        <div class="mc-meta">${t ? pill(t.status, t.needs) : ''}${t ? `<a href="${threadHref(t.id)}">Open thread</a>` : ''}${by}<span class="tiny muted">${time}</span></div>
        ${buttons ? `<div class="m-actions">${buttons}</div>` : ''}
      </div></div>`;
  }
  const au = authorOf(m);
  const grouped = prev && prev.from === m.from && (prev.kind || 'chat') === 'chat' && kind === 'chat' && !m.reply_to && Date.parse(m.at) - Date.parse(prev.at) < 5 * 60000;
  const head = grouped
    ? ''
    : `<div class="m-head"><span class="m-name">${esc(au.name)}</span><span class="tiny muted">${time}</span>${m.via === 'telegram' ? '<span class="pill st-muted">📱 Telegram</span>' : ''}${m.asks ? '<span class="pill st-needs">❓ waiting for you</span>' : ''}</div>`;
  let quote = '';
  if (m.reply_to) {
    const r = (S.messages[S.room] || []).find((x) => x.id === m.reply_to);
    if (r) quote = `<div class="m-quote">↪ ${esc(authorOf(r).name)}: ${esc(short(stripMd(r.text), 140))}</div>`;
  }
  let reportHead = '';
  const actions = [];
  if (kind === 'report') {
    const t = taskById(m.task);
    reportHead = `<div class="m-report-head">📄 ${t ? `<a href="${threadHref(t.id)}">${esc(t.title)}</a>` : 'Report'} ${pill(m.status || 'done', m.needs)}${t && t.status !== m.status ? ` <span class="tiny muted">now ${esc(STATUS[t.status]?.[0] || t.status)}</span>` : ''}</div>`;
    if (t?.status === 'needs_you' && t.needs === 'approval') actions.push(`<button class="btn small primary" data-act="approve" data-id="${t.id}">✅ Approve</button>`);
    if (t && ['failed', 'interrupted'].includes(t.status)) actions.push(`<button class="btn small" data-act="retry" data-id="${t.id}">🔁 Retry</button>`);
    if (t) actions.push(`<a class="btn small ghost" href="${threadHref(t.id)}">Open thread</a>`);
  }
  const files = m.files?.length ? `<div class="chips">${m.files.map((f) => `<span class="chip file">📎 ${esc(f)}</span>`).join('')}</div>` : '';
  const thread = m.thread ? `<div class="tiny muted">in thread <a href="${threadHref(m.thread)}">${esc(taskById(m.thread)?.title || m.thread)}</a></div>` : '';
  const handled = (m.handled || []).filter((h) => h.kind === 'work');
  const handledHtml = m.from === 'user' && handled.length ? `<div class="tiny muted">→ ${handled.map((h) => `${agentOf(h.agent).icon} <a href="${threadHref(h.task)}">task for ${esc(agentOf(h.agent).name)}</a>`).join(' · ')}</div>` : '';
  const replyBtn = m.from !== 'user' && m.from !== 'hub' ? `<button class="m-replybtn linkbtn tiny" data-reply="${m.id}" title="Reply to ${esc(au.name)}">↩ Reply</button>` : '';
  return `<div class="m ${au.cls} ${grouped ? 'grouped' : ''} k-${kind}${m.asks ? ' asks' : ''}" data-mid="${m.id}">
    <div class="m-avatar">${grouped ? '' : au.icon}</div>
    <div class="m-main">${head}${quote}${reportHead}<div class="m-body md">${md(m.text, au.key)}</div>${files}${thread}${handledHtml}${actions.length ? `<div class="m-actions">${actions.join('')}</div>` : ''}</div>
    ${replyBtn}
  </div>`;
}

async function loadMessages(roomId, before) {
  const list = await api('GET', `/api/rooms/${encodeURIComponent(roomId)}/messages?limit=80${before ? `&before=${encodeURIComponent(before)}` : ''}`);
  const cur = S.messages[roomId] || [];
  S.messages[roomId] = before ? [...list, ...cur] : list;
  S.hasMore[roomId] = list.length === 80;
}

function renderMessages({ toBottom = false, keepFrom = null } = {}) {
  const box = $('#msgs');
  if (!box) return;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const prevTop = box.scrollTop;
  const prevHeight = box.scrollHeight;
  const list = S.messages[S.room] || [];
  let html = S.hasMore[S.room] ? '<div class="load-more"><button class="linkbtn" data-load-more>Load earlier messages</button></div>' : '';
  let prev = null;
  let lastDay = '';
  for (const m of list) {
    const day = dayLabel(m.at);
    if (day !== lastDay) {
      html += `<div class="day-sep"><span>${esc(day)}</span></div>`;
      lastDay = day;
      prev = null;
    }
    html += msgHtml(m, prev);
    prev = m;
  }
  if (!list.length) html += '<div class="empty">No messages yet. Say hi 👋</div>';
  box.innerHTML = html;
  if (keepFrom != null) box.scrollTop = box.scrollHeight - keepFrom.height + keepFrom.top;
  else if (toBottom || atBottom) box.scrollTop = box.scrollHeight;
  else box.scrollTop = prevTop + (box.scrollHeight - prevHeight) * 0;
}

function renderIndicators() {
  const el = $('#indicators');
  if (!el) return;
  const room = roomById(S.room);
  const items = [];
  for (const t of S.tasks) {
    const a = agentOf(t.agent);
    if (t.kind === 'chat' && t.room === S.room) {
      if (t.status === 'running') items.push(`<span class="ind typing">${a.icon} ${esc(a.name)} is typing<span class="dots"><i></i><i></i><i></i></span></span>`);
      else if (t.status === 'queued') items.push(`<span class="ind">${a.icon} ${esc(a.name)} will reply${t.hold_reason ? ` (held: ${esc(short(t.hold_reason, 70))})` : ' shortly'}</span>`);
    } else if (visible(t) && t.status === 'running' && (room?.kind === 'team' || room?.agent === t.agent)) {
      items.push(`<a class="ind work" href="${threadHref(t.id)}">${a.icon} ${esc(a.name)} is working on “${esc(short(t.title, 48))}”</a>`);
    }
  }
  el.innerHTML = items.join('');
  el.hidden = !items.length;
}

function chatComposerHtml(room) {
  const mentions =
    room?.kind === 'dm'
      ? ''
      : `<div class="mention-chips">${S.agents.map((a) => `<button class="chip" data-mention="${a.key}" title="${esc(a.tagline)}">${a.icon} @${esc(a.key)}</button>`).join('')}<button class="chip" data-mention="all" title="Ask every agent (uses more quota)">👥 @all</button></div>`;
  const placeholder = room?.kind === 'dm' ? `Message ${agentOf(room.agent).name}…` : 'Message #team: @mention someone, or just write and Chief answers…';
  return `<div class="chat-composer">
    <div id="m-replybar" class="reply-bar" hidden></div>
    ${mentions}
    <div class="composer-box">
      <textarea id="m-text" rows="2" placeholder="${esc(placeholder)}"></textarea>
      <div class="c-row"><span id="m-files" class="chips"></span><span class="spacer"></span>
        <label class="btn ghost small" for="m-file" title="Attach files (resume PDF, notes…)">📎 Attach</label><input id="m-file" type="file" multiple hidden>
        <button id="m-send" class="btn primary">Send</button></div>
    </div>
    <div class="tiny muted hint">Enter to send · Shift+Enter for a new line · a link or /mode gives the agent work · end with “?” to just discuss</div>
  </div>`;
}

async function renderChat() {
  const main = $('#main');
  const room = roomById(S.room) || { id: S.room, name: S.room, kind: 'team' };
  const a = room.kind === 'dm' ? agentOf(room.agent) : null;
  main.innerHTML = `
    <div class="chat ${S.taskId ? 'with-thread' : ''}">
      <section class="chat-main">
        <header class="chat-head">
          <div class="ch-left">
            <div class="ch-title">${a ? `${a.icon} ${esc(a.name)}` : '# team'}</div>
            <div class="tiny muted">${a ? esc(a.tagline) : `You + ${S.agents.length} agents · @mention to talk to someone · agents pause after ${S.chat.max_agent_hops ?? 4} rounds among themselves`}</div>
          </div>
          <div class="ch-actions">${
            a
              ? `<a class="btn small ghost" href="#agent/${a.key}">Agent page</a>`
              : S.agents.map((x) => `<a class="member" href="#chat/dm-${x.key}" title="Private chat with ${esc(x.name)}">${x.icon}</a>`).join('')
          }</div>
        </header>
        <div id="msgs" class="msgs"><div class="empty">Loading…</div></div>
        <div id="indicators" class="indicators" hidden></div>
        ${chatComposerHtml(room)}
      </section>
      <section class="col-detail thread-panel" id="detail"></section>
    </div>`;
  const box = $('#m-text');
  if (box && S.chatDrafts[S.room]) box.value = S.chatDrafts[S.room];
  renderChatFiles();
  renderReplyBar();
  renderIndicators();
  renderDetail();
  const roomId = S.room;
  if (!S.messages[roomId]) {
    try {
      await loadMessages(roomId);
    } catch (err) {
      if ($('#msgs')) $('#msgs').innerHTML = `<div class="empty">${esc(err.message)}</div>`;
      return;
    }
  }
  if (S.view !== 'chat' || S.room !== roomId) return;
  renderMessages({ toBottom: true });
  markRead(roomId);
  renderSidebar();
  if (!S.taskId) box?.focus();
}

function renderChatFiles() {
  const el = $('#m-files');
  if (el) el.innerHTML = S.chatFiles.map((f, i) => `<span class="chip file">📄 ${esc(f.name)} <button class="x" data-remove-chatfile="${i}" title="Remove">×</button></span>`).join('');
}

function renderReplyBar() {
  const el = $('#m-replybar');
  if (!el) return;
  if (!S.replyTo || S.replyTo.room !== S.room) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.innerHTML = `↪ Replying to <b>${esc(S.replyTo.name)}</b>: <span class="muted">${esc(short(S.replyTo.preview, 90))}</span> <button class="linkbtn" data-cancel-reply>✕</button>`;
}

async function sendChat() {
  const box = $('#m-text');
  const btn = $('#m-send');
  if (!box || btn.disabled) return;
  const text = box.value.trim();
  if (!text && !S.chatFiles.length) return;
  btn.disabled = true;
  const ind = $('#indicators');
  if (S.runtime?.mode === 'cloud' && ind) {
    ind.hidden = false;
    ind.innerHTML = '<span class="ind typing">🤖 Agents are thinking<span class="dots"><i></i><i></i><i></i></span></span>';
  }
  try {
    const attachments = await Promise.all(S.chatFiles.map(readFileB64));
    const res = await api('POST', `/api/rooms/${encodeURIComponent(S.room)}/messages`, { text, attachments, reply_to: S.replyTo?.room === S.room ? S.replyTo.id : null });
    if (res.messages && res.state) {
      S.messages[S.room] = res.messages;
      S.agents = res.state.agents || S.agents;
      S.tasks = res.state.tasks || S.tasks;
      S.rooms = res.state.rooms || S.rooms;
    } else {
      upsertMessage(res);
    }
    box.value = '';
    S.chatDrafts[S.room] = '';
    S.chatFiles = [];
    S.replyTo = null;
    renderChatFiles();
    renderReplyBar();
    renderMessages({ toBottom: true });
    renderSidebar();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    if (S.runtime?.mode === 'cloud') renderIndicators();
    box.focus();
  }
}

function upsertMessage(m) {
  const list = S.messages[m.room];
  if (!list) return false;
  const i = list.findIndex((x) => x.id === m.id);
  if (i >= 0) list[i] = m;
  else list.push(m);
  return true;
}

function insertAtCursor(box, text) {
  const start = box.selectionStart ?? box.value.length;
  const end = box.selectionEnd ?? box.value.length;
  const before = box.value.slice(0, start);
  const pad = before && !/\s$/.test(before) ? ' ' : '';
  box.value = before + pad + text + box.value.slice(end);
  const pos = (before + pad + text).length;
  box.setSelectionRange(pos, pos);
  box.focus();
}

// ------------------------------------------------------------------ tasks composer (Tasks view)

function effectiveAgentKey() {
  if (S.composer.agent !== 'auto') return S.composer.agent;
  return S.routePreview?.agent || null;
}

function composerSelects() {
  const c = S.composer;
  const ak = effectiveAgentKey();
  const agent = ak ? agentOf(ak) : null;
  const modes = agent ? agent.modes : [];
  const runners = agent ? agent.runners_allowed : [...PROVIDER_ORDER, ...CLI_RUNNERS];
  const effRunner = c.runner !== 'default' ? c.runner : agent?.runner || S.queue?.default_runner || 'groq';
  const pInfo = S.providers?.[effRunner];
  const models = effRunner === 'agy' ? AGY_MODELS : effRunner === 'claude' ? CLAUDE_MODELS : [...new Set([...(pInfo?.freeModels || []), ...(pInfo?.paidModels || [])])];
  if (c.mode !== 'auto' && !modes.some((m) => m.key === c.mode)) c.mode = 'auto';
  if (c.runner !== 'default' && !runners.includes(c.runner)) c.runner = 'default';
  if (c.model !== 'default' && !models.includes(c.model)) c.model = 'default';
  return `
    <select id="c-agent" title="Which agent">
      <option value="auto" ${c.agent === 'auto' ? 'selected' : ''}>✨ Auto-route</option>
      ${S.agents.map((a) => `<option value="${a.key}" ${c.agent === a.key ? 'selected' : ''}>${a.icon} ${esc(a.name)}</option>`).join('')}
    </select>
    <select id="c-mode" title="What kind of task">
      <option value="auto" ${c.mode === 'auto' ? 'selected' : ''}>Mode: auto</option>
      ${modes.map((m) => `<option value="${m.key}" ${c.mode === m.key ? 'selected' : ''} title="${esc(m.hint)}">${esc(m.label)}</option>`).join('')}
    </select>
    <select id="c-runner" title="Which CLI runs it">
      <option value="default" ${c.runner === 'default' ? 'selected' : ''}>Runner: default${agent ? ` (${agent.runner})` : ''}</option>
      ${runners.map((r) => `<option value="${r}" ${c.runner === r ? 'selected' : ''}>${r}</option>`).join('')}
    </select>
    <select id="c-model" title="Model override">
      <option value="default" ${c.model === 'default' ? 'selected' : ''}>Model: default</option>
      ${models.map((m) => `<option value="${m}" ${c.model === m ? 'selected' : ''}>${m}</option>`).join('')}
    </select>`;
}

function renderComposer() {
  const el = $('#composer');
  if (!el) return;
  el.innerHTML = `
    <textarea id="c-text" rows="3" placeholder="Paste a link or describe any task…  e.g.  Build a REST API in Node.js   ·   @scout research best vector DBs   ·   @maker write a launch post"></textarea>
    <div class="c-row">
      <span id="c-selects" class="c-selects">${composerSelects()}</span>
      <span class="spacer"></span>
      <label class="btn ghost" for="c-file" title="Attach files (resume PDF, notes…)">📎 Attach</label>
      <input id="c-file" type="file" multiple hidden>
      <button id="c-send" class="btn primary" title="Ctrl+Enter">Send ▸</button>
    </div>
    <div id="c-files" class="chips"></div>
    <div id="c-route" class="route-preview muted small"></div>`;
  renderComposerFiles();
}

function refreshComposerSelects() {
  const el = $('#c-selects');
  if (el) el.innerHTML = composerSelects();
}

function renderComposerFiles() {
  const el = $('#c-files');
  if (!el) return;
  el.innerHTML = S.composer.files.map((f, i) => `<span class="chip file">📄 ${esc(f.name)} <button class="x" data-remove-file="${i}" title="Remove">×</button></span>`).join('');
}

let routeTimer = null;
function updateRoutePreview() {
  clearTimeout(routeTimer);
  routeTimer = setTimeout(async () => {
    const text = $('#c-text')?.value || '';
    const el = $('#c-route');
    if (!text.trim()) {
      S.routePreview = null;
      if (el) el.textContent = '';
      refreshComposerSelects();
      return;
    }
    try {
      const r = await api('POST', '/api/route', { text });
      S.routePreview = r;
      const c = S.composer;
      const ak = c.agent !== 'auto' ? c.agent : r.agent;
      const a = agentOf(ak);
      const modeKey = c.mode !== 'auto' ? c.mode : c.agent === 'auto' || c.agent === r.agent ? r.mode : null;
      const mode = a.modes.find((m) => m.key === modeKey);
      if (el) el.innerHTML = `→ ${a.icon} <b>${esc(a.name)}</b> · ${mode ? esc(mode.label) : 'mode picked by agent'}${mode?.hint ? ` <span class="muted">— ${esc(mode.hint)}</span>` : ''}`;
      refreshComposerSelects();
    } catch {}
  }, 250);
}

async function sendComposer() {
  const box = $('#c-text');
  const btn = $('#c-send');
  const text = box.value.trim();
  if (!text && !S.composer.files.length) return toast('Paste a link or write a task first.', 'warn');
  btn.disabled = true;
  try {
    const attachments = await Promise.all(S.composer.files.map(readFileB64));
    const c = S.composer;
    const t = await api('POST', '/api/tasks', { text, agent: c.agent, mode: c.mode, runner: c.runner, model: c.model, attachments });
    box.value = '';
    S.composer.files = [];
    S.routePreview = null;
    if (S.runtime?.mode === 'cloud') {
      S.messages = {};
      await refreshState();
    }
    renderComposerFiles();
    $('#c-route').textContent = '';
    toast(`Queued for ${agentOf(t.agent).name} (${t.mode})`, 'ok');
    location.hash = `#task/${t.id}`;
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ task list

function taskItem(t) {
  const a = agentOf(t.agent);
  const meta = [esc(t.mode), ago(t.updated_at), money(t.cost_usd), t.files ? `${t.files} file${t.files > 1 ? 's' : ''}` : '', t.source !== 'ui' ? esc(t.source) : ''].filter(Boolean).join(' · ');
  const proposal =
    t.status === 'proposed'
      ? `<div class="t-why">💡 ${esc(t.why || 'Proposed follow-up')}</div>
         <div class="t-actions"><button class="btn small primary" data-act="approve" data-id="${t.id}">Approve</button><button class="btn small" data-act="dismiss" data-id="${t.id}">Dismiss</button></div>`
      : t.status === 'parked'
        ? `<div class="t-why">🅿️ ${esc(agentOf(t.proposed_by || t.agent).name)} reached its daily limit: this starts on its own when the limit resets.</div>
         <div class="t-actions"><button class="btn small" data-act="approve" data-id="${t.id}">Run now</button><button class="btn small ghost" data-act="dismiss" data-id="${t.id}">Dismiss</button></div>`
        : t.preview
        ? `<div class="t-preview">${esc(t.preview)}</div>`
        : '';
  return `<a class="task ${t.id === S.taskId ? 'sel' : ''} s-${t.status}" href="#task/${t.id}">
      <div class="t-top"><span class="t-ag" title="${esc(a.name)}">${a.icon}</span><span class="t-title">${esc(t.title)}</span>${pill(t.status, t.needs)}</div>
      <div class="t-meta muted small">${meta}</div>
      ${proposal}
      ${t.status === 'queued' && t.hold_reason ? `<div class="t-hold small">⏳ ${esc(t.hold_reason)}</div>` : ''}
    </a>`;
}

function renderTaskList() {
  const el = $('#tasklist');
  if (!el) return;
  const f = FILTERS.find((x) => x[0] === S.filter) || FILTERS[0];
  const list = S.tasks.filter(f[2]);
  $$('.filters .chip').forEach((b) => b.classList.toggle('on', b.dataset.filter === S.filter));
  el.innerHTML = list.length
    ? list.map(taskItem).join('')
    : `<div class="empty">${S.filter === 'active' ? 'Nothing in progress. Paste a link above, or talk to the agents in #team.' : 'No tasks here.'}</div>`;
}

// ------------------------------------------------------------------ task detail (Tasks view and chat threads)

async function loadDetail(id, run) {
  try {
    const d = await api('GET', `/api/tasks/${encodeURIComponent(id)}${run ? `?run=${run}` : ''}`);
    if (id !== S.taskId) return;
    S.detail = d.task;
    S.activity = d.activity;
    S.activityRun = d.run;
    renderDetail();
  } catch (err) {
    if (id === S.taskId && $('#detail')) $('#detail').innerHTML = `<div class="empty">Could not load task: ${esc(err.message)}</div>`;
  }
}

let detailTimer = null;
function scheduleDetailReload() {
  clearTimeout(detailTimer);
  detailTimer = setTimeout(() => S.taskId && loadDetail(S.taskId), 250);
}

function welcomeHtml() {
  const ex = [
    ['🧭', 'Delegate a project to Chief', '@chief Plan and build a landing page with copy and HTML/CSS'],
    ['🔭', 'Research any topic or link', '@scout Compare top open-source LLM frameworks with pros and cons'],
    ['🛠️', 'Build code or content', '@maker Write a Python CLI script that summarizes CSV files'],
    ['👥', 'Ask the whole team', '@all Brainstorm 5 creative side-project ideas we can ship this weekend'],
  ];
  return `<div class="welcome">
    <h2>Tasks</h2>
    <p class="muted">Every piece of work an agent does is a task with its own thread. Most of the time you'll give work in the <a href="#chat/team">#team chat</a>; this view lists all tasks with filters. You can also queue one here:</p>
    <div class="examples">${ex.map(([i, l, t]) => `<button class="example" data-example="${esc(t)}"><span>${i}</span><b>${esc(l)}</b><code>${esc(t)}</code></button>`).join('')}</div>
  </div>`;
}

function activityItem(e) {
  const icon = { tool: '🛠', text: '💬', denied: '⛔', tool_error: '⚠️', info: 'ℹ️' }[e.kind] || '•';
  let body;
  if (e.kind === 'tool') body = `<b>${esc(e.name)}</b> <span class="mono">${esc(e.detail || '')}</span>${e.sub ? ' <span class="muted">(sub-agent)</span>' : ''}`;
  else if (e.kind === 'text') body = esc(short(e.text, 400));
  else if (e.kind === 'denied') body = `<b>${esc(e.name || '')}</b> denied — ${esc(e.detail || '')}`;
  else if (e.kind === 'tool_error') body = esc(e.detail || '');
  else body = esc(e.text || '');
  return `<li class="act k-${e.kind}"><span class="a-i">${icon}</span><span class="a-t">${hhmmss(e.at)}</span><span class="a-x">${body}</span></li>`;
}

function appendActivity(ev) {
  const ul = $('#activity-list');
  if (!ul) return;
  ul.insertAdjacentHTML('beforeend', activityItem(ev));
  const box = ul.parentElement;
  if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 160) box.scrollTop = box.scrollHeight;
}

function resumeCommand(t) {
  const a = agentOf(t.agent);
  const dir = String(a.dir || '').replace(/\//g, '\\');
  if (!t.session_id) return '';
  return t.session_runner === 'agy' ? `cd /d "${dir}" && agy --conversation ${t.session_id}` : `cd /d "${dir}" && claude --resume ${t.session_id}`;
}

function renderDetail() {
  const el = $('#detail');
  if (!el) return;
  if (!S.taskId) {
    el.innerHTML = S.view === 'chat' ? '' : welcomeHtml();
    return;
  }
  const t = S.detail;
  if (!t || t.id !== S.taskId) {
    el.innerHTML = '<div class="empty">Loading…</div>';
    return;
  }
  const oldBox = $('#reply-text');
  const draft = oldBox && oldBox.dataset.task === t.id ? oldBox.value : S.replyDrafts[t.id] || '';
  const actOpen = $('#activity')?.dataset.task === t.id && $('#activity')?.open;
  const a = agentOf(t.agent);
  const running = t.status === 'running';
  const lastRun = t.runs[t.runs.length - 1];
  const actions = [];
  if (t.status === 'proposed') actions.push(['approve', 'Approve & run', 'primary'], ['dismiss', 'Dismiss', '']);
  if (t.status === 'parked') actions.push(['approve', 'Run now', 'primary'], ['dismiss', 'Dismiss', '']);
  if (t.status === 'needs_you') actions.push(['approve', t.needs === 'approval' ? '✅ Approve' : 'Continue: decide yourself', 'primary'], ['done', 'Mark done', '']);
  if (running || t.status === 'queued') actions.push(['cancel', 'Cancel', 'danger']);
  if (['failed', 'interrupted', 'cancelled', 'done', 'dismissed'].includes(t.status)) actions.push(['retry', t.status === 'done' ? 'Run again' : 'Retry', '']);
  actions.push(['archive', t.archived ? 'Unarchive' : 'Archive', 'ghost']);
  if (!running) actions.push(['delete', 'Delete', 'ghost danger']);
  const msgs = t.messages
    .map((m) => {
      const who = m.role === 'user' ? 'You' : m.role === 'agent' ? `${a.icon} ${esc(a.name)}` : 'Hub';
      return `<div class="msg r-${m.role}"><div class="msg-head small muted">${who} · ${when(m.at)}${m.run ? ` · run ${m.run}` : ''}${m.status ? ` · ${pill(m.status, m.needs)}` : ''}</div><div class="msg-body md">${md(m.text, t.agent)}</div></div>`;
    })
    .join('');
  const files = t.files.length
    ? `<div class="files"><div class="label small muted">Files the agent wrote or changed</div><div class="chips">${t.files
        .slice(0, 60)
        .map((f) => `<a class="chip file" href="#file:${t.agent}:${encodeURIComponent(f.replace(/\/$/, ''))}" title="${esc(f)}">${f.endsWith('/') ? '📁' : '📄'} ${esc(short(f, 60))}</a>`)
        .join('')}${t.files.length > 60 ? `<span class="chip">+${t.files.length - 60} more</span>` : ''}</div></div>`
    : '';
  const denials = lastRun?.denials?.length
    ? `<div class="banner warn small">⛔ The agent was blocked from ${lastRun.denials.length} action(s): ${lastRun.denials
        .slice(0, 5)
        .map((d) => `<code>${esc(d.tool)} ${esc(short(d.detail, 80))}</code>`)
        .join(' ')}. That is expected for risky actions; to allow something, add a rule to this agent's <code>allow</code> list in config.json.</div>`
    : '';
  const runOptions = t.runs.length > 1 ? `<select id="run-select" class="small">${t.runs.map((r) => `<option value="${r.n}" ${r.n === S.activityRun ? 'selected' : ''}>run ${r.n} · ${r.runner}${r.resumed ? ' · resumed' : ''}</option>`).join('')}</select>` : '';
  const cmd = resumeCommand(t);
  const close = S.view === 'chat' ? `<a href="#chat/${S.room}" class="btn ghost small close-thread">✕ Close thread</a>` : '<a href="#inbox" class="back btn ghost small">← Back</a>';
  el.innerHTML = `
    <div class="detail">
      <div class="d-head">
        ${close}
        <h2>${esc(t.title)}</h2>
        <div class="d-pills">${pill(t.status, t.needs)}<span class="pill st-muted">${a.icon} ${esc(a.name)}</span><span class="pill st-muted">mode: ${esc(t.mode)}</span>${t.session_runner || t.runner ? `<span class="pill st-muted">${esc(t.session_runner || t.runner)}</span>` : ''}${t.cost_usd ? `<span class="pill st-muted">${money(t.cost_usd)}</span>` : ''}</div>
        <div class="d-actions">${actions.map(([k, l, c]) => `<button class="btn small ${c}" data-act="${k}" data-id="${t.id}">${l}</button>`).join('')}</div>
      </div>
      ${t.why ? `<div class="banner small">💡 ${esc(t.why)}${t.parent ? ` (from <a href="${S.view === 'chat' ? threadHref(t.parent) : `#task/${esc(t.parent)}`}">${esc(t.parent)}</a>)` : ''}</div>` : ''}
      ${t.status === 'queued' && t.hold_reason ? `<div class="banner warn small">⏳ ${esc(t.hold_reason)}</div>` : ''}
      ${t.attachments?.length ? `<div class="chips">${t.attachments.map((f) => `<a class="chip file" href="#file:${t.agent}:${encodeURIComponent(f)}">📎 ${esc(f.split('/').pop())}</a>`).join('')}</div>` : ''}
      <div class="thread">${msgs}${running ? `<div class="msg r-agent working"><div class="msg-body"><span class="spin"></span> ${esc(a.name)} is working… live activity below.</div></div>` : ''}${t.status === 'queued' ? '<div class="msg r-system"><div class="msg-body muted">Queued: it starts when the agent is free.</div></div>' : ''}</div>
      ${denials}
      ${files}
      <details id="activity" class="activity" data-task="${t.id}" ${running || actOpen ? 'open' : ''}>
        <summary>Activity ${runOptions} <span class="muted small">${S.activity.length} events</span></summary>
        <div class="act-box"><ul id="activity-list">${S.activity.map(activityItem).join('')}</ul></div>
      </details>
      <div class="reply">
        <textarea id="reply-text" data-task="${t.id}" rows="3" placeholder="${running ? 'The agent is working; you can reply when it finishes.' : 'Reply in this thread. The agent continues the same session. (Ctrl+Enter)'}" ${running ? 'disabled' : ''}></textarea>
        <div class="reply-row">
          ${cmd ? `<button class="btn ghost small" data-copy="${esc(cmd)}" title="${esc(cmd)}">⌨ Copy terminal resume command</button>` : ''}
          <span class="spacer"></span>
          <button id="reply-send" class="btn primary" ${running ? 'disabled' : ''}>Send reply</button>
        </div>
      </div>
      <div class="muted small d-foot">Task ${esc(t.id)} · created ${when(t.created_at)} · ${t.runs.length} run(s)${t.session_id ? ` · session ${esc(t.session_id)}` : ''}</div>
    </div>`;
  const box = $('#reply-text');
  if (box && draft) box.value = draft;
  const actBox = $('.act-box');
  if (actBox) actBox.scrollTop = actBox.scrollHeight;
}

async function taskAction(id, action, btn) {
  if (action === 'delete' && btn && !confirmClick(btn, 'Confirm delete?')) return;
  const was = (S.detail?.id === id ? S.detail.status : null) || taskById(id)?.status;
  try {
    await api('POST', `/api/tasks/${encodeURIComponent(id)}/action`, { action });
    if (action === 'delete') {
      if (S.taskId === id) location.hash = S.view === 'chat' ? `#chat/${S.room}` : '#inbox';
      toast('Task deleted', 'ok');
    } else {
      const approved = was === 'needs_you' ? 'Go-ahead sent: the agent finishes with its own recommendations' : 'Starting now';
      toast({ approve: approved, dismiss: 'Dismissed', retry: 'Queued again', cancel: 'Cancelled', done: 'Marked done', archive: 'Updated' }[action] || 'OK', 'ok');
    }
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function sendReply() {
  const box = $('#reply-text');
  const text = box?.value.trim();
  if (!text || !S.taskId) return;
  $('#reply-send').disabled = true;
  try {
    await api('POST', `/api/tasks/${encodeURIComponent(S.taskId)}/reply`, { text });
    box.value = '';
    delete S.replyDrafts[S.taskId];
    toast('Sent: the agent will continue.', 'ok');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    const b = $('#reply-send');
    if (b) b.disabled = false;
  }
}

// ------------------------------------------------------------------ drawer (files, skill history)

function openDrawer(title) {
  const drawer = $('#drawer');
  drawer.hidden = false;
  $('#drawer-backdrop').hidden = false;
  drawer.innerHTML = `<div class="dr-head"><b>${esc(title)}</b><span class="spacer"></span><button class="btn small ghost" data-close-drawer>✕</button></div><div class="dr-body"><div class="empty">Loading…</div></div>`;
  return drawer;
}

async function openFile(agentKey, rel) {
  const drawer = openDrawer(rel);
  try {
    let d;
    try {
      d = await api('GET', `/api/agents/${agentKey}/file?path=${encodeURIComponent(rel)}`);
    } catch (err) {
      if (/folder/i.test(err.message)) {
        closeDrawer();
        location.hash = `#agent/${agentKey}`;
        setTimeout(() => browseTo(agentKey, rel), 300);
        return;
      }
      throw err;
    }
    const isMd = /\.(md|markdown)$/i.test(rel);
    const isJson = /\.json$/i.test(rel);
    const viewable = /\.(pdf|html?|png|jpe?g|gif|webp|svg)$/i.test(rel);
    let body;
    if (d.binary) body = `<div class="empty">Binary file (${Math.round(d.size / 1024)} KB).</div>`;
    else if (isMd) body = `<div class="md">${md(d.content, agentKey)}</div>`;
    else if (isJson) {
      let pretty = d.content;
      try {
        pretty = JSON.stringify(JSON.parse(d.content), null, 2);
      } catch {}
      body = `<pre class="code">${esc(pretty)}</pre>`;
    } else body = `<pre class="code">${esc(d.content)}</pre>`;
    drawer.innerHTML = `
      <div class="dr-head">
        <b title="${esc(rel)}">${esc(rel)}</b><span class="muted small">${Math.max(1, Math.round((d.size || 0) / 1024))} KB · ${when(d.mtime)}${d.truncated ? ' · truncated' : ''}</span>
        <span class="spacer"></span>
        ${viewable ? `<a class="btn small" href="${rawUrl(agentKey, rel)}" target="_blank" rel="noopener">Open ↗</a>` : ''}
        ${S.git?.repo ? `<button class="btn small ghost" data-history="${esc(rel)}" data-agent="${agentKey}">🕘 History</button>` : ''}
        ${S.runtime?.mode === 'cloud' ? '' : `<button class="btn small ghost" data-open-explorer="${esc(rel)}" data-agent="${agentKey}">📂 Show in folder</button>`}
        <button class="btn small ghost" data-close-drawer>✕</button>
      </div>
      <div class="dr-body">${body}</div>`;
  } catch (err) {
    drawer.querySelector('.dr-body').innerHTML = `<div class="empty">Could not open: ${esc(err.message)}</div>`;
  }
}

function diffHtml(d) {
  return esc(d)
    .split('\n')
    .filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to) )/.test(l))
    .map((l) => (l.startsWith('+') ? `<span class="d-add">${l}</span>` : l.startsWith('-') ? `<span class="d-del">${l}</span>` : l.startsWith('@@') ? `<span class="d-hunk">${l}</span>` : l))
    .join('\n');
}

async function openHistory(agentKey, rel) {
  const drawer = openDrawer(`History: ${rel}`);
  try {
    const d = await api('GET', `/api/agents/${agentKey}/history?path=${encodeURIComponent(rel)}`);
    let body;
    if (!d.repo) body = '<div class="empty">This folder is not a git repository yet, so there is no history.</div>';
    else if (!d.commits.length) body = '<div class="empty">No history yet: it appears after the agent changes this file in a run.</div>';
    else
      body = d.commits
        .map((c) => `<div class="commit"><div class="c-head"><b>${esc(c.subject)}</b> <span class="muted tiny">${when(c.date)} · ${esc(c.hash.slice(0, 7))}</span></div><pre class="diff">${diffHtml(c.diff)}</pre></div>`)
        .join('');
    drawer.querySelector('.dr-body').innerHTML = `<p class="small muted">How ${esc(agentOf(agentKey).name)} changed this file over time (newest first). Green lines were added, red removed.</p>${body}`;
  } catch (err) {
    drawer.querySelector('.dr-body').innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

function closeDrawer() {
  $('#drawer').hidden = true;
  $('#drawer-backdrop').hidden = true;
}

// ------------------------------------------------------------------ agent page

const AGENT_TREE = {};

async function renderAgentPage() {
  const main = $('#main');
  const a = agentOf(S.agentKey);
  if (!S.agents.some((x) => x.key === S.agentKey)) {
    main.innerHTML = '<div class="empty">Unknown agent.</div>';
    return;
  }
  const tasks = S.tasks.filter((t) => t.agent === a.key && visible(t) && !t.archived).slice(0, 12);
  main.innerHTML = `
    <div class="agent-page">
      <header class="card agent-head">
        <div class="ah-title"><span class="big-icon">${a.icon}</span><div><h1>${esc(a.name)} <span class="muted small">@${esc(a.key)}</span></h1><p class="muted">${esc(a.tagline)}</p>
          <p class="small muted">Runner: <b>${esc(a.runner)}</b>${a.model ? ` · model ${esc(a.model)}` : ''} · limit ${a.max_minutes} min/run · <span class="mono">${esc(a.dir)}</span></p>
          <p class="small muted">${a.evolve_auto ? '🧬 Self-evolution: automatic (after a batch of finished tasks, or weekly when active), and Evolve now whenever you like.' : '🧬 Self-evolution: only when you press Evolve now (switch on automatic in Settings → Agents).'}</p></div></div>
        <div class="ah-actions">
          <a class="btn primary" href="#chat/dm-${a.key}">💬 Chat</a>
          <button class="btn" data-agent-act="evolve" data-agent="${a.key}" title="Review lessons and consolidate skills">🧬 Evolve now</button>
          ${S.runtime?.mode === 'cloud' ? '' : `<button class="btn" data-open-explorer="" data-agent="${a.key}">📂 Open folder</button>`}
        </div>
      </header>
      <section class="card mini">
        <textarea id="a-text" rows="2" placeholder="Give ${esc(a.name)} a task or paste a link…"></textarea>
        <div class="c-row">
          <select id="a-mode">${a.modes.map((m) => `<option value="${m.key}" title="${esc(m.hint)}">${esc(m.label)}</option>`).join('')}<option value="auto" selected>Mode: auto</option></select>
          <label class="btn ghost" for="a-file">📎 Attach</label><input id="a-file" type="file" multiple hidden>
          <span id="a-files" class="small muted"></span>
          <span class="spacer"></span>
          <button id="a-send" class="btn primary" data-agent="${a.key}">Send ▸</button>
        </div>
        <div class="modes">${a.modes.map((m) => `<span class="mode-chip" title="${esc(m.hint)}"><b>${esc(m.key)}</b> ${esc(m.hint || m.label)}</span>`).join('')}</div>
      </section>
      <div class="agent-grid">
        <section class="card" id="agent-special"><div class="empty">Loading…</div></section>
        <section class="card" id="agent-keyfiles"><div class="empty">Loading…</div></section>
        <section class="card" id="agent-skills"><div class="empty">Loading…</div></section>
        <section class="card" id="agent-tasks"><h3>Recent tasks</h3><div class="tasklist compact">${tasks.length ? tasks.map(taskItem).join('') : '<div class="empty">No tasks yet.</div>'}</div></section>
        <section class="card wide" id="agent-files"><div class="empty">Loading…</div></section>
      </div>
    </div>`;
  const key = a.key;
  loadSkills(key);
  loadKeyFiles(a);
  loadSpecial(a);
  browseTo(key, AGENT_TREE[key] || '');
}

async function loadSkills(key) {
  const el = $('#agent-skills');
  try {
    const skills = await api('GET', `/api/agents/${key}/skills`);
    if (!el || S.agentKey !== key) return;
    el.innerHTML = `<h3>Skills <span class="muted small">(${skills.length}): self-written know-how, loaded automatically</span></h3>
      ${skills.length ? `<ul class="skills">${skills
        .map(
          (s) => `<li><div><a href="#file:${key}:${encodeURIComponent(`skills/${s.dir}/SKILL.md`)}"><b>${esc(s.name)}</b></a>${s.source === 'shared' ? ' <span class="pill st-muted">shared</span>' : ''}
            <div class="small muted">${esc(short(s.description, 220))}</div><div class="tiny muted">updated ${ago(s.mtime)}</div></div>
            <div class="skill-actions">${s.source === 'agent' && S.git?.repo ? `<button class="btn small ghost" data-history="skills/${esc(s.dir)}/SKILL.md" data-agent="${key}" title="See how this skill evolved">🕘 History</button>` : ''}
            ${s.source === 'agent' ? `<button class="btn small ghost" data-promote="${esc(s.dir)}" data-agent="${key}" title="Copy to ~/.claude/skills so all your Claude sessions can use it">⤴ Promote</button>` : ''}</div></li>`,
        )
        .join('')}</ul>` : '<div class="empty">No skills yet. They appear as the agent learns.</div>'}`;
  } catch (err) {
    if (el) el.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

async function loadKeyFiles(a) {
  const el = $('#agent-keyfiles');
  const parts = [];
  for (const f of a.key_files || []) {
    try {
      const d = await api('GET', `/api/agents/${a.key}/file?path=${encodeURIComponent(f)}`);
      if (/\.json$/i.test(f)) continue;
      const content = d.content || '';
      parts.push(`<div class="kf"><div class="kf-head"><a href="#file:${a.key}:${encodeURIComponent(f)}"><b>${esc(f)}</b></a><span class="muted tiny">updated ${ago(d.mtime)}</span></div><div class="kf-body md">${md(content.length > 6000 ? content.slice(0, 6000) + '\n\n…' : content, a.key)}</div></div>`);
    } catch {
      parts.push(`<div class="kf"><b>${esc(f)}</b> <span class="muted small">(not created yet)</span></div>`);
    }
  }
  if (el && S.agentKey === a.key) el.innerHTML = `<h3>Key files</h3>${parts.join('') || '<div class="empty">None configured.</div>'}`;
}

async function loadSpecial(a) {
  const el = $('#agent-special');
  if (!el) return;
  try {
    if (a.key === 'career') {
      const items = await api('GET', '/api/career/tracker');
      const statuses = ['lead', 'ready', 'applied', 'interviewing', 'offer', 'rejected', 'archived'];
      el.innerHTML = `<h3>Applications tracker <span class="muted small">(${items.length})</span></h3>${
        items.length
          ? `<div class="table-wrap"><table class="tracker"><thead><tr><th>Company</th><th>Role</th><th>Fit</th><th>Status</th><th>Next</th><th></th></tr></thead><tbody>${items
              .slice()
              .sort((x, y) => String(y.found || '').localeCompare(String(x.found || '')))
              .map(
                (it) => `<tr><td>${webHref(it.url) ? `<a href="${webHref(it.url)}" target="_blank" rel="noopener noreferrer">${esc(it.company || '?')}</a>` : esc(it.company || '?')}</td>
                <td>${it.folder ? `<a href="#file:career:${encodeURIComponent(`${String(it.folder).replace(/\/$/, '')}/fit.md`)}">${esc(it.role || '')}</a>` : esc(it.role || '')}</td>
                <td>${esc(it.fit ?? '')}</td>
                <td><select data-tracker="${esc(it.id)}">${statuses.map((s) => `<option ${s === it.status ? 'selected' : ''}>${s}</option>`).join('')}</select></td>
                <td class="small">${esc(short(it.next_action || '', 80))}</td>
                <td>${it.status === 'ready' && it.url ? `<button class="btn small" data-apply="${esc(it.id)}" title="Career fills the form in your Chrome; you review and click Submit">🖊 Fill in browser</button>` : ''}</td></tr>`,
              )
              .join('')}</tbody></table></div>`
          : '<div class="empty">No applications yet. Start with <code>@career /intake</code> (attach your resume), then paste job links.</div>'
      }`;
    } else if (a.key === 'bounty') {
      const [progs, log] = await Promise.all([api('GET', '/api/bounty/programs'), api('GET', '/api/bounty/log')]);
      el.innerHTML = `<h3>Programs <span class="muted small">(${progs.length})</span></h3>
        ${progs.length ? progs
          .map(
            (p) => `<div class="prog">
              <div class="prog-head"><b>${esc(p.program)}</b> <span class="muted small">${esc(p.platform)}</span> ${webHref(p.url) ? `<a class="small" href="${webHref(p.url)}" target="_blank" rel="noopener noreferrer">policy ↗</a>` : ''}
              <a class="small" href="#file:bounty:${encodeURIComponent(`programs/${p.slug}/scope.json`)}">scope.json</a> <a class="small" href="#file:bounty:${encodeURIComponent(`programs/${p.slug}/brief.md`)}">brief</a></div>
              ${p.error ? `<div class="banner warn small">${esc(p.error)}</div>` : `<div class="small">✅ ${p.in_scope.length} in scope: <span class="mono">${esc(p.in_scope.slice(0, 6).map((e) => e.target).join(', '))}${p.in_scope.length > 6 ? '…' : ''}</span><br>🚫 ${p.out_of_scope.length} out of scope</div>`}
              <div class="prog-appr small">${p.active
                ? `🟠 Active testing approved${p.approval?.allow_state_changing ? ' (incl. state-changing)' : ' (read-only methods)'} until ${when(p.approval?.expires_at)} <button class="btn small" data-approval="${esc(p.slug)}" data-mode="revoke">Revoke</button>`
                : `🟢 Passive only. <button class="btn small" data-approval="${esc(p.slug)}" data-mode="read" title="Allow single GET/HEAD/OPTIONS requests via tools/http.mjs for 7 days">Approve read-only testing</button> <button class="btn small ghost" data-approval="${esc(p.slug)}" data-mode="write" title="Also allow POST/PUT/DELETE requests (only with your own test accounts)">…incl. state-changing</button>`}</div>
            </div>`,
          )
          .join('') : '<div class="empty">No programs yet. Paste a program URL (HackerOne, Bugcrowd, Intigriti…) to have the agent read the policy and write its scope.</div>'}
        <details class="guardlog"><summary class="small">Guard log (${log.length}): every network-related action the agent attempted</summary>
          <ul class="small">${log
            .slice(-40)
            .reverse()
            .map((l) => `<li>${l.allow ? '✅' : '⛔'} <span class="muted">${hhmmss(l.at)}</span> <b>${esc(l.tool || '')}</b> <span class="mono">${esc(short(l.detail || '', 120))}</span>: ${esc(l.reason || '')}</li>`)
            .join('')}</ul></details>`;
    } else if (a.key === 'chief') {
      const d = await api('GET', '/api/agents/chief/tree?dir=briefings');
      const entries = d.entries.filter((e) => !e.dir && /\.md$/i.test(e.name) && !/^readme/i.test(e.name)).sort((x, y) => y.name.localeCompare(x.name));
      el.innerHTML = `<h3>Briefings</h3>
        <div class="c-row"><button class="btn primary small" data-brief>🧭 Brief me now</button><span class="small muted">or turn on the morning briefing in Settings → Schedules</span></div>
        ${entries.length ? `<ul class="plain">${entries.slice(0, 15).map((e) => `<li><a href="#file:chief:${encodeURIComponent(e.path)}">🗒 ${esc(e.name)}</a> <span class="muted tiny">${ago(e.mtime)}</span></li>`).join('')}</ul>` : '<div class="empty">No briefings yet.</div>'}`;
    } else {
      let entries = [];
      try {
        const d = await api('GET', `/api/agents/${a.key}/tree?dir=${a.key === 'learner' ? 'digests' : 'outputs'}`);
        entries = d.entries.filter((e) => !e.dir && /\.md$/i.test(e.name) && !/^readme\.md$/i.test(e.name)).sort((x, y) => y.name.localeCompare(x.name));
      } catch {}
      const title = a.key === 'learner' ? 'Latest digests <span class="muted small">(your short study sheets)</span>' : 'Latest outputs';
      el.innerHTML = `<h3>${title}</h3>${
        entries.length ? `<ul class="plain">${entries.slice(0, 15).map((e) => `<li><a href="#file:${a.key}:${encodeURIComponent(e.path)}">📝 ${esc(e.name)}</a> <span class="muted tiny">${ago(e.mtime)}</span></li>`).join('')}</ul>` : `<div class="empty">Nothing yet. ${a.key === 'learner' ? 'Paste a course or article link to get the first digest.' : 'Give this agent a task.'}</div>`
      }`;
    }
  } catch (err) {
    el.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

async function browseTo(key, dir) {
  AGENT_TREE[key] = dir;
  const el = $('#agent-files');
  if (!el) return;
  try {
    const d = await api('GET', `/api/agents/${key}/tree?dir=${encodeURIComponent(dir)}`);
    const crumbs = ['', ...dir.split('/').filter(Boolean)];
    const crumbHtml = crumbs
      .map((c, i) => {
        const p = crumbs.slice(1, i + 1).join('/');
        return `<button class="linkbtn" data-browse="${esc(p)}" data-agent="${key}">${i === 0 ? esc(agentOf(key).name) : esc(c)}</button>`;
      })
      .join(' / ');
    el.innerHTML = `<h3>Workspace <span class="small">${crumbHtml}</span></h3>
      <ul class="tree">${d.entries
        .map((e) =>
          e.dir
            ? `<li><button class="linkbtn" data-browse="${esc(e.path)}" data-agent="${key}">📁 ${esc(e.name)}</button></li>`
            : `<li><a href="#file:${key}:${encodeURIComponent(e.path)}">📄 ${esc(e.name)}</a> <span class="muted tiny">${Math.max(1, Math.round(e.size / 1024))} KB · ${ago(e.mtime)}</span></li>`,
        )
        .join('') || '<li class="muted">empty</li>'}</ul>`;
  } catch (err) {
    el.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

function renderAuthGate() {
  $('#main').innerHTML = `<div class="auth-gate card">
    <img src="/favicon.svg" width="44" height="44" alt="">
    <h2>${esc(S.setup?.team_name || 'MyAgents')}</h2>
    <p class="muted small">This deployment is protected by <code>MYAGENTS_ACCESS_KEY</code>.</p>
    <div class="c-row" style="margin-top:14px">
      <input type="password" id="auth-key" placeholder="Enter access key" class="grow" autocomplete="current-password">
      <button class="btn primary" data-act-global="auth-login">Sign in</button>
    </div>
  </div>`;
}

function defaultSetupDraft() {
  const curAgents = S.agents?.length
    ? S.agents.map((a) => ({ key: a.key, name: a.name, icon: a.icon, purpose: a.tagline, isChief: a.key === 'chief' || !!a.can_hire, isBuzz: a.key === 'buzz' || !!a.chime_in }))
    : [
        { key: 'chief', name: 'Chief', icon: '🧭', purpose: 'Team lead with complete authority: orchestrates any request, delegates or executes directly, and hires specialists.', isChief: true, isBuzz: false },
        { key: 'scout', name: 'Scout', icon: '🔭', purpose: 'Universal researcher & analyst: searches web, reads links, compares options, writes briefs.', isChief: false, isBuzz: false },
        { key: 'maker', name: 'Maker', icon: '🛠️', purpose: 'Universal builder & executor: writes code, drafts content, builds tools, delivers working outputs.', isChief: false, isBuzz: false },
        { key: 'buzz', name: 'Buzz', icon: '🤪', purpose: 'Fun team commentator: comments on every action with warm, upbeat, non-hurting humor.', isChief: false, isBuzz: true },
      ];
  return {
    team_name: S.setup?.team_name || 'MyAgents',
    me_text: '',
    use_defaults: true,
    agents: curAgents,
    provider: S.provider?.default || 'groq',
    tier: S.provider?.tier || 'free',
    model: S.provider?.model || '',
    max_output_tokens: S.provider?.max_output_tokens || 8192,
    api_key: '',
  };
}

function providerNoticeHtml(providerId, tier) {
  const info = S.providers?.[providerId];
  if (!info) return '';
  const txt = info.trainingNotice?.[tier === 'paid' ? 'paid' : 'free'] || '';
  return `<div class="tier-notice ${tier === 'paid' ? 'paid' : 'free'}">
    <b>${tier === 'paid' ? '🛡️ Paid API Tier' : '⚠️ Free Tier Data & Training Notice'}:</b> ${esc(txt)}
  </div>`;
}

function renderSetupWizard() {
  if (!S.setupDraft) S.setupDraft = defaultSetupDraft();
  const d = S.setupDraft;
  const isCloud = S.runtime?.mode === 'cloud';
  const maxCap = S.runtime?.max_output_cap || 8192;
  const pInfo = S.providers?.[d.provider] || {};
  const models = d.tier === 'paid' ? pInfo.paidModels || [] : pInfo.freeModels || [];

  $('#main').innerHTML = `
    <div class="setup-wrap">
      <div class="card setup-hero">
        <div>
          <h1>🧙 Welcome to MyAgents</h1>
          <p class="muted">Set up your autonomous sub-agent team, choose how many agents &amp; their aims, and pick your AI provider — or skip to start immediately with the <b>Default 4 Agents</b>.</p>
        </div>
        <button class="btn primary" data-setup="skip">Skip &amp; Use Default 4 Agents ▸</button>
      </div>

      <section class="card">
        <h3>1. Team Name &amp; Your Context <span class="muted small">(optional)</span></h3>
        <div class="form-grid">
          <label>Team name <input type="text" id="sw-team" value="${esc(d.team_name)}" placeholder="MyAgents" maxlength="60"></label>
          <label>About you &amp; goals <textarea id="sw-me" rows="3" placeholder="Optional: who you are, what you're building, preferred tone or tech stack…">${esc(d.me_text)}</textarea></label>
        </div>
      </section>

      <section class="card">
        <h3>2. Agents &amp; Aims</h3>
        <div class="c-row">
          <label class="check"><input type="radio" name="sw-mode" value="defaults" ${d.use_defaults ? 'checked' : ''}> <b>Default 4 Agents</b> (Chief with full authority · Scout · Maker · Buzz commenting on every action with fun, non-hurting vibes)</label>
        </div>
        <div class="c-row" style="margin-top:6px">
          <label class="check"><input type="radio" name="sw-mode" value="custom" ${!d.use_defaults ? 'checked' : ''}> <b>Customize Agents</b> (choose how many agents &amp; define each aim)</label>
        </div>
        ${
          d.use_defaults
            ? `<div class="setup-agents">${defaultSetupDraft().agents.slice(0, 4).map((a) => `<div class="setup-agent-card"><div><b>${a.icon} ${esc(a.name)}</b> <span class="muted small">@${esc(a.key)}</span></div><div class="small muted">${esc(a.purpose)}</div></div>`).join('')}</div>`
            : `<div class="c-row" style="margin-top:10px">
                <label>How many agents: <input type="number" id="sw-count" min="1" max="12" value="${d.agents.length}" style="width:72px"></label>
                <button class="btn small" data-setup="add-agent">+ Add agent</button>
              </div>
              <div class="setup-agents">${d.agents
                .map(
                  (a, idx) => `<div class="setup-agent-card" data-sa-idx="${idx}">
                    <div class="setup-agent-head">
                      <input type="text" data-sa="icon" value="${esc(a.icon)}" maxlength="4" title="Emoji">
                      <input type="text" data-sa="name" value="${esc(a.name)}" placeholder="Name" maxlength="40">
                      <input type="text" data-sa="key" value="${esc(a.key)}" placeholder="handle" maxlength="20">
                      ${d.agents.length > 1 ? `<button class="btn small ghost danger" data-setup="del-agent" data-idx="${idx}" title="Remove">✕</button>` : ''}
                    </div>
                    <textarea data-sa="purpose" rows="2" placeholder="What is this agent's aim?">${esc(a.purpose)}</textarea>
                    <div class="c-row small">
                      <label class="check"><input type="checkbox" data-sa="isChief" ${a.isChief ? 'checked' : ''}> Chief authority</label>
                      <label class="check"><input type="checkbox" data-sa="isBuzz" ${a.isBuzz ? 'checked' : ''}> Buzz fun commentary</label>
                    </div>
                  </div>`,
                )
                .join('')}</div>`
        }
      </section>

      <section class="card">
        <h3>3. AI Provider, Tier (Free vs Paid) &amp; Cost Cap</h3>
        <div class="provider-grid">
          ${PROVIDER_ORDER.map((id) => {
            const p = S.providers?.[id] || { id, name: id };
            return `<button type="button" class="provider-tile ${d.provider === id ? 'on' : ''}" data-setup-provider="${id}">
              <b>${esc(p.name || id)}</b>
              <span class="tiny muted">${p.configured ? '✅ Key ready (' + esc(p.source) + ')' : '⚪ Needs API key'} · ${p.supportsFree ? 'Free & Paid' : 'Paid API'}</span>
            </button>`;
          }).join('')}
        </div>
        <div class="form-grid two">
          <label>Tier
            <select id="sw-tier">
              <option value="free" ${d.tier === 'free' ? 'selected' : ''}>Free tier (free credits / free models)</option>
              <option value="paid" ${d.tier === 'paid' ? 'selected' : ''}>Paid tier (commercial API)</option>
            </select>
          </label>
          <label>Model
            <select id="sw-model">
              <option value="">Provider default (${esc(pInfo.defaultModel?.[d.tier] || 'auto')})</option>
              ${models.map((m) => `<option value="${esc(m)}" ${d.model === m ? 'selected' : ''}>${esc(m)}</option>`).join('')}
            </select>
          </label>
          <label>Max output tokens <span class="tiny muted">(cost control, capped at ${maxCap})</span>
            <input type="number" id="sw-maxtok" min="256" max="${maxCap}" step="256" value="${Math.min(maxCap, d.max_output_tokens || 8192)}">
          </label>
          <label>${esc(pInfo.name || d.provider)} API Key ${pInfo.configured ? '<span class="tiny ok">(already set via ' + esc(pInfo.source) + ')</span>' : ''}
            <input type="password" id="sw-apikey" value="${esc(d.api_key)}" placeholder="${isCloud ? 'Set in Vercel/Cloudflare env or enter session key' : 'Saved locally in data/secrets.json'}" autocomplete="off">
          </label>
        </div>
        ${providerNoticeHtml(d.provider, d.tier)}
      </section>

      <div class="c-row">
        <button class="btn primary" data-setup="finish">🚀 Launch MyAgents</button>
        ${S.setup?.completed ? '<button class="btn ghost" data-setup="cancel">Cancel</button>' : ''}
      </div>
    </div>`;
}

// ------------------------------------------------------------------ settings

function telegramHtml(tg) {
  if (!tg.configured) {
    return `<p>Talk to your agents from your phone: the same #team conversation, with buttons for approvals. Setup takes 2 minutes:</p>
      <ol class="small">
        <li>In Telegram, open <b>@BotFather</b>, send <code>/newbot</code> and pick a name. It replies with a token like <code>123456789:AA…</code>.</li>
        <li>Paste the token here and click <b>Connect</b>. It is stored only on this laptop (<code>data/secrets.json</code>).</li>
        <li>Click <b>Create pairing code</b> and send <code>/pair &lt;code&gt;</code> to your new bot.</li>
      </ol>
      <div class="c-row"><input type="password" id="tg-token" placeholder="Bot token from @BotFather" autocomplete="off" class="grow"><button class="btn primary" data-tg="token">Connect</button></div>`;
  }
  const state = tg.running ? '🟢 connected' : tg.enabled ? '🟠 starting…' : '⚪ switched off';
  return `<p>Bot <b>@${esc(tg.bot?.username || '?')}</b> · ${state}${tg.last_error ? ` · <span class="warn-text">${esc(tg.last_error)}</span>` : ''}</p>
    <div class="form-grid">
      <label class="check"><input type="checkbox" id="s-tg-enabled" ${tg.enabled ? 'checked' : ''}> Bridge on (saved with “Save settings”)</label>
      <label>Send to my phone <select id="s-tg-forward"><option value="all" ${tg.forward !== 'important' ? 'selected' : ''}>everything agents say in #team</option><option value="important" ${tg.forward === 'important' ? 'selected' : ''}>only things I need to act on</option></select></label>
    </div>
    <h4>Paired chats</h4>
    ${tg.allowed?.length ? `<ul class="plain">${tg.allowed.map((c) => `<li>📱 ${esc(c.name)}${c.username ? ` (@${esc(c.username)})` : ''} <span class="muted tiny">since ${when(c.paired_at)}</span> <button class="linkbtn small" data-tg="remove" data-chat="${esc(c.chat_id)}">remove</button></li>`).join('')}</ul>` : '<p class="small muted">None yet.</p>'}
    <div class="c-row"><button class="btn" data-tg="pair">Create pairing code</button>${
      tg.pair
        ? `<span class="pair">Send <code>/pair ${esc(tg.pair.code)}</code> to @${esc(tg.bot?.username || 'your bot')} before ${hhmm(tg.pair.expires_at)}${tg.pair_link ? ` · <a href="${esc(tg.pair_link)}" target="_blank" rel="noopener noreferrer">open in Telegram</a>` : ''}</span>`
        : ''
    }</div>
    <details class="small"><summary>Replace the bot token</summary><div class="c-row"><input type="password" id="tg-token" placeholder="New bot token" autocomplete="off" class="grow"><button class="btn" data-tg="token">Replace</button></div></details>`;
}

async function renderSettings() {
  const main = $('#main');
  main.innerHTML = '<div class="empty">Loading…</div>';
  let cfg;
  let tg = { configured: false, enabled: false, running: false };
  let provRes = null;
  const isCloud = S.runtime?.mode === 'cloud';
  try {
    [cfg, provRes] = await Promise.all([api('GET', '/api/config'), api('GET', '/api/providers')]);
    if (!isCloud) tg = await api('GET', '/api/telegram').catch(() => tg);
  } catch (err) {
    main.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    return;
  }
  S.telegram = tg;
  S.providers = provRes?.providers || S.providers;
  const pr = cfg.provider || provRes?.config || { default: 'groq', tier: 'free', model: '', max_output_tokens: 8192, max_turns: 6 };
  const maxCap = S.runtime?.max_output_cap || 8192;
  const q = cfg.queue || {};
  const evo = cfg.evolve || {};
  const chat = { ...S.chat, ...(cfg.chat || {}) };
  const port = location.port || '8790';
  const bookmarklet = `javascript:(()=>{const u=encodeURIComponent(location.href),t=encodeURIComponent(document.title),s=encodeURIComponent(String(getSelection()||'').slice(0,1500));window.open('${location.origin}/#add?url='+u+'&title='+t+'&sel='+s,'myagents');})()`;
  const pct = (v) => Math.round((Number(v) || 0) * 100);
  const allRunnerOpts = [...PROVIDER_ORDER, ...(isCloud ? [] : CLI_RUNNERS)];
  main.innerHTML = `
    <div class="settings">
      <div class="c-row" style="justify-content:space-between;margin-bottom:8px">
        <h1 style="margin:0">Settings</h1>
        <a class="btn" href="#setup">🧙 Setup Wizard</a>
      </div>
      <section class="card">
        <h3>🔌 AI Providers, API Keys &amp; Cost Controls</h3>
        <p class="small muted">${
          isCloud
            ? 'Add API keys in your Vercel / Cloudflare project deployment settings (Environment Variables), or enter a temporary browser session key below. Output is capped to keep API costs low.'
            : 'Configure API keys locally (stored in <code>data/secrets.json</code>) or via environment variables. Output tokens are capped to keep API costs low.'
        }</p>
        <div class="provider-grid">
          ${PROVIDER_ORDER.map((id) => {
            const p = S.providers?.[id] || { id, name: id };
            const hasByok = !!(S.byokKeys?.[id]);
            const ready = p.configured || hasByok;
            return `<div class="provider-tile ${pr.default === id ? 'on' : ''}">
              <b>${esc(p.name || id)}</b>
              <span class="tiny muted">${ready ? '✅ Ready (' + esc(hasByok ? 'session' : p.source) + ')' : '⚪ No key'} · ${p.supportsFree ? 'Free & Paid' : 'Paid API'}</span>
              <span class="tiny mono muted">${esc((p.envKeys || [])[0] || '')}</span>
            </div>`;
          }).join('')}
        </div>
        <div class="form-grid two">
          <label>Default AI provider
            <select id="s-prov-default">
              ${PROVIDER_ORDER.map((id) => `<option value="${id}" ${pr.default === id ? 'selected' : ''}>${esc(S.providers?.[id]?.name || id)}</option>`).join('')}
            </select>
          </label>
          <label>Tier
            <select id="s-prov-tier">
              <option value="free" ${pr.tier !== 'paid' ? 'selected' : ''}>Free tier</option>
              <option value="paid" ${pr.tier === 'paid' ? 'selected' : ''}>Paid tier</option>
            </select>
          </label>
          <label>Default model override <input type="text" id="s-prov-model" value="${esc(pr.model || '')}" placeholder="Leave blank for tier default"></label>
          <label>Max output tokens <span class="tiny muted">(cost guard, max ${maxCap})</span>
            <input type="number" min="256" max="${maxCap}" step="256" id="s-prov-maxtok" value="${Math.min(maxCap, pr.max_output_tokens || 8192)}">
          </label>
          <label>Max tool turns per task <input type="number" min="1" max="20" id="s-prov-turns" value="${pr.max_turns ?? 6}"></label>
        </div>
        ${providerNoticeHtml(pr.default || 'groq', pr.tier || 'free')}
        <details class="small" style="margin-top:10px">
          <summary>${isCloud ? 'Optional: Enter session API keys in browser (if not set in deployment env)' : 'Manage local API keys (saved in data/secrets.json)'}</summary>
          <div class="form-grid two" style="margin-top:8px">
            ${PROVIDER_ORDER.map((id) => {
              const p = S.providers?.[id] || { name: id };
              return `<label>${esc(p.name || id)} Key <input type="password" data-api-key="${id}" value="${esc(S.byokKeys?.[id] || '')}" placeholder="${p.configured ? 'Configured on server (' + esc(p.source) + ')' : 'Paste API key…'}" autocomplete="off"></label>`;
            }).join('')}
          </div>
          <div class="c-row" style="margin-top:8px"><button class="btn small primary" data-act-global="save-keys">Save API keys</button></div>
        </details>
      </section>
      <section class="card">
        <h3>🤖 Autonomy</h3>
        <div class="form-grid">
          <label class="check"><input type="checkbox" id="s-auto_approve_proposals" ${q.auto_approve_proposals ? 'checked' : ''}> Run the agents' own follow-up proposals automatically (no approval click)</label>
          <label>At most <input type="number" min="0" max="200" id="s-auto_approve_daily_cap" placeholder="∞" value="${q.auto_approve_daily_cap === 'unlimited' || Number(q.auto_approve_daily_cap) < 0 ? '' : q.auto_approve_daily_cap ?? 20}"> automatic follow-ups per agent per day (empty = unlimited)</label>
          <label>Agents may ask me at most <input type="number" min="0" max="10" id="s-max_asks_per_task" value="${q.max_asks_per_task ?? 2}"> questions per task</label>
          <label class="check"><input type="checkbox" id="s-auto_continue" ${q.auto_continue !== false ? 'checked' : ''}> Continue automatically after limits up to <input type="number" min="0" max="10" id="s-max_auto_continues" value="${q.max_auto_continues ?? 2}"> times per task</label>
          <input type="hidden" id="s-max_parked_per_agent" value="${q.max_parked_per_agent ?? 10}">
          <input type="hidden" id="s-on_claude_limit" value="${esc(q.on_claude_limit || 'agy')}">
          <input type="hidden" id="s-evolve-after" value="${evo.after_tasks ?? 8}">
          <input type="hidden" id="s-evolve-hours" value="${evo.min_hours ?? 24}">
          <label class="check"><input type="checkbox" id="s-evolve-auto" ${evo.auto !== false ? 'checked' : ''}> 🧬 Self-evolution enabled</label>
        </div>
      </section>
      <section class="card">
        <h3>Chat</h3>
        <div class="form-grid">
          <label>When nobody is @mentioned in #team, <select id="s-chat-default">${S.agents.map((a) => `<option value="${a.key}" ${chat.default_agent === a.key ? 'selected' : ''}>${a.icon} ${esc(a.name)}</option>`).join('')}</select> answers</label>
          <label>Agents may talk among themselves for up to <input type="number" min="0" max="10" id="s-chat-hops" value="${chat.max_agent_hops ?? 4}"> rounds before pausing for you</label>
          <input type="hidden" id="s-chat-model" value="${esc(chat.model || '')}">
          <input type="hidden" id="s-chat-effort" value="${esc(chat.effort || 'low')}">
        </div>
      </section>
      ${
        isCloud
          ? ''
          : `<section class="card">
        <h3>🌐 Phone &amp; internet access</h3>
        <div id="remote-box"><div class="empty">Loading…</div></div>
      </section>
      <section class="card">
        <h3>📱 Telegram</h3>
        <div id="tg-box">${telegramHtml(tg)}</div>
      </section>
      <section class="card">
        <h3>Queue &amp; usage limits</h3>
        <div class="form-grid">
          <label>Run up to <input type="number" min="1" max="3" id="s-max_parallel" value="${q.max_parallel ?? 2}"> work tasks at once</label>
          <label>Pause Claude work when 5h window is <input type="number" min="10" max="100" id="s-claude_pause_at_5h" value="${pct(q.claude_pause_at_5h ?? 0.95)}">% used</label>
          <label>…or 7d window is <input type="number" min="10" max="100" id="s-claude_pause_at_7d" value="${pct(q.claude_pause_at_7d ?? 0.9)}">% used</label>
          <label>Pause agy work when less than <input type="number" min="0" max="90" id="s-agy_pause_below_remaining" value="${pct(q.agy_pause_below_remaining ?? 0.05)}">% left</label>
          <label class="check"><input type="checkbox" id="s-windows_toast" ${cfg.notify?.windows_toast !== false ? 'checked' : ''}> Windows notifications</label>
          <label class="check"><input type="checkbox" id="s-git" ${cfg.git?.auto_commit !== false ? 'checked' : ''}> Keep local git history</label>
        </div>
      </section>`
      }
      <section class="card">
        <h3>Agents</h3>
        <label class="block">Default runner for the team <select id="s-default-runner">
          ${allRunnerOpts.map((r) => `<option value="${r}" ${(q.default_runner || pr.default || 'groq') === r ? 'selected' : ''}>${r}</option>`).join('')}
        </select></label>
        <div class="table-wrap"><table class="settings-table"><thead><tr><th>Agent</th><th>Runner / Provider</th><th>Model override</th><th>Max out tokens</th><th>Max min</th><th>🧬 Evolve</th></tr></thead><tbody>
        ${Object.entries(cfg.agents)
          .map(
            ([k, a]) => `<tr data-agent-row="${k}">
              <td>${a.icon || ''} ${esc(a.name || k)}</td>
              <td><select data-f="runner">${allRunnerOpts.map((r) => `<option value="${r}" ${r === (a.runner || pr.default) ? 'selected' : ''}>${r}</option>`).join('')}</select></td>
              <td><input type="text" data-f="model" value="${esc(a.model || '')}" placeholder="default"></td>
              <td><input type="number" min="128" max="${maxCap}" step="1" data-f="max_output_tokens" value="${Math.min(maxCap, a.max_output_tokens || pr.max_output_tokens || 8192)}"></td>
              <td><input type="number" min="1" max="240" data-f="max_minutes" value="${a.max_minutes ?? 30}"></td>
              <td><input type="checkbox" data-f="evolve.auto" ${a.evolve?.auto !== false ? 'checked' : ''}></td>
            </tr>`,
          )
          .join('')}
        </tbody></table></div>
      </section>
      <div class="save-row"><button class="btn primary" id="s-save">Save settings</button></div>
      <section class="card">
        <h3>👋 Add an agent</h3>
        <div class="form-grid two">
          <label>Handle (for @mentions) <input type="text" id="na-key" placeholder="e.g. designer" maxlength="20"></label>
          <label>Name <input type="text" id="na-name" placeholder="e.g. Designer" maxlength="40"></label>
          <label>Icon <input type="text" id="na-icon" value="🤖" maxlength="4"></label>
          <label>Runs on <select id="na-runner">${allRunnerOpts.map((r) => `<option value="${r}" ${r === (pr.default || 'groq') ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
        </div>
        <label class="block">What should this agent's aim be? <textarea id="na-purpose" rows="2" placeholder="Describe what it should specialize in…"></textarea></label>
        <div class="save-row"><button class="btn primary" data-act-global="add-agent">Create agent</button></div>
      </section>
      ${
        isCloud
          ? ''
          : `<section class="card">
        <h3>Share links into the hub</h3>
        <p>Bookmarklet: <a class="bookmarklet" href="${esc(bookmarklet)}">➕ Send to MyAgents</a></p>
        <p class="small muted">CLI: <code>node hub/cli.mjs say "@chief status"</code> · <code>node hub/cli.mjs add "https://…"</code></p>
      </section>`
      }
    </div>`;
  if (!isCloud) loadRemote();
}

function remoteHtml(st) {
  if (S.client?.remote || st.client_remote) {
    return `<p>You're using the hub from another device and you're signed in. Phone &amp; internet access can only be changed on the laptop itself.</p><button class="btn" data-rm="logout">Sign out of this device</button>`;
  }
  const t = st.tunnel || {};
  const lan = (st.lan || []).map((a) => `<li><code>${esc(a.url)}</code> <span class="muted small">${esc(a.interface)}${a.tailscale ? ' (Tailscale)' : ''}</span></li>`).join('');
  const internet = !t.installed
    ? `<p class="small">Uses a free Cloudflare quick tunnel: a temporary https link, no account needed.</p><button class="btn small" data-rm="install" ${t.installing ? 'disabled' : ''}>${t.installing ? 'Installing… (approve the Windows prompt if one appears)' : 'Install cloudflared'}</button>`
    : t.running || t.starting
      ? `<p>${t.url ? `🌐 <code>${esc(t.url)}</code> <button class="btn small ghost" data-copy="${esc(t.url)}">Copy</button>` : '⏳ Starting…'} <button class="btn small" data-rm="stop">Stop</button></p><p class="small muted">The link changes every time you start it. Anyone who opens it still needs the access key or a one-time link.</p>`
      : `<button class="btn small" data-rm="start">Start internet link</button> ${t.error ? `<span class="warn-text small">${esc(t.error)}</span>` : ''}`;
  return `
    <p class="small muted">Use the hub from your phone: directly on the same Wi-Fi, or from anywhere through an internet link. Every other device signs in with the access key or a one-time link; this laptop never has to.</p>
    <label class="check"><input type="checkbox" id="rm-enabled" ${st.enabled ? 'checked' : ''}> Allow access from my phone and other devices</label>
    ${st.error ? `<div class="banner warn small">${esc(st.error)}</div>` : ''}
    ${
      st.listening
        ? `<h4>On your Wi-Fi</h4>
      <ul class="plain">${lan || '<li class="muted">No network address found.</li>'}</ul>
      <p class="small muted">If your phone can't open it: Windows Settings → Network &amp; internet → Wi-Fi → your network → <b>Private network</b>, and allow Node.js if Windows asks about the firewall.</p>
      <h4>Access key</h4>
      <div class="c-row"><code class="key">${esc(st.key || '')}</code><button class="btn small ghost" data-copy="${esc(st.key || '')}">Copy</button><button class="btn small ghost" data-rm="regenerate">New key</button></div>
      <p class="small muted">${st.sessions} device(s) signed in · <button class="linkbtn small" data-rm="signout">sign out all devices</button></p>
      <h4>Over the internet</h4>
      ${internet}
      <h4>Open it on your phone</h4>
      <div class="c-row">
        <button class="btn small" data-rm="link" data-target="wifi">One-time link (Wi-Fi)</button>
        ${t.url ? '<button class="btn small" data-rm="link" data-target="internet">One-time link (internet)</button>' : ''}
        ${S.telegram?.allowed?.length ? `<button class="btn small primary" data-rm="link" data-target="${t.url ? 'internet' : 'wifi'}" data-telegram="1">📱 Send a sign-in link to my phone</button>` : '<span class="small muted">Pair Telegram (below) to send sign-in links straight to your phone.</span>'}
      </div>
      <div id="rm-link" class="small"></div>`
        : ''
    }`;
}

async function loadRemote() {
  if (!$('#remote-box')) return;
  try {
    const st = await api('GET', '/api/remote');
    if ($('#remote-box')) $('#remote-box').innerHTML = remoteHtml(st);
  } catch (err) {
    if ($('#remote-box')) $('#remote-box').innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

async function remoteAction(btn) {
  const op = btn.dataset.rm;
  try {
    if (op === 'logout') {
      await fetch('/auth/logout', { method: 'POST' });
      location.href = '/login';
      return;
    }
    if (op === 'regenerate' && !confirmClick(btn, 'Confirm: this signs out all devices')) return;
    if (op === 'signout' && !confirmClick(btn, 'Confirm: sign out all devices')) return;
    btn.disabled = true;
    if (op === 'regenerate') await api('POST', '/api/remote/regenerate');
    else if (op === 'signout') await api('POST', '/api/remote/signout-all');
    else if (op === 'install') {
      btn.textContent = 'Installing… (approve the Windows prompt if one appears)';
      const r = await api('POST', '/api/remote/tunnel', { action: 'install' });
      toast(r.install?.ok ? 'cloudflared installed' : `Install failed: ${short(r.install?.output || '', 220)}`, r.install?.ok ? 'ok' : 'error');
    } else if (op === 'start') {
      btn.textContent = 'Starting (up to 30 s)…';
      await api('POST', '/api/remote/tunnel', { action: 'start' });
    } else if (op === 'stop') await api('POST', '/api/remote/tunnel', { action: 'stop' });
    else if (op === 'link') {
      const r = await api('POST', '/api/remote/link', { target: btn.dataset.target, telegram: btn.dataset.telegram === '1' });
      if (r.sent) toast('Sent to your phone on Telegram', 'ok');
      const out = $('#rm-link');
      if (out) out.innerHTML = `One-time sign-in link (valid 10 minutes, one use): <code>${esc(r.link)}</code> <button class="btn small ghost" data-copy="${esc(r.link)}">Copy</button>`;
      btn.disabled = false;
      return;
    }
    await loadRemote();
  } catch (err) {
    toast(err.message, 'error');
    btn.disabled = false;
  }
}

async function saveSettings() {
  const num = (id, def = 0) => ($('#' + 's-' + id) ? Number($(`#s-${id}`).value) : def);
  const chk = (id, def = false) => ($('#' + 's-' + id) ? $(`#s-${id}`).checked : def);
  const val = (id, def = '') => ($('#' + 's-' + id) ? $(`#s-${id}`).value : def);
  const patch = {
    provider: {
      default: val('prov-default', 'groq'),
      tier: val('prov-tier', 'free'),
      model: val('prov-model', ''),
      max_output_tokens: num('prov-maxtok', 8192),
      max_turns: num('prov-turns', 6),
    },
    queue: {
      max_parallel: num('max_parallel', 2),
      claude_pause_at_5h: num('claude_pause_at_5h', 95) / 100,
      claude_pause_at_7d: num('claude_pause_at_7d', 90) / 100,
      agy_pause_below_remaining: num('agy_pause_below_remaining', 5) / 100,
      auto_approve_proposals: chk('auto_approve_proposals', true),
      auto_approve_daily_cap: val('auto_approve_daily_cap', '').trim() === '' ? 'unlimited' : num('auto_approve_daily_cap', 20),
      max_parked_per_agent: num('max_parked_per_agent', 10),
      max_asks_per_task: num('max_asks_per_task', 2),
      auto_continue: chk('auto_continue', true),
      max_auto_continues: num('max_auto_continues', 2),
      on_claude_limit: val('on_claude_limit', 'agy'),
      default_runner: val('default-runner', val('prov-default', 'groq')),
    },
    evolve: { auto: chk('evolve-auto', true), after_tasks: num('evolve-after', 8), min_hours: num('evolve-hours', 24) },
    notify: { windows_toast: chk('windows_toast', true) },
    git: { auto_commit: chk('git', true) },
    chat: { default_agent: val('chat-default', 'chief'), max_agent_hops: num('chat-hops', 4), model: val('chat-model', ''), effort: val('chat-effort', 'low') },
    agents: {},
    schedules: $$('[data-schedule]').map((c) => ({ id: c.dataset.schedule, enabled: c.checked })),
  };
  if ($('#s-tg-enabled')) patch.telegram = { enabled: $('#s-tg-enabled').checked, forward: $('#s-tg-forward').value };
  for (const row of $$('[data-agent-row]')) {
    const o = { evolve: {} };
    for (const f of $$('[data-f]', row)) {
      const [a, b] = f.dataset.f.split('.');
      const v = f.type === 'checkbox' ? f.checked : f.type === 'number' ? Number(f.value) : f.value;
      if (b) {
        o[a] ||= {};
        o[a][b] = v;
      } else o[a] = v;
    }
    if (PROVIDER_ORDER.includes(o.runner)) o.provider = o.runner;
    patch.agents[row.dataset.agentRow] = o;
  }
  try {
    await api('POST', '/api/config', patch);
    toast('Settings saved', 'ok');
    await refreshState();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function telegramAction(btn) {
  const op = btn.dataset.tg;
  try {
    let tg;
    if (op === 'token') {
      const token = btn.closest('.c-row')?.querySelector('#tg-token')?.value || $('#tg-token')?.value || '';
      btn.disabled = true;
      tg = await api('POST', '/api/telegram/token', { token });
      toast(`Connected to @${tg.bot?.username}. Now create a pairing code.`, 'ok');
    } else if (op === 'pair') tg = await api('POST', '/api/telegram/pair');
    else if (op === 'remove') {
      if (!confirmClick(btn, 'Confirm remove?')) return;
      tg = await api('POST', '/api/telegram/remove', { chat_id: btn.dataset.chat });
    }
    if (tg) {
      S.telegram = tg;
      $('#tg-box').innerHTML = telegramHtml(tg);
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ events

document.addEventListener('click', async (e) => {
  // Phone layout: the ☰ button opens the sidebar; tapping outside or choosing an entry closes it.
  if (e.target.closest('#nav-toggle')) {
    document.body.classList.toggle('nav-open');
    return;
  }
  if (document.body.classList.contains('nav-open')) {
    if (!e.target.closest('#sidebar')) {
      document.body.classList.remove('nav-open');
      return;
    }
    if (e.target.closest('#sidebar a')) document.body.classList.remove('nav-open');
  }
  const usage = e.target.closest('[data-usage]');
  if (usage) {
    usage.disabled = true;
    try {
      await api('POST', '/api/usage/decision', { choice: usage.dataset.usage, always: usage.dataset.always === '1' });
      toast(usage.dataset.usage === 'agy' ? 'Continuing on agy until Claude resets' : 'Waiting for Claude', 'ok');
      await refreshState();
    } catch (err) {
      toast(err.message, 'error');
      usage.disabled = false;
    }
    return;
  }
  const rmBtn = e.target.closest('[data-rm]');
  if (rmBtn) return remoteAction(rmBtn);
  const fileLink = e.target.closest('a[href^="#file:"]');
  if (fileLink) {
    e.preventDefault();
    const m = fileLink.getAttribute('href').match(/^#file:([\w-]+):(.*)$/);
    if (m) openFile(m[1], decodeURIComponent(m[2]));
    return;
  }
  const act = e.target.closest('[data-act]');
  if (act) {
    e.preventDefault();
    e.stopPropagation();
    return taskAction(act.dataset.id, act.dataset.act, act);
  }
  const g = e.target.closest('[data-act-global]');
  if (g) {
    e.preventDefault();
    const what = g.dataset.actGlobal;
    if (what === 'toggle-queue') {
      await api('POST', '/api/config', { queue: { paused: !S.queue.paused } }).catch((err) => toast(err.message, 'error'));
      await refreshState();
    } else if (what === 'refresh-agy') {
      toast('Checking agy quota…');
      S.usage = await api('POST', '/api/usage/refresh').catch(() => S.usage);
      renderSidebar();
    } else if (what === 'enable-notifications' && 'Notification' in window) {
      const p = await Notification.requestPermission();
      toast(`Notifications: ${p}`);
    } else if (what === 'add-agent') {
      g.disabled = true;
      try {
        const body = { key: $('#na-key').value.trim(), name: $('#na-name').value.trim(), icon: $('#na-icon').value.trim(), purpose: $('#na-purpose').value.trim(), runner: $('#na-runner').value };
        const created = await api('POST', '/api/agents', body);
        const createdKey = created?.key || (created?.dir ? created.dir.split('/').pop() : body.key.toLowerCase());
        toast(`${body.name || createdKey} joined the team`, 'ok');
        await refreshState();
        location.hash = `#chat/dm-${createdKey}`;
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        g.disabled = false;
      }
    } else if (what === 'save-keys') {
      const api_keys = {};
      for (const inp of $$('[data-api-key]')) {
        const v = inp.value.trim();
        if (v) api_keys[inp.dataset.apiKey] = v;
      }
      if (S.runtime?.mode === 'cloud') {
        S.byokKeys = api_keys;
        store.set('myagents.byokKeys', api_keys);
        toast('Session API keys saved in browser', 'ok');
        renderSettings();
      } else {
        g.disabled = true;
        try {
          await api('POST', '/api/providers', { api_keys });
          toast('API keys saved locally to data/secrets.json', 'ok');
          await refreshState();
          renderSettings();
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          g.disabled = false;
        }
      }
    } else if (what === 'auth-login') {
      const key = $('#auth-key')?.value || '';
      g.disabled = true;
      try {
        await api('POST', '/api/auth/login', { key });
        S.authRequired = false;
        await refreshState({ full: true });
        onRoute();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        g.disabled = false;
      }
    }
    return;
  }
  const setupProv = e.target.closest('[data-setup-provider]');
  if (setupProv && S.setupDraft) {
    S.setupDraft.provider = setupProv.dataset.setupProvider;
    S.setupDraft.model = '';
    renderSetupWizard();
    return;
  }
  const setupBtn = e.target.closest('[data-setup]');
  if (setupBtn) {
    const act = setupBtn.dataset.setup;
    const d = S.setupDraft || defaultSetupDraft();
    if (act === 'cancel') {
      S.setupDismissed = true;
      location.hash = '#chat/team';
      return;
    }
    if (act === 'add-agent') {
      const n = d.agents.length + 1;
      d.agents.push({ key: `agent-${n}`, name: `Agent ${n}`, icon: '🤖', purpose: 'Handle any user request autonomously.', isChief: false, isBuzz: false });
      renderSetupWizard();
      return;
    }
    if (act === 'del-agent') {
      d.agents.splice(Number(setupBtn.dataset.idx), 1);
      renderSetupWizard();
      return;
    }
    if (act === 'skip' || act === 'finish') {
      setupBtn.disabled = true;
      try {
        const isSkip = act === 'skip';
        const payload = isSkip
          ? { use_defaults: true, team_name: d.team_name || 'MyAgents', provider: d.provider, tier: d.tier, max_output_tokens: d.max_output_tokens || 8192 }
          : {
              team_name: ($('#sw-team')?.value || 'MyAgents').trim(),
              me_text: $('#sw-me')?.value || '',
              use_defaults: d.use_defaults,
              agents: d.use_defaults ? [] : d.agents,
              count: d.agents.length,
              provider: d.provider,
              tier: $('#sw-tier')?.value || d.tier,
              model: $('#sw-model')?.value || '',
              max_output_tokens: Number($('#sw-maxtok')?.value || 8192),
              api_keys: $('#sw-apikey')?.value.trim() ? { [d.provider]: $('#sw-apikey').value.trim() } : undefined,
            };
        if (!isSkip && S.runtime?.mode === 'cloud' && payload.api_keys) {
          S.byokKeys = { ...(S.byokKeys || {}), ...payload.api_keys };
          store.set('myagents.byokKeys', S.byokKeys);
        }
        await api('POST', '/api/setup', payload);
        S.setupDismissed = true;
        S.setupDraft = null;
        S.messages = {};
        toast('MyAgents is ready!', 'ok');
        await refreshState({ full: true });
        location.hash = '#chat/team';
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setupBtn.disabled = false;
      }
      return;
    }
  }
  const tgBtn = e.target.closest('[data-tg]');
  if (tgBtn) return telegramAction(tgBtn);
  const filt = e.target.closest('[data-filter]');
  if (filt) {
    S.filter = filt.dataset.filter;
    if (filt.tagName === 'A') {
      e.preventDefault();
      if (S.view !== 'inbox' || location.hash.startsWith('#task/')) location.hash = '#inbox';
    }
    renderTaskList();
    renderSidebar();
    return;
  }
  if (e.target.closest('[data-close-drawer]') || e.target.id === 'drawer-backdrop') return closeDrawer();
  const ex = e.target.closest('[data-example]');
  if (ex) {
    const box = $('#c-text');
    box.value = ex.dataset.example;
    box.focus();
    updateRoutePreview();
    return;
  }
  const rm = e.target.closest('[data-remove-file]');
  if (rm) {
    S.composer.files.splice(Number(rm.dataset.removeFile), 1);
    return renderComposerFiles();
  }
  const rmc = e.target.closest('[data-remove-chatfile]');
  if (rmc) {
    S.chatFiles.splice(Number(rmc.dataset.removeChatfile), 1);
    return renderChatFiles();
  }
  const mention = e.target.closest('[data-mention]');
  if (mention) {
    const box = $('#m-text');
    if (box) insertAtCursor(box, `@${mention.dataset.mention} `);
    return;
  }
  const reply = e.target.closest('[data-reply]');
  if (reply) {
    const m = (S.messages[S.room] || []).find((x) => x.id === reply.dataset.reply);
    if (m) {
      S.replyTo = { id: m.id, room: S.room, name: authorOf(m).name, preview: stripMd(m.text) };
      renderReplyBar();
      $('#m-text')?.focus();
    }
    return;
  }
  if (e.target.closest('[data-cancel-reply]')) {
    S.replyTo = null;
    return renderReplyBar();
  }
  if (e.target.closest('[data-load-more]')) {
    const list = S.messages[S.room] || [];
    const box = $('#msgs');
    const keepFrom = box ? { height: box.scrollHeight, top: box.scrollTop } : null;
    try {
      await loadMessages(S.room, list[0]?.id);
      renderMessages({ keepFrom });
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }
  if (e.target.id === 'm-send') return sendChat();
  if (e.target.id === 'c-send') return sendComposer();
  if (e.target.id === 'reply-send') return sendReply();
  if (e.target.id === 's-save') return saveSettings();
  const copy = e.target.closest('[data-copy]');
  if (copy) {
    navigator.clipboard?.writeText(copy.dataset.copy).then(
      () => toast('Copied: paste it in a terminal to continue this session interactively.', 'ok'),
      () => toast(copy.dataset.copy),
    );
    return;
  }
  const hist = e.target.closest('[data-history]');
  if (hist) return openHistory(hist.dataset.agent, hist.dataset.history);
  const ox = e.target.closest('[data-open-explorer]');
  if (ox) {
    api('POST', `/api/agents/${ox.dataset.agent}/open`, { path: ox.dataset.openExplorer || undefined }).catch((err) => toast(err.message, 'error'));
    return;
  }
  const br = e.target.closest('[data-browse]');
  if (br) return browseTo(br.dataset.agent, br.dataset.browse);
  const promote = e.target.closest('[data-promote]');
  if (promote) {
    if (!confirmClick(promote, 'Copy to ~/.claude/skills?')) return;
    try {
      const r = await api('POST', `/api/agents/${promote.dataset.agent}/skills/promote`, { name: promote.dataset.promote });
      toast(`Promoted to ${r.dest}${r.backup ? ' (old version backed up)' : ''}`, 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }
  const apply = e.target.closest('[data-apply]');
  if (apply) {
    if (!confirmClick(apply, 'Opens your Chrome: confirm')) return;
    try {
      const items = await api('GET', '/api/career/tracker');
      const it = items.find((x) => x.id === apply.dataset.apply);
      const t = await api('POST', '/api/tasks', { text: `${it.url}\nApplication folder: ${it.folder || '(find it in applications/)'} — ${it.company} ${it.role}`, agent: 'career', mode: 'apply' });
      toast('Career will fill the form in your Chrome. Review it and click Submit yourself.', 'ok');
      location.hash = `#chat/team/${t.id}`;
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }
  const brief = e.target.closest('[data-brief]');
  if (brief) {
    try {
      const t = await api('POST', '/api/tasks', { text: 'Brief me now.', agent: 'chief', mode: 'brief' });
      location.hash = `#chat/team/${t.id}`;
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }
  const appr = e.target.closest('[data-approval]');
  if (appr) {
    const mode = appr.dataset.mode;
    const label = mode === 'revoke' ? 'Confirm revoke' : 'I read the program rules: approve for 7 days';
    if (!confirmClick(appr, label)) return;
    try {
      await api('POST', '/api/bounty/approval', { slug: appr.dataset.approval, active_testing: mode !== 'revoke', allow_state_changing: mode === 'write', days: 7 });
      toast(mode === 'revoke' ? 'Active testing revoked' : 'Active testing approved for 7 days', 'ok');
      loadSpecial(agentOf('bounty'));
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }
  const aact = e.target.closest('[data-agent-act]');
  if (aact && aact.dataset.agentAct === 'evolve') {
    try {
      const t = await api('POST', '/api/tasks', { text: 'Run your self-improvement pass now.', agent: aact.dataset.agent, mode: 'evolve' });
      location.hash = `#task/${t.id}`;
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }
  if (e.target.id === 'a-send') {
    const text = $('#a-text').value.trim();
    const files = [...($('#a-file')?.files || [])];
    if (!text && !files.length) return toast('Write something first.', 'warn');
    e.target.disabled = true;
    try {
      const attachments = await Promise.all(files.map(readFileB64));
      const t = await api('POST', '/api/tasks', { text: text || '(see attached files)', agent: e.target.dataset.agent, mode: $('#a-mode').value, attachments });
      location.hash = `#task/${t.id}`;
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      e.target.disabled = false;
    }
  }
});

document.addEventListener('change', async (e) => {
  const id = e.target.id;
  if (id === 'c-agent' || id === 'c-mode' || id === 'c-runner' || id === 'c-model') {
    S.composer[id.slice(2)] = e.target.value;
    if (id === 'c-agent') {
      S.composer.mode = 'auto';
      S.composer.runner = 'default';
    }
    refreshComposerSelects();
    updateRoutePreview();
  } else if (id === 'c-file') {
    S.composer.files.push(...e.target.files);
    e.target.value = '';
    renderComposerFiles();
  } else if (id === 'm-file') {
    S.chatFiles.push(...e.target.files);
    e.target.value = '';
    renderChatFiles();
  } else if (id === 'rm-enabled') {
    e.target.disabled = true;
    try {
      const st = await api('POST', '/api/remote/enable', { enabled: e.target.checked });
      if (e.target.checked && !st.listening) toast(`Could not start: ${st.error || 'unknown error'}`, 'error');
      else toast(e.target.checked ? 'Phone & internet access is on' : 'Phone & internet access is off', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
    loadRemote();
  } else if (id === 's-default-runner') {
    const v = e.target.value;
    for (const row of $$('[data-agent-row]')) {
      const sel = row.querySelector('[data-f="runner"]');
      if (sel && [...sel.options].some((o) => o.value === v)) sel.value = v;
    }
  } else if (id === 'a-file') {
    $('#a-files').textContent = [...e.target.files].map((f) => f.name).join(', ');
  } else if (id === 'run-select') {
    loadDetail(S.taskId, Number(e.target.value));
  } else if (id === 's-prov-default' || id === 's-prov-tier') {
    const prov = $('#s-prov-default')?.value || 'groq';
    const tier = $('#s-prov-tier')?.value || 'free';
    const notice = $('.settings .tier-notice');
    if (notice) notice.outerHTML = providerNoticeHtml(prov, tier);
  } else if (e.target.name === 'sw-mode' && S.setupDraft) {
    S.setupDraft.use_defaults = e.target.value === 'defaults';
    renderSetupWizard();
  } else if (id === 'sw-tier' && S.setupDraft) {
    S.setupDraft.tier = e.target.value;
    S.setupDraft.model = '';
    renderSetupWizard();
  } else if (id === 'sw-model' && S.setupDraft) {
    S.setupDraft.model = e.target.value;
  } else if (id === 'sw-count' && S.setupDraft) {
    const target = Math.max(1, Math.min(12, Number(e.target.value) || 4));
    while (S.setupDraft.agents.length < target) {
      const n = S.setupDraft.agents.length + 1;
      S.setupDraft.agents.push({ key: `agent-${n}`, name: `Agent ${n}`, icon: '🤖', purpose: 'Handle any user request autonomously.', isChief: false, isBuzz: false });
    }
    if (S.setupDraft.agents.length > target) S.setupDraft.agents.length = target;
    renderSetupWizard();
  } else if (e.target.dataset.sa && S.setupDraft) {
    const idx = Number(e.target.closest('[data-sa-idx]')?.dataset.saIdx);
    const a = S.setupDraft.agents[idx];
    if (a) {
      const f = e.target.dataset.sa;
      a[f] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    }
  } else if (e.target.dataset.tracker) {
    try {
      await api('POST', '/api/career/tracker', { id: e.target.dataset.tracker, status: e.target.value });
      toast('Tracker updated', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'c-text') updateRoutePreview();
  if (e.target.id === 'reply-text' && S.taskId) S.replyDrafts[S.taskId] = e.target.value;
  if (e.target.id === 'm-text') S.chatDrafts[S.room] = e.target.value;
  if (S.setupDraft) {
    if (e.target.id === 'sw-team') S.setupDraft.team_name = e.target.value;
    else if (e.target.id === 'sw-me') S.setupDraft.me_text = e.target.value;
    else if (e.target.id === 'sw-apikey') S.setupDraft.api_key = e.target.value;
    else if (e.target.id === 'sw-maxtok') S.setupDraft.max_output_tokens = Number(e.target.value);
    else if (e.target.dataset.sa) {
      const idx = Number(e.target.closest('[data-sa-idx]')?.dataset.saIdx);
      const a = S.setupDraft.agents[idx];
      if (a) a[e.target.dataset.sa] = e.target.value;
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#drawer').hidden) return closeDrawer();
  // On phones (touch keyboards) Enter adds a new line and you tap Send; on a keyboard, Enter sends.
  if (e.target.id === 'm-text' && e.key === 'Enter' && !e.shiftKey && !e.isComposing && !TOUCH) {
    e.preventDefault();
    return sendChat();
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    if (e.target.id === 'c-text') sendComposer();
    else if (e.target.id === 'reply-text') sendReply();
    else if (e.target.id === 'a-text') $('#a-send')?.click();
  }
});

// Drop files onto a composer.
document.addEventListener('drop', (e) => {
  const chat = e.target.closest?.('.chat-composer');
  const tasks = e.target.closest?.('#composer');
  if (!chat && !tasks) return;
  e.preventDefault();
  if (!e.dataTransfer?.files?.length) return;
  if (chat) {
    S.chatFiles.push(...e.dataTransfer.files);
    renderChatFiles();
  } else {
    S.composer.files.push(...e.dataTransfer.files);
    renderComposerFiles();
  }
});
document.addEventListener('dragover', (e) => {
  if (e.target.closest?.('.chat-composer') || e.target.closest?.('#composer')) e.preventDefault();
});

// ------------------------------------------------------------------ live updates

function notifyDesktop(n) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
  const note = new Notification(n.title, { body: n.body, tag: n.id, icon: '/favicon.svg' });
  note.onclick = () => {
    window.focus();
    location.hash = n.href || `#task/${n.id}`;
  };
}

let listTimer = null;
function scheduleListRender() {
  clearTimeout(listTimer);
  listTimer = setTimeout(() => {
    renderSidebar();
    if (S.view === 'inbox') renderTaskList();
    if (S.view === 'chat') {
      renderIndicators();
      renderMessages();
    }
    if (S.view === 'agent') {
      const el = $('#agent-tasks .tasklist');
      const tasks = S.tasks.filter((t) => t.agent === S.agentKey && visible(t) && !t.archived).slice(0, 12);
      if (el) el.innerHTML = tasks.length ? tasks.map(taskItem).join('') : '<div class="empty">No tasks yet.</div>';
    }
  }, 120);
}

function connect() {
  if (S.runtime?.mode === 'cloud') {
    S.connected = true;
    renderSidebar();
    return;
  }
  const es = new EventSource(`/api/stream?token=${encodeURIComponent(TOKEN)}`);
  es.addEventListener('hello', () => {
    if (!S.connected) {
      S.connected = true;
      refreshState().catch(() => {});
    }
  });
  es.addEventListener('task', (e) => {
    const t = JSON.parse(e.data);
    const i = S.tasks.findIndex((x) => x.id === t.id);
    const prev = i >= 0 ? S.tasks[i] : null;
    if (i >= 0) S.tasks.splice(i, 1);
    S.tasks.unshift(t);
    const agent = S.agents.find((a) => a.key === t.agent);
    if (agent) agent.busy = S.tasks.some((x) => x.agent === t.agent && x.status === 'running');
    scheduleListRender();
    if (t.id === S.taskId) scheduleDetailReload();
    if (prev && prev.status !== t.status && S.view === 'agent' && t.agent === S.agentKey && ['done', 'needs_you'].includes(t.status)) {
      const a = agentOf(t.agent);
      loadSkills(a.key);
      loadSpecial(a);
    }
  });
  es.addEventListener('chat', (e) => {
    const m = JSON.parse(e.data);
    const edited = !!m._edited;
    delete m._edited;
    upsertMessage(m);
    const r = roomById(m.room);
    if (r && !edited) r.last = { id: m.id, at: m.at, from: m.from, kind: m.kind, preview: short(m.text, 140) };
    if (S.view === 'chat' && m.room === S.room) {
      renderMessages();
      if (!document.hidden) markRead(S.room);
    }
    renderSidebar();
    if (!edited && m.from !== 'user' && ['chat', 'report', 'proposal'].includes(m.kind || 'chat')) {
      const who = authorOf(m).name;
      notifyDesktop({ id: m.id, title: `${who}${r?.kind === 'dm' ? '' : ' in #team'}`, body: short(stripMd(m.text), 180), href: `#chat/${m.room}` });
    }
  });
  es.addEventListener('removed', (e) => {
    const { id } = JSON.parse(e.data);
    S.tasks = S.tasks.filter((t) => t.id !== id);
    scheduleListRender();
  });
  es.addEventListener('activity', (e) => {
    const a = JSON.parse(e.data);
    if (a.id !== S.taskId) return;
    if (S.activityRun != null && a.run < S.activityRun) return;
    if (S.activityRun == null || a.run > S.activityRun) {
      S.activityRun = a.run;
      S.activity = [];
      const ul = $('#activity-list');
      if (ul) ul.innerHTML = '';
    }
    S.activity.push(a.event);
    appendActivity(a.event);
  });
  es.addEventListener('usage', (e) => {
    S.usage = JSON.parse(e.data);
    renderSidebar();
  });
  es.addEventListener('notify', (e) => {
    const n = JSON.parse(e.data);
    notifyDesktop({ ...n, href: `#chat/team/${n.id}` });
  });
  es.addEventListener('config', () => refreshState().catch(() => {}));
  es.addEventListener('remote', () => {
    if (S.view === 'settings') loadRemote();
  });
  es.onerror = () => {
    if (S.connected) {
      S.connected = false;
      renderSidebar();
    }
  };
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S.view === 'chat') {
    markRead(S.room);
    renderSidebar();
  }
});

window.addEventListener('hashchange', onRoute);
setInterval(() => {
  if (!document.hidden) scheduleListRender();
}, 60000);

refreshState({ full: true })
  .then(() => {
    onRoute();
    connect();
  })
  .catch((err) => {
    if (!S.authRequired) {
      $('#main').innerHTML = `<div class="empty">Cannot reach the hub API: ${esc(err.message)}. Restart the hub (start-hub.cmd) and reload.</div>`;
    }
  });
