// Tracks subscription usage so background agents don't eat the capacity you need for your own work.
// Claude: utilization of the 5-hour and 7-day windows arrives in every run's stream (rate_limit_event).
// agy: `agy usage` prints remaining quota percentages.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { readJson, writeJson, nowIso, cleanChildEnv } from './lib/util.mjs';
import { isApiProvider } from './providers.mjs';

export class Usage {
  constructor(dataDir, emit = () => {}) {
    this.file = path.join(dataDir, 'usage.json');
    this.state = readJson(this.file, null) || { claude: null, agy: null };
    this.emit = emit;
    this.agyRefreshing = null;
  }

  get() {
    return this.state;
  }

  save() {
    writeJson(this.file, this.state);
    this.emit(this.state);
  }

  updateClaude(info) {
    this.state.claude = { ...info, updated_at: nowIso() };
    this.save();
  }

  /** Parse `agy usage` output lines like "Gemini Models<TAB>Weekly Limit Remaining<TAB>77%<TAB>2026-12-15T12:18:32Z". */
  static parseAgyUsage(text) {
    const out = {};
    for (const line of String(text).split(/\r?\n/)) {
      const m = line.match(/(Weekly|Five Hour)[^\t\d]*Remaining\s+(\d+(?:\.\d+)?)%\s*(\S+)?/i);
      if (!m) continue;
      const key = /weekly/i.test(m[1]) ? 'weekly' : 'five_hour';
      out[key] = { remaining: Number(m[2]) / 100, resetsAt: m[3] || null };
    }
    return Object.keys(out).length ? out : null;
  }

  refreshAgy(bin = 'agy') {
    if (this.agyRefreshing) return this.agyRefreshing;
    this.agyRefreshing = new Promise((resolve) => {
      let out = '';
      let child;
      try {
        child = spawn(bin, ['usage'], { env: cleanChildEnv(), windowsHide: true });
      } catch (err) {
        this.agyRefreshing = null;
        return resolve(null);
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const parsed = Usage.parseAgyUsage(out);
        if (parsed) {
          this.state.agy = { ...parsed, updated_at: nowIso() };
          this.save();
        }
        this.agyRefreshing = null;
        resolve(parsed);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        finish();
      }, 30000);
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('error', finish);
      child.on('close', finish);
    });
    return this.agyRefreshing;
  }

  /** Should a new run on `runner` start now? */
  canRun(runner, q = {}) {
    if (runner === 'api' || isApiProvider(runner)) return { ok: true };
    const now = Date.now();
    if (runner === 'claude' && this.state.claude) {
      for (const [key, limit, label] of [
        ['five_hour', q.claude_pause_at_5h ?? 0.85, '5-hour'],
        ['seven_day', q.claude_pause_at_7d ?? 0.9, '7-day'],
      ]) {
        const w = this.state.claude[key];
        if (!w || typeof w.utilization !== 'number') continue;
        const resetMs = w.resetsAt ? w.resetsAt * 1000 : 0;
        if (w.utilization >= limit && (!resetMs || now < resetMs)) {
          const until = resetMs ? new Date(resetMs).toLocaleString() : 'the window resets';
          return {
            ok: false,
            until: resetMs || now + 3600000,
            window: label,
            utilization: w.utilization,
            limit,
            reason: `Claude ${label} usage at ${Math.round(w.utilization * 100)}% (pause threshold ${Math.round(limit * 100)}%) — waiting until ${until}`,
          };
        }
      }
      if (this.state.claude.status === 'rejected') {
        const w = this.state.claude.five_hour;
        const resetMs = w?.resetsAt ? w.resetsAt * 1000 : 0;
        if (!resetMs || now < resetMs) return { ok: false, until: resetMs || now + 3600000, window: '5-hour', reason: 'Claude rate limit reached — waiting for the window to reset' };
      }
    }
    if (runner === 'agy' && this.state.agy) {
      const min = q.agy_pause_below_remaining ?? 0.15;
      for (const key of ['five_hour', 'weekly']) {
        const w = this.state.agy[key];
        if (!w || typeof w.remaining !== 'number') continue;
        const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : 0;
        if (w.remaining < min && (!resetMs || now < resetMs)) {
          return { ok: false, reason: `agy ${key === 'weekly' ? 'weekly' : '5-hour'} quota at ${Math.round(w.remaining * 100)}% remaining — waiting` };
        }
      }
    }
    return { ok: true };
  }
}
