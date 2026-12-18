import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  PROVIDERS,
  API_PROVIDER_IDS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  buildProviderRequest,
  parseProviderResponse,
  resolveMaxOutputTokens,
  resolveAgentModel,
  resolveApiKey,
  providerStatusSummary,
  isPublicHttpUrl,
  safeWebFetch,
  timingSafeEqualStr,
} from '../providers.mjs';
import { buildTeamConfig, defaultAgentSpecs, STANDING_RULES } from '../defaults.mjs';
import { createHub } from '../hub.mjs';
import { applySetupToLocalHub } from '../scaffold.mjs';
import { handleCloudRequest, createInitialCloudState } from '../cloud-handler.mjs';
import {
  CLI_RUNNERS,
  CLI_DEFAULT_BINS,
  opencodeArgs,
  codexArgs,
  geminiCliArgs,
  copilotArgs,
  aiderArgs,
  createParser,
} from '../runners.mjs';
import { makeConfig, makeRoot, waitFor, settled } from './helpers.mjs';

test('providers: all 7 providers build requests, parse responses, and include free/paid training notices', () => {
  assert.deepEqual([...API_PROVIDER_IDS].sort(), ['anthropic', 'deepseek', 'gemini', 'groq', 'nvidia', 'openai', 'openrouter']);
  for (const id of API_PROVIDER_IDS) {
    const p = PROVIDERS[id];
    assert.ok(p.trainingNotice.free.length > 20, `${id} has free tier training notice`);
    assert.ok(p.trainingNotice.paid.length > 20, `${id} has paid tier notice`);
    const req = buildProviderRequest({
      provider: id,
      apiKey: 'test-key-123',
      tier: 'free',
      system: 'You are helpful.',
      messages: [{ role: 'user', content: 'Hello!' }],
      tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }],
      maxOutputTokens: 4096,
    });
    assert.ok(req.url.startsWith('https://'));
    assert.equal(req.maxOutputTokens, 4096);
  }

  // Anthropic response parsing (text + tool_use)
  const anth = parseProviderResponse('anthropic', {
    content: [
      { type: 'text', text: 'Checking that.' },
      { type: 'tool_use', id: 'tu_1', name: 'workspace_list', input: {} },
    ],
    usage: { input_tokens: 10, output_tokens: 20 },
  });
  assert.equal(anth.text, 'Checking that.');
  assert.equal(anth.toolCalls[0].name, 'workspace_list');
  assert.equal(anth.usage.totalTokens, 30);

  // Gemini response parsing (text + functionCall)
  const gem = parseProviderResponse('gemini', {
    candidates: [
      {
        content: {
          parts: [
            { text: 'Working on it.' },
            { functionCall: { name: 'web_fetch', args: { url: 'https://example.org' } } },
          ],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 25, totalTokenCount: 40 },
  });
  assert.equal(gem.text, 'Working on it.');
  assert.equal(gem.toolCalls[0].name, 'web_fetch');
  assert.equal(gem.usage.totalTokens, 40);

  // OpenAI-compatible response parsing (nvidia/openai/openrouter/deepseek)
  const oai = parseProviderResponse('openai', {
    choices: [{ message: { content: 'Done!', tool_calls: [{ id: 'c1', function: { name: 'ping', arguments: '{"x":1}' } }] } }],
    usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
  });
  assert.equal(oai.text, 'Done!');
  assert.deepEqual(oai.toolCalls[0].args, { x: 1 });
});

test('cost guard: clamps output tokens to 8K default cap and resolves env/secrets safely', () => {
  assert.equal(DEFAULT_MAX_OUTPUT_TOKENS, 8192);
  assert.equal(resolveMaxOutputTokens(32000, {}), 8192);
  assert.equal(resolveMaxOutputTokens(4096, {}), 4096);
  assert.equal(resolveMaxOutputTokens(50, {}), 128);
  assert.equal(resolveMaxOutputTokens(12000, { MYAGENTS_MAX_OUTPUT_CAP: 16384 }), 12000);

  const env = { GEMINI_API_KEY: 'gem-secret', OPENROUTER_API_KEY: 'or-secret' };
  assert.equal(resolveApiKey('gemini', { env }).key, 'gem-secret');
  assert.equal(resolveApiKey('gemini', { env }).source, 'env');
  const summary = providerStatusSummary({ env });
  assert.equal(summary.gemini.configured, true);
  assert.equal(summary.openai.configured, false);
  // Summary must never contain the raw key string
  assert.equal(JSON.stringify(summary).includes('gem-secret'), false);
});

