// Emulates `claude -p --output-format stream-json --verbose` for tests (same event shapes as Claude Code 2.1).
// Work prompts react to words in the prompt: ASK → needs-input, PROPOSE → outbox proposal, SLEEP → long run,
// CRASH → exit without result, MIRRORSKILL → writes a skill into the .agents/skills mirror, FAILRESULT → error.
// Sticky behaviours (they last for every later run in the same workspace): ALWAYSASK → every run ends with
// needs-approval; ALWAYSFAIL → every run stops at the budget limit. USAGELIMIT → this run hits the usage limit.
// Chat prompts (they start with "# Chat" or "New in") reply "Reply from <agent>." and react to ASK,
// MENTION:<agent> (mention that agent once) and PINGPONG (chief and learner keep mentioning each other).
import fs from 'node:fs';

const args = process.argv.slice(2);
const val = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const resume = args.includes('--resume');
const sid = val('--session-id') || val('--resume') || 'no-session';
const prompt = fs.readFileSync(0, 'utf8');
const agent = process.env.PRASH_AGENT || 'agent';
const isChat = prompt.startsWith('# Chat') || prompt.startsWith('New in ');
const work = (word) => !isChat && prompt.includes(word);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

fs.writeFileSync('.fake-last-run.json', JSON.stringify({ args, prompt, resume, cwd: process.cwd(), chat: isChat }, null, 2));
if (work('ALWAYSASK')) fs.writeFileSync('.fake-always-ask', '1');
if (work('ALWAYSFAIL')) fs.writeFileSync('.fake-always-fail', '1');
const alwaysAsk = !isChat && fs.existsSync('.fake-always-ask');
const alwaysFail = !isChat && fs.existsSync('.fake-always-fail');
out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake-model', permissionMode: val('--permission-mode'), skills: fs.existsSync('.claude/skills') ? fs.readdirSync('.claude/skills') : [] });
if (work('CRASH')) {
  process.stderr.write('fake crash: something went wrong\n');
  process.exit(3);
}
if (!isChat) {
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: `${process.cwd()}\\notes\\fake.md` } }] }, session_id: sid, parent_tool_use_id: null });
  fs.mkdirSync('notes', { recursive: true });
  fs.writeFileSync('notes/fake.md', `resume=${resume}\nprompt chars=${prompt.length}\n`);
  out({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', decision_reason: 'no approval surface in this session' });
}
if (work('PROPOSE')) {
  const slug = (prompt.match(/PROPOSE:([a-z0-9-]+)/) || [])[1] || 'lesson-2';
  fs.mkdirSync('outbox', { recursive: true });
  fs.writeFileSync('outbox/next.json', JSON.stringify({ agent: 'learner', mode: 'study', title: `Next: ${slug}`, input: `https://example.org/${slug}?utm_source=x`, why: 'continues the course' }));
  if (!prompt.includes('PROPOSE:')) fs.writeFileSync('outbox/bad.json', '{ not json');
}
if (work('HIRE:')) {
  const key = prompt.match(/HIRE:([a-z0-9-]+)/)[1];
  fs.mkdirSync('outbox', { recursive: true });
  fs.writeFileSync(`outbox/hire-${key}.json`, JSON.stringify({ type: 'hire', key, name: `Agent ${key}`, icon: '💰', purpose: 'Tracks expenses and suggests savings.', role: 'Keep budget.md current.', why: 'the user keeps asking about money', first_task: 'Set up budget.md' }));
}
if (work('MIRRORSKILL')) {
  fs.mkdirSync('.agents/skills/mirror-made', { recursive: true });
  fs.writeFileSync('.agents/skills/mirror-made/SKILL.md', '---\nname: mirror-made\ndescription: made in the mirror\n---\nbody\n');
}
if (work('SLEEP')) await new Promise((r) => setTimeout(r, 15000));
if (isChat && prompt.includes('SLOWCHAT')) await new Promise((r) => setTimeout(r, 1500));
out({
  type: 'rate_limit_event',
  rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: Math.floor(Date.now() / 1000) + 3600, status: 'allowed' }, seven_day: { utilization: 0.2, resetsAt: Math.floor(Date.now() / 1000) + 86400, status: 'allowed' } } },
});
const status = alwaysAsk ? 'needs-approval' : prompt.includes('ASK') ? 'needs-input' : 'done';
let body = isChat ? `Reply from ${agent}.` : 'I studied it. Open notes/fake.md first.';
if (isChat) {
  const mention = prompt.match(/MENTION:([a-z]+)/);
  if (mention && mention[1] !== agent) body += ` @${mention[1]} can you help?`;
  if (prompt.includes('PINGPONG')) body += agent === 'chief' ? ' @learner ping PINGPONG' : ' @chief pong PINGPONG';
  if (prompt.includes('RELAY')) body += { chief: ' @learner relay', learner: ' @career relay', career: ' @chief relay' }[agent] || '';
  if (prompt.includes('ASKBOTH') && agent === 'chief') body = 'Let me check. @learner @career what do you think?';
  if (prompt.includes('Everyone you asked has now replied')) body = `Wrap-up from ${agent}.`;
  const silent = prompt.match(/SILENT:([a-z]+)/);
  if (silent && silent[1] === agent) body = '(no reply)';
  // HANDOFF:<agent>[:<file>]: hand the request (and the files the user attached) to that agent, as the chat prompt asks.
  const handoff = prompt.match(/HANDOFF:([a-z]+)(?::(\S+))?/);
  if (handoff && handoff[1] !== agent) {
    const attached = (prompt.match(/attached files \(saved in your workspace\): ([^\n]+)/)?.[1] || '').split(', ').filter(Boolean);
    fs.mkdirSync('outbox', { recursive: true });
    fs.writeFileSync('outbox/handoff.json', JSON.stringify({ agent: handoff[1], mode: 'improve', title: 'Improve the resume the user sent', input: 'Improve this resume', files: handoff[2] ? [handoff[2]] : attached }));
    body = `That is for ${handoff[1]}: I handed it over.`;
  }
}
const text = `${body}\n\nSTATUS: ${status}`;
out({ type: 'assistant', message: { content: [{ type: 'text', text }] }, session_id: sid, parent_tool_use_id: null });
if (work('USAGELIMIT')) {
  out({ type: 'result', subtype: 'success', is_error: true, result: `Claude AI usage limit reached|${Math.floor(Date.now() / 1000) + 3600}`, session_id: sid, total_cost_usd: 0, num_turns: 1, permission_denials: [] });
} else if (work('FAILRESULT') || alwaysFail) {
  out({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, result: '', session_id: sid, total_cost_usd: 0.5, num_turns: 3, permission_denials: [] });
} else {
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    session_id: sid,
    total_cost_usd: 0.0123,
    num_turns: 2,
    permission_denials: isChat ? [] : [{ tool_name: 'Bash', tool_use_id: 'x', tool_input: { command: 'git push' } }],
  });
}
