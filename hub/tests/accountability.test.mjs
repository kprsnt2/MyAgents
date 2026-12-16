// Accountability (2026-12-11): the user sent two resumes from the phone without a caption; they went to Learner, and
// Learner, Career and Chief each asked the user to send them again with "@career /improve". Now files follow the
// conversation, agents hand work (with the user's files) to the right agent themselves, and that starts at once.
// Also here: the automatic and the weekly evolve passes are one policy with one clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHub } from '../hub.mjs';
import { inferMode } from '../router.mjs';
import { makeRoot, makeConfig, withChief, waitFor, settled } from './helpers.mjs';

const pdf = (name) => ({ name, data: Buffer.from('%PDF-1.4 fake').toString('base64') });

test('routing: files without a caption follow what the user said before; with nothing to go by, the team lead takes them', () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: withChief(makeConfig()) });
  try {
    const team = hub.rooms.room('team');
    const plan = (text, extra) => hub.conversation.plan(team, text, extra).map((p) => `${p.agent}:${p.kind}${p.mode ? ':' + p.mode : ''}`);
    const files = { hasAttachments: true, fileNames: ['KADASI_AGENTIC_AI.pdf'] };
    assert.deepEqual(plan('', { ...files, context: { text: "Okay, now I want to optimize my resume and I'll share it here" } }), ['career:work:improve']);
    assert.deepEqual(plan('', { ...files, context: { text: '@career /improve' } }), ['career:work:improve'], 'the second file of an album');
    assert.deepEqual(plan('', { ...files, context: { text: '/improve' } }), ['career:work:improve'], 'a mode names its agent');
    assert.deepEqual(plan('', files), ['chief:chat'], 'nothing to go by: the team lead takes it (this used to be Learner)');
    assert.deepEqual(plan('', { ...files, context: { text: 'how is everyone today' } }), ['chief:chat']);
    assert.deepEqual(plan('', { hasAttachments: true, fileNames: ['Prashanth_Resume_2026.pdf'] }), ['career:chat'], 'the file name says what it is');
    assert.deepEqual(plan('@learner', { ...files, context: { text: 'optimize my resume' } }), ['learner:chat'], 'an explicit @mention still wins');
    assert.deepEqual(plan('https://example.org/rag-intro'), ['learner:work:study'], 'links are unchanged');
    assert.equal(inferMode('career', 'optimize my resume'), 'improve', '"optimize" means improve, not a new intake');
    assert.equal(inferMode('career', 'polish my cv'), 'improve');
    assert.equal(inferMode('career', 'here is my resume, take it in'), 'intake');
  } finally {
    hub.stop();
  }
});

test('two PDFs sent without a caption after "optimize my resume" become two Career improve tasks, nothing for Learner', () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: withChief(makeConfig()) });
  try {
    hub.conversation.handleUserMessage('team', "Okay, now I want to optimize my resume and I'll share it here", { via: 'telegram' });
    hub.conversation.handleUserMessage('team', '', { attachments: [pdf('KADASI_AGENTIC_AI.pdf')], via: 'telegram' });
    hub.conversation.handleUserMessage('team', '', { attachments: [pdf('KADASI_DATA.pdf')], via: 'telegram' });
    const career = hub.store.list().filter((t) => t.agent === 'career' && t.kind !== 'chat');
    assert.equal(career.length, 2);
    for (const t of career) {
      assert.equal(t.mode, 'improve');
      assert.match(t.title, /^Improve: KADASI_(AGENTIC_AI|DATA)\.pdf$/);
      assert.match(t.input, /optimize my resume/, "the user's request travels with the files");
      assert.equal(t.attachments.length, 1);
      assert.ok(fs.existsSync(path.join(root, 'agents', 'career', t.attachments[0])));
    }
    assert.equal(hub.store.list().filter((t) => t.agent === 'learner').length, 0, 'nothing went to Learner');
  } finally {
    hub.stop();
  }
});

