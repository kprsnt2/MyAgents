import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHub } from '../hub.mjs';
import { startServer } from '../server.mjs';
import { parseTunnelUrl, newAccessKey } from '../remote.mjs';
import { makeRoot, makeConfig, waitFor } from './helpers.mjs';

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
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
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

test('helpers: tunnel URL parsing and access keys', () => {
  assert.equal(parseTunnelUrl('2026 INF |  https://brave-otter-hello.trycloudflare.com  |'), 'https://brave-otter-hello.trycloudflare.com');
  assert.equal(parseTunnelUrl('no url here'), null);
  assert.match(newAccessKey(), /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
});

test('phone & internet access: everything behind a sign-in; the laptop stays open', async () => {
  const root = makeRoot();
  const cfg = makeConfig();
  cfg.hub.remote = { enabled: true, port: 0, host: '127.0.0.1' }; // loopback in tests: no firewall prompt
  const hub = createHub({ root, configOverride: cfg });
  const srv = await startServer({ root, hub, port: 0, open: false, quiet: true });
  try {
    await waitFor(() => hub.remote.listening, { label: 'remote listener' });
    const rp = hub.remote.port();
    assert.notEqual(rp, srv.port);
    const form = { 'content-type': 'application/x-www-form-urlencoded' };

    const root1 = await request(rp, { headers: { host: 'phone.example:1234' } });
    assert.equal(root1.status, 303);
    assert.equal(root1.headers.location, '/login');
    assert.match((await request(rp, { path: '/login' })).text, /access key/);
    assert.equal((await request(rp, { path: '/api/state', headers: { 'x-hub-token': srv.token } })).status, 401, 'the API token alone is not enough remotely');

    const bad = await request(rp, { method: 'POST', path: '/auth/login', headers: form, body: 'key=wrong-key' });
    assert.equal(bad.status, 401);
    const key = hub.remote.key();
    const good = await request(rp, { method: 'POST', path: '/auth/login', headers: form, body: `key=${encodeURIComponent(key.toUpperCase().replace(/-/g, ' '))}` });
    assert.equal(good.status, 303, 'key is case/separator tolerant');
    const cookie = good.headers['set-cookie'][0].split(';')[0];
    assert.match(good.headers['set-cookie'][0], /HttpOnly; SameSite=Lax/);

    const page = await request(rp, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.ok(page.text.includes(srv.token));
    const state = await request(rp, { path: '/api/state', headers: { cookie, 'x-hub-token': srv.token } });
    assert.equal(state.status, 200);
    assert.equal(state.json.client.remote, true);
    const st = await request(rp, { path: '/api/remote', headers: { cookie, 'x-hub-token': srv.token } });
    assert.equal(st.json.key, undefined, 'the access key is never shown to remote devices');
    const forbidden = await request(rp, { method: 'POST', path: '/api/remote/regenerate', headers: { cookie, 'x-hub-token': srv.token } });
    assert.equal(forbidden.status, 403, 'remote devices cannot manage remote access');

    // one-time links work once
    const t = hub.remote.magicToken();
    const m1 = await request(rp, { path: `/auth/magic?t=${t}` });
    assert.equal(m1.status, 303);
    assert.ok(m1.headers['set-cookie']);
    assert.equal((await request(rp, { path: `/auth/magic?t=${t}` })).status, 401);

    // the laptop needs no sign-in and sees the key
    const local = await request(srv.port, { path: '/api/remote', headers: { host: `127.0.0.1:${srv.port}`, 'x-hub-token': srv.token } });
    assert.equal(local.json.key, key);

    // a new key signs everybody out
    await request(srv.port, { method: 'POST', path: '/api/remote/regenerate', headers: { host: `127.0.0.1:${srv.port}`, 'x-hub-token': srv.token } });
    assert.equal((await request(rp, { headers: { cookie } })).status, 303);

    // brute force protection
    let last;
    for (let i = 0; i < 11; i++) last = await request(rp, { method: 'POST', path: '/auth/login', headers: form, body: 'key=nope' });
    assert.equal(last.status, 429);
  } finally {
    await srv.close();
  }
});
