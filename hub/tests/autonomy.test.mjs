import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHub } from '../hub.mjs';
import { duplicateReason, normalizeUrl } from '../lib/dedupe.mjs';
import { writeAgentFeedback } from '../snapshot.mjs';
import { makeRoot, makeConfig, waitFor, settled } from './helpers.mjs';

const yesterday = () => new Date(Date.now() - 86400000).toISOString();

test('proposals: start on their own, duplicates rejected, over the daily limit parked until it resets', async () => {
  const root = makeRoot();
  const cfg = makeConfig({ queue: { paused: false, max_parallel: 2, auto_approve_proposals: true, auto_approve_daily_cap: 2, max_parked_per_agent: 2 } });
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  const proposalsBy = () => hub.store.list().filter((t) => t.source === 'handoff');
  const team = () => hub.rooms.messages('team', { limit: 300 });
  const propose = async (word) => {
    const t = hub.createTask({ text: `PROPOSE:${word} go`, agent: 'learner', mode: 'chat' });
    await waitFor(settled(hub, t.id), { label: `run proposing ${word}` });
    return t;
  };
  try {
    const a = await propose('alpha');
    const p1 = await waitFor(() => proposalsBy().find((t) => /alpha/.test(t.input)), { label: 'first proposal' });
    assert.equal(p1.auto_approved, true);
    assert.ok(p1.auto_approved_at);
    assert.notEqual(p1.status, 'proposed', 'follow-ups run without a click');
    assert.ok(team().some((m) => m.task === p1.id && /started automatically/.test(m.text)));
    assert.ok(a);

    // the same link again (tracking parameters differ) is a duplicate and is rejected directly
    const b = await propose('alpha');
    assert.equal(proposalsBy().filter((t) => /alpha/.test(t.input)).length, 1, 'duplicate not created');
    assert.ok(hub.store.readActivity(b.id, 1).some((e) => /Skipped a duplicate proposal/.test(e.text || '')));
    assert.equal(hub.store.get(b.id).runs[0].rejected[0].why, 'duplicate', 'recorded on the run for feedback');
    assert.ok(!team().some((m) => m.kind === 'proposal'), 'nothing is put in front of the user');

    // the agent learns about it: state/feedback.md lists the rejected proposal
    const dir = path.join(root, 'agents', 'learner');
    writeAgentFeedback(hub, 'learner', dir);
    const feedback = fs.readFileSync(path.join(dir, 'state', 'feedback.md'), 'utf8');
    assert.match(feedback, /Proposals rejected/);
    assert.match(feedback, /"Next: alpha" \(duplicate\)/);

    // daily limit 2: beta fits; gamma and delta are parked (no approval click), one summary message
    await propose('beta');
    await propose('gamma');
    await propose('delta');
    const beta = await waitFor(() => proposalsBy().find((t) => /beta/.test(t.input)));
    const gamma = await waitFor(() => proposalsBy().find((t) => /gamma/.test(t.input)));
    const delta = await waitFor(() => proposalsBy().find((t) => /delta/.test(t.input)));
    assert.equal(beta.auto_approved, true);
    assert.equal(gamma.status, 'parked');
    assert.equal(delta.status, 'parked');
    assert.equal(gamma.cap_reached, true);
    const notes = team().filter((m) => m.parked_by === 'learner');
    assert.equal(notes.length, 1, 'one message per agent and day, updated in place');
    assert.match(notes[0].text, /2 more follow-ups are parked/);
    assert.match(notes[0].text, /Nothing to do for you/);

    // backlog full (2 parked): the next one is dropped, not shown to the user
    const e = await propose('epsilon');
    assert.ok(!proposalsBy().some((t) => /epsilon/.test(t.input)));
    assert.ok(hub.store.readActivity(e.id, 1).some((x) => /Dropped proposal/.test(x.text || '')));

    // parked tasks wait while the limit is used up…
    await new Promise((r) => setTimeout(r, 200));
    hub.releaseParked();
    assert.equal(hub.store.get(gamma.id).status, 'parked');
    // …and start on their own once it resets (a new day)
    for (const t of hub.store.list().filter((x) => x.auto_approved)) hub.store.update(t.id, { auto_approved_at: yesterday(), created_at: yesterday() });
    const started = hub.releaseParked();
    assert.deepEqual(started.map((t) => t.id).sort(), [gamma.id, delta.id].sort());
    assert.ok(['queued', 'running', 'done'].includes(hub.store.get(gamma.id).status));
    assert.equal(hub.store.get(gamma.id).auto_approved, true);
    assert.ok(team().some((m) => /Daily limits reset: 2 parked follow-ups started/.test(m.text)));
    await waitFor(settled(hub, gamma.id), { label: 'released task runs' });

    // the user can also run a parked task right away
    const extra = hub.store.create({ title: 'Parked by hand', agent: 'learner', mode: 'study', input: 'https://example.org/z', status: 'parked', source: 'handoff', proposed_by: 'learner' });
    hub.taskAction(extra.id, 'approve');
    assert.notEqual(hub.store.get(extra.id).status, 'parked');
  } finally {
    hub.stop();
  }
});

