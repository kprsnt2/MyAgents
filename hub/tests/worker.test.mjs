import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHub } from '../hub.mjs';
import { snapshot, diffSnapshots } from '../worker.mjs';
import { makeRoot, makeConfig, waitFor, settled } from './helpers.mjs';

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('full lifecycle with the claude runner: run, files, usage, skills mirror, resume on reply', async () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: makeConfig() });
  hub.worker.start(50);
  try {
    const t = hub.createTask({ text: 'https://example.org/rag-intro please study' });
    assert.equal(t.agent, 'learner');
    assert.equal(t.mode, 'study');
    const done = await waitFor(settled(hub, t.id), { label: 'first run' });
    assert.equal(done.status, 'done', JSON.stringify(done.messages));
    assert.equal(done.runs.length, 1);
    assert.ok(done.session_id && /^[0-9a-f-]{36}$/.test(done.session_id), 'claude session id pre-assigned');
    assert.equal(done.cost_usd, 0.0123);
    assert.ok(done.files.includes('notes/fake.md'), `files: ${done.files}`);
    const agentMsg = done.messages.find((m) => m.role === 'agent');
    assert.equal(agentMsg.text, 'I studied it. Open notes/fake.md first.', 'STATUS line stripped');
    assert.equal(done.runs[0].denials[0].tool, 'Bash');

    const agentDir = path.join(root, 'agents', 'learner');
    const first = readJson(path.join(agentDir, '.fake-last-run.json'));
    assert.equal(first.resume, false);
    assert.ok(first.args.includes('--settings') && first.args.includes('--setting-sources'));
    assert.equal(first.args[first.args.indexOf('--permission-mode') + 1], 'auto');
    assert.equal(first.args[first.args.indexOf('--permission-prompts') + 1], 'none');
    assert.match(first.prompt, /Test user who loves RAG/);
    assert.match(first.prompt, /https:\/\/example\.org\/rag-intro/);
    // the generated policy lets the agent improve its own manual (the user's choice, 2026-12-11)
    const settingsFile = first.args[first.args.indexOf('--settings') + 1];
    const policy = readJson(settingsFile);
    assert.ok(policy.permissions.allow.includes('Edit(./AGENTS.md)'));
    assert.ok(!policy.permissions.deny.includes('Edit(./AGENTS.md)'));
    assert.ok(!settingsFile.startsWith(agentDir), 'policy lives outside the agent folder');
    // skills mirrored for both CLIs (agent + shared)
    for (const mirror of ['.claude/skills', '.agents/skills']) {
      assert.ok(fs.existsSync(path.join(agentDir, mirror, 'learner-seed', 'SKILL.md')));
      assert.ok(fs.existsSync(path.join(agentDir, mirror, 'skill-craft', 'SKILL.md')));
    }
    // usage captured from the stream
    assert.equal(hub.usage.get().claude.five_hour.utilization, 0.42);
    // backups of key files
    assert.ok(fs.readdirSync(path.join(root, 'data', 'backups', 'learner')).length >= 1);

    // reply → same session resumed
    hub.store.update(t.id, (x) => {
      x.messages.push({ role: 'user', text: 'Make it shorter please', at: new Date().toISOString() });
      x.status = 'queued';
    });
    const second = await waitFor(() => {
      const x = hub.store.get(t.id);
      return x.runs.length === 2 && !['queued', 'running'].includes(x.status) ? x : null;
    }, { label: 'second run' });
    assert.equal(second.status, 'done');
    const run2 = readJson(path.join(agentDir, '.fake-last-run.json'));
    assert.equal(run2.resume, true);
    assert.equal(run2.args[run2.args.indexOf('--resume') + 1], done.session_id);
    assert.match(run2.prompt, /Make it shorter please/);
    assert.doesNotMatch(run2.prompt, /Test user who loves RAG/, 'follow-ups do not resend the whole brief');
    assert.ok(Math.abs(second.cost_usd - 0.0246) < 1e-9);
  } finally {
    hub.stop();
  }
});

test('needs-input status, outbox proposals and mirror-made skills', async () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: makeConfig() });
  hub.worker.start(50);
  try {
    const t = hub.createTask({ text: 'ASK PROPOSE MIRRORSKILL explain embeddings', agent: 'learner', mode: 'chat' });
    const done = await waitFor(settled(hub, t.id), { label: 'run' });
    assert.equal(done.status, 'needs_you');
    assert.equal(done.needs, 'input');
    const proposals = hub.store.list().filter((x) => x.parent === t.id);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].status, 'proposed');
    assert.equal(proposals[0].agent, 'learner');
    assert.equal(proposals[0].mode, 'study');
    assert.equal(proposals[0].source, 'handoff');
    const agentDir = path.join(root, 'agents', 'learner');
    assert.deepEqual(fs.readdirSync(path.join(agentDir, 'outbox')).filter((f) => f.endsWith('.json')), [], 'outbox emptied');
    assert.ok(fs.existsSync(path.join(agentDir, 'skills', 'mirror-made', 'SKILL.md')), 'skill written in a mirror is copied back');
    const acts = hub.store.readActivity(t.id, 1);
    assert.ok(acts.some((a) => a.kind === 'tool_error' && /bad\.json/.test(a.detail)), 'invalid proposal reported');
    // proposals don't run until approved
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(hub.store.get(proposals[0].id).status, 'proposed');
  } finally {
    hub.stop();
  }
});

