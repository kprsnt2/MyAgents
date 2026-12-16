// Chat rooms: "#team" (you + every agent) and one direct-message room per agent ("dm-<agent>").
// Messages are appended to data/rooms/<room>.jsonl. Edits (e.g. a proposal that got approved) are
// appended as {type:"edit"} records and applied when the file is loaded.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ensureDir, readJson, writeJson, nowIso, truncate } from './lib/util.mjs';

const pad = (n, w = 2) => String(n).padStart(w, '0');

export function newMessageId(d = new Date()) {
  return `m${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}${pad(d.getUTCMilliseconds(), 3)}-${crypto.randomBytes(3).toString('hex')}`;
}

export class Rooms extends EventEmitter {
  constructor(dataDir) {
    super();
    this.setMaxListeners(50);
    this.dir = ensureDir(path.join(dataDir, 'rooms'));
    this.metaFile = path.join(this.dir, 'rooms.json');
    this.meta = readJson(this.metaFile, {}) || {};
    this.cache = new Map();
  }

  saveMeta() {
    writeJson(this.metaFile, this.meta);
  }

  /** Create the room if missing (returns true when created); refresh display fields otherwise. */
  ensure(id, fields = {}) {
    if (!this.has(id)) {
      this.meta[id] = { id, created_at: nowIso(), chat_tasks: {}, seen: {}, ...fields };
      this.saveMeta();
      return true;
    }
    let changed = false;
    for (const [k, v] of Object.entries(fields)) {
      if (this.meta[id][k] !== v) {
        this.meta[id][k] = v;
        changed = true;
      }
    }
    this.meta[id].chat_tasks ||= {};
    this.meta[id].seen ||= {};
    if (changed) this.saveMeta();
    return false;
  }

  // Own keys only: a room id like "__proto__" (it comes from the URL) must not reach Object.prototype.
  has(id) {
    return typeof id === 'string' && Object.hasOwn(this.meta, id);
  }

  room(id) {
    const r = this.has(id) ? this.meta[id] : null;
    if (!r) {
      const err = new Error(`No room "${id}"`);
      err.status = 404;
      throw err;
    }
    return r;
  }

  file(id) {
    return path.join(this.dir, `${String(id).replace(/[^a-z0-9_-]/gi, '_')}.jsonl`);
  }

  load(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const msgs = [];
    const byId = new Map();
    let text = '';
    try {
      text = fs.readFileSync(this.file(id), 'utf8');
    } catch {}
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.type === 'edit') {
        const m = byId.get(rec.id);
        if (m) Object.assign(m, rec.patch);
        continue;
      }
      msgs.push(rec);
      byId.set(rec.id, rec);
    }
    const entry = { msgs, byId };
    this.cache.set(id, entry);
    return entry;
  }

  get(id, msgId) {
    return this.load(id).byId.get(msgId) || null;
  }

  /** Messages oldest → newest. `before` = page backwards from a message id. */
  messages(id, { before = null, limit = 80 } = {}) {
    const { msgs } = this.load(id);
    let end = msgs.length;
    if (before) {
      const i = msgs.findIndex((m) => m.id === before);
      if (i >= 0) end = i;
    }
    return msgs.slice(Math.max(0, end - limit), end);
  }

  /** Messages strictly newer than the ISO timestamp `at`. */
  since(id, at) {
    return this.load(id).msgs.filter((m) => !at || m.at > at);
  }

  post(id, msg) {
    const room = this.room(id);
    const entry = this.load(id);
    const rec = { id: newMessageId(), room: id, at: nowIso(), ...msg };
    for (const [k, v] of Object.entries(rec)) if (v === undefined) delete rec[k];
    fs.appendFileSync(this.file(id), JSON.stringify(rec) + '\n');
    entry.msgs.push(rec);
    entry.byId.set(rec.id, rec);
    room.last = { id: rec.id, at: rec.at, from: rec.from, kind: rec.kind || 'chat', preview: truncate(String(rec.text || '').replace(/\s+/g, ' '), 140) };
    this.saveMeta();
    this.emit('message', rec, { edited: false });
    return rec;
  }

  edit(id, msgId, patch) {
    const entry = this.load(id);
    const m = entry.byId.get(msgId);
    if (!m) return null;
    Object.assign(m, patch);
    fs.appendFileSync(this.file(id), JSON.stringify({ type: 'edit', id: msgId, patch, at: nowIso() }) + '\n');
    this.emit('message', m, { edited: true });
    return m;
  }

  list() {
    return Object.values(this.meta).map((r) => ({ id: r.id, name: r.name, kind: r.kind, agent: r.agent || null, last: r.last || null, created_at: r.created_at }));
  }
}
