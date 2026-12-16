import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, renderInline } from '../lib/markdown.mjs';

test('renders common markdown', () => {
  const html = renderMarkdown('# Title\n\nSome **bold** and *it* and `code`.\n\n- a\n- b\n  - nested\n- [x] done\n\n1. one\n2. two\n\n```js\nconst x = 1 < 2;\n```\n\n> quote\n\n| A | B |\n|---|--:|\n| 1 | 2 |\n');
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>it<\/em>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<ul><li>a<\/li><li>b<ul><li>nested<\/li><\/ul><\/li><li><input type="checkbox" disabled checked> done<\/li><\/ul>/);
  assert.match(html, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
  assert.match(html, /<pre><code class="lang-js">const x = 1 &lt; 2;<\/code><\/pre>/);
  assert.match(html, /<blockquote><p>quote<\/p><\/blockquote>/);
  assert.match(html, /<th>A<\/th><th style="text-align:right">B<\/th>/);
});

test('escapes raw HTML and blocks script URLs', () => {
  const html = renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[click](javascript:alert(1)) [x](data:text/html,hi) "quote"');
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /href="javascript/i);
  assert.doesNotMatch(html, /href="data:/i);
  assert.match(html, /&lt;script&gt;/);
});

test('attribute breakout via link URL is impossible', () => {
  const html = renderInline('[a](https://x.com/"onmouseover="alert(1))');
  assert.doesNotMatch(html, /" onmouseover=|"onmouseover="/);
});

test('details/summary pass through only as bare tags', () => {
  const html = renderMarkdown('<details><summary>Answers</summary>\n\n1. **A**\n\n</details>\n\n<details onclick="x()">');
  assert.match(html, /<details><summary>Answers<\/summary>/);
  assert.match(html, /<\/details>/);
  assert.doesNotMatch(html, /<details onclick/);
  assert.match(html, /&lt;details onclick=/);
});

test('links: external get target=_blank, relative go through resolveLink', () => {
  const html = renderMarkdown('See [notes](knowledge/rag/basics.md) and https://example.org/a_b.', {
    resolveLink: (p) => `#file:learner:${encodeURIComponent(p)}`,
  });
  assert.match(html, /href="#file:learner:knowledge%2Frag%2Fbasics\.md">notes<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.org\/a_b" target="_blank" rel="noopener noreferrer">/);
});

test('HTML comments are hidden, but kept inside code blocks', () => {
  const html = renderMarkdown('# T\n<!-- one line -->\ntext\n<!-- multi\nline -->\n```\n<!-- in code -->\n```');
  assert.doesNotMatch(html, /one line|multi/);
  assert.match(html, /<p>text<\/p>/);
  assert.match(html, /&lt;!-- in code --&gt;/);
});

test('snake_case words are not italicised', () => {
  assert.equal(renderInline('use my_var_name here'), 'use my_var_name here');
});
