// The user's choices of 2026-12-11 (evening): no daily limit on the agents' tasks, agy automatically when Claude's
// quota runs out, and agents improve their own setup (manual, modes, skills, lessons) without asking. Bounty's manual
// and the user's standing rules (never submit, send or post for them) stay out of the agents' reach.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createHub } from '../hub.mjs';
import { startServer } from '../server.mjs';
import { claudeSettingsFor } from '../policy.mjs';
import { buildFirstPrompt, loadModes, STANDING_RULES } from '../prompts.mjs';
import { makeRoot, makeConfig, withChief, REAL_ROOT } from './helpers.mjs';

function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(data); } catch { return null; } })() }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('no daily limit: every follow-up starts, and parked ones are released right away', () => {
  const root = makeRoot();
  const cfg = makeConfig({ queue: { paused: true, max_parallel: 2, auto_approve_proposals: true, auto_approve_daily_cap: 'unlimited' } });
  const hub = createHub({ root, configOverride: cfg });
  try {
    assert.equal(hub.dailyCap('learner'), Infinity);
    const made = [];
    for (let i = 0; i < 25; i++) made.push(hub.createTask({ text: `Study topic number ${i} https://example.org/t${i}`, agent: 'learner', mode: 'study', source: 'handoff', proposedBy: 'learner' }));
    assert.deepEqual([...new Set(made.map((t) => t.status))], ['queued'], 'all 25 started, none parked');
    // An older parked task (from when there was a limit) starts on the next scheduler tick.
    const old = hub.store.create({ title: 'Parked one', agent: 'learner', mode: 'study', input: 'https://example.org/old', status: 'parked', source: 'handoff', proposed_by: 'learner', parked_at: new Date().toISOString() });
    assert.ok(hub.releaseParked().some((t) => t.id === old.id));
    assert.equal(hub.store.get(old.id).status, 'queued');
    // A number still works for an agent that should keep a limit.
    cfg.agents.career.auto_approve_daily_cap = 0;
    assert.equal(hub.dailyCap('career'), 0);
  } finally {
    hub.stop();
  }
});

test('Settings: the daily limit can be saved as "unlimited" (empty field or -1)', async () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: makeConfig() });
  const srv = await startServer({ root, hub, port: 0, open: false, quiet: true });
  const auth = { 'x-hub-token': srv.token, 'content-type': 'application/json' };
  try {
    for (const [value, saved] of [['unlimited', 'unlimited'], [-1, 'unlimited'], [30, 30], [999, 200]]) {
      const r = await request(srv.port, { method: 'POST', path: '/api/config', headers: auth, body: { queue: { auto_approve_daily_cap: value } } });
      assert.equal(r.status, 200);
      assert.equal(hub.config().queue.auto_approve_daily_cap, saved, String(value));
    }
    const agy = await request(srv.port, { method: 'POST', path: '/api/config', headers: auth, body: { queue: { on_claude_limit: 'agy' } } });
    assert.equal(agy.json.queue.on_claude_limit, 'agy');
  } finally {
    await srv.close();
  }
});

test('own setup: agents edit their manual, modes, skills and lessons without a check; Bounty keeps its manual locked', () => {
  const agents = { learner: { dir: 'agents/learner' }, bounty: { dir: 'agents/bounty' } };
  const learner = claudeSettingsFor('learner', { claude: { allow: ['Read'], deny: [] } }, REAL_ROOT, agents).permissions;
  for (const p of ['./AGENTS.md', './CLAUDE.md', './modes.md', './lessons.md', './skills/**']) {
    assert.ok(learner.allow.includes(`Edit(${p})`) && learner.allow.includes(`Write(${p})`), p);
    assert.ok(!learner.deny.includes(`Edit(${p})`), p);
  }
  assert.ok(learner.deny.includes('Edit(./.claude/**)'), 'the skill mirrors stay the hub\'s');
  const bounty = claudeSettingsFor('bounty', { claude: { allow: [], deny: [], guard: 'hub/guards/bounty-guard.mjs' } }, REAL_ROOT, agents).permissions;
  for (const p of ['./AGENTS.md', './CLAUDE.md', './modes.md']) {
    assert.ok(bounty.deny.includes(`Edit(${p})`) && bounty.deny.includes(`Write(${p})`), `Bounty: ${p} locked`);
    assert.ok(!bounty.allow.includes(`Edit(${p})`), p);
  }
  assert.ok(bounty.allow.includes('Edit(./skills/**)'), 'Bounty still improves its skills');
});

test('prompts: agents are told they may improve their manual (Bounty is not), and the standing rules are always there', () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: withChief(makeConfig()) });
  try {
    const task = { id: 't1', input: 'Study this', attachments: [], context: '', parent: null };
    const mode = loadModes(path.join(root, 'agents', 'learner')).find((m) => m.key === 'study');
    const forLearner = buildFirstPrompt({ task, agentKey: 'learner', agentCfg: hub.config().agents.learner, mode, meText: '', runner: 'claude' });
    assert.match(forLearner, /improve it yourself/);
    assert.match(forLearner, /mode prompts \(modes\.md\) are yours to improve/);
    const forBounty = buildFirstPrompt({ task, agentKey: 'bounty', agentCfg: { name: 'Bounty', claude: { guard: 'hub/guards/bounty-guard.mjs' } }, mode, meText: '', runner: 'claude' });
    assert.match(forBounty, /only the user edits it/);
    assert.doesNotMatch(forBounty, /yours to improve/);
    for (const p of [forLearner, forBounty]) {
      assert.match(p, /## Standing rules/);
      assert.ok(p.includes(STANDING_RULES[0]), 'autonomous do-anything standing rule is present');
    }
    // and in chat
    hub.conversation.handleUserMessage('team', '@learner hello');
    const chat = hub.store.list().find((t) => t.kind === 'chat' && t.agent === 'learner');
    const chatPrompt = hub.conversation.buildChatPrompt(hub.store.get(chat.id), { isResume: false });
    assert.match(chatPrompt, /## Standing rules/);
    assert.match(chatPrompt, /improve your own manual/);
  } finally {
    hub.stop();
  }
});
