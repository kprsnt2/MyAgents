// Small, safe Markdown -> HTML renderer shared by the hub UI (browser) and tools (Node).
// Everything is HTML-escaped first; the only HTML let through is <details>/<summary> on their
// own lines (agents use them to hide quiz answers). Links are limited to http(s), mailto, #anchors
// and relative paths (which callers can rewrite with opts.resolveLink).

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

function safeHref(escapedUrl, opts) {
  const url = escapedUrl.trim();
  const raw = url.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  // Browsers drop leading control characters from a URL ("\x01javascript:…" becomes javascript:), so a link
  // containing any of them is never safe to keep.
  if (/[\u0000- \u007f-\u009f]/.test(raw)) return null;
  if (/^(https?:|mailto:)/i.test(raw)) return url;
  if (/^#[\w-]*$/.test(raw)) return url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    // file:// links (agents sometimes print them) may be mapped by the caller; everything else is dropped.
    if (/^file:/i.test(raw) && opts.resolveLink) return opts.resolveLink(raw);
    return null;
  }
  return opts.resolveLink ? opts.resolveLink(raw) : url;
}

function linkTag(href, label) {
  const external = /^(https?:|mailto:)/i.test(href);
  return `<a href="${href}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>${label}</a>`;
}

export function renderInline(text, opts = {}) {
  const stash = [];
  const keep = (html) => {
    stash.push(html);
    return `\u0000${stash.length - 1}\u0000`;
  };
  let s = String(text ?? '').replace(/\u0000/g, '');
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`));
  s = escapeHtml(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (m, alt, href) => {
    const h = safeHref(href, opts);
    return h ? keep(linkTag(h, `🖼 ${alt || 'image'}`)) : alt;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (m, label, href) => {
    const h = safeHref(href, opts);
    return h ? keep(linkTag(h, label)) : label;
  });
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]*[^\s<).,;:!?'"*_])/g, (m, pre, url) => pre + keep(linkTag(url, url)));
  s = s.replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^\w])__(?=\S)([^_]*?\S)__(?!\w)/g, '$1<strong>$2</strong>');
  s = s.replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?![*\w])/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~(?=\S)([^~]*?\S)~~/g, '<del>$1</del>');
  // Restore stashed fragments (links may contain code spans, so loop until stable).
  for (let i = 0; i < 3 && s.includes('\u0000'); i++) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => stash[+n] ?? '');
  return s;
}

const RE = {
  fence: /^\s*(```+|~~~+)\s*([\w+#.-]*)/,
  heading: /^(#{1,6})\s+(.*?)\s*#*\s*$/,
  hr: /^\s*([-*_])(\s*\1){2,}\s*$/,
  quote: /^\s*>/,
  item: /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/,
  tableSep: /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/,
  detailsOpen: /^\s*<details( open)?>\s*$/i,
  detailsClose: /^\s*<\/details>\s*$/i,
  summary: /^\s*<summary>(.*)<\/summary>\s*$/i,
  detailsSummary: /^\s*<details( open)?>\s*<summary>(.*)<\/summary>\s*$/i,
};

const isBlank = (l) => l === undefined || /^\s*$/.test(l);
const isTableStart = (line, next) => line.includes('|') && next !== undefined && next.includes('|') && next.includes('-') && RE.tableSep.test(next);

function startsBlock(line, next) {
  return (
    /^\s*<!--/.test(line) ||
    RE.fence.test(line) ||
    RE.heading.test(line) ||
    RE.hr.test(line) ||
    RE.quote.test(line) ||
    RE.item.test(line) ||
    RE.detailsOpen.test(line) ||
    RE.detailsClose.test(line) ||
    RE.summary.test(line) ||
    RE.detailsSummary.test(line) ||
    isTableStart(line, next)
  );
}

const indentOf = (s) => s.replace(/\t/g, '    ').length;

function renderListItemContent(content, opts) {
  const task = content.match(/^\[( |x|X)\]\s+(.*)$/);
  if (task) return `<input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> ${renderInline(task[2], opts)}`;
  return renderInline(content, opts);
}

function parseList(lines, start, opts) {
  const out = [];
  const stack = []; // { indent, tag }
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      let j = i + 1;
      while (j < lines.length && isBlank(lines[j])) j++;
      const nm = j < lines.length ? lines[j].match(RE.item) : null;
      if (nm && stack.length && indentOf(nm[1]) >= stack[0].indent) {
        i = j;
        continue;
      }
      break;
    }
    const m = line.match(RE.item);
    if (m) {
      const indent = indentOf(m[1]);
      const tag = /\d/.test(m[2]) ? 'ol' : 'ul';
      if (!stack.length || indent > stack[stack.length - 1].indent) {
        out.push(`<${tag}>`);
        stack.push({ indent, tag });
      } else {
        while (stack.length > 1 && indent < stack[stack.length - 1].indent) out.push(`</li></${stack.pop().tag}>`);
        const top = stack[stack.length - 1];
        if (top.tag !== tag) {
          out.push(`</li></${top.tag}><${tag}>`);
          top.tag = tag;
        } else out.push('</li>');
      }
      out.push(`<li>${renderListItemContent(m[3], opts)}`);
      i++;
      continue;
    }
    if (stack.length && /^\s+\S/.test(line) && !RE.fence.test(line)) {
      out.push(`<br>${renderInline(line.trim(), opts)}`);
      i++;
      continue;
    }
    break;
  }
  while (stack.length) out.push(`</li></${stack.pop().tag}>`);
  return { html: out.join(''), next: i };
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));
}

