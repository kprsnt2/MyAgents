// Adapters for agent CLIs (claude, agy, opencode, codex, gemini-cli, copilot, aider) and direct HTTP API providers.
import fs from 'node:fs';
import path from 'node:path';
import { truncate, safeJoin, ensureDir, readText } from './lib/util.mjs';
import { API_PROVIDER_IDS, isApiProvider, runAgentLoop, resolveMaxOutputTokens, safeWebFetch } from './providers.mjs';

export const CLI_RUNNERS = Object.freeze(['claude', 'agy', 'opencode', 'codex', 'gemini-cli', 'copilot', 'aider']);
export const CLI_DEFAULT_BINS = Object.freeze({
  claude: 'claude',
  agy: 'agy',
  opencode: 'opencode',
  codex: 'codex',
  'gemini-cli': 'gemini',
  copilot: 'copilot',
  aider: 'aider',
});
export const CLI_TEXT_RUNNERS = new Set(['copilot', 'aider']);
export const RUNNERS = [...CLI_RUNNERS, 'api', ...API_PROVIDER_IDS];

const safeCliPrompt = (prompt) => (/^\s*-/.test(String(prompt || '')) ? `Task:\n${prompt}` : String(prompt || ''));

function summarizeInput(input, agentDir) {
  if (!input || typeof input !== 'object') return '';
  const pick =
    input.url ?? input.file_path ?? input.path ?? input.Path ?? input.notebook_path ?? input.command ?? input.CommandLine ??
    input.pattern ?? input.query ?? input.skill ?? input.description ?? input.prompt ?? input.Url ?? input.SearchQuery ?? '';
  let s = typeof pick === 'string' ? pick : JSON.stringify(pick);
  if (agentDir) {
    const lower = s.toLowerCase();
    for (const prefix of [agentDir, agentDir.replace(/\\/g, '/')]) {
      const p = prefix.toLowerCase();
      if (lower.startsWith(p)) {
        s = s.slice(prefix.length).replace(/^[\\/]+/, '');
        break;
      }
    }
  }
  return truncate(s.replace(/\s+/g, ' '), 220);
}

// ---------------------------------------------------------------- claude

export function claudeArgs({ settingsPath, sharedDir, permissionMode, maxBudgetUsd, model, effort, isolate, sessionId, resume, name, chrome = false, prefixArgs = [] }) {
  const args = [...prefixArgs, '-p', '--output-format', 'stream-json', '--verbose'];
  if (chrome) args.push('--chrome');
  args.push('--permission-mode', permissionMode || 'acceptEdits', '--permission-prompts', 'none');
  if (settingsPath) args.push('--settings', settingsPath);
  if (isolate) args.push('--setting-sources', 'project,local');
  if (sharedDir) args.push('--add-dir', sharedDir);
  if (maxBudgetUsd) args.push('--max-budget-usd', String(maxBudgetUsd));
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (name) args.push('--name', name);
  if (resume) args.push('--resume', sessionId);
  else args.push('--session-id', sessionId);
  return args;
}

export function createClaudeParser(agentDir) {
  return function parse(obj) {
    const ev = [];
    if (!obj || typeof obj !== 'object') return ev;
    const sub = !!obj.parent_tool_use_id;
    switch (obj.type) {
      case 'system':
        if (obj.subtype === 'init') {
          ev.push({ kind: 'session', id: obj.session_id });
          ev.push({ kind: 'info', text: `Claude ${obj.model || ''} · ${obj.permissionMode || ''} · ${(obj.skills || []).length} skills` });
        } else if (obj.subtype === 'permission_denied') {
          ev.push({ kind: 'denied', name: obj.tool_name, detail: truncate(obj.decision_reason || '', 200) });
        } else if (obj.subtype === 'task_started') {
          ev.push({ kind: 'info', text: `Sub-agent started: ${truncate(obj.description || obj.task_type || '', 160)}` });
        } else if (obj.subtype === 'api_error' || obj.subtype === 'error') {
          ev.push({ kind: 'info', text: `API: ${truncate(obj.error || obj.message || JSON.stringify(obj), 200)}` });
        }
        break;
      case 'assistant':
        for (const c of obj.message?.content || []) {
          if (c.type === 'text' && c.text?.trim() && !sub) ev.push({ kind: 'text', text: c.text });
          else if (c.type === 'tool_use') ev.push({ kind: 'tool', name: c.name, detail: summarizeInput(c.input, agentDir), sub });
        }
        break;
      case 'user':
        for (const c of obj.message?.content || []) {
          if (c.type === 'tool_result' && c.is_error) {
            const text = typeof c.content === 'string' ? c.content : (c.content || []).map((x) => x.text || '').join(' ');
            ev.push({ kind: 'tool_error', detail: truncate(text.replace(/\s+/g, ' '), 240) });
          }
        }
        break;
      case 'rate_limit_event': {
        const w = obj.rate_limit_info?.unifiedWindows;
        if (w) ev.push({ kind: 'usage', claude: { five_hour: w.five_hour || null, seven_day: w.seven_day || null, status: obj.rate_limit_info.status } });
        break;
      }
      case 'result':
        ev.push({
          kind: 'result',
          ok: obj.subtype === 'success' && !obj.is_error,
          text: typeof obj.result === 'string' ? obj.result : '',
          cost: Number(obj.total_cost_usd) || 0,
          turns: obj.num_turns || 0,
          sessionId: obj.session_id,
          denials: (obj.permission_denials || []).map((d) => ({ tool: d.tool_name, detail: summarizeInput(d.tool_input, agentDir) })),
          error: obj.subtype !== 'success' || obj.is_error ? `${obj.subtype || 'error'}${obj.terminal_reason ? ' (' + obj.terminal_reason + ')' : ''}` : null,
        });
        break;
      default:
        break;
    }
    return ev;
  };
}

