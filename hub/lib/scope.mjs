// Bug bounty scope logic shared by the bounty guard hook and the bounty agent's tools.
// Scope comes from agents/bounty/programs/<slug>/scope.json (written by the agent from the official
// policy). Approvals for active testing live in data/approvals/bounty/<slug>.json and can only be
// set by the user from the hub UI; the agent cannot write there.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { readJson, writeJson, ensureDir } from './util.mjs';

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function hostOf(urlOrHost) {
  let s = String(urlOrHost || '').trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s.replace(/^\/+/, '');
  try {
    const h = new URL(s).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return h || null;
  } catch {
    return null;
  }
}

export function isLocalHost(host) {
  const h = String(host || '').toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || /^127\./.test(h) || h === 'host.docker.internal';
}

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, o) => (acc << 8) + (Number(o) & 255), 0) >>> 0;
}

function cidrContains(cidr, ip) {
  const [base, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  if (!net.isIPv4(base) || !net.isIPv4(ip) || !(bits >= 0 && bits <= 32)) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(base) & mask) === (ipv4ToInt(ip) & mask);
}

/** Accepts "target" strings or { type, target } objects and returns a normalized entry. */
export function normalizeEntry(entry) {
  const e = typeof entry === 'string' ? { target: entry } : { ...(entry || {}) };
  const t = String(e.target || e.asset || e.identifier || '').trim();
  let type = String(e.type || '').toLowerCase();
  if (!type) {
    if (t.startsWith('*.')) type = 'wildcard';
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) type = 'url';
    else if (/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(t)) type = 'cidr';
    else if (net.isIP(t)) type = 'ip';
    else type = 'domain';
  }
  return { ...e, type, target: t };
}

/**
 * Does `entry` cover the given url/host?
 * `conservative` (used for out-of-scope lists) makes wildcards also cover the apex domain.
 */
export function entryMatches(entry, urlOrHost, { conservative = false } = {}) {
  const e = normalizeEntry(entry);
  const host = hostOf(urlOrHost);
  if (!host || !e.target) return false;
  const target = e.target.toLowerCase();
  switch (e.type) {
    case 'wildcard': {
      const base = target.replace(/^\*\./, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (host.endsWith('.' + base)) return true;
      return host === base && (conservative || e.include_apex === true);
    }
    case 'domain':
    case 'host':
    case 'subdomain':
    case 'api':
    case 'web': {
      const t = hostOf(target);
      return !!t && host === t;
    }
    case 'url':
    case 'repo':
    case 'source_code': {
      const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(String(urlOrHost)) ? String(urlOrHost) : null;
      if (!full) return conservative && hostOf(target) === host;
      try {
        const u = new URL(full);
        const t = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : 'https://' + target);
        if (u.hostname.toLowerCase() !== t.hostname.toLowerCase()) return false;
        const tp = t.pathname.replace(/\/+$/, '').toLowerCase();
        const up = u.pathname.toLowerCase();
        return tp === '' || up === tp || up.startsWith(tp + '/') || up.startsWith(tp.replace(/\.git$/, '') + '/') || up.replace(/\.git$/, '') === tp.replace(/\.git$/, '');
      } catch {
        return false;
      }
    }
    case 'ip':
      return host === target;
    case 'cidr':
      return net.isIPv4(host) && cidrContains(target, host);
    default:
      return false; // mobile apps, hardware, "other": never match network targets
  }
}

export function loadPrograms(programsDir) {
  const programs = [];
  let names = [];
  try {
    names = fs.readdirSync(programsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return programs;
  }
  for (const slug of names) {
    const file = path.join(programsDir, slug, 'scope.json');
    if (!fs.existsSync(file)) continue;
    const data = readJson(file, null);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      programs.push({ slug, file, data: null, error: 'scope.json is not valid JSON' });
      continue;
    }
    // A malformed file must never throw: the guard hook would crash, and a crashed hook does not block anything.
    const notLists = ['in_scope', 'out_of_scope'].filter((k) => data[k] != null && !Array.isArray(data[k]));
    if (notLists.length) {
      programs.push({ slug, file, data: null, error: `${notLists.join(' and ')} must be a list` });
      continue;
    }
    try {
      programs.push({
        slug,
        file,
        data,
        inScope: (data.in_scope || []).map(normalizeEntry),
        outOfScope: (data.out_of_scope || []).map(normalizeEntry),
      });
    } catch (err) {
      programs.push({ slug, file, data: null, error: `scope.json could not be read: ${err.message}` });
    }
  }
  return programs;
}

