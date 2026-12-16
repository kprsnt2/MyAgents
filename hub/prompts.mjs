// Mode definitions (agents/<agent>/modes.md) and the prompts sent to the agent CLIs.
import fs from 'node:fs';
import path from 'node:path';
import { readText, localDate, localTime, truncate } from './lib/util.mjs';
import { manualLocked } from './policy.mjs';
import { STANDING_RULES, parseStatus } from './defaults.mjs';

export { STANDING_RULES, parseStatus };

/**
 * modes.md format: each "## key — Label" heading starts a mode; an optional "> hint" line right
 * below it is shown in the UI; everything after it until the next "## " is the prompt template.
 * Placeholders: {{input}} {{date}} {{task_id}} {{agent}}
 */
export function parseModes(text) {
  const modes = [];
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  let cur = null;
  for (const line of lines) {
    const h = line.match(/^##\s+([a-z0-9][a-z0-9-]*)\s*(?:[—–-]+\s*(.*))?$/i);
    if (h) {
      if (cur) modes.push(cur);
      cur = { key: h[1].toLowerCase(), label: (h[2] || h[1]).trim(), hint: '', template: [] };
      continue;
    }
    if (!cur) continue;
    if (!cur.template.length && !cur.hint && /^>\s?/.test(line)) {
      cur.hint = line.replace(/^>\s?/, '').trim();
      continue;
    }
    cur.template.push(line);
  }
  if (cur) modes.push(cur);
  return modes.map((m) => ({ ...m, template: m.template.join('\n').trim() }));
}

const modeCache = new Map();

export function loadModes(agentDir) {
  const file = path.join(agentDir, 'modes.md');
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return [{ key: 'chat', label: 'Chat', hint: 'Talk to the agent', template: '{{input}}' }];
  }
  const hit = modeCache.get(file);
  if (hit && hit.mtime === mtime) return hit.modes;
  let modes = parseModes(readText(file));
  if (!modes.some((m) => m.key === 'chat')) modes.push({ key: 'chat', label: 'Chat', hint: 'Talk to the agent', template: '{{input}}' });
  modeCache.set(file, { mtime, modes });
  return modes;
}

function fill(template, vars) {
  let used = false;
  const out = template.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => {
    if (k === 'input') used = true;
    return vars[k] ?? m;
  });
  return used || !vars.input ? out : `${out}\n\nInput from the user:\n${vars.input}`;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// When to ask the user (the user's rule, 2026-12-11): tasks are handed to agents so the user doesn't have to be
// involved. Ask only when you can't decide or need new information; never just to have finished work approved.
export const STATUS_PROTOCOL =
  'End your final message with a short report for the user: what you did, which files to open first, the assumptions you made, ' +
  'and a "Your move:" line if something is left that only the user can do (submit, post, sign in, pay). ' +
  'Then a last line that is exactly one of:\nSTATUS: done\nSTATUS: needs-input\nSTATUS: needs-approval\n' +
  "Use STATUS: done by default: the user gave you this task so they don't have to be involved, so decide for yourself and say what you assumed. " +
  'Use needs-input or needs-approval only when you are truly blocked: you need information only the user has (a fact about them, a file, a login), ' +
  "you can't choose between options that would change the result and there is no safe default, or the next step is irreversible or outward-facing " +
  "and needs their go-ahead. Never ask just to have finished work reviewed, to confirm your own recommendation, or for permission to change your own files.";

/** The text the hub sends when the user clicks Approve / Continue without writing anything. */
export const APPROVAL_TEXT = 'Approved: go ahead.';

/** A user message that only says "go ahead" (the Approve button, or "ok" / "yes" / "continue"): no new information. */
export function isBareApproval(m) {
  if (!m) return false;
  if (m.approval === true) return true;
  return /^\s*(approved\s*[:—–-]*\s*go ahead|approved|go ahead|ok(ay)?|yes|yep|sure|continue|proceed|do it|carry on|fine|sounds good|lgtm)[\s.!]*$/i.test(String(m.text || ''));
}

