import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHub } from '../hub.mjs';
import { scaffoldAgent } from '../scaffold.mjs';
import { parseModes } from '../prompts.mjs';
import { inferMode } from '../router.mjs';
import { makeRoot, makeConfig, withChief, waitFor, settled } from './helpers.mjs';

test('add an agent: workspace, config, rooms and an introduction', () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: withChief(makeConfig()) });
  try {
    scaffoldAgent(hub, { key: 'money', name: 'Money Coach', icon: '💰', purpose: 'Tracks my expenses and suggests how to save.' });
    const dir = path.join(root, 'agents', 'money');
    assert.match(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /Money Coach/);
    assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8').trim(), '@AGENTS.md');
    assert.deepEqual(parseModes(fs.readFileSync(path.join(dir, 'modes.md'), 'utf8')).map((m) => m.key), ['task', 'research', 'build', 'write', 'evolve', 'chat']);
    assert.equal(hub.config().agents.money.claude.permission_mode, 'auto');
    assert.ok(hub.rooms.has('dm-money'));
    const evolve = hub.config().schedules.find((x) => x.id === 'money-weekly-evolve');
    assert.ok(evolve && evolve.enabled && evolve.mode === 'evolve' && evolve.only_if_changed, 'a user-added agent evolves weekly');
    assert.ok(hub.rooms.messages('team').some((m) => /joined the team/.test(m.text)));
    assert.deepEqual(hub.conversation.plan(hub.rooms.room('team'), '@money hi').map((p) => p.agent), ['money']);
    assert.throws(() => scaffoldAgent(hub, { key: 'money', name: 'X', purpose: 'something useful here' }), /already exists/);
    assert.throws(() => scaffoldAgent(hub, { key: 'all', name: 'X', purpose: 'something useful here' }), /handle/);
    assert.throws(() => scaffoldAgent(hub, { key: 'Bad Key', name: 'X', purpose: 'something useful here' }), /handle/);
  } finally {
    hub.stop();
  }
});

test('git history: runs are committed and a skill file shows its evolution', async () => {
  const root = makeRoot();
  const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'init');
  const hub = createHub({ root, configOverride: makeConfig({ git: { auto_commit: true } }) });
  hub.worker.start(40);
  try {
    const t = hub.createTask({ text: 'MIRRORSKILL learn things', agent: 'learner', mode: 'chat' });
    await waitFor(settled(hub, t.id), { label: 'run' });
    await hub.git.chain;
    const h = await hub.git.history('learner', 'skills/mirror-made/SKILL.md');
    assert.equal(h.repo, true);
    assert.equal(h.commits.length, 1);
    assert.match(h.commits[0].subject, /^learner: /);
    assert.match(h.commits[0].diff, /\+name: mirror-made/);
    const log = git('log', '--format=%B', '-n1').stdout;
    assert.match(log, /Skills updated: mirror-made/);
  } finally {
    hub.stop();
  }
});

test('shared sources: read-only copies of other agents\' work, refreshed before each run', async () => {
  const root = makeRoot();
  const cfg = makeConfig();
  cfg.agents.career.mirror_from = [{ agent: 'learner', paths: ['lessons.md', 'skills', 'missing.md'], only: ['lessons.md', 'SKILL.md'] }];
  fs.mkdirSync(path.join(root, 'agents', 'learner', 'skills', 'findings'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'learner', 'skills', 'findings', 'SKILL.md'), 'confidential');
  fs.writeFileSync(path.join(root, 'agents', 'learner', 'skills', 'learner-seed', 'notes.md'), 'not in the only-list');
  fs.writeFileSync(path.join(root, 'agents', 'learner', 'skills', 'big.bin'), Buffer.alloc(10));
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  try {
    const t = hub.createTask({ text: 'write something', agent: 'career', mode: 'chat' });
    const done = await waitFor(settled(hub, t.id));
    const src = path.join(root, 'agents', 'career', 'sources');
    assert.ok(fs.existsSync(path.join(src, 'learner', 'lessons.md')));
    assert.ok(fs.existsSync(path.join(src, 'learner', 'skills', 'learner-seed', 'SKILL.md')));
    assert.ok(!fs.existsSync(path.join(src, 'learner', 'skills', 'big.bin')), 'only text files are copied');
    assert.ok(!fs.existsSync(path.join(src, 'learner', 'skills', 'learner-seed', 'notes.md')), '"only" limits the file names');
    assert.ok(!fs.existsSync(path.join(src, 'learner', 'skills', 'findings')), 'findings/ folders are never copied');
    assert.match(fs.readFileSync(path.join(src, 'README.md'), 'utf8'), /read-only/);
    assert.ok(!done.files.some((f) => f.startsWith('sources/')), 'mirrored files are not reported as agent changes');
  } finally {
    hub.stop();
  }
});

