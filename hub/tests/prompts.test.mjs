import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseModes, parseStatus, buildFirstPrompt, buildFollowupPrompt, isBareApproval, STATUS_PROTOCOL } from '../prompts.mjs';
import { REAL_ROOT } from './helpers.mjs';

test('parseModes reads every default agent modes.md', () => {
  for (const agent of ['chief', 'scout', 'maker', 'buzz']) {
    const modes = parseModes(fs.readFileSync(path.join(REAL_ROOT, 'agents', agent, 'modes.md'), 'utf8'));
    assert.ok(modes.length >= 3, `${agent} has modes`);
    for (const m of modes) {
      assert.match(m.key, /^[a-z][a-z-]*$/);
      assert.ok(m.label && m.hint, `${agent}/${m.key} has label and hint`);
      assert.ok(m.template.includes('{{input}}'), `${agent}/${m.key} uses {{input}}`);
    }
    assert.ok(modes.some((m) => m.key === 'chat') && modes.some((m) => m.key === 'evolve'));
  }
});

test('parseStatus finds the last STATUS line and strips it', () => {
  assert.deepEqual(parseStatus('Report\n\nSTATUS: done'), { status: 'done', needs: null, text: 'Report', found: true });
  const q = parseStatus('Two questions?\n**STATUS: needs-input**');
  assert.equal(q.status, 'needs_you');
  assert.equal(q.needs, 'input');
  assert.equal(parseStatus('ok\nSTATUS: needs-approval\n').needs, 'approval');
  const none = parseStatus('No status line at all');
  assert.equal(none.status, 'done');
  assert.equal(none.found, false);
  assert.equal(parseStatus('STATUS: done\nmore\nSTATUS: needs-input').needs, 'input');
});

test('first prompt includes manual pointer, me.md, mode template and protocol', () => {
  const mode = { key: 'study', label: 'Study', template: 'Study this:\n{{input}}\nWrite digests/{{date}}-x.md' };
  const p = buildFirstPrompt({
    task: { id: 't1', input: 'https://example.org/rag', attachments: ['inbox/t1/cv.pdf'], parent: 't0', why: 'next lesson' },
    agentKey: 'learner',
    agentCfg: { name: 'Learner' },
    mode,
    meText: 'I am a test user',
    runner: 'claude',
  });
  assert.match(p, /AGENTS\.md/);
  assert.match(p, /I am a test user/);
  assert.match(p, /Study this:\nhttps:\/\/example\.org\/rag/);
  assert.match(p, /digests\/\d{4}-\d{2}-\d{2}-x\.md/);
  assert.match(p, /inbox\/t1\/cv\.pdf/);
  assert.match(p, /STATUS: needs-approval/);
  assert.match(p, /follow-up to task t0/);
  assert.match(buildFollowupPrompt([{ text: 'please shorten it' }]), /please shorten it[\s\S]*STATUS: done/);
});

test('autonomy in the prompts: done by default, ask only when blocked, a go-ahead means finish', () => {
  assert.match(STATUS_PROTOCOL, /Use STATUS: done by default/);
  assert.match(STATUS_PROTOCOL, /only when you are truly blocked/);
  assert.match(STATUS_PROTOCOL, /Your move:/);
  const p = buildFirstPrompt({
    task: { id: 't1', input: 'x' },
    agentKey: 'scout',
    agentCfg: { name: 'Scout' },
    mode: { key: 'radar', label: 'Radar', template: '{{input}}' },
    meText: '',
    runner: 'claude',
  });
  assert.match(p, /Work autonomously/);
  assert.match(p, /`\.claude\/skills\/` and `\.agents\/skills\/` are read-only copies/);
  assert.match(p, /They start automatically, without the user/);
  assert.doesNotMatch(p, /The user approves them/);

  for (const text of ['Approved: go ahead.', 'Approved — go ahead.', 'ok', 'Yes!', 'go ahead', 'continue']) assert.ok(isBareApproval({ text }), text);
  assert.ok(isBareApproval({ text: 'anything', approval: true }));
  for (const text of ['Yes, but use 5 hours a week', 'skip this one', 'Approved, and also add the GitLab role']) assert.ok(!isBareApproval({ text }), text);
  const go = buildFollowupPrompt([{ text: 'Approved: go ahead.', approval: true }]);
  assert.match(go, /The user approved in the hub: go ahead/);
  assert.match(go, /Use your own recommendation for every open question/);
  const real = buildFollowupPrompt([{ text: 'Use 5 hours a week' }]);
  assert.match(real, /Use 5 hours a week/);
  assert.match(real, /Decide anything that is still open yourself/);
});
