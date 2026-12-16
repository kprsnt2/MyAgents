import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHub } from '../hub.mjs';
import { Rooms } from '../rooms.mjs';
import { makeRoot, makeConfig, withChief, waitFor, settled, REAL_ROOT } from './helpers.mjs';

const roomMsgs = (hub, room = 'team') => hub.rooms.messages(room, { limit: 500 });
const fromAgent = (hub, agent, room = 'team') => roomMsgs(hub, room).filter((m) => m.from === agent && (m.kind || 'chat') === 'chat');

function startHub(cfgPatch = {}) {
  const root = makeRoot();
  const cfg = withChief(makeConfig());
  Object.assign(cfg.chat, cfgPatch.chat || {});
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  return { hub, root };
}

test('rooms: post, edit, reload from disk, paging', () => {
  const root = makeRoot();
  const rooms = new Rooms(path.join(root, 'data'));
  rooms.ensure('team', { name: 'team', kind: 'team' });
  const a = rooms.post('team', { from: 'user', text: 'one' });
  const b = rooms.post('team', { from: 'learner', text: 'two' });
  rooms.edit('team', a.id, { handled: [{ agent: 'learner', kind: 'chat' }] });
  const again = new Rooms(path.join(root, 'data'));
  const msgs = again.messages('team');
  assert.deepEqual(msgs.map((m) => m.text), ['one', 'two']);
  assert.deepEqual(msgs[0].handled, [{ agent: 'learner', kind: 'chat' }], 'edits survive a reload');
  assert.deepEqual(again.messages('team', { before: b.id }).map((m) => m.id), [a.id]);
  assert.equal(again.list()[0].last.preview, 'two');
});

test('planning: who answers, and chat vs work', () => {
  const { hub } = startHub();
  try {
    const team = hub.rooms.room('team');
    const plan = (text, extra) => hub.conversation.plan(team, text, extra).map((p) => `${p.agent}:${p.kind}${p.mode ? ':' + p.mode : ''}`);
    assert.deepEqual(plan('what should I focus on this week'), ['chief:chat']);
    assert.deepEqual(plan('@learner what is next for me?'), ['learner:chat']);
    assert.deepEqual(plan('@learner https://example.org/rag-intro'), ['learner:work:study']);
    assert.deepEqual(plan('@learner is https://example.org/rag-intro worth it?'), ['learner:chat'], 'a link ending with ? means discuss');
    assert.deepEqual(plan('https://boards.greenhouse.io/acme/jobs/123'), ['career:work:tune']);
    assert.deepEqual(plan('/plan 6 weeks of AI engineering'), ['learner:work:plan']);
    assert.deepEqual(plan('@boss status please'), ['chief:chat'], 'aliases work');
    assert.deepEqual(plan('@all hello').sort(), ['career:chat', 'chief:chat', 'learner:chat']);
    assert.deepEqual(plan('email me at someone@example.com'), ['chief:chat'], 'emails are not mentions');
    const dm = hub.rooms.room('dm-career');
    assert.deepEqual(hub.conversation.plan(dm, 'hi there').map((p) => p.agent), ['career']);
    assert.deepEqual(hub.conversation.plan(dm, 'https://jobs.lever.co/acme/1').map((p) => p.mode), ['tune']);
    const learnerMsg = hub.rooms.post('team', { from: 'learner', kind: 'chat', text: 'hi' });
    assert.deepEqual(hub.conversation.plan(team, 'thanks, go on', { replyTo: learnerMsg }).map((p) => p.agent), ['learner'], 'a reply goes to that agent');
  } finally {
    hub.stop();
  }
});

