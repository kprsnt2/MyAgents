// Phone & internet access.
// The laptop UI stays on 127.0.0.1:<port> without a login. When remote access is on, a SECOND listener on
// 0.0.0.0:<remote port> serves the same app to your phone (Wi-Fi) or the internet (Cloudflare quick tunnel),
// and every request there needs a signed-in session: sign in with the access key or a one-time link.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { readJson, writeJson, nowIso, cleanChildEnv, truncate } from './lib/util.mjs';

const SESSION_DAYS = 30;
const B32 = 'abcdefghjkmnpqrstuvwxyz23456789';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const normKey = (k) => String(k || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function newAccessKey() {
  const bytes = crypto.randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i++) out += B32[bytes[i] % B32.length];
  return out.match(/.{4}/g).join('-');
}

export function parseTunnelUrl(text) {
  const m = String(text).match(/https:\/\/[-a-z0-9]+\.trycloudflare\.com/i);
  return m ? m[0] : null;
}

export function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      out.push({ address: a.address, interface: name, tailscale: a.address.startsWith('100.') && /tailscale/i.test(name) });
    }
  }
  return out;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export class RemoteAccess {
  constructor(hub) {
    this.hub = hub;
    this.secretsFile = path.join(hub.dataDir, 'secrets.json');
    this.sessionsFile = path.join(hub.dataDir, 'remote-sessions.json');
    this.sessions = readJson(this.sessionsFile, {}) || {};
    this.magic = new Map(); // sha(token) -> expiry ms
    this.attempts = new Map(); // ip -> [timestamps]
    this.server = null;
    this.listening = false;
    this.listenError = null;
    this.handler = null; // set by the HTTP server: (req, res, { remote: true }) => …
    this.tunnel = { proc: null, url: null, error: null, starting: false, log: '' };
    this.installing = null;
    this.lastSave = 0;
  }

  cfg() {
    return { enabled: false, port: 8799, host: '0.0.0.0', ...(this.hub.config().hub?.remote || {}) };
  }

  // ---------------------------------------------------------------- key & sessions

  key() {
    const s = readJson(this.secretsFile, {}) || {};
    if (!s.remote_access_key) {
      s.remote_access_key = newAccessKey();
      writeJson(this.secretsFile, s);
    }
    return s.remote_access_key;
  }

  regenerateKey() {
    const s = readJson(this.secretsFile, {}) || {};
    s.remote_access_key = newAccessKey();
    writeJson(this.secretsFile, s);
    this.revokeAll();
    return s.remote_access_key;
  }

  keyMatches(given) {
    const a = Buffer.from(normKey(given));
    const b = Buffer.from(normKey(this.key()));
    return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
  }

  saveSessions(force = false) {
    if (!force && Date.now() - this.lastSave < 60000) return;
    this.lastSave = Date.now();
    writeJson(this.sessionsFile, this.sessions);
  }

  createSession(req) {
    const sid = crypto.randomBytes(32).toString('hex');
    this.sessions[sha(sid)] = { created: nowIso(), last_seen: nowIso(), ip: this.clientIp(req), ua: truncate(req.headers['user-agent'] || '', 120) };
    this.saveSessions(true);
    return sid;
  }

  session(req) {
    const sid = parseCookies(req.headers.cookie).prash_s;
    if (!sid) return null;
    const rec = this.sessions[sha(sid)];
    if (!rec) return null;
    if (Date.now() - Date.parse(rec.last_seen) > SESSION_DAYS * 86400000) {
      delete this.sessions[sha(sid)];
      this.saveSessions(true);
      return null;
    }
    rec.last_seen = nowIso();
    this.saveSessions();
    return rec;
  }

  revokeAll() {
    this.sessions = {};
    this.saveSessions(true);
  }

  endSession(req) {
    const sid = parseCookies(req.headers.cookie).prash_s;
    if (sid) delete this.sessions[sha(sid)];
    this.saveSessions(true);
  }

  cookie(req, sid, maxAge = SESSION_DAYS * 86400) {
    const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
    return `prash_s=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
  }

  /** One-time sign-in link token (10 minutes, single use). */
  magicToken() {
    const t = crypto.randomBytes(24).toString('base64url');
    this.magic.set(sha(t), Date.now() + 10 * 60000);
    return t;
  }

  useMagic(t) {
    const h = sha(t || '');
    const exp = this.magic.get(h);
    this.magic.delete(h);
    return !!exp && exp > Date.now();
  }

  clientIp(req) {
    const direct = req.socket?.remoteAddress || '';
    const viaProxy = /^(::1|127\.|::ffff:127\.)/.test(direct) ? String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
    return viaProxy || direct;
  }

  /** At most 10 sign-in attempts per 10 minutes per address. */
  allowAttempt(req) {
    const ip = this.clientIp(req);
    const now = Date.now();
    const list = (this.attempts.get(ip) || []).filter((t) => now - t < 600000);
    if (list.length >= 10) return false;
    list.push(now);
    this.attempts.set(ip, list);
    return true;
  }

  // ---------------------------------------------------------------- listener

  start() {
    if (this.server || !this.handler) return Promise.resolve(this.status());
    const { port, host } = this.cfg();
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => this.handler(req, res, { remote: true }));
      server.on('error', (err) => {
        this.listenError = err.code === 'EADDRINUSE' ? `Port ${port} is already in use` : err.message;
        this.listening = false;
        this.server = null;
        resolve(this.status());
      });
      server.listen(port, host, () => {
        this.server = server;
        this.listening = true;
        this.listenError = null;
        this.hub.log(`remote access listening on ${host}:${server.address().port}`);
        resolve(this.status());
      });
    });
  }

  stop() {
    this.stopTunnel();
    if (!this.server) return;
    this.server.closeAllConnections?.();
    this.server.close();
    this.server = null;
    this.listening = false;
  }

  port() {
    return this.server?.address()?.port || this.cfg().port;
  }

  // ---------------------------------------------------------------- Cloudflare quick tunnel (internet)

  cloudflaredPath() {
    const candidates = [
      this.hub.config().hub?.remote?.cloudflared,
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    ].filter(Boolean);
    for (const c of candidates) if (fs.existsSync(c)) return c;
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      const p = path.join(dir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
      if (dir && fs.existsSync(p)) return p;
    }
    return null;
  }

  async startTunnel() {
    if (this.tunnel.proc) return this.status();
    const bin = this.cloudflaredPath();
    if (!bin) throw Object.assign(new Error('cloudflared is not installed yet. Click "Install cloudflared" first.'), { status: 400 });
    if (!this.listening) await this.start();
    if (!this.listening) throw Object.assign(new Error(`Remote access could not start: ${this.listenError}`), { status: 500 });
    this.tunnel = { proc: null, url: null, error: null, starting: true, log: '' };
    const proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.port()}`], { env: cleanChildEnv(), windowsHide: true });
    this.tunnel.proc = proc;
    const onData = (d) => {
      this.tunnel.log = (this.tunnel.log + d).slice(-4000);
      const url = parseTunnelUrl(d);
      if (url && !this.tunnel.url) {
        this.tunnel.url = url;
        this.tunnel.starting = false;
        this.hub.log(`internet link: ${url}`);
        this.hub.emit('remote', this.status());
      }
    };
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (err) => {
      this.tunnel.error = err.message;
      this.tunnel.starting = false;
    });
    proc.on('close', (code) => {
      if (this.tunnel.proc === proc) {
        this.tunnel.proc = null;
        this.tunnel.starting = false;
        if (!this.tunnel.error && code) this.tunnel.error = `cloudflared exited (${code}): ${truncate(this.tunnel.log.split('\n').filter(Boolean).slice(-2).join(' '), 300)}`;
        this.tunnel.url = null;
        this.hub.emit('remote', this.status());
      }
    });
    // Wait up to 30 s for the public URL.
    for (let i = 0; i < 60 && !this.tunnel.url && this.tunnel.proc; i++) await new Promise((r) => setTimeout(r, 500));
    this.tunnel.starting = false;
    return this.status();
  }

  stopTunnel() {
    const p = this.tunnel.proc;
    this.tunnel = { proc: null, url: null, error: null, starting: false, log: '' };
    if (p) {
      try {
        p.kill();
      } catch {}
    }
  }

  installCloudflared() {
    if (this.installing) return this.installing;
    this.installing = new Promise((resolve) => {
      let out = '';
      const child = spawn('winget', ['install', '--id', 'Cloudflare.cloudflared', '-e', '--silent', '--accept-source-agreements', '--accept-package-agreements'], { env: cleanChildEnv(), windowsHide: true });
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('error', (err) => {
        this.installing = null;
        resolve({ ok: false, output: err.message });
      });
      child.on('close', (code) => {
        this.installing = null;
        resolve({ ok: code === 0 || !!this.cloudflaredPath(), output: truncate(out.replace(/[\r\u0008]+/g, '\n').replace(/\n{2,}/g, '\n'), 1500) });
      });
    });
    return this.installing;
  }

  // ---------------------------------------------------------------- status

  status({ includeKey = false } = {}) {
    const c = this.cfg();
    const port = this.port();
    const lan = lanAddresses().map((a) => ({ ...a, url: `http://${a.address}:${port}/` }));
    return {
      enabled: !!c.enabled,
      listening: this.listening,
      port,
      error: this.listenError,
      lan,
      sessions: Object.keys(this.sessions).length,
      tunnel: { installed: !!this.cloudflaredPath(), running: !!this.tunnel.proc, starting: this.tunnel.starting, url: this.tunnel.url, error: this.tunnel.error, installing: !!this.installing },
      key: includeKey ? this.key() : undefined,
    };
  }
}

