// Universal zero-dependency LLM provider client + cost-control guard.
// Runs identically in Node.js 20+, Vercel Serverless Functions, and Cloudflare Workers.
// Supported API providers: groq, gemini, openrouter, nvidia, openai, anthropic, deepseek.

export const DEFAULT_MAX_OUTPUT_TOKENS = 8192; // 8K output cap to keep API costs bounded
export const MIN_OUTPUT_TOKENS = 128;
export const ABSOLUTE_MAX_OUTPUT_TOKENS = 32768;
export const BUZZ_MAX_OUTPUT_TOKENS = 350;

export const PROVIDERS = {
  groq: {
    id: 'groq',
    name: 'Groq',
    envKeys: ['GROQ_API_KEY'],
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    format: 'openai',
    supportsFree: true,
    freeModels: [
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'qwen/qwen3-32b',
    ],
    paidModels: [
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'qwen/qwen3-32b',
    ],
    defaultModel: { free: 'openai/gpt-oss-120b', paid: 'openai/gpt-oss-120b' },
    cheapModel: 'openai/gpt-oss-120b',
    trainingNotice: {
      free: 'Groq Free Tier is rate-limited; review Groq privacy terms before sending sensitive private secrets.',
      paid: 'Groq Developer / Enterprise tiers follow commercial API privacy and zero-data-retention policies.',
    },
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    envKeys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent',
    format: 'gemini',
    supportsFree: true,
    freeModels: ['gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro'],
    paidModels: ['gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro'],
    defaultModel: { free: 'gemini-flash-latest', paid: 'gemini-flash-latest' },
    cheapModel: 'gemini-flash-latest',
    trainingNotice: {
      free: 'Google AI Studio Free Tier prompts & outputs ARE used by Google to improve products and train models (and may be reviewed by humans). Do not send private secrets.',
      paid: 'Paid Google Cloud / Gemini API billing prompts are NOT used to train Google models.',
    },
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    envKeys: ['OPENROUTER_API_KEY'],
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    format: 'openai',
    supportsFree: true,
    freeModels: [
      'meta-llama/llama-3.3-70b-instruct:free',
      'deepseek/deepseek-chat-v3-0324:free',
      'google/gemini-2.0-flash-exp:free',
      'qwen/qwen2.5-coder-32b-instruct:free',
      'mistralai/mistral-small-3.1-24b-instruct:free',
    ],
    paidModels: [
      'openai/gpt-4.1-mini',
      'anthropic/claude-sonnet-4',
      'google/gemini-2.5-flash',
      'deepseek/deepseek-chat',
      'meta-llama/llama-3.3-70b-instruct',
    ],
    defaultModel: {
      free: 'meta-llama/llama-3.3-70b-instruct:free',
      paid: 'openai/gpt-4.1-mini',
    },
    cheapModel: 'meta-llama/llama-3.3-70b-instruct:free',
    trainingNotice: {
      free: 'OpenRouter ":free" endpoints often log prompts and allow upstream providers to use data for model training. Avoid sensitive secrets.',
      paid: 'Paid OpenRouter endpoints respect upstream provider commercial/ZDR privacy policies.',
    },
  },
  nvidia: {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    envKeys: ['NVIDIA_API_KEY'],
    endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
    format: 'openai',
    supportsFree: true,
    freeModels: [
      'meta/llama-3.3-70b-instruct',
      'qwen/qwen2.5-coder-32b-instruct',
      'deepseek-ai/deepseek-r1',
      'mistralai/mistral-large-2-instruct',
      'google/gemma-2-27b-it',
    ],
    paidModels: [
      'meta/llama-3.3-70b-instruct',
      'nvidia/llama-3.1-nemotron-70b-instruct',
      'deepseek-ai/deepseek-r1',
      'qwen/qwen2.5-coder-32b-instruct',
    ],
    defaultModel: {
      free: 'meta/llama-3.3-70b-instruct',
      paid: 'meta/llama-3.3-70b-instruct',
    },
    cheapModel: 'meta/llama-3.3-70b-instruct',
    trainingNotice: {
      free: 'NVIDIA Developer free trial/credits may log telemetry and prompts for service improvement; avoid private secrets.',
      paid: 'NVIDIA NIM Enterprise / self-hosted deployments keep data within your enterprise boundary.',
    },
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    envKeys: ['OPENAI_API_KEY'],
    endpoint: 'https://api.openai.com/v1/chat/completions',
    format: 'openai',
    supportsFree: false,
    freeModels: ['gpt-4.1-mini', 'gpt-4o-mini'],
    paidModels: ['gpt-4.1-mini', 'gpt-4.1', 'gpt-4o-mini', 'gpt-4o', 'o4-mini'],
    defaultModel: { free: 'gpt-4.1-mini', paid: 'gpt-4.1-mini' },
    cheapModel: 'gpt-4.1-mini',
    trainingNotice: {
      free: 'OpenAI has no permanent free API tier; complimentary evaluation credits require opting in to share prompts with OpenAI for training.',
      paid: 'OpenAI Paid API prompts & outputs are NOT used to train models by default.',
    },
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    envKeys: ['ANTHROPIC_API_KEY'],
    endpoint: 'https://api.anthropic.com/v1/messages',
    format: 'anthropic',
    supportsFree: false,
    freeModels: ['claude-haiku-4-5'],
    paidModels: ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-1'],
    defaultModel: { free: 'claude-haiku-4-5', paid: 'claude-sonnet-4-5' },
    cheapModel: 'claude-haiku-4-5',
    trainingNotice: {
      free: 'Anthropic API is paid (only limited starter credits may exist). Commercial API traffic is not used for training by default.',
      paid: 'Anthropic commercial API prompts & outputs are NOT used to train models by default.',
    },
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    envKeys: ['DEEPSEEK_API_KEY'],
    endpoint: 'https://api.deepseek.com/chat/completions',
    format: 'openai',
    supportsFree: false,
    freeModels: ['deepseek-chat', 'deepseek-reasoner'],
    paidModels: ['deepseek-chat', 'deepseek-reasoner'],
    defaultModel: { free: 'deepseek-chat', paid: 'deepseek-chat' },
    cheapModel: 'deepseek-chat',
    trainingNotice: {
      free: 'DeepSeek promotional/standard API traffic may be processed or retained per DeepSeek privacy terms; avoid sensitive data.',
      paid: 'DeepSeek API is low-cost paid; check DeepSeek terms if you require strict zero data retention.',
    },
  },
};

