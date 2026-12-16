// Convert agent Markdown into the small HTML subset Telegram accepts (b, i, code, pre, a), or plain text.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const escapeTelegram = esc;

export function toTelegramHtml(md) {
  const stash = [];
  const keep = (html) => {
    stash.push(html);
    return `\u0000${stash.length - 1}\u0000`;
  };
  let s = String(md ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  s = s.replace(/```[^\n]*\n([\s\S]*?)```/g, (m, code) => keep(`<pre>${esc(code.replace(/\n$/, ''))}</pre>`));
  s = s.replace(/`([^`\n]+)`/g, (m, c) => keep(`<code>${esc(c)}</code>`));
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, label, url) => keep(`<a href="${esc(url)}">${esc(label)}</a>`));
  s = s.replace(/^\s*<\/?details>\s*$/gim, '').replace(/<summary>(.*?)<\/summary>/gi, '$1:');
  s = esc(s);
  s = s.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');
  s = s.replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, '<b>$1</b>');
  s = s.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1<i>$2</i>');
  s = s.replace(/^(\s*)[-*] \[( |x|X)\] /gm, (m, sp, x) => `${sp}${x.trim() ? '☑' : '☐'} `);
  s = s.replace(/^(\s*)[-*] /gm, '$1• ');
  s = s.replace(/\n{3,}/g, '\n\n');
  for (let i = 0; i < 3 && s.includes('\u0000'); i++) s = s.replace(/\u0000(\d+)\u0000/g, (m, n) => stash[+n] ?? '');
  return s.trim();
}

export function toPlain(md) {
  return String(md ?? '')
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)')
    .replace(/^\s*<\/?details>\s*$/gim, '')
    .replace(/<\/?summary>/gi, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^(\s*)[-*] /gm, '$1• ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