test('duplicate rules: same link, near-identical title, same site section; new work is not a duplicate', () => {
  const t = (title, input, mode = 'study') => ({ agent: 'learner', mode, title, input });
  // calibrated on the real history (2026-12-11)
  assert.ok(duplicateReason(t('Study: KIVI / KVQuant KV-cache quantization', 'KIVI KV cache quantization paper (arXiv)'), t('Study: KIVI / KVQuant (KV cache quantization)', 'https://arxiv.org/abs/2402.02750')));
  assert.ok(duplicateReason(t('Study: Hamel evals FAQ (error analysis)', 'https://hamel.dev/blog/posts/evals-faq/'), t('Study: Hamel Husain evals FAQ', 'https://hamel.dev/blog/posts/evals-faq/what-are-llm-evals.html')));
  assert.ok(duplicateReason(t('Study: Hamel Husain LLM-as-judge guide', 'https://hamel.dev/blog/posts/llm-judge/'), t('Study: Hamel, Using LLM-as-a-Judge', 'https://hamel.dev/blog/posts/llm-judge/index.html')));
  assert.ok(duplicateReason(t('Study: a paper', 'https://arxiv.org/pdf/2302.01318v2'), t('Study: other title', 'https://arxiv.org/abs/2302.01318')));
  // different work
  assert.equal(duplicateReason(t('Study: Fast-dLLM v1 (training-free dLLM acceleration, DualCache)', 'https://arxiv.org/abs/2505.22618'), t('Study: Fast-dLLM v2 (block diffusion from AR)', 'https://arxiv.org/abs/2509.26328')), null);
  assert.equal(duplicateReason(t('Study: KVQuant (KV cache quantization for long context)', 'https://arxiv.org/abs/2401.18079'), t('Study: KIVI / KVQuant (KV cache quantization)', 'https://arxiv.org/abs/2402.02750')), null);
  assert.equal(duplicateReason(t('Study: vLLM quantization docs', 'https://docs.vllm.ai/en/latest/features/quantization/'), t('Study: vLLM docs on prefix caching', 'https://docs.vllm.ai/en/latest/')), null, 'a docs root is not "the same section"');
  // recurring modes only match identical requests; other agents and modes never match
  assert.equal(duplicateReason(t('Find: remote AI roles', 'remote AI roles, 100k+', 'find'), t('Find: remote AI roles', 'remote AI roles, 70k+', 'find')), null);
  assert.equal(duplicateReason(t('Apply: Acme', 'https://boards.greenhouse.io/acme/jobs/1', 'apply'), t('Tune: Acme', 'https://boards.greenhouse.io/acme/jobs/1', 'tune')), null);
  assert.equal(normalizeUrl('https://www.Example.org/a/b/?utm_source=x').key, 'example.org/a/b');
});

test('right before a proposed task starts, a repeat of finished work is skipped', async () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: makeConfig() });
  try {
    const done = hub.store.create({ title: 'Study: KIVI / KVQuant (KV cache quantization)', agent: 'learner', mode: 'study', input: 'https://arxiv.org/abs/2402.02750', status: 'done', source: 'handoff' });
    // queued before the dedupe existed (or approved by hand): it must not run again
    const repeat = hub.store.create({ title: 'Study: KIVI / KVQuant KV-cache quantization', agent: 'learner', mode: 'study', input: 'KIVI KV cache quantization paper (arXiv)', status: 'queued', source: 'handoff' });
    const fresh = hub.store.create({ title: 'Study: SGLang HiCache', agent: 'learner', mode: 'study', input: 'https://docs.sglang.ai/hicache', status: 'queued', source: 'handoff' });
    hub.worker.start(40);
    const r = await waitFor(settled(hub, repeat.id), { label: 'repeat skipped' });
    assert.equal(r.status, 'dismissed');
    assert.equal(r.duplicate_of, done.id);
    assert.equal(r.runs.length, 0, 'it never ran');
    assert.match(r.messages.at(-1).text, /Skipped before it started/);
    const f = await waitFor(settled(hub, fresh.id), { label: 'new work runs' });
    assert.equal(f.status, 'done');
  } finally {
    hub.stop();
  }
});