export const API_PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

export function isApiProvider(id) {
  return typeof id === 'string' && Object.hasOwn(PROVIDERS, id);
}

/** Clamp requested output tokens against the configured/deployment cost ceiling (default 8192 = 8K). */
export function resolveMaxOutputTokens(requested, cfgOrEnv = {}) {
  const caps = [cfgOrEnv.MYAGENTS_MAX_OUTPUT_CAP, cfgOrEnv.maxOutputCap]
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v >= MIN_OUTPUT_TOKENS);
  const rawCap = caps.length ? Math.min(...caps) : DEFAULT_MAX_OUTPUT_TOKENS;
  const ceiling = Math.min(rawCap, ABSOLUTE_MAX_OUTPUT_TOKENS);
  const cfgDefault = Number(cfgOrEnv.maxOutputTokens || cfgOrEnv.MYAGENTS_MAX_OUTPUT_TOKENS || ceiling);
  const val = Number(requested || cfgDefault || ceiling);
  if (!Number.isFinite(val) || val <= 0) return ceiling;
  return Math.max(MIN_OUTPUT_TOKENS, Math.min(ceiling, Math.round(val)));
}

/** Constant-time string comparison (pure JS, works in Node, Vercel, Cloudflare Workers). */
export function timingSafeEqualStr(a, b) {
  const s1 = String(a ?? '');
  const s2 = String(b ?? '');
  const enc = new TextEncoder();
  const b1 = enc.encode(s1);
  const b2 = enc.encode(s2);
  const len = Math.max(b1.length, b2.length);
  let diff = b1.length ^ b2.length;
  for (let i = 0; i < len; i++) {
    diff |= (b1[i] || 0) ^ (b2[i] || 0);
  }
  return diff === 0 && b1.length > 0;
}