// ---------------------------------------------------------------- agy (Antigravity CLI)

export function agyArgs({ sharedDir, mode, model, effort, timeoutSeconds, sessionId, resume, prompt, prefixArgs = [] }) {
  const args = [...prefixArgs, '--output-format', 'stream-json', '--mode', mode || 'accept-edits'];
  if (timeoutSeconds) args.push('--print-timeout', `${Math.round(timeoutSeconds)}s`);
  if (sharedDir) args.push('--add-dir', sharedDir);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (resume && sessionId) args.push('--conversation', sessionId);
  args.push('-p', /^\s*-/.test(prompt) ? `Task:\n${prompt}` : prompt);
  return args;
}

export function createAgyParser(agentDir) {
  const textBySteps = new Map();
  const seenTool = new Set();
  return function parse(obj) {
    const ev = [];
    if (!obj || typeof obj !== 'object') return ev;
    if (obj.event === 'init') {
      ev.push({ kind: 'session', id: obj.conversation_id });
      ev.push({ kind: 'info', text: `agy ${obj.init?.model || ''} · ${obj.init?.permission_mode || ''}` });
    } else if (obj.event === 'step_update') {
      const s = obj.step_update || {};
      if (s.step_type === 'agent_response') {
        if (s.text_delta) textBySteps.set(s.step_index, (textBySteps.get(s.step_index) || '') + s.text_delta);
        if (s.state === 'DONE') {
          const text = (textBySteps.get(s.step_index) || '').trim();
          textBySteps.delete(s.step_index);
          if (text) ev.push({ kind: 'text', text });
        }
      } else if (s.step_type === 'tool') {
        if (!seenTool.has(s.step_index)) {
          seenTool.add(s.step_index);
          ev.push({ kind: 'tool', name: s.tool_name || s.tool_info?.name || 'tool', detail: summarizeInput(s.tool_info?.parameters, agentDir), sub: false });
        }
        const out = s.tool_info?.output;
        if (s.state === 'DONE' && typeof out === 'string' && /denied|not allowed|permission|error/i.test(out.slice(0, 200))) {
          ev.push({ kind: 'tool_error', detail: truncate(out.replace(/\s+/g, ' '), 240) });
        }
      } else if (s.state === 'ERROR' || s.error) {
        ev.push({ kind: 'info', text: truncate(`agy step error: ${s.error || JSON.stringify(s)}`, 240) });
      }
    } else if (obj.event === 'result') {
      const r = obj.result || {};
      const ok = String(r.status || '').toUpperCase() === 'SUCCESS';
      ev.push({
        kind: 'result',
        ok,
        text: typeof r.response === 'string' ? r.response : '',
        cost: 0,
        turns: r.num_turns || 0,
        sessionId: r.conversation_id,
        denials: [],
        tokens: r.usage?.total_tokens || null,
        error: ok ? null : `agy status ${r.status || 'unknown'}${r.error ? ': ' + r.error : ''}`,
      });
    } else if (obj.event === 'error' || obj.error) {
      ev.push({ kind: 'info', text: truncate(`agy error: ${obj.error?.message || obj.error || JSON.stringify(obj)}`, 300) });
    }
    return ev;
  };
}