test('defaults & setup: default 4 agents, Chief complete authority, Buzz non-hurting commentary, custom agent count & aims', () => {
  const defs = defaultAgentSpecs();
  assert.deepEqual(defs.map((d) => d.key), ['chief', 'scout', 'maker', 'buzz']);

  const cfg = buildTeamConfig({ useDefaults: true, provider: 'openrouter', tier: 'free' });
  assert.deepEqual(Object.keys(cfg.agents), ['chief', 'scout', 'maker', 'buzz']);
  assert.ok(cfg.agents.chief.can_hire.per_week >= 999);
  assert.equal(cfg.agents.buzz.chime_in, true);
  assert.equal(cfg.agents.buzz.comment_on_actions, true);
  assert.equal(cfg.agents.buzz.max_output_tokens, 350);
  assert.equal(cfg.provider.max_output_tokens, 8192);
  assert.match(STANDING_RULES[0], /without saying "no"/i);

  // Custom count & aims
  const custom = buildTeamConfig({
    useDefaults: false,
    count: 3,
    provider: 'nvidia',
    tier: 'paid',
    maxOutputTokens: 4096,
    customAgents: [
      { key: 'chief', name: 'Boss', icon: '👑', purpose: 'Lead everything', isChief: true },
      { key: 'coder', name: 'Coder', icon: '💻', purpose: 'Write full-stack TypeScript' },
      { key: 'buzz', name: 'Buzz', icon: '🎉', purpose: 'Cheer on every action', isBuzz: true },
    ],
  });
  assert.deepEqual(Object.keys(custom.agents), ['chief', 'coder', 'buzz']);
  assert.equal(custom.provider.default, 'nvidia');
  assert.equal(custom.provider.max_output_tokens, 4096);
});

test('local hub: applySetupToLocalHub scaffolds agents and Buzz comments on actions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myagents-setup-'));
  const base = makeConfig({ agents: { chief: { name: 'Chief', icon: '🧭', dir: 'agents/chief', runner: 'claude', runners_allowed: ['claude', 'agy'], claude: { allow: [], deny: [] } } } });
  fs.mkdirSync(path.join(root, 'agents', 'chief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'chief', 'modes.md'), '# Modes\n## chat — Chat\n> Chat\n{{input}}\n');
  const hub = createHub({ root, configOverride: base });
  try {
    applySetupToLocalHub(hub, { use_defaults: true, provider: 'gemini', tier: 'free', max_output_tokens: 8192, me_text: '# About me\nBuilder.' });
    assert.deepEqual(Object.keys(hub.config().agents), ['chief', 'scout', 'maker', 'buzz']);
    assert.ok(fs.existsSync(path.join(root, 'agents', 'maker', 'AGENTS.md')));
    assert.match(fs.readFileSync(path.join(root, 'shared', 'me.md'), 'utf8'), /Builder/);

    // Verify Buzz queues an action comment when a work run finishes (pause worker tick to inspect queued turn)
    hub.worker.tick = () => {};
    const t = hub.createTask({ text: 'Build a hello script', agent: 'maker', mode: 'task' });
    hub.conversation.afterWorkRun(t, { status: 'done', agentText: 'Built hello.js', runNo: 1 });
    const buzzChat = hub.store.list().find((x) => x.kind === 'chat' && x.agent === 'buzz' && x.room === 'team');
    assert.ok(buzzChat, 'Buzz chat task was queued for work action');
    assert.equal(buzzChat.turn.actionComment, true);

    // Ensure Buzz does NOT comment on Buzz's own action
    const beforeTrigger = buzzChat.turn.trigger;
    hub.conversation.queueActionComment('team', 'm_self', 'buzz');
    assert.equal(hub.store.get(buzzChat.id).turn.trigger, beforeTrigger);
  } finally {
    hub.stop();
  }
});

