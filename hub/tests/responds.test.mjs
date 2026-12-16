// "responds_to" (2026-12-11): an agent that answers another agent's messages in #team, e.g. Buzzkill, hired by Chief
// to counter Buzz, gets a turn after every message Buzz posts there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHub } from '../hub.mjs';
import { makeRoot, makeConfig, withChief, waitFor, REAL_ROOT } from './helpers.mjs';

const chatFrom = (hub, agent) => hub.rooms.messages('team', { limit: 300 }).filter((m) => m.from === agent && (m.kind || 'chat') === 'chat');

function setup({ buzzRespondsToBuzzkill = false } = {}) {
  const root = makeRoot();
  for (const a of ['buzz', 'buzzkill']) {
    fs.mkdirSync(path.join(root, 'agents', a), { recursive: true });
    fs.copyFileSync(path.join(REAL_ROOT, 'agents', 'buzz', 'modes.md'), path.join(root, 'agents', a, 'modes.md'));
    fs.writeFileSync(path.join(root, 'agents', a, 'AGENTS.md'), `# ${a}\n`);
  }
  const cfg = withChief(makeConfig());
  const agent = (name, extra) => ({ name, icon: '🤖', dir: `agents/${name.toLowerCase()}`, tagline: name, runner: 'claude', runners_allowed: ['claude'], max_minutes: 1, claude: { model: 'sonnet', chat_model: 'haiku', permission_mode: 'auto', allow: [], deny: [] }, ...extra });
  cfg.agents.buzz = agent('Buzz', { chime_in: true, ...(buzzRespondsToBuzzkill ? { responds_to: ['buzzkill'] } : {}) });
  cfg.agents.buzzkill = agent('Buzzkill', { responds_to: ['buzz'] });
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  return { root, hub };
}

test('responds_to: Buzzkill answers right after each Buzz message in #team, nowhere else', async () => {
  const { root, hub } = setup();
  try {
    hub.conversation.handleUserMessage('team', 'hello everyone');
    await waitFor(() => chatFrom(hub, 'buzzkill').length === 1, { label: 'buzzkill answers buzz' });
    const order = hub.rooms.messages('team', { limit: 300 }).filter((m) => (m.kind || 'chat') === 'chat' && m.from !== 'user').map((m) => m.from);
    assert.deepEqual(order, ['chief', 'buzz', 'buzzkill']);
    const reply = chatFrom(hub, 'buzzkill')[0];
    assert.equal(reply.reply_to, chatFrom(hub, 'buzz')[0].id, 'it answers that very message');
    const run = JSON.parse(fs.readFileSync(path.join(root, 'agents', 'buzzkill', '.fake-last-run.json'), 'utf8'));
    assert.match(run.prompt, /answering Buzz's message just above/);
    assert.equal(run.args[run.args.indexOf('--model') + 1], 'haiku');
    await waitFor(() => !hub.store.list().some((t) => t.kind === 'chat' && ['queued', 'running'].includes(t.status)), { timeout: 30000, label: 'quiet' });
    assert.equal(chatFrom(hub, 'buzzkill').length, 1, 'one answer per Buzz message');
    assert.ok(!hub.conversation.plan(hub.rooms.room('dm-learner'), 'hi').some((p) => p.agent === 'buzzkill'), 'not in private chats');
  } finally {
    hub.stop();
  }
});

test('responds_to: two agents set to answer each other exchange once and stop (no ping-pong)', async () => {
  const { hub } = setup({ buzzRespondsToBuzzkill: true });
  try {
    hub.conversation.handleUserMessage('team', '@buzzkill your take?');
    await waitFor(() => chatFrom(hub, 'buzz').length >= 1 && chatFrom(hub, 'buzzkill').length >= 1, { label: 'one exchange' });
    // A ping-pong would keep the queue busy forever; it must settle.
    const idle = () => !hub.store.list().some((t) => t.kind === 'chat' && ['queued', 'running'].includes(t.status));
    await waitFor(idle, { timeout: 30000, label: 'the room goes quiet' });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(idle(), 'still quiet a moment later');
    assert.ok(chatFrom(hub, 'buzz').length <= 2 && chatFrom(hub, 'buzzkill').length <= 2, `stopped (buzz ${chatFrom(hub, 'buzz').length}, buzzkill ${chatFrom(hub, 'buzzkill').length})`);
  } finally {
    hub.stop();
  }
});
