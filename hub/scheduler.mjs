// Optional recurring tasks from config.json "schedules" (all disabled by default).
// Only runs while the hub is running. Missed runs older than 18h are skipped, not piled up.
// Every tick (once a minute) it also starts parked follow-ups whose daily limit has reset, and queues the
// automatic self-improvement pass for agents that have enough new lessons (hub.releaseParked / maybeAutoEvolve).
// Weekly "evolve" schedules are the other half of that same evolve policy (hub.evolveSkipReason).
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './lib/util.mjs';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Newest change time (ms) of an agent's lessons.md and its skills/ files, 0 if none. */
export function newestLearning(agentDir) {
  let newest = 0;
  const see = (file) => {
    try {
      newest = Math.max(newest, fs.statSync(file).mtimeMs);
    } catch {
      /* missing: nothing learned there */
    }
  };
  see(path.join(agentDir, 'lessons.md'));
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 4) walk(full, depth + 1);
      } else see(full);
    }
  };
  walk(path.join(agentDir, 'skills'), 0);
  return newest;
}

/** Most recent time this schedule was due at or before `now` (local time). */
export function lastDueTime(s, now = new Date()) {
  const [hh, mm] = String(s.at || '09:00').split(':').map((n) => Number(n) || 0);
  if (s.every === 'hourly') {
    const d = new Date(now);
    d.setMinutes(mm, 0, 0);
    if (d > now) d.setHours(d.getHours() - 1);
    return d;
  }
  const d = new Date(now);
  d.setHours(hh, mm, 0, 0);
  if (s.every === 'weekly') {
    const target = DAYS.indexOf(String(s.day || 'mon').slice(0, 3).toLowerCase());
    const diff = (d.getDay() - (target < 0 ? 1 : target) + 7) % 7;
    d.setDate(d.getDate() - diff);
    if (d > now) d.setDate(d.getDate() - 7);
    return d;
  }
  if (d > now) d.setDate(d.getDate() - 1);
  return d;
}

export class Scheduler {
  constructor(hub) {
    this.hub = hub;
    this.file = path.join(hub.dataDir, 'schedule-state.json');
    this.state = readJson(this.file, {}) || {};
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 60000);
    setTimeout(() => this.tick(), 5000).unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  save() {
    writeJson(this.file, this.state);
  }

  /**
   * "only_if_changed" (used by the weekly Evolve passes): skip when the agent's lessons and skills haven't changed
   * since the last run of this schedule finished, so a quiet agent doesn't spend quota on an empty pass.
   */
  nothingNew(s, mine) {
    const last = mine.find((t) => t.status === 'done'); // the store lists newest first
    if (!last) return false;
    let dir;
    try {
      dir = this.hub.agentDir(s.agent);
    } catch {
      return false;
    }
    const finished = Date.parse(last.runs?.[last.runs.length - 1]?.finished_at || last.updated_at);
    return Number.isFinite(finished) && newestLearning(dir) <= finished;
  }

  tick(now = new Date()) {
    for (const [name, fn] of [
      ['release parked', this.hub.releaseParked],
      ['auto-evolve', this.hub.maybeAutoEvolve],
    ]) {
      if (typeof fn !== 'function') continue;
      try {
        fn(now);
      } catch (err) {
        this.hub.log(`${name} failed: ${err.stack || err}`);
      }
    }
    this.runSchedules(now);
  }

  runSchedules(now = new Date()) {
    const schedules = this.hub.config().schedules || [];
    for (const s of schedules) {
      if (!s?.id) continue;
      if (!s.enabled) continue;
      if (!this.state[s.id]) {
        // First time we see this schedule enabled: start from the next occurrence.
        this.state[s.id] = now.toISOString();
        this.save();
        continue;
      }
      if (s.every === 'interval') {
        // "every N hours" since the last run (e.g. an agent that wanders on its own).
        const hours = Math.max(0.25, Number(s.hours) || 6);
        if (now - new Date(this.state[s.id]) < hours * 3600000) continue;
      } else {
        const due = lastDueTime(s, now);
        if (new Date(this.state[s.id]) >= due) continue;
        if (now - due > 18 * 3600000) {
          this.state[s.id] = now.toISOString();
          this.save();
          continue;
        }
      }
      this.state[s.id] = now.toISOString();
      this.save();
      const mine = this.hub.store.list().filter((t) => t.schedule_id === s.id);
      if (mine.some((t) => ['queued', 'running', 'proposed'].includes(t.status))) continue;
      if (s.mode === 'evolve' && typeof this.hub.evolveSkipReason === 'function') {
        // An agent's weekly evolve slot is part of its one evolve policy (hub.mjs): same clock as the automatic pass.
        const why = this.hub.evolveSkipReason(s.agent, now);
        if (why) {
          this.hub.log(`schedule ${s.id} skipped: ${s.agent}: ${why}`);
          continue;
        }
      } else if (s.only_if_changed && this.nothingNew(s, mine)) {
        this.hub.log(`schedule ${s.id} skipped: ${s.agent} learned nothing new since its last run`);
        continue;
      }
      try {
        this.hub.createTask({ text: s.input || '', agent: s.agent, mode: s.mode, title: s.title, source: 'schedule', schedule_id: s.id });
      } catch (err) {
        this.hub.log(`schedule ${s.id} failed: ${err.message}`);
      }
    }
  }
}