test('failures: crash without result, error result, missing binary, disallowed runner', async () => {
  const root = makeRoot();
  const cfg = makeConfig();
  cfg.agents.career.runners_allowed = ['claude'];
  cfg.queue.auto_continue = false; // plain failure handling (automatic continues are tested in autonomy.test)
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(50);
  try {
    const crash = hub.createTask({ text: 'CRASH now', agent: 'learner', mode: 'chat' });
    const c = await waitFor(settled(hub, crash.id), { label: 'crash' });
    assert.equal(c.status, 'failed');
    assert.match(c.messages.at(-1).text, /fake crash/);

    const err = hub.createTask({ text: 'FAILRESULT', agent: 'learner', mode: 'chat' });
    const e = await waitFor(settled(hub, err.id), { label: 'error result' });
    assert.equal(e.status, 'failed');
    assert.match(e.messages.at(-1).text, /error_max_budget_usd/);

    assert.throws(() => hub.createTask({ text: 'x', agent: 'career', mode: 'chat', runner: 'agy' }), /not allowed/);
  } finally {
    hub.stop();
  }

  const cfg2 = makeConfig();
  cfg2.runners.claude = { bin: 'definitely-not-a-real-binary-xyz' };
  const hub2 = createHub({ root: makeRoot(), configOverride: cfg2 });
  hub2.worker.start(50);
  try {
    const t = hub2.createTask({ text: 'hello', agent: 'learner', mode: 'chat' });
    const x = await waitFor(settled(hub2, t.id), { label: 'missing binary' });
    assert.equal(x.status, 'failed');
    assert.match(x.messages.at(-1).text, /Could not start/);
  } finally {
    hub2.stop();
  }
});

test('agy runner: prompt as -p argument, conversation id captured and reused', async () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: makeConfig() });
  hub.worker.start(50);
  try {
    const t = hub.createTask({ text: 'ASK study tokenizers', agent: 'learner', mode: 'study', runner: 'agy' });
    const done = await waitFor(settled(hub, t.id), { label: 'agy run' });
    assert.equal(done.status, 'needs_you', JSON.stringify(done.messages));
    assert.equal(done.session_runner, 'agy');
    assert.equal(done.session_id, '7f1c2b9e-0000-4000-8000-agyconversation');
    assert.ok(done.files.includes('agy-note.md'));
    assert.equal(done.messages.find((m) => m.role === 'agent').text, 'Done by agy.');
    const acts = hub.store.readActivity(t.id, 1);
    assert.ok(acts.some((a) => a.kind === 'tool' && a.name === 'write_file' && a.detail === 'agy-note.md'), 'tool path shown relative to the workspace');

    hub.store.update(t.id, (x) => {
      x.messages.push({ role: 'user', text: 'continue', at: new Date().toISOString() });
      x.status = 'queued';
    });
    await waitFor(() => hub.store.get(t.id).runs.length === 2 && hub.store.get(t.id).status !== 'running' && hub.store.get(t.id).status !== 'queued', { label: 'agy resume' });
    const last = readJson(path.join(root, 'agents', 'learner', '.fake-agy-last-run.json'));
    assert.equal(last.args[last.args.indexOf('--conversation') + 1], '7f1c2b9e-0000-4000-8000-agyconversation');
    assert.equal(last.args.at(-2), '-p');
  } finally {
    hub.stop();
  }
});

test('cancel kills the run; usage gate holds the queue', async () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: makeConfig() });
  hub.worker.start(50);
  try {
    const t = hub.createTask({ text: 'SLEEP for a while', agent: 'learner', mode: 'chat' });
    await waitFor(() => hub.store.get(t.id).status === 'running' && hub.worker.running.has(t.id) && hub.worker.running.get(t.id).child, { label: 'running' });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(hub.worker.cancel(t.id));
    const c = await waitFor(settled(hub, t.id), { label: 'cancelled' });
    assert.equal(c.status, 'cancelled');

    hub.usage.updateClaude({ five_hour: { utilization: 0.97, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, seven_day: { utilization: 0.1 } });
    const held = hub.createTask({ text: 'should wait', agent: 'learner', mode: 'chat' });
    await waitFor(() => hub.store.get(held.id).hold_reason, { label: 'hold reason' });
    assert.equal(hub.store.get(held.id).status, 'queued');
    assert.match(hub.store.get(held.id).hold_reason, /5-hour usage at 97%/);
  } finally {
    hub.stop();
  }
});

test('snapshot diff detects new and changed files and treats cloned repos as one entry', () => {
  const root = makeRoot();
  const dir = path.join(root, 'agents', 'learner');
  fs.mkdirSync(path.join(dir, 'programs', 'x', 'src', '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'programs', 'x', 'src', 'a.js'), '1');
  const before = snapshot(dir);
  fs.writeFileSync(path.join(dir, 'new.md'), 'n');
  fs.appendFileSync(path.join(dir, 'lessons.md'), '- more\n');
  fs.writeFileSync(path.join(dir, 'programs', 'x', 'src', 'b.js'), '2');
  const { changed } = diffSnapshots(before, snapshot(dir));
  assert.deepEqual(changed, ['lessons.md', 'new.md']);
  assert.ok(before.has('programs/x/src/'));
});