const PRIVATE_V4_HOSTS = [/^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/** True only for public http(s) URLs (blocks loopback, private, link-local, ULA, CGNAT, and internal hosts). */
export function isPublicHttpUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    return false;
  }
  if (!/^https?:$/i.test(u.protocol)) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || /^0\./.test(host) || host === '::1' || host === '::' || host === 'host.docker.internal') return false;
  if (PRIVATE_V4_HOSTS.some((re) => re.test(host))) return false;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || /^::ffff:/.test(host)) return false;
  return !/\.(local|lan|home\.arpa|internal|intranet)$/i.test(host);
}

export function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Fetch a public http(s) URL safely, validating redirects against SSRF and enforcing a timeout. */
export async function safeWebFetch(rawUrl, { fetchImpl = fetch, maxChars = 10000, timeoutMs = 15000, maxRedirects = 3 } = {}) {
  let current = String(rawUrl || '').trim();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isPublicHttpUrl(current)) return 'Blocked: only public http(s) URLs are allowed.';
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    let res;
    try {
      res = await fetchImpl(current, { headers: { 'user-agent': 'MyAgents/1.0' }, redirect: 'manual', signal: ctrl?.signal });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (!loc) return `Blocked: redirect without location (HTTP ${res.status}).`;
      current = new URL(loc, current).toString();
      continue;
    }
    const txt = await res.text();
    const isHtml = /html/i.test(res.headers?.get?.('content-type') || '');
    return (isHtml ? stripHtml(txt) : txt).slice(0, maxChars);
  }
  return 'Blocked: too many redirects.';
}

/** Resolve API key from environment object (`process.env` or Cloudflare `env`) or local secrets map. */
export function resolveApiKey(providerId, { env = {}, secrets = {}, overrideKey = '' } = {}) {
  if (overrideKey && String(overrideKey).trim()) return { key: String(overrideKey).trim(), source: 'request' };
  const p = PROVIDERS[providerId];
  if (!p) return { key: '', source: 'none' };
  for (const k of p.envKeys) {
    if (env && env[k] && String(env[k]).trim()) return { key: String(env[k]).trim(), source: 'env', envName: k };
  }
  const secKey = secrets?.api_keys?.[providerId];
  if (secKey && String(secKey).trim()) return { key: String(secKey).trim(), source: 'secrets' };
  return { key: '', source: 'none' };
}

/** Public-safe summary of configured providers (never leaks raw keys). */
export function providerStatusSummary({ env = {}, secrets = {} } = {}) {
  const out = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    const res = resolveApiKey(id, { env, secrets });
    out[id] = {
      id: p.id,
      name: p.name,
      configured: !!res.key,
      source: res.source,
      envKeys: p.envKeys,
      supportsFree: p.supportsFree,
      freeModels: p.freeModels,
      paidModels: p.paidModels,
      defaultModel: p.defaultModel,
      cheapModel: p.cheapModel,
      trainingNotice: p.trainingNotice,
    };
  }
  return out;
}

export function defaultModelFor(providerId, tier = 'free', preferredModel = '') {
  const p = PROVIDERS[providerId];
  if (!p) return preferredModel || '';
  if (preferredModel && String(preferredModel).trim()) return String(preferredModel).trim();
  return p.defaultModel[tier === 'paid' ? 'paid' : 'free'] || p.paidModels[0];
}

/**
 * Resolve the effective model ID for an API provider run.
 * Priority: explicit task override -> agent override -> team provider override -> env MYAGENTS_MODEL -> Buzz cheapModel -> provider tier default.
 */
export function resolveAgentModel({ taskModel = '', agentCfg = {}, providerConfig = {}, providerId, env = {} } = {}) {
  const tModel = String(taskModel || '').trim();
  if (tModel) return tModel;
  const aModel = agentCfg?.provider === providerId ? String(agentCfg?.model || '').trim() : '';
  if (aModel) return aModel;
  const pModel = providerConfig?.default === providerId ? String(providerConfig?.model || '').trim() : '';
  if (pModel) return pModel;
  const envModel = String(env?.MYAGENTS_MODEL || '').trim();
  const envProvider = isApiProvider(env?.MYAGENTS_PROVIDER) ? env.MYAGENTS_PROVIDER : providerConfig?.default;
  if (envModel && (!envProvider || envProvider === providerId)) return envModel;
  if (agentCfg?.chime_in && PROVIDERS[providerId]?.cheapModel) return PROVIDERS[providerId].cheapModel;
  return '';
}

