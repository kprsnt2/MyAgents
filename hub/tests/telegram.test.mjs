import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHub } from '../hub.mjs';
import { toTelegramHtml, toPlain } from '../lib/telegram-format.mjs';
import { makeRoot, makeConfig, withChief, waitFor, settled } from './helpers.mjs';

const TOKEN = '123456789:AAtestTOKENtestTOKENtestTOKEN';

/** Minimal stand-in for the Telegram Bot API. */
function mockTelegram() {
  const state = { updates: [], sent: [], callbacks: [], edits: [], nextUpdate: 1, nextMsg: 100 };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const ok = (result) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    };
    if (req.url.startsWith('/file/')) {
      res.writeHead(200);
      return res.end(Buffer.from('%PDF-1.4 fake resume'));
    }
    const m = req.url.match(/^\/bot([^/]+)\/(\w+)$/);
    if (!m || m[1] !== TOKEN) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }));
    }
    switch (m[2]) {
      case 'getMe':
        return ok({ id: 42, is_bot: true, first_name: 'Test Bot', username: 'prash_test_bot' });
      case 'getUpdates':
        return setTimeout(() => ok(state.updates.filter((u) => u.update_id >= (body.offset || 0))), 80);
      case 'sendMessage': {
        const id = state.nextMsg++;
        state.sent.push({ ...body, message_id: id });
        return ok({ message_id: id, chat: { id: body.chat_id }, text: body.text });
      }
      case 'answerCallbackQuery':
        state.callbacks.push(body);
        return ok(true);
      case 'editMessageReplyMarkup':
        state.edits.push(body);
        return ok(true);
      case 'getFile':
        return ok({ file_id: body.file_id, file_path: `documents/${body.file_id}.pdf` });
      default:
        return ok(true);
    }
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        state,
        url: `http://127.0.0.1:${server.address().port}`,
        push: (u) => state.updates.push({ update_id: state.nextUpdate++, ...u }),
        close: () => new Promise((r) => server.close(r)),
      }),
    ),
  );
}

test('telegram formatting: safe HTML subset with plain-text fallback', () => {
  const html = toTelegramHtml('## Title\n**bold** and `code` <script>x</script>\n- item\n[link](https://example.org/a?b=1&c=2)\n```\nconst a = 1 < 2;\n```');
  assert.match(html, /<b>Title<\/b>/);
  assert.match(html, /<b>bold<\/b> and <code>code<\/code> &lt;script&gt;x&lt;\/script&gt;/);
  assert.match(html, /• item/);
  assert.match(html, /<a href="https:\/\/example\.org\/a\?b=1&amp;c=2">link<\/a>/);
  assert.match(html, /<pre>const a = 1 &lt; 2;<\/pre>/);
  assert.match(toPlain('**hi** [x](https://e.org)'), /hi x \(https:\/\/e\.org\)/);
});

test('telegram bridge: pairing, chat both ways, buttons, replies and files', async () => {
  const mock = await mockTelegram();
  const root = makeRoot();
  const cfg = withChief(makeConfig({ telegram: { enabled: true, api_base: mock.url, poll_timeout: 1, send_interval_ms: 0 } }));
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  const chat = { id: 555, type: 'private' };
  const from = { id: 555, first_name: 'Kp' };
  const sentTo = (re) => mock.state.sent.find((s) => s.chat_id === 555 && re.test(s.text));
  try {
    await assert.rejects(() => hub.telegram.setToken('not-a-token'), /does not look like a bot token/);
    const st = await hub.telegram.setToken(TOKEN);
    assert.equal(st.bot.username, 'prash_test_bot');
    assert.ok(!JSON.stringify(st).includes(TOKEN), 'status never exposes the token');
    assert.ok(fs.readFileSync(path.join(root, 'data', 'secrets.json'), 'utf8').includes(TOKEN));

    mock.push({ message: { message_id: 1, chat, from, text: 'hello?' } });
    await waitFor(() => sentTo(/private bot/), { label: 'stranger rejected' });
    assert.equal(hub.rooms.messages('team').filter((m) => m.from === 'user').length, 0, 'unpaired chats cannot talk to agents');

    const { pair } = hub.telegram.newPairCode();
    mock.push({ message: { message_id: 2, chat, from, text: `/pair ${pair.code}` } });
    await waitFor(() => hub.telegram.isAllowed(555), { label: 'paired' });
    await waitFor(() => sentTo(/Paired/), { label: 'pair confirmation' });

    mock.push({ message: { message_id: 3, chat, from, text: 'Hello from my phone' } });
    await waitFor(() => sentTo(/Reply from chief/), { label: 'agent reply reaches the phone' });
    const userMsg = hub.rooms.messages('team').find((m) => m.from === 'user' && m.text === 'Hello from my phone');
    assert.equal(userMsg.via, 'telegram');

    const prop = hub.createTask({ text: 'https://example.org/next', agent: 'learner', mode: 'study', source: 'handoff', proposedBy: 'chief', why: 'next lesson' });
    const withButtons = await waitFor(() => mock.state.sent.find((s) => s.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `a:${prop.id}`), { label: 'proposal buttons' });
    mock.push({ callback_query: { id: 'cb1', data: `a:${prop.id}`, message: { message_id: withButtons.message_id, chat } } });
    await waitFor(() => hub.store.get(prop.id).status !== 'proposed', { label: 'approved from the phone' });
    await waitFor(() => mock.state.callbacks.some((c) => c.callback_query_id === 'cb1' && /Approved/.test(c.text)), { label: 'callback answered' });

    const ask = hub.createTask({ text: 'ASK study https://example.org/a', agent: 'learner', mode: 'study' });
    await waitFor(settled(hub, ask.id), { label: 'needs input' });
    const question = await waitFor(() => mock.state.sent.find((s) => /Reply to this message to answer/.test(s.text) && /needs your input/.test(s.text)), { label: 'question forwarded' });
    mock.push({ message: { message_id: 10, chat, from, text: 'My answer is 42', reply_to_message: { message_id: question.message_id } } });
    await waitFor(() => hub.store.get(ask.id).messages.some((m) => m.role === 'user' && m.text === 'My answer is 42'), { label: 'reply routed into the task thread' });

    mock.push({ message: { message_id: 11, chat, from, caption: '@career /intake here is my resume', document: { file_id: 'abc', file_name: 'resume.pdf', file_size: 20 } } });
    const intake = await waitFor(() => hub.store.list().find((t) => t.agent === 'career' && t.mode === 'intake'), { label: 'file → career intake task' });
    assert.deepEqual(intake.attachments.length ? intake.attachments : hub.store.get(intake.id).attachments, [`inbox/${intake.id}/resume.pdf`]);
    assert.equal(fs.readFileSync(path.join(root, 'agents', 'career', 'inbox', intake.id, 'resume.pdf'), 'utf8'), '%PDF-1.4 fake resume');

    mock.push({ message: { message_id: 12, chat, from, text: '/status' } });
    await waitFor(() => sentTo(/pRAsh Agents[\s\S]*Queue/), { label: '/status' });
  } finally {
    hub.stop();
    await mock.close();
  }
});
