#!/usr/bin/env node
// PreToolUse hook for the Bounty agent (Claude Code runner). Claude Code sends the pending tool call as
// JSON on stdin. Exit 0 = no objection (normal permission rules still apply); exit 2 = blocked, and the
// stderr text is shown to the agent. Every decision is logged to data/logs/bounty-guard.jsonl.
//
// It enforces, deterministically:
//  - never touch assets listed as out of scope in any programs/<slug>/scope.json
//  - no scanners / fuzzers / brute-forcers / DoS tools, ever
//  - no direct network clients (curl, wget, nc, inline scripts...) against non-local hosts
//  - active requests only via tools/http.mjs, only to assets that were in scope when the user approved active
//    testing for that program (the approval keeps a snapshot of the scope; the agent can't widen it later)
//  - node runs only the three tools themselves (no other scripts, inline code or node options)
//  - git only in a safe form: no options that run programs or write files, clones only into the workspace
//  - no output redirection to files, command substitution or VAR=value prefixes (they slip past the checks)
//  - the hub's own API is off-limits; in-scope page reads (WebFetch) are rate limited
// It fails closed: when anything goes wrong the call is blocked, and the hub runs it as `node … || exit 2`, so
// even a guard that cannot start blocks instead of letting the call through.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, ensureDir, nowIso, truncate } from '../lib/util.mjs';
import { loadPrograms, classify, hostOf, isLocalHost, activeApproval, approvalCovers, rateLimitHit, programRules, SAFE_METHODS } from '../lib/scope.mjs';

// PRASH_GUARD_ROOT exists only so tests can point the guard at a throw-away folder.
const ROOT = process.env.PRASH_GUARD_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const OFFENSIVE = new Set([
  'nmap', 'masscan', 'zmap', 'rustscan', 'naabu', 'unicornscan', 'sqlmap', 'ffuf', 'gobuster', 'dirb', 'dirbuster', 'dirsearch',
  'feroxbuster', 'wfuzz', 'nikto', 'nuclei', 'wpscan', 'joomscan', 'droopescan', 'hydra', 'medusa', 'patator', 'ncrack',
  'crackmapexec', 'netexec', 'nxc', 'responder', 'msfconsole', 'msfvenom', 'metasploit', 'hashcat', 'commix', 'xsstrike',
  'dalfox', 'arjun', 'katana', 'hakrawler', 'gospider', 'httpx', 'subfinder', 'amass', 'assetfinder', 'shuffledns', 'puredns',
  'massdns', 'dnsx', 'burpsuite', 'zaproxy', 'zap.sh', 'wapiti', 'skipfish', 'slowloris', 'hping', 'hping3', 'siege', 'wrk',
  'vegeta', 'locust', 'goldeneye', 'xerxes', 'thc-ssl-dos', 'sslyze', 'testssl', 'testssl.sh', 'eyewitness', 'aquatone', 'gowitness',
  'waybackurls', 'gau', 'ghauri', 'jaeles', 'interactsh-client',
]);
export const NET_CLIENTS = new Set([
  'curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'http', 'https', 'httpie', 'xh', 'nc', 'ncat', 'netcat',
  'telnet', 'ssh', 'scp', 'sftp', 'ftp', 'socat', 'openssl', 'aria2c', 'lynx', 'w3m', 'links', 'ping', 'traceroute', 'tracert',
  'dig', 'nslookup', 'host', 'whois', 'test-netconnection', 'tnc', 'start-bitstransfer',
]);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'py', 'deno', 'bun', 'ruby', 'perl', 'php', 'pwsh', 'powershell', 'bash', 'sh', 'zsh', 'cmd']);
// Commands that cannot reach the network on their own (unless they launch a network tool, checked separately).
const LOCAL_ONLY = new Set(['ls', 'dir', 'wc', 'mkdir', 'cat', 'type', 'head', 'tail', 'grep', 'rg', 'findstr', 'sort', 'uniq', 'cut', 'echo', 'printf', 'pwd', 'cd', 'diff', 'stat', 'file', 'tree', 'jq', 'true']);
const GIT_NETWORK = /\bgit\b.*\b(clone|fetch|pull|push|ls-remote|submodule|remote|archive\s+--remote)\b/;
const PREFIXES = new Set(['sudo', 'env', 'time', 'nohup', 'nice', 'exec', 'command', 'call', '&', 'start']);
// Commands that run another program given as an argument (xargs node …, find -exec node …).
const LAUNCHERS = new Set(['xargs', 'find', 'parallel', 'timeout', 'watch', 'stdbuf', 'ionice', 'script', 'busybox']);
const CD = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl']);

