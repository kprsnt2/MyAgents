// Builds the Claude Code settings file each agent runs with (passed via --settings).
// It lives in data/runtime/, outside the agent folders, so an agent cannot widen its own permissions.
// Note: Claude Code ignores *allow* rules in an agent folder's own .claude/settings.json when run
// headless, but honours rules passed with --settings; that is why policies are generated here.
import os from 'node:os';
import path from 'node:path';
import { writeJson, toPosix, HUB_DIR } from './lib/util.mjs';

// Every agent: a hook that redirects writes into the skill mirrors / the manual to the right place and trips on
// shell commands that reach for the hub's private data or API (see guards/workspace-guard.mjs). It lives in the
// hub's own code folder, not in the agent's.
export const WORKSPACE_GUARD = path.join(HUB_DIR, 'guards', 'workspace-guard.mjs');

// Every agent: the CLI config and skill mirrors are the hub's (they are rebuilt before every run).
export const BASE_DENY = [
  'Write(./.claude/**)',
  'Edit(./.claude/**)',
  'Write(./.agents/**)',
  'Edit(./.agents/**)',
  // Git's own files run programs (config, hooks), so nobody writes them with file tools, in any repository.
  'Write(./**/.git/**)',
  'Edit(./**/.git/**)',
  'Write(./**/.git)',
  'Edit(./**/.git)',
  // Harness tools a background agent should not use (scheduling, remote agents, pushing to your phone…).
  'CronCreate',
  'CronDelete',
  'RemoteTrigger',
  'ScheduleWakeup',
  'PushNotification',
  'SendMessage',
  'DesignSync',
  'EnterWorktree',
];

/**
 * An absolute path in the form Claude Code's permission rules expect: "//c/Users/me/x" on Windows (lower-case drive,
 * no colon; checked with a real run on 2026-12-11: "//C:/…" does not match), "//home/me/x" elsewhere.
 */
export function rulePath(abs) {
  return '/' + toPosix(path.resolve(abs)).replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`);
}

const isInside = (child, parent) => {
  const r = path.relative(parent, child);
  return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
};

/**
 * Deny rules with absolute paths, so they hold whatever folder the agent works in:
 *  - data/ (hub token, remote-access key, Telegram token, bug bounty approvals, every agent's task logs): no access
 *  - the platform (hub/, config.json, the repository, project-level Claude settings) and shared/ (the user's
 *    profile and the skills every agent loads): read-only
 *  - other agents' folders: read-only (they share work through sources/ copies); Bounty's: no access at all
 *  - the user's own Claude Code config (settings, hooks, skills, MCP servers) and credential stores
 */
export function protectedPathRules(agentKey, root, agents = {}, home = os.homedir()) {
  const rules = [];
  const deny = (tools, abs, glob = '') => {
    for (const t of tools) rules.push(`${t}(${rulePath(abs)}${glob})`);
  };
  const RW = ['Read', 'Edit', 'Write'];
  const W = ['Edit', 'Write'];
  deny(RW, path.join(root, 'data'), '/**');
  for (const rel of ['hub', 'shared', '.git', '.claude', '.agents']) deny(W, path.join(root, rel), '/**');
  for (const rel of ['config.json', 'start-hub.cmd', 'AGENTS.md', 'CLAUDE.md', '.gitignore', '.gitattributes']) deny(W, path.join(root, rel));
  const own = agents[agentKey]?.dir ? path.resolve(root, agents[agentKey].dir) : null;
  for (const [key, a] of Object.entries(agents)) {
    if (key === agentKey || !a?.dir) continue;
    const dir = path.resolve(root, a.dir);
    if (own && (isInside(own, dir) || isInside(dir, own))) continue;
    deny(key === 'bounty' ? RW : W, dir, '/**');
  }
  const claudeHome = path.join(home, '.claude');
  for (const rel of ['settings.json', 'settings.local.json', 'CLAUDE.md', 'keybindings.json', '.credentials.json']) deny(W, path.join(claudeHome, rel));
  for (const rel of ['hooks', 'skills', 'commands', 'agents', 'plugins', 'output-styles']) deny(W, path.join(claudeHome, rel), '/**');
  deny(RW, path.join(home, '.claude.json'));
  deny(['Read'], path.join(claudeHome, '.credentials.json'));
  for (const rel of ['.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', path.join('.config', 'gh'), path.join('.config', 'gcloud')]) deny(['Read'], path.join(home, rel), '/**');
  for (const rel of ['.git-credentials', '.netrc', '.npmrc', '.pypirc']) deny(['Read'], path.join(home, rel));
  return rules;
}

// An agent's own setup: its manual, mode prompts, skills and lessons. Agents improve all of it themselves (the user's
// choice, 2026-12-11), and these allow rules mean the auto-mode check never stops that. Every change is in git.
export const OWN_SETUP = ['./AGENTS.md', './CLAUDE.md', './modes.md', './lessons.md', './skills/**'];
const MANUAL = ['./AGENTS.md', './CLAUDE.md', './modes.md'];

/** A guarded agent (Bounty) keeps a manual only the user edits: it holds the scope rules its guard enforces. */
export const manualLocked = (agentKey, agentCfg) => !!agentCfg?.claude?.guard || agentKey === 'bounty';

export function claudeSettingsFor(agentKey, agentCfg, root, agents = {}) {
  const c = agentCfg.claude || {};
  const locked = manualLocked(agentKey, agentCfg);
  const own = OWN_SETUP.filter((p) => !(locked && MANUAL.includes(p)));
  const settings = {
    permissions: {
      allow: [...new Set([...(c.allow || []), ...own.flatMap((p) => [`Edit(${p})`, `Write(${p})`])])],
      deny: [
        ...new Set([
          ...BASE_DENY,
          ...(locked ? MANUAL.flatMap((p) => [`Write(${p})`, `Edit(${p})`]) : []),
          ...protectedPathRules(agentKey, root, agents),
          ...(c.deny || []),
        ]),
      ],
    },
  };
  // Shell commands only: for file tools, Claude Code applies the deny rules below before any hook runs (checked
  // with a real run on 2026-12-11), so there the mirrored SKILL.md files carry a pointer instead (skills.mjs).
  const preToolUse = [
    {
      matcher: 'Bash|PowerShell|WebFetch',
      hooks: [{ type: 'command', command: `node "${toPosix(WORKSPACE_GUARD)}"`, timeout: 15 }],
    },
  ];
  if (c.guard) {
    const guardPath = toPosix(path.resolve(root, c.guard));
    preToolUse.push({
      matcher: c.guard_matcher || 'Bash|PowerShell|WebFetch',
      // Fail closed: a guard that crashes or cannot start exits with 1, which Claude Code would treat as "no
      // objection"; `|| exit 2` turns every failure into a block.
      hooks: [{ type: 'command', command: `node "${guardPath}" || exit 2`, timeout: 30 }],
    });
  }
  settings.hooks = { PreToolUse: preToolUse };
  return settings;
}

export function writeClaudeSettings(agentKey, agentCfg, root, runtimeDir, agents = {}) {
  const file = path.join(runtimeDir, `${agentKey}.claude-settings.json`);
  writeJson(file, claudeSettingsFor(agentKey, agentCfg, root, agents));
  return file;
}