// ---------------------------------------------------------------- wire formatters

function toOpenAiMessages(system, messages) {
  const out = [];
  if (system) out.push({ role: 'system', content: system });
  for (const m of messages || []) {
    if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.tool_call_id || 'call_0',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      });
    } else if (m.role === 'assistant' && m.tool_calls?.length) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.tool_calls.map((tc, i) => ({
          id: tc.id || `call_${i}`,
          type: 'function',
          function: {
            name: tc.name,
            arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || {}),
          },
        })),
      });
    } else {
      out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') });
    }
  }
  return out;
}

function toAnthropicMessages(messages) {
  const out = [];
  const pushMerged = (role, block) => {
    const last = out[out.length - 1];
    if (last && last.role === role) {
      if (typeof last.content === 'string') last.content = [{ type: 'text', text: last.content }];
      last.content.push(block);
    } else {
      out.push({ role, content: [block] });
    }
  };
  for (const m of messages || []) {
    if (m.role === 'tool') {
      pushMerged('user', {
        type: 'tool_result',
        tool_use_id: m.tool_call_id || 'call_0',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      });
    } else if (m.role === 'assistant') {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: String(m.content) });
      for (const tc of m.tool_calls || []) {
        blocks.push({ type: 'tool_use', id: tc.id || 'call_0', name: tc.name, input: tc.args || {} });
      }
      if (blocks.length) out.push({ role: 'assistant', content: blocks });
    } else {
      pushMerged('user', { type: 'text', text: String(m.content || '') });
    }
  }
  return out;
}

function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const copy = { ...schema };
  delete copy.additionalProperties;
  if (copy.properties && typeof copy.properties === 'object') {
    const nextProps = {};
    for (const [k, v] of Object.entries(copy.properties)) nextProps[k] = sanitizeGeminiSchema(v);
    copy.properties = nextProps;
  }
  if (copy.items) copy.items = sanitizeGeminiSchema(copy.items);
  return copy;
}

function toGeminiContents(messages) {
  const out = [];
  const pushMerged = (role, part) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(part);
    else out.push({ role, parts: [part] });
  };
  for (const m of messages || []) {
    if (m.role === 'tool') {
      pushMerged('user', {
        functionResponse: {
          name: m.name || 'tool',
          response: { result: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') },
        },
      });
    } else if (m.role === 'assistant') {
      const parts = [];
      if (m.content) parts.push({ text: String(m.content) });
      for (const tc of m.tool_calls || []) {
        const part = { functionCall: { name: tc.name, args: tc.args || {} } };
        if (tc.thoughtSignature) part.thoughtSignature = tc.thoughtSignature;
        parts.push(part);
      }
      if (parts.length) out.push({ role: 'model', parts });
    } else {
      pushMerged('user', { text: String(m.content || '') });
    }
  }
  return out;
}

function safeJsonParse(s) {
  if (s && typeof s === 'object') return s;
  try {
    return JSON.parse(String(s || '{}'));
  } catch {
    return {};
  }
}

