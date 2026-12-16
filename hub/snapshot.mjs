// Before each run of an agent with "team_snapshot": true (Chief), the hub writes state/team-status.md into
// its workspace: what needs the user, what is running, recent reports, per-agent stats and usage. Chief
// reads this instead of reaching into the other agents' folders.
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, readJson, readText, writeFileAtomic, truncate } from './lib/util.mjs';
import { loadPrograms, activeApproval } from './lib/scope.mjs';

function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(s)) return '?';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function summarizeFile(abs, rel) {
  if (!fs.existsSync(abs)) return `${rel}: (not created yet)`;
  if (/\.json$/i.test(rel)) {
    const data = readJson(abs, null);
    if (Array.isArray(data)) {
      const counts = {};
      for (const x of data) counts[x?.status || 'other'] = (counts[x?.status || 'other'] || 0) + 1;
      return `${rel}: ${data.length} entr${data.length === 1 ? 'y' : 'ies'}${data.length ? ` (${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}`;
    }
    return `${rel}: JSON object`;
  }
  const text = readText(abs);
  const title = (text.match(/^#\s+(.+)$/m) || [])[1] || '';
  const done = (text.match(/^\s*[-*] \[[xX]\]/gm) || []).length;
  const todo = (text.match(/^\s*[-*] \[ \]/gm) || []).length;
  let s = `${rel}: ${title}`;
  if (done + todo) s += ` (checklist ${done} done / ${todo} to do)`;
  if (/TEMPLATE/.test(text) || (text.match(/…/g) || []).length >= 4) s += ' (looks like an unfilled template)';
  return s;
}

/**
 * How an agent's recent work went from the hub's point of view: questions it asked the user, proposals that were
 * rejected, actions that were blocked, runs stopped by limits. Feeds self-evolution (state/feedback.md) and
 * Chief's coaching (team status).
 */
export function agentSignals(hub, key, { days = 14, tasks = hub.store.list() } = {}) {
  const since = Date.now() - days * 86400000;
  const recent = (iso) => Date.parse(iso || 0) > since;
  const own = tasks.filter((t) => t.agent === key);
  const work = own.filter((t) => t.kind !== 'chat' && recent(t.updated_at));
  const runs = own.flatMap((t) => t.runs.map((r) => ({ t, r }))).filter(({ r }) => recent(r.finished_at || r.started_at));
  const proposed = tasks.filter((t) => t.proposed_by === key && t.source === 'handoff' && recent(t.created_at));
  return {
    days,
    done: work.filter((t) => t.status === 'done').length,
    failed: work.filter((t) => ['failed', 'interrupted'].includes(t.status)).length,
    asks: work.reduce((n, t) => n + t.messages.filter((m) => m.role === 'agent' && m.status === 'needs_you' && recent(m.at)).length, 0),
    autoClosed: runs.filter(({ r }) => r.auto_closed).map(({ t, r }) => ({ task: t.id, title: t.title, why: r.auto_closed })),
    limits: runs.filter(({ r }) => r.limit).map(({ t, r }) => ({ task: t.id, title: t.title, kind: r.limit })),
    rejected: runs.flatMap(({ t, r }) => (r.rejected || []).map((x) => ({ ...x, task: t.id }))),
    denials: runs.flatMap(({ t, r }) => (r.denials || []).map((d) => ({ ...d, task: t.id }))),
    started: proposed.filter((t) => t.auto_approved).length,
    parked: proposed.filter((t) => t.status === 'parked').length,
    skipped: proposed.filter((t) => t.duplicate_of).length,
  };
}

/** state/feedback.md for one agent, written before each of its work runs (read it during self-evolution). */
export function writeAgentFeedback(hub, key, agentDir) {
  const s = agentSignals(hub, key);
  const ev = hub.evolveState ? hub.evolveState(key) : null;
  const L = [
    `# Feedback from the hub (generated ${new Date().toLocaleString()})`,
    'Rewritten before each of your runs; read-only. How your recent work went from the hub\'s side: use it in your self-evolution step',
    '(turn repeated problems into rules in lessons.md and your skills).',
    '',
    `## Last ${s.days} days`,
    `- Tasks: ${s.done} done, ${s.failed} failed or stopped`,
    `- Questions to the user: ${s.asks}${s.autoClosed.length ? ` (${s.autoClosed.length} closed automatically because you asked again after a go-ahead or asked too often)` : ''}. The user wants you to decide yourself and ask only when truly blocked.`,
    `- Your follow-up proposals: ${s.started} started automatically, ${s.parked} parked (daily limit), ${s.rejected.filter((r) => r.why === 'duplicate').length + s.skipped} rejected as repeats of earlier work, ${s.rejected.filter((r) => r.why !== 'duplicate').length} dropped (backlog full)`,
    `- Blocked actions: ${s.denials.length}`,
    `- Runs stopped by a limit (time, budget, usage): ${s.limits.length}`,
  ];
  if (ev) L.push(`- Last self-improvement pass: ${ev.last ? `${ago(new Date(ev.last).toISOString())} (${ev.tasksSince} tasks since)` : 'never'}`);
  if (s.rejected.length) L.push('', '## Proposals rejected (latest first)', ...s.rejected.slice(-8).reverse().map((r) => `- "${truncate(r.title, 90)}" (${r.why}): ${truncate(r.detail || '', 200)}`));
  if (s.autoClosed.length) L.push('', '## Tasks closed because you kept asking', ...s.autoClosed.slice(-5).reverse().map((x) => `- ${x.task}: ${truncate(x.title, 90)} (${x.why === 'approved' ? 'asked again after "go ahead"' : 'too many questions'})`));
  if (s.denials.length) L.push('', '## Blocked actions (latest)', ...s.denials.slice(-8).reverse().map((d) => `- ${d.tool} ${truncate(d.detail || '', 140)} (task ${d.task})`));
  if (s.limits.length) L.push('', '## Runs stopped by limits', ...s.limits.slice(-5).reverse().map((x) => `- ${x.task}: ${truncate(x.title, 90)} (${x.kind})`));
  writeFileAtomic(path.join(ensureDir(path.join(agentDir, 'state')), 'feedback.md'), L.join('\n') + '\n');
}

export function writeTeamSnapshot(hub, agentDir) {
  const cfg = hub.config();
  const allTasks = hub.store.list();
  const tasks = allTasks.filter((t) => !t.hidden && t.kind !== 'chat');
  const label = (k) => `${cfg.agents[k]?.icon || ''} ${cfg.agents[k]?.name || k}`.trim();
  const line = (t) => `- [${label(t.agent)}] ${t.title} (${t.status}${t.needs ? `: ${t.needs}` : ''}, task ${t.id}, updated ${ago(t.updated_at)})`;
  const L = [`# Team status (generated ${new Date().toLocaleString()})`, 'Written by the hub right before your run; it is rewritten every time. Do not edit it.'];

  const needs = tasks.filter((t) => t.status === 'needs_you' || t.status === 'proposed');
  L.push('', `## Waiting for the user (${needs.length})`, ...(needs.length ? needs.map(line) : ['- nothing']));
  const active = tasks.filter((t) => ['running', 'queued'].includes(t.status));
  L.push('', `## Running or queued (${active.length})`, ...(active.length ? active.map((t) => line(t) + (t.hold_reason ? ` · held: ${t.hold_reason}` : '')) : ['- nothing']));
  const parked = tasks.filter((t) => t.status === 'parked');
  if (parked.length) L.push('', `## Parked: start on their own when the daily limit resets (${parked.length})`, ...parked.slice(0, 15).map(line));
  const recent = tasks.filter((t) => ['done', 'failed', 'interrupted', 'cancelled'].includes(t.status) && Date.now() - Date.parse(t.updated_at) < 3 * 86400000).slice(0, 15);
  L.push('', `## Finished in the last 3 days (${recent.length})`);
  for (const t of recent) {
    L.push(line(t));
    const last = [...t.messages].reverse().find((m) => m.role === 'agent');
    if (last) L.push(`  ↳ ${truncate(last.text.replace(/\s+/g, ' '), 320)}`);
  }
  if (!recent.length) L.push('- nothing');

  L.push('', '## Agents');
  const approvalsDir = path.join(hub.dataDir, 'approvals', 'bounty');
  for (const [k, a] of Object.entries(cfg.agents)) {
    const dir = path.resolve(hub.root, a.dir);
    L.push('', `### ${label(k)} (@${k})`, `- Role: ${a.tagline || ''}`);
    let skills = [];
    try {
      skills = fs.readdirSync(path.join(dir, 'skills'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {}
    L.push(`- Skills (${skills.length}): ${skills.join(', ') || 'none yet'}`);
    for (const rel of a.key_files || []) L.push(`- ${summarizeFile(path.join(dir, rel), rel)}`);
    try {
      const digests = fs.readdirSync(path.join(dir, 'digests')).filter((f) => /\.md$/i.test(f) && !/^readme/i.test(f)).sort();
      if (digests.length) L.push(`- Digests: ${digests.length} (latest: ${digests[digests.length - 1]})`);
    } catch {}
    const programs = loadPrograms(path.join(dir, 'programs'));
    if (programs.length) L.push(`- Programs (${programs.length}): ${programs.map((p) => `${p.slug}${activeApproval(approvalsDir, p.slug) ? ' [active testing approved]' : ''}`).join(', ')}`);
    const lessons = readText(path.join(dir, 'lessons.md')).split('\n').filter((l) => /^\s*- /.test(l)).slice(-3);
    if (lessons.length) L.push('- Latest lessons:', ...lessons.map((l) => `  ${truncate(l.trim(), 220)}`));
    // Autonomy and self-evolution signals (counts only), so Chief can coach agents that keep tripping.
    const s = agentSignals(hub, k, { days: 7, tasks: allTasks });
    const dupes = s.rejected.filter((r) => r.why === 'duplicate').length + s.skipped;
    L.push(
      `- Last 7 days: ${s.done} done, ${s.failed} failed/stopped · asked the user ${s.asks}×${s.autoClosed.length ? ` (${s.autoClosed.length} closed automatically)` : ''} · ${dupes} repeated proposals rejected · ${s.denials.length} blocked actions · ${s.limits.length} limit stops`,
    );
    if (hub.evolveState && hub.evolveSettings) {
      const ev = hub.evolveState(k, allTasks);
      const es = hub.evolveSettings(k);
      L.push(`- Self-evolution: last pass ${ev.last ? ago(new Date(ev.last).toISOString()) : 'never'}${ev.open ? ` (one is ${ev.open.status} now)` : ''}, ${ev.tasksSince} tasks since; automatic ${es.auto ? `on (after ${es.after_tasks} tasks, and ${hub.weeklyEvolveSlot?.(k) ? 'at its weekly slot' : 'weekly'} when something is new)` : 'off'}`);
    }
  }

  const u = hub.usage.get();
  L.push('', '## Usage');
  if (u.claude?.five_hour) L.push(`- Claude: 5-hour window ${Math.round(u.claude.five_hour.utilization * 100)}% used, 7-day ${Math.round((u.claude.seven_day?.utilization || 0) * 100)}% used`);
  if (u.agy?.weekly) L.push(`- agy: ${Math.round(u.agy.weekly.remaining * 100)}% of the weekly quota left`);
  const q = cfg.queue || {};
  L.push(`- Queue: ${q.paused ? 'PAUSED' : 'running'}; pauses Claude work at ${Math.round((q.claude_pause_at_5h ?? 0.85) * 100)}% of the 5-hour window`);
  const sched = (cfg.schedules || []).filter((s) => s.enabled);
  L.push('', '## Enabled schedules', ...(sched.length ? sched.map((s) => `- ${s.title || s.id}: ${s.every}${s.day ? ' ' + s.day : ''} ${s.at || ''} (${s.agent}/${s.mode})`) : ['- none']));

  writeFileAtomic(path.join(ensureDir(path.join(agentDir, 'state')), 'team-status.md'), L.join('\n') + '\n');
}