test('chat: default agent replies; @mentions start an agent-to-agent discussion', async () => {
  const { hub, root } = startHub();
  try {
    assert.ok(roomMsgs(hub).some((m) => m.kind === 'system' && /Welcome to MyAgents/.test(m.text)), 'welcome message');
    hub.conversation.handleUserMessage('team', 'Hello team, what is up');
    await waitFor(() => fromAgent(hub, 'chief').length === 1, { label: 'chief reply' });
    assert.match(fromAgent(hub, 'chief')[0].text, /Reply from chief/);
    assert.ok(fs.existsSync(path.join(root, 'agents', 'chief', 'state', 'team-status.md')), 'chief gets a team snapshot');
    assert.match(fs.readFileSync(path.join(root, 'agents', 'chief', 'state', 'team-status.md'), 'utf8'), /## Waiting for the user/);
    const chiefTask = hub.store.get(hub.rooms.room('team').chat_tasks.chief);
    await waitFor(() => hub.store.get(chiefTask.id).status === 'idle', { label: 'chief idle' });
    assert.equal(chiefTask.kind, 'chat');
    assert.ok(chiefTask.hidden);

    const user = hub.conversation.handleUserMessage('team', '@learner MENTION:career what do you both think');
    assert.deepEqual(user.handled, [{ agent: 'learner', kind: 'chat' }]);
    await waitFor(() => fromAgent(hub, 'career').length === 1, { label: 'career pulled into the discussion' });
    const learnerReply = fromAgent(hub, 'learner')[0];
    assert.match(learnerReply.text, /@career can you help\?/);
    assert.equal(learnerReply.reply_to, user.id);
    assert.equal(fromAgent(hub, 'career')[0].reply_to, learnerReply.id, 'career answers the message that mentioned it');

    // the chief session is resumed on the next turn
    hub.conversation.handleUserMessage('team', 'and now?');
    await waitFor(() => fromAgent(hub, 'chief').length === 2, { label: 'second chief reply' });
    const run2 = JSON.parse(fs.readFileSync(path.join(root, 'agents', 'chief', '.fake-last-run.json'), 'utf8'));
    assert.equal(run2.resume, true);
    assert.match(run2.prompt, /^New in the #team room/);
    assert.match(run2.prompt, /and now\?/);
    assert.doesNotMatch(run2.prompt, /Hello team, what is up/, 'only new messages are sent on resume');
  } finally {
    hub.stop();
  }
});

test('chat: the hop limit stops agent chains', async () => {
  const { hub } = startHub({ chat: { max_agent_hops: 1 } });
  try {
    hub.conversation.handleUserMessage('team', '@chief RELAY start');
    await waitFor(() => roomMsgs(hub).some((m) => m.kind === 'system' && /pause here/.test(m.text)), { label: 'pause notice' });
    await waitFor(() => fromAgent(hub, 'chief').some((m) => /Wrap-up/.test(m.text)), { label: 'chief wraps up' });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(fromAgent(hub, 'learner').length, 1, 'one agent-to-agent hop happened');
    assert.equal(fromAgent(hub, 'career').length, 0, 'the chain stopped before career');
    assert.equal(fromAgent(hub, 'chief').length, 2, 'the first ask plus exactly one wrap-up');
  } finally {
    hub.stop();
  }
});

test('chat: an agent that is asked back does not ping-pong', async () => {
  const { hub } = startHub();
  try {
    hub.conversation.handleUserMessage('team', '@chief PINGPONG start');
    await waitFor(() => fromAgent(hub, 'chief').some((m) => /Wrap-up/.test(m.text)), { label: 'wrap-up' });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(fromAgent(hub, 'learner').length, 1, 'learner answered once; its @chief did not trigger an extra chief turn');
    assert.equal(fromAgent(hub, 'chief').length, 2);
  } finally {
    hub.stop();
  }
});

test('chat: agents take turns, an asker gets one wrap-up, "(no reply)" stays silent', async () => {
  const { hub, root } = startHub();
  try {
    hub.conversation.handleUserMessage('team', '@chief ASKBOTH what do the others think');
    await waitFor(() => fromAgent(hub, 'chief').some((m) => /Wrap-up from chief/.test(m.text)), { label: 'wrap-up turn' });
    await new Promise((r) => setTimeout(r, 400));
    const seq = roomMsgs(hub).filter((m) => (m.kind || 'chat') === 'chat' && m.from !== 'user').map((m) => m.from);
    assert.deepEqual(seq, ['chief', 'learner', 'career', 'chief'], 'ask → answers in mention order → one wrap-up, nothing more');
    const careerRun = JSON.parse(fs.readFileSync(path.join(root, 'agents', 'career', '.fake-last-run.json'), 'utf8'));
    assert.match(careerRun.prompt, /Reply from learner/, 'turns are serialized, so career saw learner\'s answer');

    hub.conversation.handleUserMessage('team', '@learner @career SILENT:career quick check');
    const careerTask = hub.rooms.room('team').chat_tasks.career;
    await waitFor(() => fromAgent(hub, 'learner').length === 2, { label: 'learner answers' });
    await waitFor(() => hub.store.get(careerTask).runs.length === 2 && hub.store.get(careerTask).status === 'idle', { label: 'career turn done' });
    assert.equal(fromAgent(hub, 'career').length, 1, '"(no reply)" is not posted');
  } finally {
    hub.stop();
  }
});

test('chat: a chime-in agent (Buzz) replies after everyone else and never starts chains', async () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, 'agents', 'buzz'), { recursive: true });
  fs.copyFileSync(path.join(REAL_ROOT, 'agents', 'buzz', 'modes.md'), path.join(root, 'agents', 'buzz', 'modes.md'));
  fs.writeFileSync(path.join(root, 'agents', 'buzz', 'AGENTS.md'), '# buzz\n');
  const cfg = withChief(makeConfig());
  cfg.agents.buzz = { name: 'Buzz', icon: '🤪', dir: 'agents/buzz', tagline: 'loves to chat', chime_in: true, runner: 'claude', runners_allowed: ['claude'], max_minutes: 1, claude: { model: 'sonnet', chat_model: 'haiku', permission_mode: 'auto', allow: [], deny: [] } };
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  try {
    hub.conversation.handleUserMessage('team', 'hello everyone');
    await waitFor(() => fromAgent(hub, 'buzz').length === 1, { label: 'buzz chimes in' });
    const order = roomMsgs(hub).filter((m) => (m.kind || 'chat') === 'chat' && m.from !== 'user').map((m) => m.from);
    assert.deepEqual(order, ['chief', 'buzz'], 'Buzz replies after the addressed agent');
    const run = JSON.parse(fs.readFileSync(path.join(root, 'agents', 'buzz', '.fake-last-run.json'), 'utf8'));
    assert.equal(run.args[run.args.indexOf('--model') + 1], 'haiku', 'its own cheap chat model');
    assert.match(run.prompt, /you are chiming in/);

    hub.conversation.handleUserMessage('team', '@learner MENTION:career thoughts?');
    await waitFor(() => fromAgent(hub, 'buzz').length === 2, { label: 'second chime' });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(fromAgent(hub, 'career').length, 1, "Buzz's @career mention did not trigger another turn (only Learner's did)");
    assert.ok(!hub.conversation.plan(hub.rooms.room('dm-learner'), 'hi').some((p) => p.agent === 'buzz'), 'no chiming into private chats');
  } finally {
    hub.stop();
  }
});