export function renderMarkdown(src, opts = {}) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m = line.match(RE.fence);
    if (m) {
      const fence = m[1];
      const lang = m[2] || '';
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) buf.push(lines[i++]);
      i++;
      out.push(`<pre><code${lang ? ` class="lang-${escapeHtml(lang)}"` : ''}>${escapeHtml(buf.join('\n'))}</code></pre>`);
      continue;
    }
    if (isBlank(line)) {
      i++;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      while (i < lines.length && !lines[i].includes('-->')) i++;
      i++;
      continue;
    }
    if ((m = line.match(RE.detailsSummary))) {
      out.push(`<details${m[1] ? ' open' : ''}><summary>${renderInline(m[2], opts)}</summary>`);
      i++;
      continue;
    }
    if ((m = line.match(RE.detailsOpen))) {
      out.push(m[1] ? '<details open>' : '<details>');
      i++;
      continue;
    }
    if (RE.detailsClose.test(line)) {
      out.push('</details>');
      i++;
      continue;
    }
    if ((m = line.match(RE.summary))) {
      out.push(`<summary>${renderInline(m[1], opts)}</summary>`);
      i++;
      continue;
    }
    if ((m = line.match(RE.heading))) {
      const n = m[1].length;
      out.push(`<h${n}>${renderInline(m[2], opts)}</h${n}>`);
      i++;
      continue;
    }
    if (RE.hr.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }
    if (RE.quote.test(line)) {
      const buf = [];
      while (i < lines.length && RE.quote.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote>${renderMarkdown(buf.join('\n'), opts)}</blockquote>`);
      continue;
    }
    if (isTableStart(line, lines[i + 1])) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
      i += 2;
      const rows = [];
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) rows.push(splitRow(lines[i++]));
      const cell = (tag, c, k) => `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${renderInline(c, opts)}</${tag}>`;
      out.push(
        `<div class="table-wrap"><table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead>` +
          `<tbody>${rows.map((r) => `<tr>${r.map((c, k) => cell('td', c, k)).join('')}</tr>`).join('')}</tbody></table></div>`,
      );
      continue;
    }
    if (RE.item.test(line)) {
      const { html, next } = parseList(lines, i, opts);
      out.push(html);
      i = next;
      continue;
    }
    const buf = [];
    while (i < lines.length && !isBlank(lines[i]) && (buf.length === 0 || !startsBlock(lines[i], lines[i + 1]))) buf.push(lines[i++]);
    out.push(`<p>${buf.map((l) => renderInline(l.trim(), opts)).join('<br>')}</p>`);
  }
  return out.join('\n');
}
