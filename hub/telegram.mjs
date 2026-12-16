// Telegram bridge: talk to your agents from your phone.
// - Messages you send to your bot go into #team (with @mentions, links, files) exactly like the web chat.
// - Agent messages in #team come back to your phone; proposals and approvals get inline buttons.
// - Reply (swipe) to an agent's message to answer that agent or that task.
// Long polling (no public server). Only chats paired with a one-time code from the hub are accepted.
// The bot token lives in data/secrets.json and is never sent to the browser.
import path from 'node:path';
import crypto from 'node:crypto';
import { readJson, writeJson, nowIso, truncate } from './lib/util.mjs';
import { toTelegramHtml, toPlain, escapeTelegram as esc } from './lib/telegram-format.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HELP = [
  'Talk to your agents here, just like in the hub:',
  '• "@learner what should I study this week?"  • "@career @learner …" (several agents)',
  '• no @mention → Chief answers and delegates',
  '• paste a link → that agent starts working on it (end with "?" to discuss instead)',
  '• send a file (e.g. your resume PDF) with a caption like "@career /intake"',
  '• reply (swipe) to an agent message to answer that agent or task',
  '',
  'Commands: /status  /tasks  /pause  /resume  /help',
].join('\n');

export class TelegramBridge {
  constructor(hub) {
    this.hub = hub;
    this.stateFile = path.join(hub.dataDir, 'telegram.json');
    this.secretsFile = path.join(hub.dataDir, 'secrets.json');
    this.state = readJson(this.stateFile, {}) || {};
    this.state.allowed ||= [];
    this.state.map ||= {};
    this.gen = 0;
    this.running = false;
    this.abort = null;
    this.queue = [];
    this.sending = false;
    this.lastError = null;
    this.warned = new Map();
    hub.rooms.on('message', (m, meta) => {
      if (meta?.edited) return;
      try {
        this.onRoomMessage(m);
      } catch (err) {
        hub.log(`telegram forward error: ${err.stack || err}`);
      }
    });
  }

  cfg() {
    return { enabled: false, room: 'team', forward: 'all', api_base: 'https://api.telegram.org', poll_timeout: 50, send_interval_ms: 1100, ...(this.hub.config().telegram || {}) };
  }

  token() {
    return (readJson(this.secretsFile, {}) || {}).telegram_bot_token || process.env.TELEGRAM_BOT_TOKEN || '';
  }

  saveState() {
    writeJson(this.stateFile, this.state);
  }

  status() {
    const pair = this.state.pair && Date.parse(this.state.pair.expires_at) > Date.now() ? this.state.pair : null;
    return {
      enabled: !!this.cfg().enabled,
      configured: !!this.token(),
      running: this.running,
      bot: this.state.bot || null,
      allowed: this.state.allowed,
      last_error: this.lastError,
      pair,
      pair_link: pair && this.state.bot?.username ? `https://t.me/${this.state.bot.username}?start=${pair.code}` : null,
      forward: this.cfg().forward,
    };
  }