/**
 * Classify a URL or host against all programs.
 * Out-of-scope anywhere wins over in-scope (conservative).
 * @returns {{verdict: 'in'|'out'|'unknown', program?: string, entry?: object}}
 */
export function classify(urlOrHost, programs) {
  for (const p of programs) {
    if (!p.data) continue;
    const hit = p.outOfScope.find((e) => entryMatches(e, urlOrHost, { conservative: true }));
    if (hit) return { verdict: 'out', program: p.slug, entry: hit };
  }
  for (const p of programs) {
    if (!p.data) continue;
    const hit = p.inScope.find((e) => entryMatches(e, urlOrHost));
    if (hit) return { verdict: 'in', program: p.slug, entry: hit };
  }
  return { verdict: 'unknown' };
}

export function approvalFile(approvalsDir, slug) {
  return path.join(approvalsDir, `${String(slug).replace(/[^a-z0-9._-]/gi, '_')}.json`);
}

/** Active testing is approved for at most this many days at a time. */
export const MAX_APPROVAL_DAYS = 7;

/** The parts of a program's scope that decide where requests may go (kept with an approval). */
export function scopeSnapshot(program) {
  const pick = (list) => (list || []).map((e) => ({ type: e.type, target: e.target, ...(e.include_apex === true ? { include_apex: true } : {}) }));
  return { in_scope: pick(program?.inScope), out_of_scope: pick(program?.outOfScope) };
}

/**
 * Returns the approval record if active testing is approved and not expired, else null.
 * A record without a valid expiry or without the scope snapshot taken at approval time does not count.
 */
export function activeApproval(approvalsDir, slug, now = Date.now()) {
  const a = readJson(approvalFile(approvalsDir, slug), null);
  if (!a || a.active_testing !== true) return null;
  const expires = Date.parse(a.expires_at);
  if (!Number.isFinite(expires) || expires < now) return null;
  if (!Array.isArray(a.scope?.in_scope)) return null; // approved before scope snapshots existed: approve again
  return a;
}

/**
 * Was `urlOrHost` in scope, and not excluded, in the scope.json the user approved? The agent writes scope.json
 * itself, so after an approval it may narrow its scope but never widen it.
 */
export function approvalCovers(approval, urlOrHost) {
  const snap = approval?.scope;
  if (!snap || !Array.isArray(snap.in_scope)) return false;
  if ((snap.out_of_scope || []).some((e) => entryMatches(e, urlOrHost, { conservative: true }))) return false;
  return snap.in_scope.some((e) => entryMatches(e, urlOrHost));
}

/** `program` (from loadPrograms) is required to approve: its current scope is stored with the approval. */
export function setApproval(approvalsDir, slug, { active_testing, allow_state_changing = false, days = MAX_APPROVAL_DAYS, note = '', program = null }) {
  const on = !!active_testing;
  if (on && !Array.isArray(program?.inScope)) {
    throw Object.assign(new Error(`Program "${slug}" has no readable scope.json, so there is nothing to approve.`), { status: 400 });
  }
  ensureDir(approvalsDir);
  const now = new Date();
  const d = Math.min(MAX_APPROVAL_DAYS, Math.max(1, Math.round(Number(days)) || MAX_APPROVAL_DAYS));
  const record = {
    program: slug,
    active_testing: on,
    allow_state_changing: on && !!allow_state_changing,
    approved_at: now.toISOString(),
    expires_at: on ? new Date(now.getTime() + d * 86400000).toISOString() : null,
    note,
    ...(on ? { scope: scopeSnapshot(program) } : {}),
  };
  writeJson(approvalFile(approvalsDir, slug), record);
  return record;
}

/**
 * Sliding one-minute rate limiter persisted in a small JSON file.
 * Returns { ok, count } and records the hit when ok.
 */
export function rateLimitHit(stateFile, key, maxPerMinute, now = Date.now()) {
  const state = readJson(stateFile, {}) || {};
  const recent = (state[key] || []).filter((t) => now - t < 60000);
  if (recent.length >= maxPerMinute) return { ok: false, count: recent.length };
  recent.push(now);
  state[key] = recent;
  for (const k of Object.keys(state)) {
    if (!state[k].some((t) => now - t < 60000)) delete state[k];
  }
  state[key] = recent;
  writeJson(stateFile, state);
  return { ok: true, count: recent.length };
}

export function programRules(programs, slug) {
  return programs.find((p) => p.slug === slug)?.data?.rules || {};
}
