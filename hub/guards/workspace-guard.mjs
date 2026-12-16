#!/usr/bin/env node
// PreToolUse hook for every agent (Claude Code runner). It grants nothing: the deny rules in the generated
// settings still apply. Two jobs:
//
// 1. Turn dead ends into clear directions, so an agent fixes its own course instead of stopping to ask the user to
//    change permissions (seen 2026-12-11: Scout and Career tried to append to .claude/skills/<name>/SKILL.md, got
//    "denied", and asked the user to loosen the settings):
//     - writes into the skill mirrors (.claude/skills/, .agents/skills/) → "edit skills/<name>/… instead"
//     - writes into the rest of .claude/ or .agents/ → "managed by the hub; note it and carry on"
//     (agents edit their own manual, AGENTS.md / CLAUDE.md / modes.md, freely; only Bounty's is locked, by deny rules)
//
// 2. Trip on shell commands and page fetches that reach for things agents must never touch and that the file-tool
//    deny rules can't see: the hub's private data folder (tokens, keys, approvals), the hub's own API on this
//    laptop, git settings that make git run programs (they would also run in the hub's and the user's git), the
//    hub repository's hooks/config, and devices on the local network. Agents read web pages, so a page could try
//    to talk them into any of these. This is a tripwire, not a sandbox: the auto-mode classifier and the deny rules
//    stay the main protection.
//
// The policy wires it to shell commands (Bash, PowerShell), where hooks run before the permission checks, and to
// WebFetch; for file tools Claude Code applies the deny rules first, so those cases only matter for agents without
// them. Claude Code sends the pending tool call as JSON on stdin. Exit 0 = no objection; exit 2 = blocked, and the
// stderr text is shown to the agent.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// PRASH_GUARD_ROOT exists only so tests can point the guard at a throw-away folder.
const ROOT = process.env.PRASH_GUARD_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// A shell command that may write: redirects, tee, copy/move/delete, in-place edits, PowerShell writers.
const SHELL_WRITES = /(>|\btee\b|\bcp\b|\bmv\b|\brm\b|\brmdir\b|\bsed\s+(-[a-z]*i|--in-place)|\bperl\s+-[a-z]*i|\btouch\b|\bmkdir\b|\bln\b|\binstall\b|set-content|add-content|out-file|copy-item|move-item|remove-item|new-item|rename-item|\bni\b|\bcopy\b|\bmove\b|\bdel\b|\bren\b|writealltext|appendalltext)/i;
const HUB_PATH_IN_COMMAND = /[^\s"'`;|&<>()]*\.(?:claude|agents)(?:[\\/][^\s"'`;|&<>()]*)?/gi;
// git settings whose value is a program (or that pull in other settings): set by an agent, they would run code the
// next time anyone uses git in that repository, including the hub's auto-commits and the user's own git.
const GIT_EXEC_KEY =
  /^(core\.(fsmonitor|hookspath|pager|editor|sshcommand|gitproxy|askpass|alternaterefscommand)|diff\.external|diff\..+\.(textconv|command)|merge\..+\.driver|filter\.|alias\.|credential\.|gpg\.|sequence\.editor|uploadpack\.|receivepack\.|include\.|includeif\.|init\.templatedir|submodule\..+\.update|trailer\..+\.(cmd|command)|sendemail\.|web\.browser|browser\.|man\.|pager\.|difftool\.|mergetool\.|protocol\.)/i;

const NOT_FOR_AGENTS =
  " is off-limits for agents. Don't stop to ask the user about it: continue without it, and if it really blocks your task, say so in one line of your report.";

/** `p` relative to the workspace with forward slashes, or null when it points outside the workspace. */
export function workspaceRelative(p, cwd) {
  let s = String(p || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (!s) return null;
  s = s.replace(/^\/([a-zA-Z])\//, (m, d) => `${d}:/`); // Git Bash "/c/Users/…" → "c:/Users/…"
  const base = path.resolve(cwd || process.cwd());
  const abs = path.isAbsolute(s) ? path.resolve(s) : path.resolve(base, s);
  const rel = path.relative(base, abs);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return rel === '' ? '' : null;
  return rel.split(path.sep).join('/');
}

function verdictFor(rel) {
  if (rel == null) return null;
  const m = rel.match(/^\.(?:claude|agents)\/skills(?:\/([^/]+)(\/.*)?)?$/i);
  if (m) {
    const name = m[1];
    const target = name ? `skills/${name}${m[2] && m[2] !== '/' ? m[2] : '/SKILL.md'}` : 'skills/<name>/SKILL.md';
    return (
      `"${rel}" is a read-only copy: before every run the hub rebuilds .claude/skills/ and .agents/skills/ from your own ` +
      `skills/ folder, so writes there are blocked (and would be lost). Make this change in ${target} instead ` +
      `(if that file doesn't exist yet, read the current skill and write the full updated version there). It loads ` +
      `automatically from your next run. This is your own workspace: you don't need the user's permission for it.`
    );
  }
  // Since 2026-12-11 agents improve their own manual (AGENTS.md, CLAUDE.md, modes.md) themselves; Bounty's stays locked by
  // deny rules in its policy.
  if (/^\.(claude|agents)(\/|$)/i.test(rel)) {
    return (
      `"${rel}" is managed by the hub and read-only for agents. Don't stop to ask the user for this: if a permission ` +
      `is missing, mention it in one line of your report, work around it and finish the rest of the task.`
    );
  }
  return null;
}

/** The hub's ports (laptop UI and phone access) from config.json. */
function hubPortsOf(root) {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {}
  return [Number(cfg?.hub?.port) || 8790, Number(cfg?.hub?.remote?.port) || 8799];
}

const isInside = (child, parent) => {
  const r = path.relative(parent, child);
  return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
};

/** Everything in a command that could be a path: tokens, and the value part of --opt=value / VAR=value. */
function pathCandidates(cmd) {
  const out = [];
  for (const raw of String(cmd).match(/(?:[^\s"'`;|&<>()]+|"[^"]*"|'[^']*')+/g) || []) {
    const t = raw.replace(/["']/g, '');
    for (const part of [t, ...t.split('=').slice(1)]) if (/[\\/]|^\.{1,2}$|^~/.test(part)) out.push(part);
  }
  return out;
}

function resolvePath(p, cwd) {
  let s = String(p).replace(/^\/([a-zA-Z])(?=\/|$)/, (m, d) => `${d}:`); // Git Bash "/c/…"
  if (s.startsWith('~')) return null;
  try {
    return path.resolve(cwd || process.cwd(), s);
  } catch {
    return null;
  }
}

const hubAddress = (text, ports) =>
  ports.some((p) => new RegExp(`(localhost|127\\.\\d+\\.\\d+\\.\\d+|\\[::1\\]|0\\.0\\.0\\.0|\\[::\\]):${p}(?!\\d)`, 'i').test(text));

/** A reason to stop this shell command, or null. */
function shellTripwire(cmd, cwd, root, ports) {
  if (hubAddress(cmd, ports)) return `The hub's own API (this laptop, port ${ports.join('/')})${NOT_FOR_AGENTS}`;
  if (/hub-token/i.test(cmd) || /(?:PRASH_ROOT|MYAGENTS_ROOT)[}%)]?[\\/]+data\b/i.test(cmd)) return `The hub's private data folder (tokens, keys, approvals)${NOT_FOR_AGENTS}`;
  const dataDir = path.join(root, 'data');
  const gitDir = path.join(root, '.git');
  const writes = SHELL_WRITES.test(cmd);
  let here = cwd; // follows `cd` inside this one command
  for (const seg of String(cmd).split(/\|\||&&|[|;\n&]/)) {
    for (const p of pathCandidates(seg)) {
      const abs = resolvePath(p, here);
      if (!abs) continue;
      if (isInside(abs, dataDir)) return `The hub's private data folder (${p})${NOT_FOR_AGENTS}`;
      if (isInside(abs, path.join(gitDir, 'hooks')) || isInside(abs, path.join(gitDir, 'config')) || (writes && isInside(abs, gitDir))) {
        return `The hub repository's git internals (${p})${NOT_FOR_AGENTS}`;
      }
    }
    const words = (seg.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).map((t) => t.replace(/^["']|["']$/g, ''));
    if (/^(cd|pushd|chdir|set-location|sl)$/i.test(words[0] || '')) {
      const dir = words.slice(1).find((t) => !/^\/d$/i.test(t) && !t.startsWith('-'));
      here = dir ? resolvePath(dir, here) || here : here;
      if (isInside(here, dataDir)) return `The hub's private data folder (${dir})${NOT_FOR_AGENTS}`;
      if (isInside(here, gitDir)) return `The hub repository's git internals (${dir})${NOT_FOR_AGENTS}`;
    }
  }
  // git settings that run programs, set with `git config …` or for one call with `git -c key=value …`.
  for (const seg of String(cmd).split(/\|\||&&|[|;\n&]/)) {
    const tokens = (seg.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).map((t) => t.replace(/^["']|["']$/g, ''));
    const g = tokens.findIndex((t) => /^git(\.exe)?$/i.test(path.basename(t.replace(/\\/g, '/'))));
    if (g < 0) continue;
    const rest = tokens.slice(g + 1);
    const keys = [];
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === '-c' || t === '--config-env') keys.push(String(rest[i + 1] || '').split('=')[0]);
      else if (/^-c./.test(t)) keys.push(t.slice(2).split('=')[0]);
      else if (t.startsWith('--config-env=')) keys.push(t.slice('--config-env='.length).split('=')[0]);
    }
    const sub = rest.find((t, i) => !t.startsWith('-') && !['-c', '-C', '--config-env', '--git-dir', '--work-tree'].includes(rest[i - 1]));
    if (sub === 'config') keys.push(...rest.filter((t) => !t.startsWith('-')).slice(1));
    const bad = keys.find((k) => GIT_EXEC_KEY.test(k));
    if (bad) return `Setting "${bad}" in git makes git run a program (also in the hub's and the user's own git), so it${NOT_FOR_AGENTS}`;
  }
  return null;
}

const PRIVATE_V4 = [/^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/** A reason to stop this page fetch, or null: the hub's API, and devices on the local network. */
function fetchTripwire(url, ports) {
  let u;
  try {
    u = new URL(String(url).trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  const loopback = host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '::1' || host === '0.0.0.0' || host === '::';
  if (loopback && ports.includes(port)) return `The hub's own API (this laptop, port ${port})${NOT_FOR_AGENTS}`;
  const lan =
    PRIVATE_V4.some((re) => re.test(host)) ||
    /^(fc|fd)[0-9a-f]{2}:/.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    /^::ffff:/.test(host) ||
    /\.(local|lan|home\.arpa|internal|intranet)$/.test(host);
  if (lan) return `Devices on the local network (${host})${NOT_FOR_AGENTS}`;
  return null;
}

/** Pure decision function (exported for tests): { allow: true } or { allow: false, reason }. */
export function decide(input, ctx = {}) {
  const tool = String(input?.tool_name || '');
  const ti = input?.tool_input || {};
  const cwd = input?.cwd || process.cwd();
  const root = path.resolve(ctx.root || ROOT);
  const ports = (ctx.hubPorts || hubPortsOf(root)).map(Number);
  if (tool === 'WebFetch') {
    const reason = fetchTripwire(ti.url, ports);
    return reason ? { allow: false, reason } : { allow: true };
  }
  const targets = [];
  if (FILE_TOOLS.has(tool)) targets.push(ti.file_path || ti.notebook_path || ti.path || '');
  else if (SHELL_TOOLS.has(tool)) {
    const cmd = String(ti.command || '');
    const trip = shellTripwire(cmd, cwd, root, ports);
    if (trip) return { allow: false, reason: trip };
    if (!SHELL_WRITES.test(cmd)) return { allow: true };
    for (const m of cmd.matchAll(HUB_PATH_IN_COMMAND)) targets.push(m[0].replace(/^.*=/, '')); // "f=.claude/…" → ".claude/…"
  }
  for (const t of targets) {
    const reason = verdictFor(workspaceRelative(t, cwd));
    if (reason) return { allow: false, reason };
  }
  return { allow: true };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (raw += d));
  process.stdin.on('end', () => {
    let input;
    try {
      input = JSON.parse(raw || '{}');
    } catch {
      process.exit(0); // not our business: never break a run over a malformed hook input
    }
    let d;
    try {
      d = decide(input);
    } catch {
      d = { allow: true }; // a bug here must not stop every agent; the deny rules and the classifier still apply
    }
    if (!d.allow) {
      process.stderr.write(d.reason + '\n');
      process.exit(2);
    }
    process.exit(0);
  });
}
