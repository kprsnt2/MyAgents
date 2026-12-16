// Local git history for the agents: after each run the hub commits what changed in that agent's folder
// (skills, lessons, notes...) so you can watch them evolve. Never pushes anywhere. Personal folders are
// excluded by .gitignore. If the project is not a git repository, this does nothing.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { cleanChildEnv, ensureDir, safeJoin, toPosix, truncate } from './lib/util.mjs';

/**
 * Settings that would make git start another program. The hub's own git calls override them, so a value planted
 * in the repository's .git/config or .git/hooks (e.g. by an agent's shell) never runs inside the hub. Diffs are
 * also run with --no-ext-diff --no-textconv.
 */
export function safeGitArgs(noHooksDir) {
  return ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${toPosix(noHooksDir)}`, '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', '-c', 'log.showSignature=false'];
}

export function git(root, args, { input, noHooksDir = path.join(root, 'data', 'runtime', 'no-git-hooks') } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      ensureDir(noHooksDir);
      child = spawn('git', [...safeGitArgs(noHooksDir), ...args], { cwd: root, env: cleanChildEnv({ GIT_TERMINAL_PROMPT: '0' }), windowsHide: true });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: e.message });
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ code: -1, stdout: out, stderr: e.message }));
    child.on('close', (code) => resolve({ code, stdout: out, stderr: err }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export class GitHistory {
  constructor(hub) {
    this.hub = hub;
    this.chain = Promise.resolve();
    this.identity = null;
  }

  isRepo() {
    return fs.existsSync(path.join(this.hub.root, '.git'));
  }

  enabled() {
    return this.hub.config().git?.auto_commit !== false && this.isRepo();
  }

  async identityArgs() {
    if (this.identity) return this.identity;
    const name = (await git(this.hub.root, ['config', 'user.name'])).stdout.trim();
    const email = (await git(this.hub.root, ['config', 'user.email'])).stdout.trim();
    this.identity = name && email ? [] : ['-c', `user.name=${name || 'pRAsh Agents'}`, '-c', `user.email=${email || 'agents@prash.local'}`];
    return this.identity;
  }

  /** Commit changes inside one agent's folder (plus shared/). Serialized so runs never race on the index. */
  commitAgent(agentKey, message) {
    if (!this.enabled()) return Promise.resolve(false);
    const run = async () => {
      const root = this.hub.root;
      const dir = toPosix(path.relative(root, this.hub.agentDir(agentKey)));
      const add = await git(root, ['add', '-A', '--', dir, 'shared']);
      if (add.code !== 0) {
        this.hub.log(`git add failed: ${add.stderr.trim()}`);
        return false;
      }
      const staged = await git(root, ['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', '--', dir, 'shared']);
      if (staged.code === 0) return false;
      const id = await this.identityArgs();
      const res = await git(root, [...id, 'commit', '-q', '-m', message, '--', dir, 'shared']);
      if (res.code !== 0) this.hub.log(`git commit failed: ${res.stderr.trim()}`);
      return res.code === 0;
    };
    this.chain = this.chain.then(run, run);
    return this.chain;
  }

  afterRun({ task, status, skillsChanged = [], files = [] }) {
    if (!task || !this.enabled()) return;
    if (task.kind === 'chat' && !skillsChanged.length && !files.length) return;
    const subject = truncate(`${task.agent}: ${task.kind === 'chat' ? 'chat' : task.title} [${task.id}]`, 120);
    const body = [`Status: ${status}`, skillsChanged.length ? `Skills updated: ${skillsChanged.join(', ')}` : '', files.length ? `Files: ${files.slice(0, 20).join(', ')}${files.length > 20 ? ' …' : ''}` : '']
      .filter(Boolean)
      .join('\n');
    return this.commitAgent(task.agent, `${subject}\n\n${body}`);
  }

  /** Commits that touched a file (relative to the agent folder), newest first, with diffs. */
  async history(agentKey, rel, limit = 15) {
    if (!this.isRepo()) return { repo: false, commits: [] };
    const root = this.hub.root;
    const p = toPosix(path.relative(root, safeJoin(this.hub.agentDir(agentKey), rel))); // stays inside the agent's folder
    const log = await git(root, ['log', '--follow', `-n${Math.min(limit, 50)}`, '--format=%H%x1f%aI%x1f%s', '--', p]);
    const commits = [];
    for (const line of log.stdout.split('\n').filter(Boolean)) {
      const [hash, date, subject] = line.split('\x1f');
      if (!/^[0-9a-f]{7,64}$/i.test(hash)) continue;
      const show = await git(root, ['show', '--format=', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=2', hash, '--', p]);
      commits.push({ hash, date, subject, diff: truncate(show.stdout, 20000) });
    }
    return { repo: true, path: p, commits };
  }
}