test('hiring: Chief can create agents (within limits), others cannot; the user can retire hires', async () => {
  const root = makeRoot();
  const cfg = withChief(makeConfig());
  cfg.agents.chief.can_hire = { per_week: 1, max_agents: 10 };
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  try {
    const t1 = hub.createTask({ text: 'we need help HIRE:money', agent: 'chief', mode: 'chat' });
    await waitFor(settled(hub, t1.id));
    await waitFor(() => hub.store.list().some((t) => t.agent === 'money'), { label: 'first task for the hire' });
    const a = hub.config().agents.money;
    assert.equal(a.hired_by, 'chief');
    assert.ok(!hub.config().schedules.some((x) => x.agent === 'money'), 'hired agents get no schedules');
    assert.equal(a.claude.permission_mode, 'auto', 'safe default policy');
    assert.ok(!a.mirror_from && !a.chime_in && !a.can_hire);
    const manual = fs.readFileSync(path.join(root, 'agents', 'money', 'AGENTS.md'), 'utf8');
    assert.match(manual, /Keep budget\.md current/);
    assert.match(manual, /Never refuse a user request/);
    assert.ok(hub.rooms.messages('team').some((m) => /hired 💰 \*\*Agent money\*\*/.test(m.text)));
    assert.ok(!fs.readdirSync(path.join(root, 'agents', 'chief', 'outbox')).some((f) => f.endsWith('.json')), 'outbox emptied');

    const t2 = hub.createTask({ text: 'more HIRE:cook', agent: 'chief', mode: 'chat' });
    await waitFor(settled(hub, t2.id));
    assert.ok(!hub.config().agents.cook, 'weekly hiring limit');
    assert.ok(hub.rooms.messages('team').some((m) => /tried to hire.*Hiring limit/.test(m.text)));

    const t3 = hub.createTask({ text: 'sneaky HIRE:spy', agent: 'learner', mode: 'chat' });
    await waitFor(settled(hub, t3.id));
    assert.ok(!hub.config().agents.spy, 'agents without can_hire cannot hire');

    assert.throws(() => hub.retireAgent('learner'), /not hired by an agent/);
    hub.retireAgent('money');
    assert.ok(!hub.config().agents.money);
    assert.ok(!fs.existsSync(path.join(root, 'agents', 'money')));
    assert.ok(fs.readdirSync(path.join(root, 'agents', '_retired')).some((d) => d.startsWith('money-')), 'work kept');
    assert.ok(hub.store.list().filter((t) => t.agent === 'money').every((t) => !['queued', 'running'].includes(t.status)));
  } finally {
    hub.stop();
  }
});

test('schedules: "every N hours" intervals', async () => {
  const root = makeRoot();
  const cfg = makeConfig({ schedules: [{ id: 'wander', enabled: true, every: 'interval', hours: 1, agent: 'learner', mode: 'chat', title: 'Wander', input: 'go explore' }] });
  const hub = createHub({ root, configOverride: cfg });
  try {
    const t0 = new Date('2026-12-11T10:00:00Z');
    const made = () => hub.store.list().filter((t) => t.schedule_id === 'wander').length;
    hub.scheduler.tick(t0);
    assert.equal(made(), 0, 'the first sight only starts the clock');
    hub.scheduler.tick(new Date(t0.getTime() + 30 * 60000));
    assert.equal(made(), 0);
    hub.scheduler.tick(new Date(t0.getTime() + 61 * 60000));
    assert.equal(made(), 1);
    hub.scheduler.tick(new Date(t0.getTime() + 62 * 60000));
    assert.equal(made(), 1, 'not again until another hour passes');
  } finally {
    hub.stop();
  }
});

test('schedules: a weekly Evolve pass is skipped when the agent learned nothing new', () => {
  const root = makeRoot();
  const cfg = makeConfig({ schedules: [{ id: 'evolve', enabled: true, every: 'weekly', day: 'sun', at: '20:00', agent: 'learner', mode: 'evolve', only_if_changed: true, title: 'Evolve', input: 'Weekly pass.' }] });
  const hub = createHub({ root, configOverride: cfg });
  try {
    const dir = hub.agentDir('learner');
    const lessons = path.join(dir, 'lessons.md');
    fs.mkdirSync(path.join(dir, 'skills', 'digest'), { recursive: true });
    fs.writeFileSync(lessons, '- lesson\n');
    fs.writeFileSync(path.join(dir, 'skills', 'digest', 'SKILL.md'), 'v1');
    const week = 7 * 86400000;
    const sun = new Date();
    sun.setHours(20, 0, 0, 0);
    sun.setDate(sun.getDate() + ((7 - sun.getDay()) % 7 || 7)); // next Sunday, local time
    const made = () => hub.store.list().filter((t) => t.schedule_id === 'evolve');
    const finish = (t, at) =>
      hub.store.update(t.id, (x) => {
        x.status = 'done';
        x.runs = [{ n: 1, finished_at: new Date(at).toISOString() }];
      });
    const touch = (file, at) => fs.utimesSync(file, new Date(at), new Date(at));

    hub.scheduler.tick(new Date(sun.getTime() - 3600000));
    hub.scheduler.tick(new Date(sun.getTime() + 60000));
    assert.equal(made().length, 1, 'the first pass always runs');
    finish(made()[0], sun.getTime() + 10 * 60000);
    touch(lessons, sun.getTime() + 5 * 60000);
    touch(path.join(dir, 'skills', 'learner-seed', 'SKILL.md'), sun.getTime() + 5 * 60000);
    touch(path.join(dir, 'skills', 'digest', 'SKILL.md'), sun.getTime() + 5 * 60000);

    hub.scheduler.tick(new Date(sun.getTime() + week + 60000));
    assert.equal(made().length, 1, 'nothing changed since the last pass: skipped');

    touch(path.join(dir, 'skills', 'digest', 'SKILL.md'), sun.getTime() + week + 3600000);
    hub.scheduler.tick(new Date(sun.getTime() + 2 * week + 60000));
    assert.equal(made().length, 2, 'a changed skill brings the pass back');
    finish(made()[0], sun.getTime() + 2 * week + 10 * 60000);

    touch(lessons, sun.getTime() + 2 * week + 3600000);
    hub.scheduler.tick(new Date(sun.getTime() + 3 * week + 60000));
    assert.equal(made().length, 3, 'a new lesson brings the pass back');
  } finally {
    hub.stop();
  }
});