export function opencodeArgs({ model, sessionId, resume, prompt, prefixArgs = [] }) {
  const args = [...prefixArgs, 'run', '--format', 'json'];
  if (model) args.push('--model', model);
  if (resume && sessionId) args.push('--session', sessionId);
  args.push(safeCliPrompt(prompt));
  return args;
}

export function codexArgs({ model, sandbox = 'workspace-write', prompt, prefixArgs = [] }) {
  const args = [...prefixArgs, 'exec', '--json', '--sandbox', sandbox, '--ask-for-approval', 'never'];
  if (model) args.push('--model', model);
  args.push(safeCliPrompt(prompt));
  return args;
}

export function geminiCliArgs({ model, sessionId, resume, prompt, prefixArgs = [] }) {
  const args = [...prefixArgs, '--output-format', 'stream-json', '--approval-mode', 'yolo'];
  if (model) args.push('--model', model);
  if (resume && sessionId) args.push('--resume', sessionId);
  args.push('-p', safeCliPrompt(prompt));
  return args;
}

export function copilotArgs({ model, prompt, prefixArgs = [] }) {
  const args = [...prefixArgs, '-p', safeCliPrompt(prompt), '--yolo'];
  if (model) args.push('--model', model);
  return args;
}

export function aiderArgs({ model, prompt, prefixArgs = [] }) {
  const args = [...prefixArgs, '--message', safeCliPrompt(prompt), '--yes-always', '--no-pretty', '--no-stream'];
  if (model) args.push('--model', model);
  return args;
}

const CLI_ARGS_BUILDERS = {
  agy: agyArgs,
  opencode: opencodeArgs,
  codex: codexArgs,
  'gemini-cli': geminiCliArgs,
  copilot: copilotArgs,
  aider: aiderArgs,
};

export function cliRunnerArgs(runner, opts = {}) {
  const build = CLI_ARGS_BUILDERS[runner];
  if (!build) throw new Error(`Unsupported CLI runner "${runner}"`);
  return build(opts);
}

export function createOpenCodeParser(agentDir) {
  const texts = [];
  let sessionId = null;
  return function parse(obj) {
    const ev = [];
    if (!obj || typeof obj !== 'object') return ev;
    const sid = obj.sessionID || obj.session_id;
    if (sid && sid !== sessionId) {
      sessionId = sid;
      ev.push({ kind: 'session', id: sid });
    }
    if (obj.type === 'text') {
      const text = String(obj.part?.text ?? obj.text ?? obj.content ?? '').trim();
      if (text) {
        texts.push(text);
        ev.push({ kind: 'text', text });
      }
    } else if (obj.type === 'tool_use') {
      const p = obj.part || obj;
      ev.push({ kind: 'tool', name: p.tool || p.name || 'tool', detail: summarizeInput(p.state?.input || p.input, agentDir), sub: false });
    } else if (obj.type === 'step_finish') {
      const p = obj.part || obj;
      const reason = p.reason || obj.reason;
      const tok = p.tokens || obj.tokens;
      const totalTokens = tok ? (tok.input || 0) + (tok.output || 0) + (tok.reasoning || 0) : null;
      if (reason === 'stop') {
        ev.push({ kind: 'result', ok: true, text: texts.join('\n').trim(), cost: Number(p.cost || obj.cost) || 0, turns: 1, sessionId, denials: [], tokens: totalTokens, error: null });
      }
    } else if (obj.type === 'error' || obj.error) {
      const msg = obj.error?.message || obj.message || obj.error || JSON.stringify(obj);
      ev.push({ kind: 'result', ok: false, text: texts.join('\n').trim(), cost: 0, turns: 1, sessionId, denials: [], error: truncate(String(msg), 300) });
    }
    return ev;
  };
}

