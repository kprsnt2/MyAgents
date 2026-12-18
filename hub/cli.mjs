#!/usr/bin/env node
// Command-line client for a running hub.
//   node hub/cli.mjs say "<message>" [--room team|dm-chief|...]   talk in the team chat (@mention agents)
//   node hub/cli.mjs room [team] [--limit 20]                      read the latest chat messages
//   node hub/cli.mjs add "<link or text>" [--agent chief|scout|maker|buzz] [--mode m] [--runner groq|gemini|claude|agy|opencode|codex|gemini-cli|copilot|aider] [--model m] [--file path]...
//   node hub/cli.mjs list [--status needs_you] [--agent chief] [--limit 20]
//   node hub/cli.mjs show <taskId>
//   node hub/cli.mjs reply <taskId> "<message>"
//   node hub/cli.mjs approve|dismiss|cancel|retry|done <taskId>   (approve also starts a parked task now)
//   node hub/cli.mjs status
//   node hub/cli.mjs retire <agent>                                remove an agent that Chief hired
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_ROOT, readJson, readText } from './lib/util.mjs';

const root = process.env.MYAGENTS_ROOT || process.env.PRASH_ROOT || DEFAULT_ROOT;
const cfg = readJson(path.join(root, 'config.json'), {});
const base = `http://127.0.0.1:${process.env.MYAGENTS_PORT || process.env.PRASH_PORT || cfg.hub?.port || 8790}`;
const token = readText(path.join(root, 'data', 'hub-token.txt')).trim();

function parse(argv) {
  const pos = [];
  const opts = { file: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      if (k === 'file') opts.file.push(v);
      else opts[k] = v;
    } else pos.push(a);
  }
  return { pos, opts };
}

