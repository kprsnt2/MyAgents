// Skills = the agents' long-term, self-written know-how.
// Canonical copies live in <agent>/skills/<name>/SKILL.md (plus shared/skills/ for all agents).
// Before a run they are mirrored to .claude/skills (Claude Code) and .agents/skills (agy) so both CLIs
// auto-discover them; after a run, skills an agent created or edited inside a mirror are copied back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, readText, parseFrontmatter, safeJoin, toPosix } from './lib/util.mjs';

export const MIRRORS = [path.join('.claude', 'skills'), path.join('.agents', 'skills')];

// Every mirrored SKILL.md says where its editable original is. Claude Code reports a skill's folder as
// .claude/skills/<name>, so without this note agents edit the copy, get a bare "denied" (the policy protects
// .claude/), and stop to ask the user for permission (seen 2026-12-11).
const NOTE_RE = /^> \*\*Read-only copy\*\* \(made by the hub[^\n]*\n\n?/m;
const copyNote = (name, shared) =>
  shared
    ? `> **Read-only copy** (made by the hub before each run) of the shared skill \`shared/skills/${name}\`. To adapt it for yourself, write your own version to \`skills/${name}/SKILL.md\` (yours wins). Never edit this copy.\n\n`
    : `> **Read-only copy** (made by the hub before each run). Edit the original instead: \`skills/${name}/SKILL.md\` in your workspace. It loads automatically next run; no permission needed.\n\n`;

// Never write through a link: a SKILL.md that is a symlink could point at any file on the laptop.
const isLink = (file) => {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

function addNote(file, name, shared) {
  if (isLink(file)) return;
  try {
    const text = fs.readFileSync(file, 'utf8').replace(NOTE_RE, '');
    const fm = text.match(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n/);
    const at = fm ? fm[0].length : 0;
    fs.writeFileSync(file, `${text.slice(0, at)}${copyNote(name, shared)}${text.slice(at)}`);
  } catch {}
}

function stripNote(file) {
  if (isLink(file)) return;
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (NOTE_RE.test(text)) fs.writeFileSync(file, text.replace(NOTE_RE, ''));
  } catch {}
}

const hashFile = (f) => {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
  } catch {
    return null;
  }
};

function skillDirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'SKILL.md')))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * Mirror shared + agent skills into the CLI discovery folders (agent skills override shared ones).
 * Returns what each mirror holds now ({ [mirror]: { [skill]: hash } }): pass it to syncSkillsOut after the run.
 */
export function syncSkillsIn(agentDir, sharedSkillsDir) {
  const canonical = path.join(agentDir, 'skills');
  ensureDir(canonical);
  const state = {};
  for (const rel of MIRRORS) {
    const mirror = path.join(agentDir, rel);
    fs.rmSync(mirror, { recursive: true, force: true });
    ensureDir(mirror);
    const own = new Set(skillDirs(canonical));
    if (sharedSkillsDir) {
      for (const name of skillDirs(sharedSkillsDir)) fs.cpSync(path.join(sharedSkillsDir, name), path.join(mirror, name), { recursive: true });
    }
    for (const name of own) fs.cpSync(path.join(canonical, name), path.join(mirror, name), { recursive: true, force: true });
    for (const name of skillDirs(mirror)) addNote(path.join(mirror, name, 'SKILL.md'), name, !own.has(name));
    state[rel] = Object.fromEntries(skillDirs(mirror).map((name) => [name, hashFile(path.join(mirror, name, 'SKILL.md'))]));
  }
  return state;
}

/**
 * Copy skills that were created or changed inside a mirror during the run back to <agent>/skills. Returns names.
 * `mirrored` (from syncSkillsIn) is what the mirrors held when the run started. Comparing with that, rather than
 * with today's shared/agent copy, matters: a shared skill updated while the run was going (2026-12-11:
 * shared/skills/skill-craft) must not be mistaken for an agent edit and frozen as a stale agent override.
 */
export function syncSkillsOut(agentDir, sharedSkillsDir, mirrored = null) {
  const canonical = path.join(agentDir, 'skills');
  const changed = new Set();
  for (const rel of MIRRORS) {
    const mirror = path.join(agentDir, rel);
    for (const name of skillDirs(mirror)) {
      const m = path.join(mirror, name, 'SKILL.md');
      const mh = hashFile(m);
      let baseline;
      if (mirrored) baseline = mirrored[rel]?.[name] ?? null; // null: created during the run
      else {
        const c = path.join(canonical, name, 'SKILL.md');
        const s = sharedSkillsDir ? path.join(sharedSkillsDir, name, 'SKILL.md') : null;
        baseline = fs.existsSync(c) ? hashFile(c) : s && fs.existsSync(s) ? hashFile(s) : null;
      }
      if (mh && mh !== baseline && !changed.has(name)) {
        fs.cpSync(path.join(mirror, name), path.join(canonical, name), { recursive: true, force: true });
        stripNote(path.join(canonical, name, 'SKILL.md'));
        changed.add(name);
      }
    }
  }
  return [...changed];
}

export function listSkills(agentDir, sharedSkillsDir) {
  const out = [];
  const add = (base, name, source) => {
    const file = path.join(base, name, 'SKILL.md');
    const text = readText(file);
    const { data } = parseFrontmatter(text);
    let mtime = null;
    try {
      mtime = fs.statSync(file).mtime.toISOString();
    } catch {}
    out.push({ name: data.name || name, dir: name, description: data.description || '', source, mtime, size: text.length });
  };
  const own = skillDirs(path.join(agentDir, 'skills'));
  for (const name of own) add(path.join(agentDir, 'skills'), name, 'agent');
  if (sharedSkillsDir) for (const name of skillDirs(sharedSkillsDir)) if (!own.includes(name)) add(sharedSkillsDir, name, 'shared');
  return out.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
}

/** Copy an agent skill into ~/.claude/skills so every Claude Code session can use it. */
export function promoteSkill(agentDir, name, { home = os.homedir() } = {}) {
  const src = safeJoin(path.join(agentDir, 'skills'), name);
  if (!fs.existsSync(path.join(src, 'SKILL.md'))) {
    const err = new Error(`Skill ${name} not found`);
    err.status = 404;
    throw err;
  }
  const destRoot = ensureDir(path.join(home, '.claude', 'skills'));
  const dest = safeJoin(destRoot, path.basename(src));
  let backup = null;
  if (fs.existsSync(dest)) {
    // Keep backups outside ~/.claude/skills so they are not loaded as duplicate skills.
    backup = path.join(ensureDir(path.join(home, '.claude', 'skills-backups')), `${path.basename(src)}-${Date.now()}`);
    fs.renameSync(dest, backup);
  }
  fs.cpSync(src, dest, { recursive: true });
  return { dest: toPosix(dest), backup: backup ? toPosix(backup) : null };
}