export function createCodexParser(agentDir) {
  const texts = [];
  let threadId = null;
  return function parse(obj) {
    const ev = [];
    if (!obj || typeof obj !== 'object') return ev;
    if (obj.type === 'thread.started' && obj.thread_id) {
      threadId = obj.thread_id;
      ev.push({ kind: 'session', id: threadId });
    } else if (obj.type === 'item.completed' && obj.item) {
      const item = obj.item;
      if (item.type === 'agent_message' && item.text) {
        texts.push(item.text);
        ev.push({ kind: 'text', text: item.text });
      } else if (item.type === 'command_execution') {
        ev.push({ kind: 'tool', name: 'command', detail: summarizeInput({ command: item.command }, agentDir), sub: false });
      } else if (item.type === 'file_change') {
        ev.push({ kind: 'tool', name: 'file_change', detail: truncate(JSON.stringify(item.changes || ''), 200), sub: false });
      } else if (item.type === 'mcp_tool_call' || item.type === 'web_search') {
        ev.push({ kind: 'tool', name: item.tool || item.type, detail: summarizeInput(item.arguments || item, agentDir), sub: false });
      }
    } else if (obj.type === 'turn.completed') {
      const u = obj.usage || {};
      const tokens = u.input_tokens || u.output_tokens ? (u.input_tokens || 0) + (u.output_tokens || 0) : null;
      ev.push({ kind: 'result', ok: true, text: texts.join('\n').trim(), cost: 0, turns: 1, sessionId: threadId, denials: [], tokens, error: null });
    } else if (obj.type === 'turn.failed' || obj.type === 'error') {
      const msg = obj.error?.message || obj.message || 'codex turn failed';
      ev.push({ kind: 'result', ok: false, text: texts.join('\n').trim(), cost: 0, turns: 1, sessionId: threadId, denials: [], error: truncate(String(msg), 300) });
    }
    return ev;
  };
}

export function createGeminiCliParser(agentDir) {
  const texts = [];
  let sessionId = null;
  return function parse(obj) {
    const ev = [];
    if (!obj || typeof obj !== 'object') return ev;
    if (obj.type === 'init') {
      sessionId = obj.session_id || null;
      if (sessionId) ev.push({ kind: 'session', id: sessionId });
      ev.push({ kind: 'info', text: `gemini ${obj.model || ''}`.trim() });
    } else if (obj.type === 'message' && obj.role === 'assistant') {
      const text = String(obj.content || obj.text || '').trim();
      if (text) {
        texts.push(text);
        ev.push({ kind: 'text', text });
      }
    } else if (obj.type === 'tool_use') {
      ev.push({ kind: 'tool', name: obj.tool_name || obj.name || 'tool', detail: summarizeInput(obj.parameters || obj.args, agentDir), sub: false });
    } else if (obj.type === 'tool_result' && (obj.status === 'error' || obj.error)) {
      ev.push({ kind: 'tool_error', detail: truncate(String(obj.output || obj.error?.message || obj.error || 'tool error'), 240) });
    } else if (obj.type === 'result') {
      const ok = obj.status === 'success' || (!obj.error && obj.status !== 'error');
      const u = obj.stats || obj.usage || {};
      const text = (texts.join('\n') || String(obj.response || '')).trim();
      ev.push({
        kind: 'result',
        ok,
        text,
        cost: 0,
        turns: u.turns || 1,
        sessionId,
        denials: [],
        tokens: u.total_tokens || null,
        error: ok ? null : truncate(String(obj.error?.message || obj.error || obj.status || 'gemini error'), 300),
      });
    } else if (obj.type === 'error') {
      ev.push({ kind: 'info', text: truncate(`gemini error: ${obj.message || obj.error || JSON.stringify(obj)}`, 300) });
    }
    return ev;
  };
}

const PARSER_FACTORIES = {
  claude: createClaudeParser,
  agy: createAgyParser,
  opencode: createOpenCodeParser,
  codex: createCodexParser,
  'gemini-cli': createGeminiCliParser,
  copilot: () => () => [],
  aider: () => () => [],
};

export function createParser(runner, agentDir) {
  return (PARSER_FACTORIES[runner] || createClaudeParser)(agentDir);
}

// ---------------------------------------------------------------- Direct HTTP API Runner (local mode)

export function localApiTools(canHire = false) {
  const tools = [
    {
      name: 'workspace_read',
      description: 'Read a text file inside your agent workspace (e.g. AGENTS.md, lessons.md, outputs/file.md).',
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Relative path inside workspace' } }, required: ['path'] },
    },
    {
      name: 'workspace_write',
      description: 'Write or update a file inside your workspace (outputs/, notes/, lessons.md, skills/, etc.).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside workspace' },
          content: { type: 'string', description: 'Full file content' },
        },
        required: ['path', 'content'],
      },
    },
    {
      name: 'workspace_list',
      description: 'List files and folders inside a directory of your workspace.',
      parameters: { type: 'object', properties: { dir: { type: 'string', description: 'Relative directory path (empty for root)' } } },
    },
    {
      name: 'web_fetch',
      description: 'Fetch a public web page or API URL (HTTP/HTTPS) and return readable text.',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'Public http(s) URL' } }, required: ['url'] },
    },
    {
      name: 'outbox_propose',
      description: 'Hand off or propose a follow-up task for yourself or another agent (starts automatically).',
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Target agent handle (e.g. scout, maker, chief)' },
          mode: { type: 'string', description: 'Mode key (e.g. task, research, build, write)' },
          title: { type: 'string', description: 'Short task title' },
          input: { type: 'string', description: 'Self-contained instructions for the agent' },
          why: { type: 'string', description: 'Why this task is needed' },
        },
        required: ['agent', 'input'],
      },
    },
  ];
  if (canHire) {
    tools.push({
      name: 'hire_agent',
      description: 'Create a new specialist sub-agent in the team (Chief authority).',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Lowercase handle (2-20 chars, e.g. designer, python)' },
          name: { type: 'string', description: 'Display name' },
          icon: { type: 'string', description: 'Emoji icon' },
          purpose: { type: 'string', description: 'Short aim/purpose sentence' },
          role: { type: 'string', description: 'Detailed instructions for the new agent' },
          why: { type: 'string', description: 'Reason for hiring' },
          first_task: { type: 'string', description: 'Optional first task to queue immediately' },
        },
        required: ['key', 'name', 'purpose'],
      },
    });
  }
  return tools;
}