test('asking: a go-ahead means finish (asking again closes the task); questions per task are limited', async () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: makeConfig() });
  hub.worker.start(40);
  try {
    // the agent asks for approval, the user clicks Approve, the agent asks again → closed as done
    const t = hub.createTask({ text: 'ALWAYSASK tailor this', agent: 'career', mode: 'chat' });
    const first = await waitFor(settled(hub, t.id), { label: 'first ask' });
    assert.equal(first.status, 'needs_you');
    assert.equal(first.needs, 'approval');
    hub.taskAction(t.id, 'approve');
    assert.equal(hub.store.get(t.id).messages.at(-1).approval, true);
    const second = await waitFor(() => {
      const x = hub.store.get(t.id);
      return x.runs.length === 2 && !['queued', 'running'].includes(x.status) ? x : null;
    }, { label: 'second run' });
    assert.equal(second.status, 'done', 'not another approval request');
    assert.equal(second.runs[1].auto_closed, 'approved');
    assert.match(second.messages.at(-1).text, /Closed automatically: you had already said go ahead/);
    const run2 = JSON.parse(fs.readFileSync(path.join(root, 'agents', 'career', '.fake-last-run.json'), 'utf8'));
    assert.match(run2.prompt, /The user approved in the hub: go ahead/);
    assert.match(run2.prompt, /Don't ask about the same points again/);
    assert.ok(hub.rooms.messages('team').some((m) => m.kind === 'report' && m.task === t.id && /Closed automatically/.test(m.text)));

    // real answers are fine, but the third question in one task closes it (limit 2)
    fs.rmSync(path.join(root, 'agents', 'learner', '.fake-always-ask'), { force: true });
    const q = hub.createTask({ text: 'ALWAYSASK plan my week', agent: 'learner', mode: 'chat' });
    await waitFor(settled(hub, q.id), { label: 'ask 1' });
    assert.equal(hub.store.get(q.id).status, 'needs_you');
    hub.replyToTask(q.id, 'I have 5 hours a week');
    await waitFor(() => (hub.store.get(q.id).runs.length === 2 && settled(hub, q.id)()) || null, { label: 'ask 2' });
    assert.equal(hub.store.get(q.id).status, 'needs_you', 'a second question is allowed');
    hub.replyToTask(q.id, 'Mornings work best');
    const third = await waitFor(() => (hub.store.get(q.id).runs.length === 3 && settled(hub, q.id)()) || null, { label: 'ask 3' });
    assert.equal(third.status, 'done');
    assert.equal(third.runs[2].auto_closed, 'asks');
    assert.match(third.messages.at(-1).text, /that was question 3 in this task \(limit 2\)/);
  } finally {
    hub.stop();
  }
});