export function buildProviderRequest({ provider, apiKey, model, tier = 'free', system = '', messages = [], tools = [], maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS, temperature = 0.7, reasoningEffort = '' } = {}) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`Unknown provider "${provider}".`);
  if (!apiKey) throw new Error(`No API key configured for ${p.name}. Set ${p.envKeys[0]} in deployment settings or Settings.`);
  const chosenModel = defaultModelFor(provider, tier, model);
  const cappedTokens = Math.max(MIN_OUTPUT_TOKENS, Math.min(ABSOLUTE_MAX_OUTPUT_TOKENS, Math.round(Number(maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS)));

  if (p.format === 'anthropic') {
    const body = {
      model: chosenModel,
      max_tokens: cappedTokens,
      messages: toAnthropicMessages(messages),
    };
    if (system) body.system = system;
    if (Number.isFinite(temperature)) body.temperature = temperature;
    if (tools?.length) {
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters || { type: 'object', properties: {} },
      }));
    }
    return {
      url: p.endpoint,
      format: 'anthropic',
      model: chosenModel,
      maxOutputTokens: cappedTokens,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body,
    };
  }

  if (p.format === 'gemini') {
    const body = {
      contents: toGeminiContents(messages),
      generationConfig: {
        maxOutputTokens: cappedTokens,
        ...(Number.isFinite(temperature) ? { temperature } : {}),
      },
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (tools?.length) {
      body.tools = [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: sanitizeGeminiSchema(t.parameters || { type: 'object', properties: {} }),
          })),
        },
      ];
    }
    return {
      url: p.endpoint.replace('{model}', encodeURIComponent(chosenModel)),
      format: 'gemini',
      model: chosenModel,
      maxOutputTokens: cappedTokens,
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body,
    };
  }

  // OpenAI-compatible (groq, openai, nvidia, openrouter, deepseek)
  const isOpenAiReasoning = provider === 'openai' && /^(o1|o3|o4|gpt-5)/i.test(chosenModel);
  const useMaxCompletionTokens = isOpenAiReasoning || provider === 'groq';
  const body = {
    model: chosenModel,
    messages: toOpenAiMessages(system, messages),
    ...(useMaxCompletionTokens ? { max_completion_tokens: cappedTokens } : { max_tokens: cappedTokens }),
  };
  if (!isOpenAiReasoning && Number.isFinite(temperature)) body.temperature = temperature;
  if (provider === 'groq' && /^openai\/gpt-oss/i.test(chosenModel) && ['low', 'medium', 'high'].includes(reasoningEffort)) {
    body.reasoning_effort = reasoningEffort;
  }
  if (tools?.length) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters || { type: 'object', properties: {} },
      },
    }));
  }
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/myagents';
    headers['X-Title'] = 'MyAgents';
  }
  return {
    url: p.endpoint,
    format: 'openai',
    model: chosenModel,
    maxOutputTokens: cappedTokens,
    headers,
    body,
  };
}

export function parseProviderResponse(format, data) {
  if (!data || typeof data !== 'object') throw new Error('Empty response from provider');
  if (data.error) {
    const msg = typeof data.error === 'string' ? data.error : data.error.message || JSON.stringify(data.error);
    throw new Error(msg);
  }
  if (format === 'anthropic') {
    const blocks = Array.isArray(data.content) ? data.content : [];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    const toolCalls = blocks
      .filter((b) => b.type === 'tool_use')
      .map((b, i) => ({ id: b.id || `call_${i}`, name: b.name, args: b.input || {} }));
    return {
      text,
      toolCalls,
      usage: {
        inputTokens: data.usage?.input_tokens || 0,
        outputTokens: data.usage?.output_tokens || 0,
        totalTokens: (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0),
      },
      finishReason: data.stop_reason || 'stop',
    };
  }
  if (format === 'gemini') {
    const cand = data.candidates?.[0] || {};
    const parts = cand.content?.parts || [];
    const texts = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text);
    const fallbackTexts = texts.length ? texts : parts.filter((p) => typeof p.text === 'string').map((p) => p.text);
    const toolCalls = parts
      .filter((p) => p.functionCall)
      .map((p, i) => ({
        id: `gemini_call_${i}_${Date.now()}`,
        name: p.functionCall.name,
        args: p.functionCall.args || {},
        ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
      }));
    const blockReason = data.promptFeedback?.blockReason || cand.finishReason;
    if (!fallbackTexts.length && !toolCalls.length && ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(blockReason)) {
      throw new Error(`Gemini blocked the response (${blockReason})`);
    }
    const u = data.usageMetadata || {};
    return {
      text: fallbackTexts.join('\n').trim(),
      toolCalls,
      usage: {
        inputTokens: u.promptTokenCount || 0,
        outputTokens: u.candidatesTokenCount || 0,
        totalTokens: u.totalTokenCount || (u.promptTokenCount || 0) + (u.candidatesTokenCount || 0),
      },
      finishReason: cand.finishReason || 'STOP',
    };
  }
  // OpenAI-compatible
  const choice = data.choices?.[0] || {};
  const msg = choice.message || {};
  const toolCalls = (msg.tool_calls || []).map((tc, i) => ({
    id: tc.id || `call_${i}`,
    name: tc.function?.name || tc.name,
    args: safeJsonParse(tc.function?.arguments),
  }));
  const u = data.usage || {};
  return {
    text: String(msg.content || '').trim(),
    toolCalls,
    usage: {
      inputTokens: u.prompt_tokens || 0,
      outputTokens: u.completion_tokens || 0,
      totalTokens: u.total_tokens || (u.prompt_tokens || 0) + (u.completion_tokens || 0),
    },
    finishReason: choice.finish_reason || 'stop',
  };
}

