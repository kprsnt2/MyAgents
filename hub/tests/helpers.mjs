// Test helpers: a throw-away hub root with config, agent folders and the fake CLIs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.PRASH_NO_TOAST = '1';
const here = path.dirname(fileURLToPath(import.meta.url));
export const REAL_ROOT = path.resolve(here, '..', '..');
export const FAKE_CLAUDE = path.join(here, 'fixtures', 'fake-claude.mjs');
export const FAKE_AGY = path.join(here, 'fixtures', 'fake-agy.mjs');

const FIXTURE_MODES = {
  learner: `# Modes
## study — Study a link
> Study and summarize
Study: {{input}}
## course — Course
> Go through a course
Course: {{input}}
## plan — Plan
> Make a learning plan
Plan: {{input}}
## evolve — Evolve
> Self-improve
Evolve: {{input}}
## chat — Chat
> Talk
{{input}}
`,
  career: `# Modes
## intake — Intake
> Build profile
Intake: {{input}}
## tune — Tune
> Tailor resume
Tune: {{input}}
## find — Find jobs
> Search openings
Find: {{input}}
## improve — Improve
> Improve resume
Improve: {{input}}
## apply — Apply
> Fill form
Apply: {{input}}
## prep — Prep
> Interview prep
Prep: {{input}}
## track — Track
> Track applications
Track: {{input}}
## evolve — Evolve
> Self-improve
Evolve: {{input}}
## chat — Chat
> Talk
{{input}}
`,
  chief: `# Modes
## brief — Brief
> Team briefing
Brief: {{input}}
## plan — Plan
> Weekly plan
Plan: {{input}}
## task — Task
> Do a task
Task: {{input}}
## evolve — Evolve
> Self-improve
Evolve: {{input}}
## chat — Chat
> Talk
{{input}}
`,
};

export function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myagents-test-'));
  for (const a of ['learner', 'career', 'chief']) {
    fs.mkdirSync(path.join(root, 'agents', a, 'skills', `${a}-seed`), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', a, 'modes.md'), FIXTURE_MODES[a]);
    fs.writeFileSync(path.join(root, 'agents', a, 'AGENTS.md'), `# ${a} manual\n`);
    fs.writeFileSync(path.join(root, 'agents', a, 'lessons.md'), '# lessons\n');
    fs.writeFileSync(path.join(root, 'agents', a, 'skills', `${a}-seed`, 'SKILL.md'), `---\nname: ${a}-seed\ndescription: seed skill\n---\nseed\n`);
  }
  fs.writeFileSync(path.join(root, 'agents', 'career', 'tracker.json'), JSON.stringify([{ id: 'x1', company: 'Acme', role: 'AI Engineer', status: 'lead' }]));
  fs.mkdirSync(path.join(root, 'shared', 'skills', 'skill-craft'), { recursive: true });
  fs.writeFileSync(path.join(root, 'shared', 'me.md'), '# About me\nTest user who loves RAG.\n');
  fs.writeFileSync(path.join(root, 'shared', 'skills', 'skill-craft', 'SKILL.md'), '---\nname: skill-craft\ndescription: shared\n---\nshared\n');
  return root;
}

export function makeConfig(overrides = {}) {
  const agent = (name, extra = {}) => ({
    name,
    icon: '🤖',
    dir: `agents/${name.toLowerCase()}`,
    runner: 'claude',
    runners_allowed: ['claude', 'agy'],
    max_minutes: 1,
    key_files: ['lessons.md'],
    claude: { model: 'sonnet', permission_mode: 'auto', max_budget_usd: 1, allow: ['Read'], deny: [] },
    agy: { model: 'gemini-fake', mode: 'accept-edits' },
    ...extra,
  });
  return {
    hub: { host: '127.0.0.1', port: 0, open_browser: false },
    queue: { paused: false, max_parallel: 2, auto_approve_proposals: false },
    notify: { windows_toast: false },
    runners: {
      claude: { bin: process.execPath, prefix_args: [FAKE_CLAUDE], isolate_user_settings: true },
      agy: { bin: process.execPath, prefix_args: [FAKE_AGY] },
    },
    agents: { learner: agent('Learner'), career: agent('Career') },
    schedules: [],
    ...overrides,
  };
}

/** Add a Chief agent (listed first) to a test config, like the real team. */
export function withChief(cfg) {
  const chief = {
    name: 'Chief',
    icon: '🧭',
    dir: 'agents/chief',
    tagline: 'team lead',
    aliases: ['boss'],
    runner: 'claude',
    runners_allowed: ['claude', 'agy'],
    max_minutes: 1,
    key_files: ['lessons.md'],
    team_snapshot: true,
    claude: { model: 'sonnet', permission_mode: 'auto', max_budget_usd: 1, allow: ['Read'], deny: [] },
  };
  cfg.agents = { chief, ...cfg.agents };
  cfg.chat = { default_agent: 'chief', max_agent_hops: 4, max_parallel: 3, turn_max_minutes: 1, ...(cfg.chat || {}) };
  return cfg;
}

export async function waitFor(fn, { timeout = 20000, interval = 50, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export const settled = (hub, id) => () => {
  const t = hub.store.get(id);
  return t && !['queued', 'running'].includes(t.status) ? t : null;
};
