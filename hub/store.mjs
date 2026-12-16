// Task persistence: one JSON file per task in data/tasks/, plus an activity log per run
// (data/tasks/<id>/run-<n>.jsonl). Everything is kept in memory and written through on change.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { ensureDir, readJson, writeJson, nowIso, newTaskId, truncate } from './lib/util.mjs';

// "idle" is used only by chat tasks (one long-lived session per agent and room) between turns.
// "parked": an agent's follow-up beyond its daily limit; it starts by itself when the limit resets.
export const STATUSES = ['proposed', 'parked', 'queued', 'running', 'needs_you', 'done', 'failed', 'cancelled', 'dismissed', 'interrupted', 'idle'];

export class Store extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dir = ensureDir(path.join(dataDir, 'tasks'));
    this.tasks = new Map();
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      const t = readJson(path.join(this.dir, f), null);
      if (t && t.id) this.tasks.set(t.id, t);
    }
  }

  list() {
    return [...this.tasks.values()].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  }

  get(id) {
    return this.tasks.get(id) || null;
  }

  require(id) {
    const t = this.get(id);
    if (!t) {
      const err = new Error(`No task ${id}`);
      err.status = 404;
      throw err;
    }
    return t;
  }

  save(task) {
    task.updated_at = nowIso();
    this.tasks.set(task.id, task);
    writeJson(path.join(this.dir, `${task.id}.json`), task);
    this.emit('task', task);
    return task;
  }

  create(fields) {
    const now = nowIso();
    let id = newTaskId();
    while (this.tasks.has(id)) id = newTaskId();
    const task = {
      id,
      kind: fields.kind || 'work',
      hidden: !!fields.hidden,
      room: fields.room || null,
      room_msg: fields.room_msg || null,
      context: fields.context || '',
      proposed_by: fields.proposed_by || null,
      auto_approved: !!fields.auto_approved,
      cap_reached: !!fields.cap_reached,
      title: fields.title || 'Untitled task',
      agent: fields.agent,
      mode: fields.mode,
      input: fields.input || '',
      runner: fields.runner || null,
      model: fields.model || null,
      status: fields.status || 'queued',
      needs: null,
      source: fields.source || 'ui',
      parent: fields.parent || null,
      schedule_id: fields.schedule_id || null,
      priority: fields.priority || 0,
      attachments: fields.attachments || [],
      session_id: null,
      session_runner: null,
      messages: fields.input ? [{ role: 'user', text: fields.input, at: now }] : [],
      runs: [],
      files: [],
      cost_usd: 0,
      hold_reason: null,
      archived: false,
      created_at: now,
      queued_at: now,
      updated_at: now,
    };
    if (fields.why) task.why = fields.why;
    for (const k of ['auto_approved_at', 'parked_at', 'not_before', 'for_user']) if (fields[k]) task[k] = fields[k];
    return this.save(task);
  }

  update(id, patch) {
    const t = this.require(id);
    if (typeof patch === 'function') patch(t);
    else Object.assign(t, patch);
    return this.save(t);
  }

  addMessage(id, role, text, extra = {}) {
    return this.update(id, (t) => {
      t.messages.push({ role, text, at: nowIso(), ...extra });
    });
  }

  remove(id) {
    this.require(id);
    this.tasks.delete(id);
    fs.rmSync(path.join(this.dir, `${id}.json`), { force: true });
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
    this.emit('removed', id);
  }

  activityFile(id, run) {
    return path.join(this.dir, id, `run-${run}.jsonl`);
  }

  appendActivity(id, run, event) {
    const file = this.activityFile(id, run);
    ensureDir(path.dirname(file));
    const rec = { at: nowIso(), ...event };
    fs.appendFileSync(file, JSON.stringify(rec) + '\n');
    this.emit('activity', { id, run, event: rec });
    return rec;
  }

  readActivity(id, run, limit = 400) {
    try {
      const lines = fs.readFileSync(this.activityFile(id, run), 'utf8').split('\n').filter(Boolean);
      return lines.slice(-limit).map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { kind: 'info', text: l };
        }
      });
    } catch {
      return [];
    }
  }

  /** Light-weight view for lists. */
  summary(t) {
    const last = [...t.messages].reverse().find((m) => m.role === 'agent') || t.messages[t.messages.length - 1];
    return {
      id: t.id,
      kind: t.kind || 'work',
      hidden: !!t.hidden,
      room: t.room || null,
      title: t.title,
      agent: t.agent,
      mode: t.mode,
      status: t.status,
      needs: t.needs,
      runner: t.runner,
      source: t.source,
      parent: t.parent,
      archived: t.archived,
      cost_usd: t.cost_usd,
      runs: t.runs.length,
      files: t.files.length,
      hold_reason: t.hold_reason,
      preview: last ? truncate(last.text.replace(/\s+/g, ' '), 220) : '',
      created_at: t.created_at,
      updated_at: t.updated_at,
      why: t.why || null,
      proposed_by: t.proposed_by || null,
      not_before: t.not_before || null,
      auto_continues: t.auto_continues || 0,
    };
  }
}