test('cloud handler (Vercel/Cloudflare): access key gate, setup, and end-to-end chat + Buzz commentary', async () => {
  // Without access key -> health & state work
  const health = await handleCloudRequest(new Request('https://example.workers.dev/api/health'), { GEMINI_API_KEY: 'gk' });
  assert.equal(health.status, 200);
  const hJson = await health.json();
  assert.equal(hJson.mode, 'cloud');
  assert.equal(hJson.providers.gemini.configured, true);

  // Access key gate
  const locked = await handleCloudRequest(new Request('https://example.workers.dev/api/state'), { MYAGENTS_ACCESS_KEY: 'secret123' });
  assert.equal(locked.status, 401);

  const login = await handleCloudRequest(
    new Request('https://example.workers.dev/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'secret123' }),
    }),
    { MYAGENTS_ACCESS_KEY: 'secret123' },
  );
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  // Setup custom team in cloud
  const setupRes = await handleCloudRequest(
    new Request('https://example.workers.dev/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ team_name: 'CloudTeam', use_defaults: true, provider: 'openai', tier: 'paid', max_output_tokens: 8192 }),
    }),
    { MYAGENTS_ACCESS_KEY: 'secret123', OPENAI_API_KEY: 'sk-test' },
  );
  assert.equal(setupRes.status, 200);
  const setupData = await setupRes.json();
  assert.equal(setupData.setup.completed, true);
  assert.equal(setupData.agents.length, 4);

  // Mock global fetch for OpenAI chat + Buzz commentary
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    assert.ok(body.max_tokens <= 8192);
    const reply = calls === 1 ? 'On it! Here is your complete solution.' : 'Boom! Chief shipped that faster than my coffee cooled! ☕✨';
    return new Response(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const msgRes = await handleCloudRequest(
      new Request('https://example.workers.dev/api/rooms/team/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ text: 'Write a quick hello world in JS' }),
      }),
      { MYAGENTS_ACCESS_KEY: 'secret123', OPENAI_API_KEY: 'sk-test' },
    );
    assert.equal(msgRes.status, 201);
    const msgData = await msgRes.json();
    const froms = msgData.messages.map((m) => m.from);
    assert.ok(froms.includes('chief'), 'Chief replied');
    assert.ok(froms.includes('buzz'), 'Buzz commented with fun');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('security & edge-case fixes: SSRF, Gemini thoughtSignature, cloud auth/prototype guards, and API cancellation', async () => {
  // 1. Hard server cap is never overridden by a higher config cap
  assert.equal(resolveMaxOutputTokens(8192, { MYAGENTS_MAX_OUTPUT_CAP: 2048, maxOutputCap: 8192 }), 2048);

  // 2. Constant-time comparison
  assert.equal(timingSafeEqualStr('abc123', 'abc123'), true);
  assert.equal(timingSafeEqualStr('abc123', 'abc124'), false);
  assert.equal(timingSafeEqualStr('', ''), false);

  // 3. SSRF hardening & redirect blocking
  for (const bad of [
    'http://127.0.0.1:8790/',
    'http://[::1]/',
    'http://[::]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://100.64.0.1/',
    'http://host.docker.internal/',
    'http://localhost./',
    'file:///etc/passwd',
  ]) {
    assert.equal(isPublicHttpUrl(bad), false, `should block ${bad}`);
  }
  assert.equal(isPublicHttpUrl('https://example.org/docs'), true);

  const redirRes = await safeWebFetch('https://example.org/start', {
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
  });
  assert.match(redirRes, /Blocked: only public http\(s\) URLs are allowed/);

  // 4. Gemini thoughtSignature preservation & safety block handling
  const gemSig = parseProviderResponse('gemini', {
    candidates: [{ content: { parts: [{ functionCall: { name: 'web_fetch', args: { url: 'https://example.org' } }, thoughtSignature: 'sig_xyz' }] } }],
  });
  assert.equal(gemSig.toolCalls[0].thoughtSignature, 'sig_xyz');
  const gemReq = buildProviderRequest({
    provider: 'gemini',
    apiKey: 'gk',
    messages: [{ role: 'assistant', content: '', tool_calls: gemSig.toolCalls }],
  });
  assert.equal(gemReq.body.contents[0].parts[0].thoughtSignature, 'sig_xyz');
  assert.throws(() => parseProviderResponse('gemini', { candidates: [{ finishReason: 'SAFETY' }] }), /SAFETY/);

  // 5. Cloud handler prototype-key protection, auth expiry, max_turns, and last-agent guard
  const env = { MYAGENTS_ACCESS_KEY: 'secret123', GEMINI_API_KEY: 'gk-test' };
  const login = await handleCloudRequest(
    new Request('https://example.workers.dev/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'secret123' }),
    }),
    env,
  );
  const cookie = login.headers.get('set-cookie').split(';')[0];
  await handleCloudRequest(
    new Request('https://example.workers.dev/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ use_defaults: true, provider: 'gemini' }),
    }),
    env,
  );
  // Prototype property leak blocked
  const protoFile = await handleCloudRequest(new Request('https://example.workers.dev/api/agents/chief/file?path=toString', { headers: { cookie } }), env);
  assert.equal(protoFile.status, 404);
  // Prototype pollution in /api/config blocked + max_turns persisted
  const cfgRes = await handleCloudRequest(
    new Request('https://example.workers.dev/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ provider: { max_turns: 4 }, agents: { constructor: { runner: 'openai' }, scout: { runner: 'openai' } } }),
    }),
    env,
  );
  const cfgJson = await cfgRes.json();
  assert.equal(cfgJson.provider.max_turns, 4);
  assert.equal(Object.hasOwn(cfgJson.agents, 'constructor'), false);
  assert.equal(cfgJson.agents.scout.provider, 'openai');
  // Tampered/expired cookie payload rejected
  const staleCookie = await handleCloudRequest(new Request('https://example.workers.dev/api/state', { headers: { cookie: 'myagents_auth=ok_0.deadbeef' } }), env);
  assert.equal(staleCookie.status, 401);

  // 6. Local Worker aborts in-flight API runner requests immediately on cancel
  const root = makeRoot();
  const cfg = makeConfig();
  cfg.agents.learner.runner = 'gemini';
  cfg.agents.learner.runners_allowed = ['gemini', 'claude', 'agy'];
  const hub = createHub({ root, configOverride: cfg });
  const origEnvKey = process.env.GEMINI_API_KEY;
  const origFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = 'gk-cancel-test';
  let abortedObserved = false;
  globalThis.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      if (init?.signal?.aborted) {
        abortedObserved = true;
        return reject(new Error('Aborted'));
      }
      init?.signal?.addEventListener('abort', () => {
        abortedObserved = true;
        reject(new Error('Aborted'));
      });
    });
  hub.worker.start(30);
  try {
    const t = hub.createTask({ text: 'Long running API task', agent: 'learner', mode: 'chat' });
    await waitFor(() => hub.worker.runningIds().includes(t.id), { label: 'api run started' });
    assert.equal(hub.worker.cancel(t.id), true);
    const done = await waitFor(settled(hub, t.id), { label: 'api run cancelled' });
    assert.equal(done.status, 'cancelled');
    assert.equal(abortedObserved, true, 'AbortSignal aborted the in-flight fetch');
  } finally {
    globalThis.fetch = origFetch;
    if (origEnvKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origEnvKey;
    hub.stop();
  }
});