// The only scripts node may run: the agent's guarded tools (tools/ is read-only for the agent).
export const NODE_TOOLS = ['http.mjs', 'recon.mjs', 'scope.mjs'];

// git: read-only subcommands run anywhere; these change a repository, so they only run inside a clone in the
// workspace (never in the hub's own repository). Everything else (config, submodule, worktree, bisect, …) is blocked.
const GIT_READ = new Set([
  'log', 'show', 'grep', 'diff', 'status', 'ls-files', 'ls-tree', 'blame', 'annotate', 'rev-parse', 'rev-list', 'shortlog',
  'describe', 'cat-file', 'name-rev', 'whatchanged', 'count-objects', 'version', 'merge-base', 'show-ref', 'for-each-ref', 'cherry',
]);
const GIT_IN_CLONE = new Set(['checkout', 'switch', 'restore', 'reset', 'fetch', 'pull', 'branch', 'tag']);
const GIT_GLOBAL_OK = new Set(['--no-pager', '-P', '--no-optional-locks']);
// Options that run a program, write a file where the agent chooses, or read outside the repository.
const GIT_BAD_OPTION =
  /^(?:--(?:output|open-files-in-pager|ext-diff|exec|upload-pack|receive-pack|template|config|separate-git-dir|recurse-submodules|recursive|bare|mirror|no-index|untracked|no-exclude-standard|git-dir|work-tree)(?:=|$)|-O)/;
// clone / fetch / pull: only these options (anything else could set config, run a program or recurse).
const GIT_NET_OPTION =
  /^(?:--(?:depth|shallow-since|shallow-exclude|branch|filter|origin|jobs)(?:=.+)?|--(?:single-branch|no-single-branch|no-tags|tags|quiet|verbose|progress|no-progress|no-checkout|sparse|prune|all|unshallow|ff-only|ff|no-ff|rebase|no-rebase|no-recurse-submodules)|-[bqvnoj])$/;