test('limits: runs stopped by a limit continue on their own when it resets (bounded)', async () => {
  const root = makeRoot();
  const cfg = makeConfig();
  cfg.agents.learner.max_minutes = 0.03; // ~2 s per run, to hit the time limit quickly
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  const runsOf = (id, n) => () => {
    const x = hub.store.get(id);
    return x.runs.length >= n && !['queued', 'running'].includes(x.status) ? x : null;
  };
  try {
    // budget per run: continues in a fresh run right away, which finishes
    const b = hub.createTask({ text: 'FAILRESULT big job', agent: 'career', mode: 'chat' });
    const bd = await waitFor(runsOf(b.id, 2), { label: 'budget stop continued' });
    assert.equal(bd.status, 'done');
    assert.equal(bd.auto_continues, 1);
    assert.equal(bd.runs[0].limit, 'budget');
    assert.match(bd.messages.find((m) => m.role === 'system').text, /hit its budget for one run, so it continues on its own in a fresh run right away \(1 of 2\)/);
    const resumed = JSON.parse(fs.readFileSync(path.join(root, 'agents', 'career', '.fake-last-run.json'), 'utf8'));
    assert.equal(resumed.resume, true, 'it continues the same session');
    assert.match(resumed.prompt, /The limit has reset: continue the task from where you stopped/);
    assert.ok(hub.rooms.messages('team').some((m) => m.task === b.id && /continues on its own/.test(m.text)));

    // …but not forever: after 2 automatic continues it stops and waits for a Retry
    const f = hub.createTask({ text: 'ALWAYSFAIL huge job', agent: 'career', mode: 'chat' });
    const fd = await waitFor(runsOf(f.id, 3), { label: 'gives up after 2 continues' });
    assert.equal(fd.status, 'failed');
    assert.equal(fd.runs.length, 3);
    assert.match(fd.messages.at(-1).text, /already continued 2 times on its own/);
    fs.rmSync(path.join(root, 'agents', 'career', '.fake-always-fail'), { force: true });
    hub.taskAction(f.id, 'retry');
    assert.equal(hub.store.get(f.id).auto_continues, 0, 'a manual retry resets the counter');
    assert.equal((await waitFor(runsOf(f.id, 4), { label: 'retried' })).status, 'done');

    // time limit per run
    const s = hub.createTask({ text: 'SLEEP study a long course', agent: 'learner', mode: 'chat' });
    const sd = await waitFor(runsOf(s.id, 2), { label: 'time limit continued', timeout: 30000 });
    assert.equal(sd.status, 'done');
    assert.equal(sd.runs[0].limit, 'time');
    assert.ok(sd.messages.some((m) => m.role === 'system' && /minute limit for one run.*continues on its own/.test(m.text)));

    // usage limit mid-run: waits until the window resets, then continues
    const u = hub.createTask({ text: 'USAGELIMIT study', agent: 'career', mode: 'chat' });
    const held = await waitFor(() => {
      const x = hub.store.get(u.id);
      return x.runs.length === 1 && x.status === 'queued' && x.not_before && x.hold_reason ? x : null;
    }, { label: 'usage stop held' });
    assert.ok(Date.parse(held.not_before) > Date.now() + 30 * 60000, 'until the window resets');
    assert.match(held.hold_reason, /Continues on its own after/);
    hub.store.update(u.id, { not_before: new Date(Date.now() - 1000).toISOString() }); // the window reset
    const ud = await waitFor(runsOf(u.id, 2), { label: 'continued after reset' });
    assert.equal(ud.status, 'done');
  } finally {
    hub.stop();
  }
});

test('a hub restart: running work continues on its own; limit-only proposals from older versions get parked', () => {
  const root = makeRoot();
  const cfg = makeConfig({ queue: { paused: false, max_parallel: 2, auto_approve_proposals: true } });
  const hub = createHub({ root, configOverride: cfg });
  const t = hub.store.create({ title: 'Long study', agent: 'learner', mode: 'study', input: 'x', status: 'running' });
  const old = hub.store.create({ title: 'Waited for a click', agent: 'learner', mode: 'study', input: 'y', status: 'proposed', source: 'handoff', proposed_by: 'learner', cap_reached: true });
  const real = hub.store.create({ title: 'A real proposal', agent: 'learner', mode: 'study', input: 'z', status: 'proposed', source: 'handoff', proposed_by: 'learner' });
  hub.stop();
  const hub2 = createHub({ root, configOverride: cfg });
  try {
    const x = hub2.store.get(t.id);
    assert.equal(x.status, 'queued');
    assert.equal(x.auto_continues, 1);
    assert.match(x.messages.at(-1).text, /continues on its own \(1 of 2\)/);
    assert.equal(hub2.store.get(old.id).status, 'parked');
    assert.equal(hub2.store.get(old.id).parked_at, hub2.store.get(old.id).created_at);
    assert.equal(hub2.store.get(real.id).status, 'proposed', 'only limit-only proposals change');
  } finally {
    hub2.stop();
  }
});

