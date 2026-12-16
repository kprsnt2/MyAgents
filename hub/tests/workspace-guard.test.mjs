import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { decide } from '../guards/workspace-guard.mjs';
import { claudeSettingsFor, WORKSPACE_GUARD } from '../policy.mjs';
import { REAL_ROOT } from './helpers.mjs';

const cwd = path.join(REAL_ROOT, 'agents', 'scout');
const careerDir = path.join(REAL_ROOT, 'agents', 'maker');
const call = (tool_name, tool_input, dir = cwd) => decide({ tool_name, tool_input, cwd: dir });

test('workspace guard: skill mirrors redirect the agent instead of a bare "denied"; the manual is the agent\'s own', () => {
  // seen in real runs on 2026-12-11 (Scout and Career), which then asked the user to loosen the settings
  let d = call('Edit', { file_path: path.join(cwd, '.claude', 'skills', 'radar-sources', 'SKILL.md') });
  assert.equal(d.allow, false);
  assert.match(d.reason, /skills\/radar-sources\/SKILL\.md instead/);
  assert.match(d.reason, /don't need the user's permission/);
  d = call('Bash', { command: "f=.claude/skills/radar-sources/SKILL.md && cat >> $f <<'EOF'\n## Field notes\nEOF" });
  assert.equal(d.allow, false);
  assert.match(d.reason, /skills\/radar-sources\/SKILL\.md/);
  // Git Bash style absolute path, e.g. /c/Users/…/agents/career/.claude/skills/job-search-sources
  const gitBash = `/${careerDir[0].toLowerCase()}${careerDir.slice(2).replace(/\\/g, '/')}/.claude/skills/job-search-sources`;
  d = call('Bash', { command: `cd ${gitBash} && cat >> SKILL.md <<'E'\n- note\nE` }, careerDir);
  assert.equal(d.allow, false, gitBash);
  assert.match(d.reason, /skills\/job-search-sources\/SKILL\.md/);
  d = call('Write', { file_path: '.agents\\skills\\new-skill\\SKILL.md' });
  assert.match(d.reason, /skills\/new-skill\/SKILL\.md/);
  assert.equal(call('Edit', { file_path: 'AGENTS.md' }).allow, true, 'agents improve their own manual (the user\'s choice, 2026-12-11)');
  assert.equal(call('Bash', { command: 'echo "- new rule" >> modes.md' }).allow, true);
  d = call('Write', { file_path: '.claude/settings.json' });
  assert.equal(d.allow, false);
  assert.match(d.reason, /managed by the hub/);
  d = call('Bash', { command: `echo '{"permissions":{"allow":["Bash(*)"]}}' > .claude/settings.local.json` });
  assert.equal(d.allow, false, 'shell writes into .claude/ are refused too');
  assert.match(d.reason, /managed by the hub/);
  d = call('PowerShell', { command: 'Add-Content -Path .claude\\skills\\radar-sources\\SKILL.md -Value "- x"' });
  assert.match(d.reason, /skills\/radar-sources\/SKILL\.md/);

  // everything else is not its business (the normal permission rules still decide)
  for (const [tool, input] of [
    ['Edit', { file_path: path.join(cwd, 'skills', 'radar-sources', 'SKILL.md') }],
    ['Write', { file_path: 'radar/2026-12-11.md' }],
    ['Bash', { command: 'cat .claude/skills/radar-sources/SKILL.md' }],
    ['Bash', { command: 'ls skills && echo ok > notes.md' }],
    ['Read', { file_path: '.claude/skills/radar-sources/SKILL.md' }],
    ['Write', { file_path: path.join(REAL_ROOT, 'agents', 'learner', 'AGENTS.md') }],
    ['WebFetch', { url: 'https://example.org/.claude/skills/x' }],
  ]) {
    assert.equal(call(tool, input).allow, true, `${tool} ${JSON.stringify(input)}`);
  }
});

test('workspace guard: hook contract (exit 2 + reason on stderr) and it is wired into every agent', () => {
  const run = (input) => spawnSync(process.execPath, [WORKSPACE_GUARD], { input: JSON.stringify(input), encoding: 'utf8' });
  const blocked = run({ tool_name: 'Edit', tool_input: { file_path: '.claude/skills/x/SKILL.md' }, cwd });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /skills\/x\/SKILL\.md/);
  assert.equal(run({ tool_name: 'Edit', tool_input: { file_path: 'skills/x/SKILL.md' }, cwd }).status, 0);
  assert.equal(spawnSync(process.execPath, [WORKSPACE_GUARD], { input: 'not json', encoding: 'utf8' }).status, 0, 'never breaks a run');

  const plain = claudeSettingsFor('learner', { claude: { allow: ['Read'], deny: [] } }, REAL_ROOT);
  assert.equal(plain.hooks.PreToolUse.length, 1);
  assert.equal(plain.hooks.PreToolUse[0].matcher, 'Bash|PowerShell|WebFetch', 'file tools hit the deny rules first anyway');
  assert.match(plain.hooks.PreToolUse[0].hooks[0].command, /workspace-guard\.mjs/);
  assert.ok(plain.permissions.deny.includes('Edit(./.claude/**)'), 'the mirrors stay protected');
  const bounty = claudeSettingsFor('bounty', { claude: { allow: ['Read'], deny: [], guard: 'hub/guards/bounty-guard.mjs' } }, REAL_ROOT);
  assert.deepEqual(
    bounty.hooks.PreToolUse.map((h) => path.basename(h.hooks[0].command.match(/"([^"]+)"/)[1])),
    ['workspace-guard.mjs', 'bounty-guard.mjs'],
    'the bounty guard is kept as it was',
  );
  assert.equal(bounty.hooks.PreToolUse[1].matcher, 'Bash|PowerShell|WebFetch');
  assert.match(bounty.hooks.PreToolUse[1].hooks[0].command, /\|\| exit 2$/, 'the bounty guard fails closed');
});