async function call(method, p, body) {
  let res;
  try {
    res = await fetch(base + p, {
      method,
      headers: { 'content-type': 'application/json', 'x-hub-token': token },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    console.error(`Hub is not reachable at ${base}. Start it with start-hub.cmd (or: node hub/server.mjs).`);
    process.exit(2);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`Error ${res.status}: ${data.error || res.statusText}`);
    process.exit(1);
  }
  return data;
}

const STATUS_ICON = { proposed: '💡', parked: '🅿️', queued: '⏳', running: '⚙️', needs_you: '🙋', done: '✅', failed: '❌', cancelled: '⛔', dismissed: '🗑', interrupted: '⏸' };

function line(t) {
  return `${STATUS_ICON[t.status] || '•'} ${t.id}  [${t.agent}/${t.mode}]  ${t.status}${t.needs ? `(${t.needs})` : ''}  ${t.title}`;
}

const { pos, opts } = parse(process.argv.slice(2));
const cmd = pos.shift();

if (!token && cmd && cmd !== 'help') {
  console.error('No hub token found (data/hub-token.txt). Start the hub once first.');
  process.exit(2);
}

function readAttachments(files) {
  return files.map((f) => {
    if (!fs.existsSync(f)) {
      console.error(`File not found: ${f}`);
      process.exit(1);
    }
    return { name: path.basename(f), data: fs.readFileSync(f).toString('base64') };
  });
}

function requireArg(val, usage) {
  if (!val) {
    console.error(`Missing argument. Usage: ${usage}`);
    process.exit(1);
  }
  return val;
}

switch (cmd) {
  case 'say': {
    const room = opts.room || 'team';
    const attachments = readAttachments(opts.file);
    const m = await call('POST', `/api/rooms/${encodeURIComponent(room)}/messages`, { text: pos.join(' '), attachments, via: 'cli' });
    const handled = (m.handled || []).map((h) => (h.kind === 'work' ? `${h.agent} started task ${h.task}` : `${h.agent} will reply`));
    console.log(`Sent to #${room}.${handled.length ? ' ' + handled.join('; ') + '.' : ''}\nRead replies: node hub/cli.mjs room ${room}`);
    break;
  }
  case 'room': {
    const room = pos[0] || opts.room || 'team';
    const list = await call('GET', `/api/rooms/${encodeURIComponent(room)}/messages?limit=${Number(opts.limit) || 20}`);
    for (const m of list) {
      const time = new Date(m.at).toTimeString().slice(0, 5);
      const who = m.from === 'user' ? 'You' : m.from;
      console.log(`[${time}] ${who}${m.kind && m.kind !== 'chat' ? ` (${m.kind})` : ''}: ${String(m.text || '').replace(/\n+/g, '\n    ')}`);
    }
    if (!list.length) console.log('(no messages)');
    break;
  }
  case 'add': {
    const text = pos.join(' ');
    const attachments = readAttachments(opts.file);
    const t = await call('POST', '/api/tasks', { text, agent: opts.agent, mode: opts.mode, runner: opts.runner, model: opts.model, attachments, source: 'cli' });
    console.log(`Queued ${line(t)}\nOpen: ${base}/#task/${t.id}`);
    break;
  }
  case 'list': {
    const s = await call('GET', '/api/state');
    let tasks = s.tasks.filter((t) => !t.archived);
    if (opts.status) tasks = tasks.filter((t) => t.status === opts.status);
    if (opts.agent) tasks = tasks.filter((t) => t.agent === opts.agent);
    for (const t of tasks.slice(0, Number(opts.limit) || 25)) console.log(line(t));
    if (!tasks.length) console.log('(no tasks)');
    break;
  }
  case 'show': {
    const id = requireArg(pos[0], 'node hub/cli.mjs show <taskId>');
    const { task } = await call('GET', `/api/tasks/${encodeURIComponent(id)}`);
    console.log(line(task));
    for (const m of task.messages) console.log(`\n--- ${m.role} · ${m.at}\n${m.text}`);
    if (task.files.length) console.log(`\nFiles: ${task.files.join(', ')}`);
    break;
  }
  case 'reply': {
    const id = requireArg(pos[0], 'node hub/cli.mjs reply <taskId> "<message>"');
    const t = await call('POST', `/api/tasks/${encodeURIComponent(id)}/reply`, { text: pos.slice(1).join(' ') });
    console.log(`Queued follow-up: ${line(t)}`);
    break;
  }
  case 'approve':
  case 'dismiss':
  case 'cancel':
  case 'retry':
  case 'done': {
    const id = requireArg(pos[0], `node hub/cli.mjs ${cmd} <taskId>`);
    const t = await call('POST', `/api/tasks/${encodeURIComponent(id)}/action`, { action: cmd, text: pos.slice(1).join(' ') });
    console.log(line(t));
    break;
  }
  case 'retire': {
    const agent = requireArg(pos[0], 'node hub/cli.mjs retire <agent>');
    await call('POST', `/api/agents/${encodeURIComponent(agent)}/retire`);
    console.log(`@${agent} left the team (its folder is in agents/_retired/).`);
    break;
  }
  case 'status': {
    const s = await call('GET', '/api/state');
    const c = s.usage.claude;
    const a = s.usage.agy;
    console.log(`Queue: ${s.queue.paused ? 'PAUSED' : 'running'} · running now: ${s.queue.running.length}`);
    if (c) console.log(`Claude: 5h ${Math.round((c.five_hour?.utilization || 0) * 100)}% · 7d ${Math.round((c.seven_day?.utilization || 0) * 100)}% (as of ${c.updated_at})`);
    if (a) console.log(`agy: weekly ${Math.round((a.weekly?.remaining ?? 0) * 100)}% left · 5h ${Math.round((a.five_hour?.remaining ?? 0) * 100)}% left`);
    const counts = {};
    for (const t of s.tasks) counts[t.status] = (counts[t.status] || 0) + 1;
    console.log('Tasks:', Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none');
    const q = s.queue;
    console.log(
      `Autonomy: follow-ups ${q.auto_approve_proposals ? `start on their own (≤ ${q.auto_approve_daily_cap ?? 20}/agent/day, then parked until the reset)` : 'wait for approval'} · ` +
        `≤ ${q.max_asks_per_task} questions per task · ${q.auto_continue ? `continue after limits (≤ ${q.max_auto_continues}× per task)` : 'no auto-continue'} · ` +
        `self-evolution ${s.evolve?.auto ? `automatic (after ${s.evolve.after_tasks} tasks or weekly)` : 'manual'}`,
    );
    break;
  }
  default:
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 12).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
}