test("an agent hands the user's request and files to the right agent itself, and it starts at once", async () => {
  const root = makeRoot();
  const cfg = withChief(makeConfig());
  cfg.agents.learner.auto_approve_daily_cap = 0; // over its own limit, and auto-start off: a normal follow-up would wait
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(50);
  try {
    hub.conversation.handleUserMessage('team', '@learner HANDOFF:career please look at this', { attachments: [pdf('cv.pdf')] });
    const t = await waitFor(() => hub.store.list().find((x) => x.agent === 'career' && x.source === 'handoff'), { label: 'hand-off task' });
    assert.equal(t.for_user, true);
    assert.equal(t.proposed_by, 'learner');
    assert.equal(t.mode, 'improve');
    assert.ok(!['proposed', 'parked'].includes(t.status), `started, not ${t.status}`);
    assert.deepEqual(t.attachments, [`inbox/${t.id}/cv.pdf`]);
    assert.ok(fs.existsSync(path.join(root, 'agents', 'career', 'inbox', t.id, 'cv.pdf')), 'the file reached Career');
    assert.ok(hub.rooms.messages('team').some((m) => m.task === t.id && /handed your request to .*Career.*cv\.pdf/.test(m.text)));
    assert.equal(hub.autoApprovedToday('learner'), 0, "not counted against Learner's own daily limit");
    await waitFor(settled(hub, t.id), { label: 'career run' });
  } finally {
    hub.worker.stop();
  }
});

test('hand-offs pass on only what the user sent (inbox/), never other files and never from Bounty', () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: makeConfig() });
  try {
    const dir = hub.agentDir('learner');
    fs.mkdirSync(path.join(dir, 'inbox', 'chat-1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'inbox', 'chat-1', 'cv.pdf'), 'pdf');
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes', 'private.md'), 'notes');
    const problems = [];
    const got = hub.worker.handoffFiles(dir, 'learner', ['inbox/chat-1/cv.pdf', 'notes/private.md', '../career/tracker.json', 'inbox/missing.pdf'], (m) => problems.push(m));
    assert.deepEqual(got.map((f) => f.name), ['cv.pdf']);
    assert.equal(problems.length, 3, problems.join('\n'));
    assert.deepEqual(hub.worker.handoffFiles(dir, 'bounty', ['inbox/chat-1/cv.pdf'], (m) => problems.push(m)), []);
    assert.match(problems[3], /Bounty/);
  } finally {
    hub.stop();
  }
});

test('self-evolution: the weekly slot and the automatic pass are one policy with one clock', () => {
  const root = makeRoot();
  const slot = { id: 'learner-weekly-evolve', enabled: true, every: 'weekly', day: 'sun', at: '20:00', agent: 'learner', mode: 'evolve', only_if_changed: true, title: 'Evolve', input: 'Weekly pass.' };
  const cfg = makeConfig({ evolve: { after_tasks: 3, min_hours: 24 }, schedules: [slot] });
  const hub = createHub({ root, configOverride: cfg });
  try {
    const dir = hub.agentDir('learner');
    const T0 = Date.now() - 2 * 3600000;
    const iso = (ms) => new Date(ms).toISOString();
    const study = (i, at) => {
      const t = hub.store.create({ title: `Study ${i}`, agent: 'learner', mode: 'study', input: `x${i}`, status: 'done' });
      if (at) Object.assign(hub.store.get(t.id), { created_at: iso(at - 2 * 86400000), updated_at: iso(at) }); // active for 2 days
    };
    // A busy agent gets its pass after 3 finished tasks, without waiting for its weekly slot.
    for (const i of [1, 2, 3]) study(i, T0 - 3600000);
    const [ev] = hub.maybeAutoEvolve();
    assert.ok(ev && ev.agent === 'learner');
    hub.store.update(ev.id, (x) => {
      x.status = 'done';
      x.runs = [{ n: 1, finished_at: iso(T0 + 10 * 60000) }];
    });
    hub.store.get(ev.id).created_at = iso(T0);
    for (const f of [path.join(dir, 'lessons.md'), path.join(dir, 'skills', 'learner-seed', 'SKILL.md')]) fs.utimesSync(f, new Date(T0), new Date(T0));
    // The weekly slot shares the clock: right after that pass it is skipped, and later too while nothing is new.
    assert.match(hub.evolveSkipReason('learner', new Date(T0 + 3600000)), /recently/);
    assert.match(hub.evolveSkipReason('learner', new Date(Date.now() + 30 * 3600000)), /nothing new/);
    study(4);
    assert.equal(hub.evolveSkipReason('learner', new Date(Date.now() + 30 * 3600000)), null, 'new work since the last pass: the slot runs');
    // With a weekly slot, the automatic side adds no weekly pass of its own; without one, it does (hired agents).
    hub.store.get(ev.id).created_at = iso(Date.now() - 8 * 86400000);
    cfg.evolve.after_tasks = 50;
    assert.equal(hub.maybeAutoEvolve().length, 0);
    slot.enabled = false;
    assert.deepEqual(hub.maybeAutoEvolve().map((t) => t.agent), ['learner']);
    // Switching self-evolution off for the agent stops both.
    cfg.agents.learner.evolve = { auto: false };
    assert.match(hub.evolveSkipReason('learner'), /switched off/);
  } finally {
    hub.stop();
  }
});
