import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHub } from '../hub.mjs';
import { startServer } from '../server.mjs';
import { makeRoot, makeConfig, waitFor, settled } from './helpers.mjs';

function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text: data, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.end(typeof body === 'string' ? body : JSON.stringify(body));
    else req.end();
  });
}

test('HTTP API: security checks, task creation, reply, files, tracker, SSE', async () => {
  const root = makeRoot();
  const hub = createHub({ root, configOverride: makeConfig() });
  const srv = await startServer({ root, hub, port: 0, open: false, quiet: true });
  const { port, token } = srv;
  const auth = { 'x-hub-token': token, 'content-type': 'application/json' };
  try {
    const page = await request(port);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes(token) && !page.text.includes('%%HUB_TOKEN%%'));
    assert.match(page.headers['content-security-policy'], /script-src 'self'/);

    const mdMod = await request(port, { path: '/lib/markdown.mjs' });
    assert.equal(mdMod.status, 200);
    assert.match(mdMod.text, /export function renderMarkdown/);
    assert.doesNotMatch(mdMod.text, /\.\.\/public\/lib\/markdown\.mjs/);

    const appJs = await request(port, { path: '/app.js' });
    assert.equal(appJs.status, 200);
    assert.match(appJs.text, /renderSetupWizard/);

    assert.equal((await request(port, { path: '/api/state' })).status, 401, 'token required');
    assert.equal((await request(port, { path: '/api/state', headers: { 'x-hub-token': 'wrong' } })).status, 401);
    assert.equal((await request(port, { path: '/api/state', headers: { ...auth, host: 'evil.example:80' } })).status, 421, 'DNS-rebinding host rejected');

    const state = await request(port, { path: '/api/state', headers: auth });
    assert.equal(state.status, 200);
    assert.deepEqual(state.json.agents.map((a) => a.key), ['learner', 'career']);
    assert.ok(state.json.agents[0].modes.some((m) => m.key === 'study'));

    const routed = await request(port, { method: 'POST', path: '/api/route', headers: auth, body: { text: 'https://jobs.lever.co/acme/123' } });
    assert.equal(routed.json.agent, 'career');

    const created = await request(port, {
      method: 'POST',
      path: '/api/tasks',
      headers: auth,
      body: { text: 'ASK study this https://example.org/x', agent: 'auto', mode: 'auto', attachments: [{ name: '../../evil name.txt', data: Buffer.from('hello').toString('base64') }] },
    });
    assert.equal(created.status, 201);
    const id = created.json.id;
    assert.deepEqual(created.json.attachments, [`inbox/${id}/evil name.txt`], 'attachment names are sanitized');
    assert.ok(fs.existsSync(path.join(root, 'agents', 'learner', 'inbox', id, 'evil name.txt')));

    const t1 = await waitFor(settled(hub, id), { label: 'api task' });
    assert.equal(t1.status, 'needs_you');

    const busy = await request(port, { method: 'POST', path: `/api/tasks/${id}/reply`, headers: auth, body: { text: '' } });
    assert.equal(busy.status, 400);
    const reply = await request(port, { method: 'POST', path: `/api/tasks/${id}/reply`, headers: auth, body: { text: 'Here are my answers' } });
    assert.equal(reply.status, 200);
    await waitFor(() => hub.store.get(id).runs.length === 2 && !['queued', 'running'].includes(hub.store.get(id).status), { label: 'reply run' });

    const detail = await request(port, { path: `/api/tasks/${id}`, headers: auth });
    assert.equal(detail.json.run, 2);
    assert.ok(detail.json.activity.length > 0);

    const file = await request(port, { path: `/api/agents/learner/file?path=${encodeURIComponent('notes/fake.md')}`, headers: auth });
    assert.match(file.json.content, /resume=true/);
    const escape = await request(port, { path: `/api/agents/learner/file?path=${encodeURIComponent('../../config.json')}`, headers: auth });
    assert.equal(escape.status, 400, 'path traversal blocked');
    const abs = await request(port, { path: `/api/agents/learner/file?path=${encodeURIComponent('C:\\Windows\\win.ini')}`, headers: auth });
    assert.equal(abs.status, 400, 'absolute paths blocked');

    fs.writeFileSync(path.join(root, 'agents', 'learner', 'page.html'), '<script>alert(1)</script>');
    const raw = await request(port, { path: `/api/agents/learner/raw?path=page.html&token=${token}` });
    assert.equal(raw.status, 200);
    assert.match(raw.headers['content-security-policy'], /sandbox/, 'agent HTML is sandboxed');

    const skills = await request(port, { path: '/api/agents/learner/skills', headers: auth });
    assert.ok(skills.json.some((s) => s.name === 'learner-seed' && s.source === 'agent'));
    assert.ok(skills.json.some((s) => s.name === 'skill-craft' && s.source === 'shared'));

    const tracker = await request(port, { method: 'POST', path: '/api/career/tracker', headers: auth, body: { id: 'x1', status: 'applied' } });
    assert.equal(tracker.json.status, 'applied');
    assert.ok(tracker.json.applied);
    const badStatus = await request(port, { method: 'POST', path: '/api/career/tracker', headers: auth, body: { id: 'x1', status: 'hacked' } });
    assert.equal(badStatus.status, 400);

    const cfg = await request(port, { method: 'POST', path: '/api/config', headers: auth, body: { queue: { paused: true }, agents: { learner: { claude: { allow: ['Bash(*)'], model: 'opus' }, runner: 'evil' } } } });
    assert.equal(cfg.json.queue.paused, true);
    assert.equal(cfg.json.agents.learner.claude.model, 'opus');
    assert.deepEqual(cfg.json.agents.learner.claude.allow, ['Read'], 'permissions cannot be changed over the API');
    assert.equal(cfg.json.agents.learner.runner, 'claude');

    const del = await request(port, { method: 'POST', path: `/api/tasks/${id}/action`, headers: auth, body: { action: 'delete' } });
    assert.equal(del.status, 200);
    assert.equal(hub.store.get(id), null);

    // SSE hello
    const hello = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: `/api/stream?token=${token}`, headers: { host: `127.0.0.1:${port}` } }, (res) => {
        res.setEncoding('utf8');
        res.once('data', (d) => {
          resolve(d);
          req.destroy();
        });
      });
      req.on('error', reject);
    });
    assert.match(hello, /event: hello/);
  } finally {
    await srv.close();
  }
});