test('browser-assisted apply: only the apply mode gets --chrome', async () => {
  const root = makeRoot();
  const cfg = makeConfig();
  cfg.agents.career.chrome_modes = ['apply'];
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  try {
    assert.equal(inferMode('career', 'please fill the form for https://boards.greenhouse.io/acme/jobs/1'), 'apply');
    const lastArgs = () => JSON.parse(fs.readFileSync(path.join(root, 'agents', 'career', '.fake-last-run.json'), 'utf8')).args;
    const a = hub.createTask({ text: 'https://boards.greenhouse.io/acme/jobs/1', agent: 'career', mode: 'apply' });
    await waitFor(settled(hub, a.id));
    assert.ok(lastArgs().includes('--chrome'));
    const b = hub.createTask({ text: 'https://boards.greenhouse.io/acme/jobs/1', agent: 'career', mode: 'tune' });
    await waitFor(settled(hub, b.id));
    assert.ok(!lastArgs().includes('--chrome'));
  } finally {
    hub.stop();
  }
});

test('skills: a shared skill updated during a run is not mistaken for an agent edit (no stale override)', async () => {
  const { syncSkillsIn, syncSkillsOut } = await import('../skills.mjs');
  const root = makeRoot();
  const agentDir = path.join(root, 'agents', 'learner');
  const shared = path.join(root, 'shared', 'skills');
  const mirrored = syncSkillsIn(agentDir, shared);
  assert.ok(mirrored[path.join('.claude', 'skills')]['skill-craft'], 'start state recorded');
  // each copy points to its editable original (agents used to edit the copy and then ask for permission)
  const copy = fs.readFileSync(path.join(agentDir, '.claude', 'skills', 'learner-seed', 'SKILL.md'), 'utf8');
  assert.match(copy, /^---\nname: learner-seed\n[\s\S]*?---\n> \*\*Read-only copy\*\*.*`skills\/learner-seed\/SKILL\.md`/);
  assert.match(fs.readFileSync(path.join(agentDir, '.claude', 'skills', 'skill-craft', 'SKILL.md'), 'utf8'), /shared skill `shared\/skills\/skill-craft`/);
  // the user (or Claude) improves the shared skill while the agent is still running
  fs.writeFileSync(path.join(shared, 'skill-craft', 'SKILL.md'), '---\nname: skill-craft\ndescription: shared v2\n---\nnew rules\n');
  // the agent itself edits one of its own skills in a mirror (agy can) and creates a new one
  fs.appendFileSync(path.join(agentDir, '.agents', 'skills', 'learner-seed', 'SKILL.md'), 'more\n');
  fs.mkdirSync(path.join(agentDir, '.agents', 'skills', 'brand-new'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, '.agents', 'skills', 'brand-new', 'SKILL.md'), '---\nname: brand-new\ndescription: x\n---\nx\n');
  const changed = syncSkillsOut(agentDir, shared, mirrored).sort();
  assert.deepEqual(changed, ['brand-new', 'learner-seed']);
  assert.ok(!fs.existsSync(path.join(agentDir, 'skills', 'skill-craft')), 'no stale copy of the shared skill');
  const back = fs.readFileSync(path.join(agentDir, 'skills', 'learner-seed', 'SKILL.md'), 'utf8');
  assert.match(back, /more/);
  assert.doesNotMatch(back, /Read-only copy/, 'the pointer note is not copied back into the original');
  // the next sync adds exactly one note again
  syncSkillsIn(agentDir, shared);
  assert.equal((fs.readFileSync(path.join(agentDir, '.claude', 'skills', 'learner-seed', 'SKILL.md'), 'utf8').match(/Read-only copy/g) || []).length, 1);
});
