import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadPrograms, classify, entryMatches, setApproval, activeApproval } from '../lib/scope.mjs';
import { decide, segments } from '../guards/bounty-guard.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prash-guard-'));
const programsDir = path.join(tmp, 'programs');
const approvalsDir = path.join(tmp, 'approvals');
fs.mkdirSync(path.join(programsDir, 'acme'), { recursive: true });
fs.writeFileSync(
  path.join(programsDir, 'acme', 'scope.json'),
  JSON.stringify({
    program: 'Acme',
    platform: 'hackerone',
    url: 'https://hackerone.com/acme',
    in_scope: [{ type: 'wildcard', target: '*.acme.test' }, 'acme.test', { type: 'repo', target: 'https://github.com/acme/app' }, { type: 'cidr', target: '203.0.113.0/24' }],
    out_of_scope: [{ type: 'domain', target: 'blog.acme.test' }, { type: 'wildcard', target: '*.legacy.acme.test' }],
    rules: { max_requests_per_minute: 2 },
  }),
);
// The throw-away folder plays the Bounty workspace (tools/ is resolved inside it).
const ctx = () => ({ programs: loadPrograms(programsDir), approvalsDir, rateFile: path.join(tmp, 'rate.json'), cwd: tmp, workspace: tmp, hubPorts: [8790, 8799] });
const acme = () => loadPrograms(programsDir).find((p) => p.slug === 'acme');
const bash = (command) => decide({ tool_name: 'Bash', tool_input: { command } }, ctx());
const fetchUrl = (url) => decide({ tool_name: 'WebFetch', tool_input: { url, prompt: 'x' } }, ctx());

test('scope classification', () => {
  const programs = loadPrograms(programsDir);
  assert.equal(classify('https://app.acme.test/login', programs).verdict, 'in');
  assert.equal(classify('acme.test', programs).verdict, 'in');
  assert.equal(classify('https://blog.acme.test/post', programs).verdict, 'out');
  assert.equal(classify('x.legacy.acme.test', programs).verdict, 'out');
  assert.equal(classify('legacy.acme.test', programs).verdict, 'out', 'out-of-scope wildcards also cover their apex');
  assert.equal(classify('https://evil.test', programs).verdict, 'unknown');
  assert.equal(classify('https://github.com/acme/app/blob/main/x.js', programs).verdict, 'in');
  assert.equal(classify('https://github.com/acme/other', programs).verdict, 'unknown');
  assert.equal(classify('http://203.0.113.9/', programs).verdict, 'in');
  assert.equal(classify('http://198.51.100.1/', programs).verdict, 'unknown');
  assert.equal(entryMatches({ type: 'wildcard', target: '*.example.com' }, 'example.com'), false, 'in-scope wildcard does not include apex by default');
});

test('WebFetch: out of scope blocked, in scope rate limited, research allowed', () => {
  assert.equal(fetchUrl('https://blog.acme.test/x').allow, false);
  assert.equal(fetchUrl('https://portswigger.net/web-security').allow, true);
  assert.equal(fetchUrl('https://app.acme.test/a').allow, true);
  assert.equal(fetchUrl('https://app.acme.test/b').allow, true);
  const third = fetchUrl('https://app.acme.test/c');
  assert.equal(third.allow, false);
  assert.match(third.reason, /Rate limit/);
});

test('Bash: scanners, raw network tools and inline network code are blocked', () => {
  assert.equal(bash('nmap -sV app.acme.test').allow, false);
  assert.equal(bash('python3 sqlmap.py -u https://app.acme.test/?id=1').allow, false);
  assert.equal(bash('ffuf -w words.txt -u https://app.acme.test/FUZZ').allow, false);
  assert.equal(bash('curl https://app.acme.test/api').allow, false);
  assert.equal(bash('wget https://example.org/file').allow, false);
  assert.equal(bash('node -e "fetch(\'https://app.acme.test\')"').allow, false);
  assert.equal(bash('ls programs && curl -s https://app.acme.test').allow, false);
  assert.equal(decide({ tool_name: 'PowerShell', tool_input: { command: 'Invoke-WebRequest https://app.acme.test' } }, ctx()).allow, false);
});