export function buildFirstPrompt({ task, agentKey, agentCfg, mode, meText, runner }) {
  const d = new Date();
  const vars = { input: task.input, date: localDate(d), task_id: task.id, agent: agentKey };
  const locked = manualLocked(agentKey, agentCfg);
  const parts = [
    `# Task ${task.id} · ${agentCfg.name || agentKey} · mode: ${mode.key} (${mode.label})`,
    `Date: ${localDate(d)} (${WEEKDAYS[d.getDay()]}), ${localTime(d)} local time. Runner: ${runner}.`,
    'You are running inside the MyAgents hub. Nobody can answer permission prompts while you work. ' +
      'Work autonomously: make the reasonable decisions yourself, finish the whole task, and say in your report what you assumed. ' +
      'Ask the user only when you are truly blocked (see the finishing protocol). ' +
      'The user will read your report in the hub and can reply in the same thread.',
    `Your current folder is your workspace. AGENTS.md is your operating manual: follow it${locked ? ' (only the user edits it)' : ', and improve it yourself whenever you learn how to work better'}.`,
    '',
    '## About the user (shared/me.md)',
    meText && meText.trim() ? truncate(meText.trim(), 6000) : '(shared/me.md is still empty. If personal context matters, ask the user to fill it in.)',
    '',
    '## Your task',
    fill(mode.template || '{{input}}', vars),
  ];
  if (task.attachments?.length) {
    parts.push('', '## Files the user attached (paths relative to your workspace)');
    for (const a of task.attachments) parts.push(`- ${a}`);
  }
  if (task.context) {
    parts.push('', '## Recent team chat before this request (for context)', truncate(task.context, 4000));
  }
  if (task.parent) parts.push('', `This task was proposed as a follow-up to task ${task.parent}${task.why ? ` (reason: ${task.why})` : ''}.`);
  parts.push(
    '',
    '## Always',
    '- Before finishing, do the self-evolution step from AGENTS.md: append lessons to lessons.md and create or update skills when you learned something reusable. ' +
      'Your skills live in `skills/<name>/SKILL.md`: edit them there. `.claude/skills/` and `.agents/skills/` are read-only copies that the hub rebuilds before every run (writes there are blocked).' +
      (locked
        ? ''
        : ' Your manual (AGENTS.md) and mode prompts (modes.md) are yours to improve too: change them directly when a rule or a mode should work differently. No permission needed; every change is kept in the git history.'),
    '- Follow-up work for yourself or another agent goes into outbox/*.json proposals (format in AGENTS.md). They start automatically, without the user (only if the user set a daily limit ' +
      'are extra ones parked until it resets). Repeats of earlier work are rejected, so check what was already done and propose only new, clearly valuable next steps.',
    '- Own the task. If it (or a file the user attached) is really another agent\'s job, hand it over yourself instead of asking the user: a proposal for that agent in outbox/ with ' +
      '"files": ["inbox/…"] to pass on the user\'s attachments (it starts at once), then finish with STATUS: done and say who has it. Never ask the user to send something again or to @mention another agent.',
    `- ${STATUS_PROTOCOL}`,
    '',
    "## Standing rules (from the user; they hold whatever your manual says)",
    ...STANDING_RULES,
  );
  return parts.join('\n');
}

export function buildFollowupPrompt(userMessages) {
  if (userMessages.length && userMessages.every(isBareApproval)) {
    return [
      'The user approved in the hub: go ahead.',
      '',
      'Use your own recommendation for every open question or decision, finish the remaining work now, and close the task. ' +
        "Don't ask about the same points again; list anything that only the user can do under \"Your move\". Do the self-evolution step if you learned something.",
      '',
      STATUS_PROTOCOL,
    ].join('\n');
  }
  const body = userMessages.map((m) => m.text.trim()).filter(Boolean).join('\n\n---\n\n');
  return [
    'Message from the user (via the hub thread):',
    '',
    body,
    '',
    'Continue the task with this in mind. Decide anything that is still open yourself and say what you assumed; ask again only if you are truly blocked by information only the user has. ' +
      `Do the self-evolution step if you learned something. ${STATUS_PROTOCOL}`,
  ].join('\n');
}

export function buildResumeAfterInterruptPrompt() {
  return [
    'Your previous run stopped before you finished (a limit on time, budget or usage was reached, or the hub restarted). The limit has reset: continue the task from where you stopped.',
    'Check which files you already wrote before redoing anything, then finish the remaining steps. Work efficiently so this run can finish.',
    '',
    STATUS_PROTOCOL,
  ].join('\n');
}
