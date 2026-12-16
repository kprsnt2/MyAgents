// Duplicate detection for work the agents propose to each other. A proposal is a duplicate of an earlier task
// for the same agent and mode when it is:
//  - the same link (normalized: tracking parameters, "index.html", trailing slashes and arXiv abs/pdf/version
//    differences don't count), or the same text,
//  - a near-identical title ("KIVI / KVQuant KV-cache quantization" vs "KIVI / KVQuant (KV cache quantization)"),
//  - a page inside a section of a site that an earlier task already covered (".../evals-faq/x.html" after
//    ".../evals-faq/"), with overlapping titles.
// Deliberately conservative: a false "duplicate" silently drops a proposal, so only clear repeats count.
// Calibrated on the real task history (2026-12-11): it caught all 12 repeats and no new work.

const TRACKING_PARAMS = /^(utm_\w+|ref|source|ss|p_sid|p_uid|fbclid|gclid|mc_cid|mc_eid|trk|si)$/i;

// Modes that legitimately run again and again (searches, sessions, plans…): only an identical request counts.
export const RECURRING_MODES = new Set(['find', 'track', 'radar', 'weekly', 'brief', 'plan', 'session', 'wander', 'continue', 'next', 'evolve', 'quiz', 'chat', 'ideas', 'agenda', 'review', 'surprise', 'brainstorm']);

// Words that say nothing about the topic of a title.
const STOP = new Set(
  (
    'a an and are as at be by for from how in into is it of on or the to vs via with what why when this that these those its your my our ' +
    'new more next part parts module study read reading paper papers doc docs documentation blog post notes guide intro introduction ' +
    'overview tutorial article page pages complete et al'
  ).split(/\s+/),
);

const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

/** Normalized form of a link: { key, host, segs } (or null when it is not a valid URL). */
export function normalizeUrl(raw) {
  try {
    const u = new URL(String(raw).replace(/[.,;:!?]+$/, ''));
    for (const k of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const p = u.pathname.replace(/\/index\.(html?|md|php)$/i, '/').replace(/\/+$/, '');
    if (host === 'arxiv.org') {
      const m = p.match(/\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})/);
      if (m) return { key: `arxiv:${m[1]}`, host, segs: [] };
    }
    return { key: `${host}${p}${u.search}`.toLowerCase(), host, segs: p.split('/').filter(Boolean).map((s) => s.toLowerCase()) };
  } catch {
    return null;
  }
}

export const urlsIn = (text) => [...String(text || '').matchAll(URL_RE)].map((m) => normalizeUrl(m[0])).filter(Boolean);

/** Exact identity of a request: agent, mode and its first link (or its text). */
export function requestKey(agent, mode, input) {
  const [u] = urlsIn(input);
  if (u) return `${agent}|${mode}|u:${u.key}`;
  return `${agent}|${mode}|t:${String(input || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160)}`;
}

/** Topic words of a title ("Study: KIVI / KVQuant (KV cache)" → kivi, kvquant, kv, cache). */
export function topicTokens(title) {
  const t = String(title || '')
    .replace(/^[A-Za-z][\w-]{0,15}:\s*/, '')
    .toLowerCase();
  return new Set(t.split(/[^a-z0-9]+/).filter((w) => w && (w.length > 1 || /\d/.test(w)) && !STOP.has(w)));
}

function overlap(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return { inter, jaccard: union ? inter / union : 0 };
}

/**
 * Why `next` ({agent, mode, title, input}) repeats the existing task `prev`, or null if it doesn't.
 * Both must be for the same agent and mode.
 */
export function duplicateReason(next, prev) {
  if (!next || !prev || next.agent !== prev.agent || next.mode !== prev.mode) return null;
  if (requestKey(next.agent, next.mode, next.input) === requestKey(prev.agent, prev.mode, prev.input)) return 'the same request';
  const a = urlsIn(next.input);
  const b = urlsIn(prev.input);
  if (a.length && b.length && a.every((x) => b.some((y) => y.key === x.key))) return 'the same link';
  if (RECURRING_MODES.has(next.mode)) return null;
  const t = overlap(topicTokens(next.title), topicTokens(prev.title));
  if (t.jaccard >= 0.75 && t.inter >= 2) return 'a near-identical title';
  for (const x of a) {
    for (const y of b) {
      if (x.host !== y.host) continue;
      const [short, long] = x.segs.length <= y.segs.length ? [x, y] : [y, x];
      if (short.segs.length >= 3 && short.segs.every((s, i) => long.segs[i] === s) && t.inter >= 2) return 'a page from the same section it already covered';
    }
  }
  return null;
}
