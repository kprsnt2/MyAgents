// Emulates `agy --output-format stream-json ... -p <prompt>` (event shapes captured from agy 1.5).
import fs from 'node:fs';

const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1] || '';
const conv = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : '7f1c2b9e-0000-4000-8000-agyconversation';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
fs.writeFileSync('.fake-agy-last-run.json', JSON.stringify({ args, prompt }, null, 2));
out({ event: 'init', conversation_id: conv, init: { model: 'gemini-fake', cwd: process.cwd(), tools: ['write_to_file'], permission_mode: 'accept-edits' } });
out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 0, state: 'DONE', step_type: 'user_input' } });
out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: `${process.cwd()}\\agy-note.md` } } } });
fs.writeFileSync('agy-note.md', 'written by fake agy\n');
out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', output: 'ok' } } });
const reply = `Done by agy.\n\nSTATUS: ${prompt.includes('ASK') ? 'needs-input' : 'done'}`;
for (const part of [reply.slice(0, 6), reply.slice(6)]) out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: part } });
out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '' } });
out({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: reply, duration_seconds: 1, num_turns: 1, usage: { total_tokens: 1234 } } });
