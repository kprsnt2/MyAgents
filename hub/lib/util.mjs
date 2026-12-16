// Small shared helpers for the hub (no dependencies).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const HUB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_ROOT = path.resolve(HUB_DIR, '..');

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Write a file via temp file + rename so readers never see half-written content. */
export function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      // Windows: the target may be briefly locked (editor, antivirus). Retry, then fall back.
      if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        try {
          fs.writeFileSync(file, content);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
        return;
      }
      sleepSync(30 * (attempt + 1));
    }
  }
}

export function readText(file, fallback = '') {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch {
    return fallback;
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readText(file, ''));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

export const nowIso = () => new Date().toISOString();

const pad = (n) => String(n).padStart(2, '0');

/** YYYY-MM-DD in local time. */
export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function localTime(d = new Date()) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function newTaskId(d = new Date()) {
  return `t${localDate(d).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
}

export function slugify(text, max = 48) {
  const s = String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/https?:\/\/(www\.)?/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
  return s || 'item';
}

/** Resolve `rel` inside `base`; throws if the result would escape `base`. */
export function safeJoin(base, rel) {
  const baseAbs = path.resolve(base);
  const cleaned = String(rel ?? '').replace(/^[/\\]+/, '');
  const target = path.resolve(baseAbs, cleaned);
  const r = path.relative(baseAbs, target);
  if (r === '') return target;
  if (r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) {
    const err = new Error('Path is outside the allowed folder');
    err.status = 400;
    throw err;
  }
  return target;
}

export const toPosix = (p) => String(p).split(path.sep).join('/');

// Env vars that mark "this process is inside a Claude Code session". Child agents must not inherit
// them, otherwise a hub started from a Claude session would spawn confused nested sessions.
const SESSION_ENV = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_(CHILD_SESSION|ENTRYPOINT|MESSAGING_SOCKET|MESSAGING_TOKEN|SESSION_ATTENDED|SESSION_ID|SSE_PORT))$/;
// The hub's own secrets never reach child processes (agents could read them from their environment).
const HUB_SECRET_ENV = /^(TELEGRAM_BOT_TOKEN|MYAGENTS_ACCESS_KEY)$/i;

export function cleanChildEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!SESSION_ENV.test(k) && !HUB_SECRET_ENV.test(k)) env[k] = v;
  }
  return { ...env, ...extra };
}

export function truncate(s, n) {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, Math.max(0, n - 1)) + '…' : str;
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Deep merge `patch` into `target` (objects only; arrays and scalars are replaced). */
export function deepMerge(target, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (isPlainObject(v) && isPlainObject(target[k])) deepMerge(target[k], v);
    else target[k] = v;
  }
  return target;
}

/** Parse `---` YAML-ish frontmatter (flat `key: value` pairs only). */
export function parseFrontmatter(text) {
  const m = String(text || '').match(/^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, body: text || '' };
  const data = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) data[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  }
  return { data, body: text.slice(m[0].length) };
}