  async api(method, body, { timeoutMs = 30000, signal } = {}) {
    const token = this.token();
    if (!token) throw new Error('No Telegram bot token configured');
    const res = await fetch(`${this.cfg().api_base}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: signal || AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      const err = new Error(data.description || `Telegram ${method} failed (HTTP ${res.status})`);
      err.code = data.error_code || res.status;
      throw err;
    }
    return data.result;
  }

  async setToken(token) {
    const t = String(token || '').trim();
    if (!/^\d+:[\w-]{20,}$/.test(t)) throw Object.assign(new Error('That does not look like a bot token (it looks like 123456789:AA...).'), { status: 400 });
    const prev = readJson(this.secretsFile, {}) || {};
    writeJson(this.secretsFile, { ...prev, telegram_bot_token: t });
    try {
      const me = await this.api('getMe');
      this.state.bot = { id: me.id, username: me.username, name: me.first_name };
      this.state.offset = 0;
      this.saveState();
    } catch (err) {
      writeJson(this.secretsFile, prev);
      throw Object.assign(new Error(`Telegram did not accept the token: ${err.message}`), { status: 400 });
    }
    this.restart();
    return this.status();
  }

  newPairCode() {
    this.state.pair = { code: String(crypto.randomInt(100000, 1000000)), expires_at: new Date(Date.now() + 10 * 60000).toISOString() };
    this.saveState();
    return this.status();
  }

  removeChat(chatId) {
    this.state.allowed = this.state.allowed.filter((a) => String(a.chat_id) !== String(chatId));
    this.saveState();
    return this.status();
  }

  isAllowed(chatId) {
    return this.state.allowed.some((a) => String(a.chat_id) === String(chatId));
  }

  start() {
    if (this.running || !this.cfg().enabled || !this.token()) return;
    this.running = true;
    const gen = ++this.gen;
    this.loop(gen);
  }

  stop() {
    this.running = false;
    this.gen++;
    this.abort?.abort();
  }

  restart() {
    this.stop();
    this.start();
  }

  async loop(gen) {
    let backoff = 1000;
    while (this.running && gen === this.gen) {
      try {
        this.abort = new AbortController();
        const timeout = Number(this.cfg().poll_timeout) || 50;
        const updates = await this.api(
          'getUpdates',
          { offset: this.state.offset || 0, timeout, allowed_updates: ['message', 'callback_query'] },
          { signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout((timeout + 20) * 1000)]) },
        );
        if (gen !== this.gen) break;
        backoff = 1000;
        this.lastError = null;
        for (const u of updates) {
          this.state.offset = u.update_id + 1;
          try {
            await this.handleUpdate(u);
          } catch (err) {
            this.hub.log(`telegram update error: ${err.stack || err}`);
          }
        }
        if (updates.length) this.saveState();
      } catch (err) {
        if (!this.running || gen !== this.gen) break;
        this.lastError = err.message;
        if (err.code === 401 || err.code === 404) {
          this.hub.log('telegram: the bot token was rejected; bridge stopped');
          this.running = false;
          break;
        }
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 60000);
      }
    }
  }

  async handleUpdate(u) {
    if (u.callback_query) return this.handleCallback(u.callback_query);
    const msg = u.message;
    if (!msg?.chat) return;
    const chatId = msg.chat.id;
    const text = String(msg.text || msg.caption || '').trim();
    if (!this.isAllowed(chatId)) {
      const pair = text.match(/^\/(?:pair|start)(?:@\w+)?\s+(\d{6})\b/);
      const code = this.state.pair;
      if (pair && code && pair[1] === code.code && Date.parse(code.expires_at) > Date.now()) {
        const name = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || msg.chat.title || String(chatId);
        this.state.allowed.push({ chat_id: chatId, name, username: msg.from?.username || null, paired_at: nowIso() });
        this.state.pair = null;
        this.saveState();
        await this.send(chatId, `✅ Paired! This chat is now connected to your agents' #team room.\n\n${HELP}`);
        this.hub.rooms.post(this.cfg().room, { from: 'hub', kind: 'system', text: `📱 Telegram connected (${name}). Agent messages in #team now also reach your phone.` });
        return;
      }
      if (Date.now() - (this.warned.get(chatId) || 0) > 3600000) {
        this.warned.set(chatId, Date.now());
        await this.send(chatId, '🔒 This is a private bot. To connect it, open your pRAsh Agents hub → Settings → Telegram → "Create pairing code", then send /pair <code> here.').catch(() => {});
      }
      return;
    }
    if (/^\/(start|help)\b/i.test(text)) return this.send(chatId, HELP);
    if (/^\/status\b/i.test(text)) return this.send(chatId, this.statusText(), { html: true });
    if (/^\/tasks\b/i.test(text)) return this.send(chatId, this.tasksText(), { html: true });
    if (/^\/pause\b/i.test(text)) {
      this.hub.setQueuePaused(true);
      return this.send(chatId, '⏸ Queue paused. Agents finish what they are doing and start nothing new. /resume to continue.');
    }
    if (/^\/resume\b/i.test(text)) {
      this.hub.setQueuePaused(false);
      return this.send(chatId, '▶ Queue resumed.');
    }
    const attachments = await this.downloadFiles(msg);
    const mapped = msg.reply_to_message ? this.state.map[`${chatId}:${msg.reply_to_message.message_id}`] : null;
    if (mapped?.task && text) {
      const t = this.hub.store.get(mapped.task);
      if (t && t.status === 'needs_you') {
        this.hub.replyToTask(t.id, text);
        this.hub.rooms.post(this.cfg().room, { from: 'user', kind: 'chat', via: 'telegram', thread: t.id, text: `↪ (reply in "${t.title}") ${text}` });
        return;
      }
    }
    if (!text && !attachments.length) return;
    const replyTo = mapped?.msg && mapped.room === this.cfg().room ? mapped.msg : null;
    this.hub.conversation.handleUserMessage(this.cfg().room, text, { attachments, via: 'telegram', replyTo });
  }

  async downloadFiles(msg) {
    const items = [];
    if (msg.document) items.push({ id: msg.document.file_id, name: msg.document.file_name || 'file', size: msg.document.file_size });
    if (msg.photo?.length) {
      const p = msg.photo[msg.photo.length - 1];
      items.push({ id: p.file_id, name: `photo-${msg.message_id}.jpg`, size: p.file_size });
    }
    const out = [];
    for (const it of items) {
      if (it.size && it.size > 20 * 1024 * 1024) {
        await this.send(msg.chat.id, `⚠️ ${it.name} is larger than 20 MB (the Telegram bot limit). Attach it in the hub instead.`);
        continue;
      }
      try {
        const f = await this.api('getFile', { file_id: it.id });
        const res = await fetch(`${this.cfg().api_base}/file/bot${this.token()}/${f.file_path}`, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        out.push({ name: it.name, data: Buffer.from(await res.arrayBuffer()).toString('base64') });
      } catch (err) {
        await this.send(msg.chat.id, `⚠️ Could not download ${it.name}: ${err.message}`);
      }
    }
    return out;
  }

  async handleCallback(cb) {
    const chatId = cb.message?.chat?.id;
    if (!this.isAllowed(chatId)) {
      await this.api('answerCallbackQuery', { callback_query_id: cb.id, text: 'Not paired' }).catch(() => {});
      return;
    }
    const [op, taskId] = String(cb.data || '').split(':');
    const action = { a: 'approve', x: 'dismiss', d: 'done', r: 'retry' }[op];
    let note;
    try {
      if (op === 'u') {
        this.hub.decideUsage(taskId);
        note = taskId === 'agy' ? '▶ Continuing on agy' : '⏳ Waiting for Claude';
      } else {
        if (!action) throw new Error('Unknown button');
        this.hub.taskAction(taskId, action);
        note = { approve: '✅ Approved', dismiss: '✖ Dismissed', done: '✔ Marked done', retry: '🔁 Retrying' }[action];
      }
    } catch (err) {
      note = `⚠️ ${err.message}`;
    }
    await this.api('answerCallbackQuery', { callback_query_id: cb.id, text: truncate(note, 190) }).catch(() => {});
    if (cb.message) {
      await this.api('editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: note, callback_data: 'noop:0' }]] } }).catch(() => {});
    }
  }

  /** Send a plain message to every paired chat (e.g. a one-time sign-in link). */
  async sendToAll(text) {
    if (!this.running || !this.state.allowed.length) throw Object.assign(new Error('Telegram is not connected and paired yet (Settings → Telegram).'), { status: 400 });
    for (const c of this.state.allowed) await this.send(c.chat_id, text);
  }

  buttonsFor(m) {
    if (m.kind === 'usage' && m.hold && !m.hold.decision) return [[{ text: '▶ Continue on agy', callback_data: 'u:agy' }, { text: '⏳ Wait', callback_data: 'u:wait' }]];
    const t = m.task ? this.hub.store.get(m.task) : null;
    if (!t) return null;
    if (m.kind === 'proposal' && t.status === 'proposed') return [[{ text: '✅ Approve', callback_data: `a:${t.id}` }, { text: '✖ Dismiss', callback_data: `x:${t.id}` }]];
    if (m.kind === 'report' && t.status === 'needs_you' && t.needs === 'approval') return [[{ text: '✅ Approve', callback_data: `a:${t.id}` }, { text: '✔ Mark done', callback_data: `d:${t.id}` }]];
    if (m.kind === 'report' && ['failed', 'interrupted'].includes(t.status)) return [[{ text: '🔁 Retry', callback_data: `r:${t.id}` }]];
    return null;
  }

  shouldForward(m) {
    const cfg = this.cfg();
    if (m.room !== cfg.room || m.from === 'user') return false;
    if (cfg.forward === 'all') return true;
    // "important": only things you should act on
    return !!(m.asks || m.kind === 'proposal' || m.kind === 'error' || m.kind === 'usage' || (m.kind === 'report' && m.status !== 'done') || (m.kind === 'chat' && m.reply_to && this.hub.rooms.get(m.room, m.reply_to)?.via === 'telegram'));
  }

  onRoomMessage(m) {
    if (!this.running || !this.state.allowed.length || !this.shouldForward(m)) return;
    const agents = this.hub.config().agents;
    const a = agents[m.from];
    let header = a ? `${a.icon || '🤖'} <b>${esc(a.name || m.from)}</b>` : '';
    if (m.kind === 'report') {
      const t = this.hub.store.get(m.task);
      const state = m.status === 'needs_you' ? (m.needs === 'approval' ? '🙋 needs your approval' : '🙋 needs your input') : m.status === 'done' ? '✅ done' : `⚠️ ${m.status}`;
      header += ` · ${esc(truncate(t?.title || 'task', 80))} · ${state}`;
    }
    let body = truncate(String(m.text || ''), 3300);
    if (m.kind === 'report' && m.status === 'needs_you' && m.needs !== 'approval') body += '\n\n↩️ Reply to this message to answer.';
    if (m.kind === 'chat' && m.asks) body += '\n\n↩️ Reply to this message to answer.';
    const html = [header, toTelegramHtml(body)].filter(Boolean).join('\n');
    const plain = [header.replace(/<[^>]+>/g, ''), toPlain(body)].filter(Boolean).join('\n');
    const map = { room: m.room, msg: m.id, task: m.task || null, agent: a ? m.from : null };
    for (const c of this.state.allowed) this.enqueue({ chatId: c.chat_id, html, plain, buttons: this.buttonsFor(m), map });
  }

  enqueue(item) {
    this.queue.push(item);
    this.pump();
  }

  async pump() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queue.length) {
        const it = this.queue.shift();
        try {
          const sent = await this.send(it.chatId, it.html, { html: true, buttons: it.buttons, plain: it.plain });
          if (sent?.message_id && it.map) {
            this.state.map[`${it.chatId}:${sent.message_id}`] = it.map;
            const keys = Object.keys(this.state.map);
            for (const k of keys.slice(0, Math.max(0, keys.length - 600))) delete this.state.map[k];
            this.saveState();
          }
        } catch (err) {
          this.lastError = err.message;
          this.hub.log(`telegram send failed: ${err.message}`);
        }
        if (this.queue.length) await sleep(Number(this.cfg().send_interval_ms) || 0);
      }
    } finally {
      this.sending = false;
    }
  }

  async send(chatId, text, { html = false, buttons = null, plain = null } = {}) {
    const body = { chat_id: chatId, text: truncate(text, 4000), link_preview_options: { is_disabled: true } };
    if (html) body.parse_mode = 'HTML';
    if (buttons) body.reply_markup = { inline_keyboard: buttons };
    try {
      return await this.api('sendMessage', body);
    } catch (err) {
      if (html && /parse|entit|tag/i.test(err.message)) {
        delete body.parse_mode;
        body.text = truncate(plain ?? toPlain(text), 4000);
        return this.api('sendMessage', body);
      }
      throw err;
    }
  }

  statusText() {
    const s = this.hub.store.list().filter((t) => !t.hidden && t.kind !== 'chat');
    const q = this.hub.config().queue || {};
    const u = this.hub.usage.get();
    const agents = this.hub.config().agents;
    const lab = (k) => `${agents[k]?.icon || ''} ${esc(agents[k]?.name || k)}`;
    const lines = [`<b>pRAsh Agents</b>`, `Queue: ${q.paused ? '⏸ paused' : '▶ running'} · ${s.filter((t) => t.status === 'running').length} running · ${s.filter((t) => t.status === 'queued').length} queued`];
    if (u.claude?.five_hour) lines.push(`Claude: 5h ${Math.round(u.claude.five_hour.utilization * 100)}% · 7d ${Math.round((u.claude.seven_day?.utilization || 0) * 100)}% used`);
    if (u.agy?.weekly) lines.push(`agy: ${Math.round(u.agy.weekly.remaining * 100)}% weekly left`);
    const needs = s.filter((t) => t.status === 'needs_you' || t.status === 'proposed');
    lines.push('', `🙋 <b>Waiting for you (${needs.length})</b>`);
    for (const t of needs.slice(0, 10)) lines.push(`• ${lab(t.agent)}: ${esc(truncate(t.title, 70))} (${t.status === 'proposed' ? 'proposal' : t.needs || 'input'})`);
    const parked = s.filter((t) => t.status === 'parked').length;
    if (parked) lines.push('', `🅿️ ${parked} follow-up${parked === 1 ? '' : 's'} parked: ${parked === 1 ? 'it starts' : 'they start'} on ${parked === 1 ? 'its' : 'their'} own when the daily limit resets.`);
    return lines.join('\n');
  }

  tasksText() {
    const s = this.hub.store.list().filter((t) => !t.hidden && t.kind !== 'chat' && ['running', 'queued', 'needs_you', 'proposed', 'parked'].includes(t.status));
    const agents = this.hub.config().agents;
    if (!s.length) return 'No active tasks. Send a link or a message to give your agents work.';
    const icon = { running: '⚙️', queued: '⏳', needs_you: '🙋', proposed: '💡', parked: '🅿️' };
    return [`<b>Active tasks (${s.length})</b>`, ...s.slice(0, 20).map((t) => `${icon[t.status]} ${agents[t.agent]?.icon || ''} ${esc(truncate(t.title, 70))}`)].join('\n');
  }
}
