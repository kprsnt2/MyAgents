import { test } from 'node:test';
import assert from 'node:assert/strict';
import { route, inferMode } from '../router.mjs';

const modes = {
  learner: ['study', 'course', 'plan', 'next', 'quiz', 'build', 'evolve', 'chat'],
  bounty: ['program', 'recon', 'audit', 'triage', 'report', 'learn', 'evolve', 'chat'],
  career: ['intake', 'tune', 'find', 'improve', 'prep', 'track', 'evolve', 'chat'],
};
const r = (text) => route(text, { agents: Object.keys(modes), modes });

test('job links go to career/tune', () => {
  assert.deepEqual([r('https://boards.greenhouse.io/acme/jobs/123').agent, r('https://boards.greenhouse.io/acme/jobs/123').mode], ['career', 'tune']);
  assert.equal(r('https://jobs.lever.co/acme/abc-def').agent, 'career');
  assert.equal(r('https://www.linkedin.com/jobs/view/4012345678/').agent, 'career');
  assert.equal(r('https://careers.example.com/positions/ai-engineer').agent, 'career');
});

test('bounty platforms and security content go to bounty', () => {
  assert.deepEqual([r('https://hackerone.com/gitlab').agent, r('https://hackerone.com/gitlab').mode], ['bounty', 'program']);
  assert.deepEqual([r('https://portswigger.net/web-security/ssrf').agent, r('https://portswigger.net/web-security/ssrf').mode], ['bounty', 'learn']);
  assert.equal(r('find IDOR bugs in this API').agent, 'bounty');
});

test('learning links and topics go to learner', () => {
  assert.deepEqual([r('https://huggingface.co/learn/llm-course').agent, r('https://huggingface.co/learn/llm-course').mode], ['learner', 'course']);
  assert.deepEqual([r('https://www.youtube.com/playlist?list=PLabc').agent, r('https://www.youtube.com/playlist?list=PLabc').mode], ['learner', 'course']);
  assert.deepEqual([r('https://eugeneyan.com/writing/llm-patterns/').agent, r('https://eugeneyan.com/writing/llm-patterns/').mode], ['learner', 'study']);
  assert.equal(r('make me a plan to learn RAG').mode, 'plan');
  assert.equal(r('quiz me on embeddings').mode, 'quiz');
});

test('explicit @agent and /mode prefixes win', () => {
  const x = r('@career /find remote AI engineer roles in Bangalore');
  assert.deepEqual([x.agent, x.mode, x.explicit], ['career', 'find', true]);
  assert.equal(x.input, 'remote AI engineer roles in Bangalore');
  const y = r('@learner https://hackerone.com/gitlab');
  assert.equal(y.agent, 'learner');
  const z = r('/audit https://github.com/acme/app');
  assert.deepEqual([z.agent, z.mode], ['bounty', 'audit']);
  const bad = r('@career /nonsense hello');
  assert.equal(bad.agent, 'career');
  assert.ok(modes.career.includes(bad.mode));
});

test('new agents get their own keywords and modes when they exist', () => {
  const all = { ...modes, writer: ['post', 'thread', 'blog', 'weekly', 'voice', 'ideas', 'evolve', 'chat'], scout: ['radar', 'watch', 'deep', 'evolve', 'chat'], research: ['session', 'paper', 'experiment', 'review', 'agenda', 'evolve', 'chat'] };
  const rr = (text) => route(text, { agents: Object.keys(all), modes: all });
  assert.deepEqual([rr('write a LinkedIn post about my QLoRA notes').agent, rr('write a LinkedIn post about my QLoRA notes').mode], ['writer', 'post']);
  assert.deepEqual([rr('any news today in AI?').agent, rr('any news today in AI?').mode], ['scout', 'radar']);
  assert.deepEqual([rr('rethink the AGI research agenda').agent, rr('rethink the AGI research agenda').mode], ['research', 'agenda']);
  assert.equal(r('write a LinkedIn post').agent, 'learner', 'without a writer agent, nothing routes there');
  assert.equal(rr('https://www.anthropic.com/news/some-model').agent, 'learner', 'URL slugs do not route to the new agents');
  assert.equal(rr('https://www.linkedin.com/posts/someone_rag-activity-1').agent, 'learner');
  assert.equal(inferMode('scout', 'https://example.org/post'), 'deep');
  assert.equal(inferMode('scout', 'follow https://simonwillison.net'), 'watch');
  assert.equal(inferMode('research', 'https://arxiv.org/abs/2302.01318'), 'paper');
  assert.equal(inferMode('random', 'surprise me'), 'surprise');
});

test('inferMode per agent', () => {
  assert.equal(inferMode('bounty', 'https://github.com/acme/app'), 'audit');
  assert.equal(inferMode('bounty', 'is this valid or a duplicate?'), 'triage');
  assert.equal(inferMode('career', 'prepare me for the interview at Acme'), 'prep');
  assert.equal(inferMode('career', 'here is my resume, build my profile'), 'intake');
});