test('self-evolution: every agent gets an automatic evolve pass when it has new lessons', () => {
  const root = makeRoot();
  const cfg = makeConfig({ evolve: { after_tasks: 2, min_hours: 0 } });
  const hub = createHub({ root, configOverride: cfg });
  try {
    const evolves = (agent) => hub.store.list().filter((t) => t.agent === agent && t.mode === 'evolve');
    hub.store.create({ title: 'Study 1', agent: 'learner', mode: 'study', input: 'a', status: 'done' });
    assert.equal(hub.maybeAutoEvolve().length, 0, 'not yet: one task');
    hub.store.create({ title: 'Study 2', agent: 'learner', mode: 'study', input: 'b', status: 'done' });
    const made = hub.maybeAutoEvolve();
    assert.deepEqual(made.map((t) => t.agent), ['learner'], 'career had no activity');
    const ev = made[0];
    assert.equal(ev.mode, 'evolve');
    assert.equal(ev.source, 'auto');
    assert.equal(ev.priority, -1, 'real work goes first');
    assert.match(ev.input, /2 finished tasks/);
    assert.ok(hub.rooms.messages('team').some((m) => m.task === ev.id && /picked up .*on its own/.test(m.text)));
    assert.equal(hub.maybeAutoEvolve().length, 0, 'one at a time');
    assert.equal(evolves('learner').length, 1);

    // per-agent switch
    hub.store.update(ev.id, { status: 'done' });
    cfg.agents.career.evolve = { auto: false };
    for (const i of [1, 2, 3]) hub.store.create({ title: `Tune ${i}`, agent: 'career', mode: 'tune', input: `c${i}`, status: 'done' });
    assert.equal(hub.maybeAutoEvolve().filter((t) => t.agent === 'career').length, 0, 'switched off for career');

    // weekly when active, even with few tasks: last pass 8 days ago + 1 new task
    hub.store.update(ev.id, { created_at: new Date(Date.now() - 8 * 86400000).toISOString() });
    hub.store.create({ title: 'Study 3', agent: 'learner', mode: 'study', input: 'c', status: 'done' });
    cfg.evolve.after_tasks = 50;
    assert.deepEqual(hub.maybeAutoEvolve().map((t) => t.agent), ['learner']);
  } finally {
    hub.stop();
  }
});

test('Claude usage limit: ask once, then continue on agy (or wait)', async () => {
  const root = makeRoot();
  const cfg = makeConfig();
  cfg.agents.career.runners_allowed = ['claude']; // a Claude-only agent (like Bounty)
  const hub = createHub({ root, configOverride: cfg });
  hub.usage.updateClaude({ five_hour: { utilization: 0.97, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, seven_day: { utilization: 0.2 } });
  hub.worker.start(40);
  const usageMsgs = () => hub.rooms.messages('team').filter((m) => m.kind === 'usage');
  try {
    const t = hub.createTask({ text: 'study tokenizers please', agent: 'learner', mode: 'chat' });
    const c = hub.createTask({ text: 'review my resume', agent: 'career', mode: 'chat' });
    await waitFor(() => usageMsgs().length === 1, { label: 'question posted' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(usageMsgs().length, 1, 'asked only once per usage window');
    assert.match(usageMsgs()[0].text, /Continue on \*\*agy/);
    assert.match(usageMsgs()[0].text, /if you don't choose, everything continues on its own when the window resets/);
    assert.equal(hub.store.get(t.id).status, 'queued');
    assert.equal(hub.usageHoldState().decision, null);

    hub.decideUsage('agy', { always: true });
    const done = await waitFor(settled(hub, t.id), { label: 'runs on agy' });
    assert.equal(done.session_runner, 'agy');
    assert.equal(done.runner, 'agy');
    assert.ok(fs.existsSync(path.join(root, 'agents', 'learner', '.fake-agy-last-run.json')));
    assert.equal(hub.config().queue.on_claude_limit, 'agy', '"always" is saved');
    assert.equal(usageMsgs()[0].hold.decision, 'agy', 'the question shows the decision');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(hub.store.get(c.id).status, 'queued', 'Claude-only agents keep waiting');
    assert.match(hub.store.get(c.id).hold_reason, /usage/);
    assert.throws(() => hub.decideUsage('maybe'), /Choose/);

    // when the window resets, the held work continues by itself (no click needed)
    hub.usage.updateClaude({ five_hour: { utilization: 0.97, resetsAt: Math.floor(Date.now() / 1000) - 5 }, seven_day: { utilization: 0.2 } });
    const resumed = await waitFor(settled(hub, c.id), { label: 'continues after the reset' });
    assert.equal(resumed.status, 'done');
    assert.equal(resumed.session_runner, 'claude');
  } finally {
    hub.stop();
  }
});