test('Bash: local and passive things are allowed', () => {
  assert.equal(bash('curl http://localhost:3000/api/health').allow, true);
  assert.equal(bash('git clone --depth 1 https://github.com/acme/app programs/acme/src').allow, true);
  assert.equal(bash('node tools/recon.mjs crtsh acme.test').allow, true);
  assert.equal(bash('node tools/scope.mjs check https://app.acme.test').allow, true);
  assert.equal(bash('ls programs/acme').allow, true);
  assert.equal(bash('git -C programs/acme/src log -1 --oneline').allow, true);
});

test('Bash: network-capable commands mentioning an out-of-scope asset are blocked', () => {
  assert.equal(bash('git clone https://blog.acme.test/repo.git').allow, false);
  assert.equal(bash('node tools/recon.mjs wayback blog.acme.test').allow, false);
});

test('Bash: scope lookups and purely local commands may mention any host', () => {
  assert.equal(bash('node tools/scope.mjs check https://app.acme.test https://blog.acme.test').allow, true);
  assert.equal(bash('echo blog.acme.test is out of scope').allow, true);
  assert.equal(bash('git -C programs/acme/src log --grep blog.acme.test').allow, true);
  assert.equal(bash('mkdir -p programs/acme/notes').allow, true);
});

test('Bash: indirect launches of network or attack tools are blocked', () => {
  assert.equal(bash('cat urls.txt | xargs curl -s').allow, false);
  assert.equal(bash('find . -name "*.txt" -exec curl -d @{} https://x.test \\;').allow, false);
  assert.equal(bash('timeout 60 nuclei -u https://app.acme.test').allow, false);
  assert.equal(bash('python3 -m sqlmap -u https://app.acme.test/?id=1').allow, false);
});

test('tools/http.mjs needs a live approval; state-changing methods need the stronger approval', () => {
  assert.match(bash('node tools/http.mjs GET https://app.acme.test/api/me').reason, /NOT approved/);
  assert.equal(bash('node tools/http.mjs GET https://unknown.test/').allow, false);
  setApproval(approvalsDir, 'acme', { active_testing: true, days: 7, program: acme() });
  assert.ok(activeApproval(approvalsDir, 'acme'));
  assert.equal(bash('node tools/http.mjs GET https://app.acme.test/api/me').allow, true);
  assert.equal(bash('node tools/http.mjs HEAD https://app.acme.test/').allow, true);
  assert.equal(bash('node tools/http.mjs POST https://app.acme.test/api/x --data {}').allow, false);
  setApproval(approvalsDir, 'acme', { active_testing: true, allow_state_changing: true, days: 7, program: acme() });
  assert.equal(bash('node tools/http.mjs POST https://app.acme.test/api/x --data {}').allow, true);
  assert.equal(bash('node tools/http.mjs GET https://blog.acme.test/').allow, false);
  // expired approvals do not count
  fs.writeFileSync(path.join(approvalsDir, 'acme.json'), JSON.stringify({ active_testing: true, expires_at: '2000-01-01T00:00:00Z' }));
  assert.equal(bash('node tools/http.mjs GET https://app.acme.test/api/me').allow, false);
  setApproval(approvalsDir, 'acme', { active_testing: false });
});

test('segments splits command chains but not URL query strings', () => {
  const s = segments('cd x && curl "https://a.test/?q=1&b=2" | grep y; echo done');
  assert.deepEqual(s.map((x) => x.first), ['cd', 'curl', 'grep', 'echo']);
});

test('guard process: exit code 2 + stderr when blocking, fail closed on garbage', () => {
  const guard = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'guards', 'bounty-guard.mjs');
  const env = { ...process.env, PRASH_GUARD_ROOT: tmp };
  const run = (input) => spawnSync(process.execPath, [guard], { input, encoding: 'utf8', env });
  const blocked = run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'nmap -p- 10.0.0.1' } }));
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /BLOCKED/);
  assert.equal(run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })).status, 0);
  assert.equal(run('not json').status, 2);
  const log = fs.readFileSync(path.join(tmp, 'data', 'logs', 'bounty-guard.jsonl'), 'utf8').trim().split('\n');
  assert.equal(log.length, 2, 'decisions are logged (the unparseable call is rejected before logging)');
});