export const LOGIN_PAGE = (error = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>MyAgents · sign in</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
:root{--bg:#f6f7fb;--panel:#fff;--text:#171a23;--muted:#646b7f;--border:#e2e5ee;--accent:#4f46e5;--bad:#c0362c}
@media (prefers-color-scheme: dark){:root{--bg:#0f1117;--panel:#171a23;--text:#e8eaf1;--muted:#9aa1b5;--border:#2a2f3d;--accent:#8b85ff;--bad:#ff7b6e}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.5 "Segoe UI",system-ui,-apple-system,Roboto,sans-serif;padding:16px}
main{width:min(380px,100%);background:var(--panel);border:1px solid var(--border);border-radius:16px;padding:28px 24px;text-align:center}
h1{font-size:1.3rem;margin:10px 0 4px}p{color:var(--muted);font-size:.92rem;margin:0 0 16px}
input{width:100%;font:inherit;font-family:ui-monospace,Consolas,monospace;letter-spacing:.06em;text-align:center;padding:12px;border-radius:10px;border:1px solid var(--border);background:var(--bg);color:var(--text)}
button{width:100%;margin-top:12px;padding:12px;border:0;border-radius:10px;background:var(--accent);color:#fff;font:inherit;font-weight:600}
.err{color:var(--bad);font-size:.9rem;margin-top:12px}
</style></head>
<body><main>
<img src="/favicon.svg" width="48" height="48" alt="">
<h1>MyAgents</h1>
<p>Enter the access key from your laptop:<br>Settings → Phone &amp; internet access.</p>
<form method="post" action="/auth/login">
<input name="key" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="xxxx-xxxx-xxxx-xxxx" required autofocus>
<button type="submit">Sign in</button>
</form>
${error ? `<div class="err">${error}</div>` : ''}
</main></body></html>`;