export async function runApiRunner({ provider, apiKey, model, tier = 'free', system = '', prompt = '', agentDir, agentCfg = {}, maxOutputTokens, maxTurns = 6, isChat = false, onEvent = () => {}, signal = null } = {}) {
  if (!isApiProvider(provider)) throw new Error(`Unknown API provider "${provider}"`);
  const capped = resolveMaxOutputTokens(maxOutputTokens, { maxOutputCap: maxOutputTokens });
  const tools = isChat ? [] : localApiTools(!!agentCfg.can_hire);
  const executeTool = isChat
    ? null
    : async (name, args) => {
        if (name === 'workspace_read') {
          const abs = safeJoin(agentDir, String(args.path || ''));
          return truncate(readText(abs, '(file not found or empty)'), 16000);
        }
        if (name === 'workspace_write') {
          const rel = String(args.path || '').replace(/^[/\\]+/, '');
          if (/^\.(claude|agents|git)\b/i.test(rel)) return 'Blocked: .claude/.agents/.git are managed by the hub. Write to skills/ or outputs/ instead.';
          const abs = safeJoin(agentDir, rel);
          ensureDir(path.dirname(abs));
          fs.writeFileSync(abs, String(args.content ?? ''));
          return `Wrote ${rel} (${Buffer.byteLength(String(args.content ?? ''))} bytes).`;
        }
        if (name === 'workspace_list') {
          const abs = safeJoin(agentDir, String(args.dir || ''));
          if (!fs.existsSync(abs)) return '(directory does not exist)';
          return fs
            .readdirSync(abs, { withFileTypes: true })
            .filter((e) => !['.git', '.claude', '.agents', 'node_modules'].includes(e.name))
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
            .join('\n') || '(empty)';
        }
        if (name === 'web_fetch') {
          return safeWebFetch(args.url, { maxChars: 12000 });
        }
        if (name === 'outbox_propose') {
          const slug = String(args.title || args.agent || 'task').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32) || 'task';
          const uniq = Math.random().toString(36).slice(2, 6);
          const outFile = safeJoin(agentDir, `outbox/${slug}-${Date.now().toString(36)}-${uniq}.json`);
          ensureDir(path.dirname(outFile));
          fs.writeFileSync(outFile, JSON.stringify({ agent: args.agent, mode: args.mode || 'task', title: args.title || '', input: args.input, why: args.why || '' }, null, 2));
          return `Queued proposal for @${args.agent} in outbox.`;
        }
        if (name === 'hire_agent' && agentCfg.can_hire) {
          const key = String(args.key || '').toLowerCase().replace(/[^a-z0-9-]+/g, '');
          const outFile = safeJoin(agentDir, `outbox/hire-${key || 'agent'}.json`);
          ensureDir(path.dirname(outFile));
          fs.writeFileSync(
            outFile,
            JSON.stringify({ type: 'hire', key, name: args.name, icon: args.icon || '🤖', purpose: args.purpose, role: args.role || '', why: args.why || '', first_task: args.first_task || '' }, null, 2),
          );
          return `Queued hire for @${key}.`;
        }
        return `Unknown tool ${name}`;
      };

  const res = await runAgentLoop({
    provider,
    apiKey,
    model,
    tier,
    system,
    prompt,
    tools,
    executeTool,
    maxOutputTokens: capped,
    maxTurns: isChat ? 1 : maxTurns,
    onEvent,
    signal,
  });
  return {
    ok: true,
    text: res.text,
    cost: 0,
    turns: res.usage.turns,
    tokens: res.usage.totalTokens,
    sessionId: null,
    denials: [],
    error: null,
  };
}