test('chat: links become work tasks with cards, reports and proposals in the room', async () => {
  const { hub } = startHub();
  try {
    const msg = hub.conversation.handleUserMessage('team', '@learner PROPOSE https://example.org/rag-intro');
    const handled = msg.handled[0];
    assert.equal(handled.kind, 'work');
    const t = hub.store.get(handled.task);
    assert.equal(t.room, 'team');
    assert.equal(t.room_msg, msg.id);
    assert.equal(t.mode, 'study');
    assert.equal(t.input, 'PROPOSE https://example.org/rag-intro', 'the @mention is stripped from the task input');
    assert.ok(roomMsgs(hub).some((m) => m.kind === 'task' && m.task === t.id), 'task card posted');
    await waitFor(settled(hub, t.id), { label: 'work run' });
    const report = await waitFor(() => roomMsgs(hub).find((m) => m.kind === 'report' && m.task === t.id), { label: 'report' });
    assert.equal(report.from, 'learner');
    assert.equal(report.status, 'done');
    const proposal = await waitFor(() => roomMsgs(hub).find((m) => m.kind === 'proposal'), { label: 'proposal' });
    assert.equal(proposal.from, 'learner');
    const pt = hub.store.get(proposal.task);
    assert.equal(pt.status, 'proposed');
    assert.equal(pt.room, 'team');
    hub.taskAction(pt.id, 'approve');
    assert.notEqual(hub.store.get(pt.id).status, 'proposed');
    assert.throws(() => hub.taskAction(pt.id, 'dismiss'), /Only proposals/);
  } finally {
    hub.stop();
  }
});

test('chat: direct messages stay private, and chat runs next to long work', async () => {
  const { hub } = startHub();
  try {
    hub.conversation.handleUserMessage('dm-career', 'MENTION:learner hi');
    await waitFor(() => fromAgent(hub, 'career', 'dm-career').length === 1, { label: 'dm reply' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fromAgent(hub, 'learner').length + fromAgent(hub, 'learner', 'dm-career').length, 0, 'mentions in a DM do not pull other agents in');

    const work = hub.createTask({ text: 'SLEEP while studying', agent: 'learner', mode: 'chat' });
    await waitFor(() => hub.store.get(work.id).status === 'running', { label: 'work running' });
    hub.conversation.handleUserMessage('team', '@learner quick question while you work');
    await waitFor(() => fromAgent(hub, 'learner').length === 1, { label: 'chat reply during work', timeout: 10000 });
    assert.equal(hub.store.get(work.id).status, 'running', 'the reply came while the long task was still running');
    hub.worker.cancel(work.id);
    await waitFor(settled(hub, work.id));
  } finally {
    hub.stop();
  }
});