test('Gemini default is gemini-flash-latest and MYAGENTS_MODEL env override works end-to-end', async () => {
  assert.equal(PROVIDERS.gemini.defaultModel.free, 'gemini-flash-latest');
  assert.equal(PROVIDERS.gemini.defaultModel.paid, 'gemini-flash-latest');
  assert.equal(PROVIDERS.gemini.cheapModel, 'gemini-flash-latest');

  // resolveAgentModel respects MYAGENTS_MODEL when agent/provider overrides are empty
  assert.equal(
    resolveAgentModel({ agentCfg: { provider: 'gemini', model: '' }, providerConfig: { default: 'gemini', model: '' }, providerId: 'gemini', env: { MYAGENTS_MODEL: 'gemini-3.5-flash-lite' } }),
    'gemini-3.5-flash-lite',
  );
  // Does not apply Gemini MYAGENTS_MODEL to a different provider
  assert.equal(
    resolveAgentModel({ agentCfg: { provider: 'openai', model: '' }, providerConfig: { default: 'gemini', model: '' }, providerId: 'openai', env: { MYAGENTS_MODEL: 'gemini-3.5-flash-lite' } }),
    '',
  );

  // Cloud handler: MYAGENTS_MODEL works even after setup without model field or syncing legacy gemini-2.5-flash state
  const env = { GEMINI_API_KEY: 'gk-test', MYAGENTS_MODEL: 'gemini-3.5-flash-lite' };
  const origFetch = globalThis.fetch;
  const seenUrls = [];
  globalThis.fetch = async (url) => {
    seenUrls.push(String(url));
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Hello from Gemini!' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    // Simulate syncing legacy localStorage state with baked-in gemini-2.5-flash
    const syncRes = await handleCloudRequest(
      new Request('https://example.workers.dev/api/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          state: {
            config: {
              setup: { completed: true, team_name: 'Legacy' },
              provider: { default: 'gemini', tier: 'free', model: 'gemini-2.5-flash' },
              agents: {
                chief: { name: 'Chief', runner: 'gemini', provider: 'gemini', model: 'gemini-2.5-flash' },
              },
            },
            rooms: [{ id: 'team', name: 'team', kind: 'team', messages: [] }],
          },
        }),
      }),
      env,
    );
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.provider.model, 'gemini-3.5-flash-lite');

    await handleCloudRequest(
      new Request('https://example.workers.dev/api/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ use_defaults: true, provider: 'gemini', tier: 'free' }),
      }),
      env,
    );
    const chatRes = await handleCloudRequest(
      new Request('https://example.workers.dev/api/rooms/team/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Hello Chief!' }),
      }),
      env,
    );
    assert.equal(chatRes.status, 201);
    assert.ok(seenUrls.length >= 1);
    assert.ok(seenUrls.every((u) => u.includes('/models/gemini-3.5-flash-lite:generateContent')), `expected MYAGENTS_MODEL override, got ${seenUrls.join(', ')}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Groq support: openai/gpt-oss-120b is default with GROQ_API_KEY and keeps 8192 max output tokens', async () => {
  assert.equal(PROVIDERS.groq.endpoint, 'https://api.groq.com/openai/v1/chat/completions');
  assert.deepEqual(PROVIDERS.groq.envKeys, ['GROQ_API_KEY']);
  assert.equal(PROVIDERS.groq.defaultModel.free, 'openai/gpt-oss-120b');
  assert.equal(PROVIDERS.groq.defaultModel.paid, 'openai/gpt-oss-120b');
  assert.equal(PROVIDERS.groq.cheapModel, 'openai/gpt-oss-20b');

  const req = buildProviderRequest({
    provider: 'groq',
    apiKey: 'gsk-test-123',
    messages: [{ role: 'user', content: 'Hello Groq' }],
  });
  assert.equal(req.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(req.model, 'openai/gpt-oss-120b');
  assert.equal(req.headers.authorization, 'Bearer gsk-test-123');
  assert.equal(req.body.model, 'openai/gpt-oss-120b');
  assert.equal(req.body.max_completion_tokens, 8192);
  assert.equal(req.maxOutputTokens, 8192);

  // buildTeamConfig defaults to groq
  const defCfg = buildTeamConfig();
  assert.equal(defCfg.provider.default, 'groq');
  assert.equal(defCfg.provider.max_output_tokens, 8192);
  assert.equal(defCfg.queue.default_runner, 'groq');
  assert.equal(defCfg.agents.chief.provider, 'groq');
  assert.equal(defCfg.agents.chief.runner, 'groq');
  assert.ok(defCfg.agents.chief.runners_allowed.includes('groq'));

  // Initial cloud state auto-detects groq when GROQ_API_KEY is present (even alongside another key)
  const env = { GROQ_API_KEY: 'gsk-live-test', GEMINI_API_KEY: 'gk-other' };
  const fresh = createInitialCloudState(env);
  assert.equal(fresh.config.provider.default, 'groq');
  assert.equal(fresh.config.provider.max_output_tokens, 4096);
  assert.equal(fresh.config.provider.max_turns, 4);
  assert.equal(fresh.config.chat.max_agent_hops, 2);
  assert.equal(fresh.config.agents.chief.provider, 'groq');
  assert.equal(fresh.config.agents.chief.runner, 'groq');

  const setupRes = await handleCloudRequest(
    new Request('https://example.workers.dev/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ use_defaults: true, provider: 'groq', tier: 'free', max_output_tokens: 4096 }),
    }),
    env,
  );
  assert.equal(setupRes.status, 200);
  const stateJson = await setupRes.json();
  assert.equal(stateJson.provider.default, 'groq');
  assert.equal(stateJson.providers.groq.configured, true);

  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'Hello from Groq gpt-oss-120b!' } }],
        usage: { prompt_tokens: 8, completion_tokens: 12, total_tokens: 20 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    const chatRes = await handleCloudRequest(
      new Request('https://example.workers.dev/api/rooms/team/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Say hi' }),
      }),
      env,
    );
    assert.equal(chatRes.status, 201);
    assert.equal(calls.length, 2, 'Chief + Buzz calls');
    assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(calls[0].body.model, 'openai/gpt-oss-120b');
    assert.equal(calls[0].body.max_completion_tokens, 1024);
    assert.equal(calls[0].body.reasoning_effort, 'low');
    assert.doesNotMatch(calls[0].body.messages[0].content, /outbox\/<slug>/i, 'cloud chat system prompt omits local outbox instructions');
    assert.equal(calls[1].body.model, 'openai/gpt-oss-20b');
    assert.equal(calls[1].body.max_completion_tokens, 450);
    assert.equal(calls[1].body.reasoning_effort, 'low');
    assert.match(calls[1].body.messages[0].content, /constructive counter-voice/i);
    assert.match(calls[1].body.messages[1].content, /counter effectively/i);

    // Cloud work task keeps full task output cap (4096) and normal reasoning effort
    calls.length = 0;
    const taskRes = await handleCloudRequest(
      new Request('https://example.workers.dev/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Write a short plan', agent: 'maker' }),
      }),
      env,
    );
    assert.equal(taskRes.status, 201);
    assert.ok(calls.length >= 1);
    assert.equal(calls[0].body.max_completion_tokens, 4096);
    assert.equal(calls[0].body.reasoning_effort, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('local CLI runners: opencode, codex, gemini-cli, copilot, and aider args, parsers, and worker execution', async () => {
  assert.deepEqual(CLI_RUNNERS, ['claude', 'agy', 'opencode', 'codex', 'gemini-cli', 'copilot', 'aider']);
  assert.equal(CLI_DEFAULT_BINS['gemini-cli'], 'gemini');

  assert.deepEqual(opencodeArgs({ model: 'opencode/big-pickle', prompt: '-hello' }), ['run', '--format', 'json', '--model', 'opencode/big-pickle', 'Task:\n-hello']);
  assert.deepEqual(codexArgs({ model: 'gpt-5-codex', prompt: 'fix' }), ['exec', '--json', '--sandbox', 'workspace-write', '--ask-for-approval', 'never', '--model', 'gpt-5-codex', 'fix']);
  assert.deepEqual(geminiCliArgs({ model: 'gemini-2.5-flash', prompt: 'hi' }), ['--output-format', 'stream-json', '--approval-mode', 'yolo', '--model', 'gemini-2.5-flash', '-p', 'hi']);
  assert.deepEqual(copilotArgs({ model: 'gpt-5', prompt: 'hi' }), ['-p', 'hi', '--yolo', '--model', 'gpt-5']);
  assert.deepEqual(aiderArgs({ model: 'sonnet', prompt: 'hi' }), ['--message', 'hi', '--yes-always', '--no-pretty', '--no-stream', '--model', 'sonnet']);

  // Parsers
  const ocParse = createParser('opencode', '/tmp');
  assert.equal(ocParse({ type: 'text', sessionID: 'oc-1', part: { text: 'OpenCode reply' } })[1].text, 'OpenCode reply');
  assert.equal(ocParse({ type: 'step_finish', part: { reason: 'stop', tokens: { input: 5, output: 7 } } })[0].ok, true);

  const cxParse = createParser('codex', '/tmp');
  assert.equal(cxParse({ type: 'thread.started', thread_id: 'th-1' })[0].id, 'th-1');
  assert.equal(cxParse({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex reply' } })[0].text, 'Codex reply');
  assert.equal(cxParse({ type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 6 } })[0].tokens, 10);

  const gcParse = createParser('gemini-cli', '/tmp');
  assert.equal(gcParse({ type: 'init', session_id: 'gc-1', model: 'gemini-2.5-flash' })[0].id, 'gc-1');
  assert.equal(gcParse({ type: 'message', role: 'assistant', content: 'Gemini CLI reply' })[0].text, 'Gemini CLI reply');
  assert.equal(gcParse({ type: 'result', status: 'success', stats: { total_tokens: 15 } })[0].ok, true);

  // End-to-end Worker execution with fake OpenCode JSONL and fake Copilot plain-text CLI
  const root = makeRoot();
  const fakeScript = path.join(root, 'fake-cli.mjs');
  fs.writeFileSync(
    fakeScript,
    `
const args = process.argv.slice(2);
if (args[0] === 'run' && args.includes('--format')) {
  console.log(JSON.stringify({ type: 'step_start', sessionID: 'oc-sess-1' }));
  console.log(JSON.stringify({ type: 'tool_use', part: { tool: 'read', state: { input: { path: 'AGENTS.md' } } } }));
  console.log(JSON.stringify({ type: 'text', sessionID: 'oc-sess-1', part: { text: 'Done via opencode.\\n\\nSTATUS: done' } }));
  console.log(JSON.stringify({ type: 'step_finish', sessionID: 'oc-sess-1', part: { reason: 'stop', tokens: { input: 10, output: 20 } } }));
} else {
  console.log('Done via plain CLI.\\n\\nSTATUS: done');
}
`,
  );
  const cfg = makeConfig();
  cfg.agents.learner.runners_allowed = [...CLI_RUNNERS];
  cfg.runners.opencode = { bin: process.execPath, prefix_args: [fakeScript] };
  cfg.runners.copilot = { bin: process.execPath, prefix_args: [fakeScript] };
  const hub = createHub({ root, configOverride: cfg });
  hub.worker.start(40);
  try {
    const t1 = hub.createTask({ text: 'test opencode', agent: 'learner', mode: 'chat', runner: 'opencode' });
    const d1 = await waitFor(settled(hub, t1.id), { label: 'opencode run' });
    assert.equal(d1.status, 'done');
    assert.equal(d1.session_id, 'oc-sess-1');
    assert.equal(d1.messages.find((m) => m.role === 'agent').text, 'Done via opencode.');

    const t2 = hub.createTask({ text: 'test copilot', agent: 'learner', mode: 'chat', runner: 'copilot' });
    const d2 = await waitFor(settled(hub, t2.id), { label: 'copilot run' });
    assert.equal(d2.status, 'done');
    assert.equal(d2.messages.find((m) => m.role === 'agent').text, 'Done via plain CLI.');
  } finally {
    hub.stop();
  }
});