const GIT_NET_VALUE = new Set(['--depth', '--shallow-since', '--shallow-exclude', '--branch', '--filter', '--origin', '--jobs', '-b', '-o', '-j']);

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>|]+/gi;
const HOST_RE = /(?<![\w./@-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?::\d{1,5})?(?![\w-])/gi;

export const urlsIn = (s) => [...String(s).matchAll(URL_RE)].map((m) => m[0].replace(/[),.;]+$/, ''));
export const hostsIn = (s) => [...String(s).replace(URL_RE, ' ').matchAll(HOST_RE)].map((m) => m[1].toLowerCase());

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function segments(cmd) {
  return String(cmd)
    .split(/\|\||&&|[|;\n]|(?<![\w=?])&(?!\w+=)/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((text) => {
      const tokens = text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
      let k = 0;
      const envs = []; // VAR=value prefixes (and `env`): they can change what a tool does (NODE_OPTIONS, GIT_*…)
      while (k < tokens.length && (ASSIGNMENT.test(tokens[k]) || PREFIXES.has(tokens[k].toLowerCase()))) {
        if (ASSIGNMENT.test(tokens[k]) || tokens[k].toLowerCase() === 'env') envs.push(tokens[k]);
        k++;
      }
      const raw = (tokens[k] || '').replace(/^["']|["']$/g, '');
      const first = path.basename(raw.replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
      return { text, tokens: tokens.slice(k).map((t) => t.replace(/^["']|["']$/g, '')), first, envs };
    });
}

/**
 * Shell features that write files or run commands the per-command checks never see: output redirection to a
 * file (`git log --format=… > tools/http.mjs`), command substitution ($(…), backticks) and process substitution.
 * Returns what was found, or null. Redirecting to /dev/null (or NUL) and duplicating streams (2>&1) are fine.
 */
export function shellTrick(cmd) {
  const s = String(cmd);
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === '\\') i++;
      else if (quote === '"' && (ch === '`' || (ch === '$' && s[i + 1] === '('))) return 'command substitution';
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`' || (ch === '$' && s[i + 1] === '(')) return 'command substitution';
    if ((ch === '<' || ch === '>') && s[i + 1] === '(') return 'process substitution';
    if (ch === '>') {
      let j = i + 1;
      if (s[j] === '>' || s[j] === '|') j++;
      if (s[j] === '&') continue; // 2>&1, >&2: duplicates a stream, writes no file
      while (s[j] === ' ' || s[j] === '\t') j++;
      const target = (s.slice(j).match(/^[^\s;|&<>()]+/) || [''])[0];
      if (!/^["']?(\/dev\/null|nul)["']?$/i.test(target)) return 'output redirection to a file';
      i = j + target.length - 1;
    }
  }
  return null;
}

/** Git Bash style "/c/Users/…" → "c:/Users/…"; surrounding quotes removed. */
function nativePath(p) {
  let s = String(p ?? '')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (process.platform === 'win32') s = s.replace(/^\/([a-zA-Z])(?=\/|$)/, (m, d) => `${d}:`);
  return s;
}
const resolveIn = (base, p) => path.resolve(base, nativePath(p));
const samePath = (a, b) => path.relative(a, b) === '';
function isInside(child, parent) {
  const r = path.relative(parent, child);
  return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
}

const allow = (reason) => ({ allow: true, reason });
const block = (reason) => ({ allow: false, reason });

/** Which of the agent's tools a `node …` command runs (resolved from the real working folder), or a block. */
function checkNode(tokens, cwd, toolsDir) {
  const script = tokens[1] || '';
  const name =
    cwd && script && !script.startsWith('-') ? NODE_TOOLS.find((n) => samePath(resolveIn(cwd, script), path.join(toolsDir, n))) : null;
  if (name) return { name };
  return {
    blocked: block(
      `node runs only your tools: node tools/http.mjs, tools/recon.mjs or tools/scope.mjs, started from your workspace folder ` +
        `(${toolsDir.replace(/[\\/]tools$/, '')}). Other scripts, inline code (-e/-p) and node options are blocked.`,
    ),
  };
}

function checkGit(tokens, cwd, workspace) {
  let i = 1;
  let dir = cwd;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    const t = tokens[i];
    if (t === '-C') {
      if (tokens[i + 1] === undefined) return block('git -C needs a folder.');
      dir = dir ? resolveIn(dir, tokens[i + 1]) : null;
      i += 2;
      continue;
    }
    if (GIT_GLOBAL_OK.has(t)) {
      i++;
      continue;
    }
    return block(`git option "${t}" is not allowed for the agent (only -C <folder>): options like -c or --git-dir can make git run programs.`);
  }
  const sub = String(tokens[i] || '').toLowerCase();
  const args = tokens.slice(i + 1);
  if (!sub) return null;
  if (sub === 'clone') return checkClone(args, dir, workspace);
  if (!GIT_READ.has(sub) && !GIT_IN_CLONE.has(sub)) {
    return block(
      `"git ${sub}" is not allowed for the agent. Allowed: git clone into your workspace, read-only commands (log, show, grep, diff, ` +
        'status, blame, …) and checkout/switch/reset/fetch/pull/branch/tag inside a repository you cloned (git -C programs/<slug>/src …).',
    );
  }
  const bad = args.find((a) => GIT_BAD_OPTION.test(a));
  if (bad) return block(`git option "${bad}" is not allowed for the agent: it can run a program, write a file anywhere, or read outside the repository.`);
  if (GIT_IN_CLONE.has(sub)) {
    let isClone = false;
    try {
      isClone = !!dir && isInside(dir, workspace) && !samePath(dir, workspace) && fs.statSync(path.join(dir, '.git')).isDirectory();
    } catch {}
    if (!isClone) return block(`"git ${sub}" changes a repository, so it only runs inside one you cloned into your workspace: git -C programs/<slug>/src ${sub} …`);
    if (sub === 'fetch' || sub === 'pull') {
      const opt = netOptions(args);
      if (opt.blocked) return opt.blocked;
    }
  }
  return null;
}

/** Options of clone/fetch/pull: only the allowlisted ones. Returns { positional } or { blocked }. */
function netOptions(args) {
  const positional = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') {
      positional.push(...args.slice(k + 1));
      break;
    }
    if (a.startsWith('-')) {
      if (!GIT_NET_OPTION.test(a)) return { blocked: block(`git option "${a}" is not allowed for the agent here. Example: git clone --depth 1 <repo> programs/<slug>/src`) };
      if (GIT_NET_VALUE.has(a)) k++;
      continue;
    }
    positional.push(a);
  }
  return { positional };
}

function checkClone(args, dir, workspace) {
  const opt = netOptions(args);
  if (opt.blocked) return opt.blocked;
  const [repo, dest] = opt.positional;
  if (!repo) return null; // git just prints its usage
  if (repo.includes('::')) return block('Remote-helper transports ("<name>::…", e.g. ext::) are not allowed for the agent. Clone an https:// or git@ URL.');
  if (!dir) return block('Run git clone from your workspace folder (cd back into it first).');
  const target = dest ? resolveIn(dir, dest) : path.join(dir, path.basename(repo.replace(/[\\/]+$/, '')).replace(/\.git$/i, ''));
  const toolsDir = path.join(workspace, 'tools');
  if (!isInside(target, workspace) || samePath(target, workspace) || isInside(target, toolsDir)) {
    return block(`Clone into your workspace, e.g. git clone --depth 1 <repo> programs/<slug>/src (not ${dest || target}).`);
  }
  return null;
}

/** Mentions the hub's own address (its API holds your approvals and the user's keys). */
function mentionsHub(text, hubPorts) {
  for (const port of hubPorts) {
    if (new RegExp(`(localhost|127\\.\\d+\\.\\d+\\.\\d+|\\[::1\\]|0\\.0\\.0\\.0|\\[::\\]):${port}(?!\\d)`, 'i').test(text)) return true;
  }
  return false;
}

/** Pure decision function (exported for tests). */
export function decide(input, ctx) {
  const tool = input?.tool_name;
  const ti = input?.tool_input || {};
  const programs = ctx.programs || [];
  const hubPorts = (ctx.hubPorts || []).map(String);

  if (tool === 'WebFetch') {
    const url = String(ti.url || '');
    if (isLocalHost(hostOf(url))) return block('Fetching this laptop (localhost) is not allowed for the agent. Verify things locally with the tools you are allowed to run.');
    const c = classify(url, programs);
    if (c.verdict === 'out') return block(`${hostOf(url)} is OUT OF SCOPE for program "${c.program}" (${c.entry.target}). Do not access it.`);
    if (c.verdict === 'in') {
      const rules = programRules(programs, c.program);
      const max = Math.min(Number(rules.max_requests_per_minute) || 10, 30);
      if (ctx.rateFile) {
        const rl = rateLimitHit(ctx.rateFile, `webfetch:${hostOf(url)}`, max);
        if (!rl.ok) return block(`Rate limit: ${rl.count} requests to ${hostOf(url)} in the last minute (program max ${max}). Wait and slow down.`);
      }
      return allow(`in-scope page read (${c.program})`);
    }
    return allow('research read');
  }

  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = String(ti.command || '');
    const trick = shellTrick(cmd);
    if (trick) {
      return block(
        `${trick[0].toUpperCase()}${trick.slice(1)} is not allowed for the agent: it can write files or run commands that these checks never see. ` +
          'Write files with the Write tool and run one plain command at a time.',
      );
    }
    if (mentionsHub(cmd, hubPorts)) return block("The hub's own address is off-limits for the agent.");
    const cwd0 = path.resolve(nativePath(input?.cwd || ctx.cwd || process.cwd()));
    const workspace = path.resolve(ctx.workspace || cwd0);
    const toolsDir = path.resolve(ctx.toolsDir || path.join(workspace, 'tools'));
    let cwd = cwd0; // follows `cd` inside this one command (null = unknown)
    for (const seg of segments(cmd)) {
      const { first, text, tokens, envs } = seg;
      if (envs.length) return block('VAR=value prefixes (and env) are not allowed for the agent: they change what a tool does. Run the command without them.');
      if (CD.has(first)) {
        const arg = tokens.slice(1).find((t) => !/^\/d$/i.test(t) && !t.startsWith('-'));
        cwd = arg && arg !== '~' && cwd ? resolveIn(cwd, arg) : null;
        continue;
      }
      let nodeTool = null;
      if (first === 'node') {
        const r = checkNode(tokens, cwd, toolsDir);
        if (r.blocked) return r.blocked;
        nodeTool = r.name;
        // Pure scope lookups never send traffic, so they may mention any host.
        if (nodeTool === 'scope.mjs') continue;
      }
      if (first === 'git') {
        const r = checkGit(tokens, cwd, workspace);
        if (r) return r;
      }
      const toolName = (t) => path.basename(t.replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|py|sh|ps1|jar)$/, '');
      const names = tokens.filter((t) => !t.includes('://')).map(toolName);
      if (LAUNCHERS.has(first) && names.slice(1).some((n) => INTERPRETERS.has(n))) {
        return block(`This command starts a program indirectly (${first} … ${names.slice(1).find((n) => INTERPRETERS.has(n))}). Run your tools directly: node tools/<tool>.mjs …`);
      }
      const launchesNetTool = names.some((n) => NET_CLIENTS.has(n) || OFFENSIVE.has(n));
      const local = (LOCAL_ONLY.has(first) || (first === 'git' && !GIT_NETWORK.test(text))) && !launchesNetTool;
      if (local) continue;
      for (const target of [...urlsIn(text), ...hostsIn(text)]) {
        const c = classify(target, programs);
        if (c.verdict === 'out') return block(`${hostOf(target)} is OUT OF SCOPE for program "${c.program}" (${c.entry.target}). Do not touch it.`);
      }
      if (OFFENSIVE.has(first) || (INTERPRETERS.has(first) && names.slice(1).some((n) => OFFENSIVE.has(n)))) {
        return block(`"${first}" is an automated scanning/attack tool. The agent never runs these; write a manual test plan for the user instead.`);
      }
      if (!NET_CLIENTS.has(first) && !INTERPRETERS.has(first) && names.slice(1).some((n) => OFFENSIVE.has(n))) {
        return block(`This command launches an automated scanning/attack tool indirectly. The agent never runs these; write a manual test plan for the user instead.`);
      }
      if (!NET_CLIENTS.has(first) && first !== 'git' && !INTERPRETERS.has(first) && names.slice(1).some((n) => NET_CLIENTS.has(n))) {
        return block(`This command launches a network tool indirectly (e.g. via xargs/find -exec). Use WebFetch, node tools/recon.mjs, or node tools/http.mjs (after approval).`);
      }
      if (nodeTool === 'http.mjs') {
        const url = urlsIn(text)[0];
        if (!url) return block('tools/http.mjs needs a full URL (https://...).');
        const c = classify(url, programs);
        if (c.verdict !== 'in') return block(`${hostOf(url)} is not in scope of any program in programs/*/scope.json. Active requests are only for in-scope assets.`);
        const appr = activeApproval(ctx.approvalsDir, c.program);
        if (!appr) return block(`Active testing is NOT approved for "${c.program}". Put the request in your test plan and ask the user to approve active testing in the hub (Bounty page → Programs).`);
        if (!approvalCovers(appr, url)) {
          return block(`${hostOf(url)} was not in the scope the user approved for "${c.program}" (scope.json changed after the approval). Ask the user to review the scope and approve again in the hub.`);
        }
        const idx = tokens.findIndex((t) => /http\.mjs$/.test(t));
        const method = String(tokens[idx + 1] || 'GET').toUpperCase();
        if (!SAFE_METHODS.has(method) && !appr.allow_state_changing) return block(`${method} is state-changing; the user approved read-only testing for "${c.program}". Ask before sending ${method} requests.`);
        continue;
      }
      if (nodeTool === 'recon.mjs') continue; // the tool enforces scope itself
      if (NET_CLIENTS.has(first)) {
        const targets = [...urlsIn(text), ...hostsIn(text)];
        const remote = targets.filter((t) => !isLocalHost(hostOf(t)));
        if (remote.length || !targets.length) return block(`Direct network tools ("${first}") are not allowed for the agent. Use WebFetch for reading public pages, node tools/recon.mjs for passive recon, or node tools/http.mjs (after approval) for single requests.`);
        continue;
      }
      if (INTERPRETERS.has(first) && /\s-(e|c|p|command|encodedcommand)\b/i.test(text)) {
        const remote = urlsIn(text).filter((t) => !isLocalHost(hostOf(t)));
        if (remote.length || /\b(fetch|requests\.|urllib|http\.client|axios|socket|Invoke-WebRequest|WebClient|XMLHttpRequest)\b/i.test(text)) {
          return block('Inline scripts that make network requests are not allowed. Use node tools/http.mjs (after approval) instead.');
        }
      }
    }
    return allow('command ok');
  }
  return allow('not guarded');
}

function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    process.stderr.write('[bounty-guard] BLOCKED: could not read the tool call (fail closed).');
    process.exit(2);
  }
  let d;
  try {
    const cfg = readJson(path.join(ROOT, 'config.json'), {}) || {};
    const bountyDir = path.resolve(ROOT, cfg.agents?.bounty?.dir || 'agents/bounty');
    const ctx = {
      programs: loadPrograms(path.join(bountyDir, 'programs')),
      approvalsDir: path.join(ROOT, 'data', 'approvals', 'bounty'),
      rateFile: path.join(ensureDir(path.join(ROOT, 'data', 'state')), 'bounty-rate.json'),
      workspace: bountyDir,
      toolsDir: path.join(bountyDir, 'tools'),
      hubPorts: [cfg.hub?.port || 8790, cfg.hub?.remote?.port || 8799],
    };
    d = decide(input, ctx);
  } catch (err) {
    d = block(`guard error (fail closed): ${err.message}`);
  }
  try {
    const logFile = path.join(ensureDir(path.join(ROOT, 'data', 'logs')), 'bounty-guard.jsonl');
    const detail = input?.tool_input?.url || input?.tool_input?.command || '';
    fs.appendFileSync(logFile, JSON.stringify({ at: nowIso(), tool: input?.tool_name, allow: d.allow, reason: d.reason, detail: truncate(detail, 400), session: input?.session_id || null }) + '\n');
  } catch {}
  if (!d.allow) {
    process.stderr.write(`[bounty-guard] BLOCKED: ${d.reason}`);
    process.exit(2);
  }
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`[bounty-guard] BLOCKED: guard error (fail closed): ${err?.message || err}`);
    process.exit(2);
  }
}