export async function callProvider({ provider, apiKey, model, tier = 'free', system = '', messages = [], tools = [], maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS, temperature = 0.7, reasoningEffort = '', fetchImpl = fetch, timeoutMs = 55000, signal = null } = {}) {
  const reqSpec = buildProviderRequest({ provider, apiKey, model, tier, system, messages, tools, maxOutputTokens, temperature, reasoningEffort });
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const onAbort = () => ctrl?.abort();
  if (signal) {
    if (signal.aborted) ctrl?.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(reqSpec.url, {
      method: 'POST',
      headers: reqSpec.headers,
      body: JSON.stringify(reqSpec.body),
      signal: ctrl?.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      if (!res.ok) throw new Error(`${PROVIDERS[provider].name} HTTP ${res.status}: ${text.slice(0, 300)}`);
      throw new Error(`${PROVIDERS[provider].name} returned invalid JSON`);
    }
    if (!res.ok) {
      const msg = data?.error?.message || (typeof data?.error === 'string' ? data.error : '') || data?.message || text.slice(0, 300);
      const err = new Error(`${PROVIDERS[provider].name} (${res.status}): ${msg}`);
      err.status = res.status;
      throw err;
    }
    const parsed = parseProviderResponse(reqSpec.format, data);
    return { ...parsed, model: reqSpec.model, provider, maxOutputTokens: reqSpec.maxOutputTokens };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener?.('abort', onAbort);
  }
}

/**
 * Execute an agentic tool-calling loop against any API provider.
 * Caps output tokens per call and total turns to prevent runaway costs.
 */
export async function runAgentLoop({
  provider,
  apiKey,
  model,
  tier = 'free',
  system = '',
  prompt = '',
  tools = [],
  executeTool = null,
  maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
  maxTurns = 6,
  temperature = 0.7,
  reasoningEffort = '',
  onEvent = () => {},
  fetchImpl = fetch,
  signal = null,
} = {}) {
  const messages = [{ role: 'user', content: prompt }];
  const totals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 };
  let lastText = '';
  const turnsLimit = Math.max(1, Math.min(20, Number(maxTurns) || 6));

  for (let turn = 1; turn <= turnsLimit; turn++) {
    if (signal?.aborted) throw new Error('Aborted');
    totals.turns = turn;
    // On the final turn, withhold tools so the model produces a clean final answer.
    const turnTools = turn < turnsLimit && executeTool ? tools : [];
    const res = await callProvider({
      provider,
      apiKey,
      model,
      tier,
      system,
      messages,
      tools: turnTools,
      maxOutputTokens,
      temperature,
      reasoningEffort,
      fetchImpl,
      signal,
    });
    totals.inputTokens += res.usage.inputTokens;
    totals.outputTokens += res.usage.outputTokens;
    totals.totalTokens += res.usage.totalTokens;
    if (res.text) {
      lastText = res.text;
      onEvent({ kind: 'text', text: res.text });
    }
    if (!res.toolCalls.length || !executeTool || turn >= turnsLimit) break;

    messages.push({ role: 'assistant', content: res.text || '', tool_calls: res.toolCalls });
    for (const tc of res.toolCalls) {
      onEvent({ kind: 'tool', name: tc.name, detail: JSON.stringify(tc.args || {}).slice(0, 220), sub: false });
      let output;
      try {
        output = await executeTool(tc.name, tc.args || {});
      } catch (err) {
        output = `Error: ${err.message}`;
        onEvent({ kind: 'tool_error', detail: output.slice(0, 240) });
      }
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: tc.name,
        content: typeof output === 'string' ? output : JSON.stringify(output ?? ''),
      });
    }
  }
  return { text: lastText, usage: totals };
}
