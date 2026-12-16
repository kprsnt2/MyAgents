// Decide which agent (and mode) should handle a pasted link or text.
// Explicit prefixes win: "@career", "@bounty", "@learner" and "/mode" (e.g. "@career /find remote AI roles").

const URL_RE = /https?:\/\/[^\s<>"')]+/i;

const BOUNTY_PLATFORMS = /(^|\.)(hackerone\.com|bugcrowd\.com|intigriti\.com|yeswehack\.com|immunefi\.com|hackenproof\.com|huntr\.com|huntr\.dev|openbugbounty\.org|synack\.com|federacy\.com|bugbase\.ai|integrity\.pt|safehats\.com)$/i;
const SECURITY_SITES = /(^|\.)(portswigger\.net|owasp\.org|cve\.org|cve\.mitre\.org|nvd\.nist\.gov|exploit-db\.com|cwe\.mitre\.org|attack\.mitre\.org|github\.com\/advisories|pentester\.land|hacktricks\.xyz|book\.hacktricks\.xyz|projectdiscovery\.io|snyk\.io|security\.snyk\.io|osv\.dev)$/i;
const JOB_SITES = /(^|\.)(greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com|myworkdayjobs\.com|workday\.com|naukri\.com|indeed\.[a-z.]+|glassdoor\.[a-z.]+|wellfound\.com|angel\.co|instahyre\.com|cutshort\.io|hirist\.tech|iimjobs\.com|foundit\.in|monsterindia\.com|remoteok\.com|weworkremotely\.com|remotive\.com|ycombinator\.com|workatastartup\.com|otta\.com|welcometothejungle\.com|dice\.com|jobs\.github\.com|linkedin\.com)$/i;

const has = (text, words) => words.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(text));

function firstUrl(text) {
  const m = String(text || '').match(URL_RE);
  return m ? m[0].replace(/[.,;:!?]+$/, '') : null;
}

function hostAndPath(url) {
  try {
    const u = new URL(url);
    return { host: u.hostname.toLowerCase().replace(/^www\./, ''), path: u.pathname.toLowerCase(), search: u.search.toLowerCase() };
  } catch {
    return { host: '', path: '', search: '' };
  }
}

function isJobUrl(url) {
  const { host, path } = hostAndPath(url);
  if (!host) return false;
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return /\/jobs\//.test(path);
  if (JOB_SITES.test(host)) return true;
  if (/^(careers?|jobs?|apply|hire)\./.test(host)) return true;
  return /\/(careers?|jobs?|job|positions?|openings?|vacanc(y|ies)|apply)(\/|$|-)/.test(path);
}

function isBountyUrl(url) {
  const { host } = hostAndPath(url);
  return BOUNTY_PLATFORMS.test(host);
}

function isSecurityUrl(url) {
  const { host, path } = hostAndPath(url);
  if (SECURITY_SITES.test(host)) return true;
  return /(cve-\d{4}-\d+|security-advisor|\/advisories\/|writeup|bug-bounty|bugbounty|vulnerabilit|pentest|exploit)/i.test(host + path);
}

function isRepoUrl(url) {
  const { host, path } = hostAndPath(url);
  return /^(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)$/.test(host) && path.split('/').filter(Boolean).length >= 2;
}

/** Pick the mode for a given agent from the text (used for "auto" mode with a chosen agent). */
export function inferMode(agent, text) {
  const t = String(text || '');
  const url = firstUrl(t);
  if (agent === 'career') {
    // "Optimize my resume" means improve it, not take it in as a new profile.
    const IMPROVE = ['improve', 'review', 'rewrite', 'feedback', 'optimize', 'optimise', 'polish', 'enhance', 'better', 'fix', 'strengthen', 'update', 'upgrade'];
    if (has(t, ['fill the form', 'fill the application', 'fill in the form', 'autofill', 'fill it in'])) return 'apply';
    if (has(t, ['intake', 'my resume', 'my cv', 'resumes', 'profile', 'linkedin export']) && !url) return has(t, IMPROVE) ? 'improve' : 'intake';
    if (url && isJobUrl(url)) return 'tune';
    if (has(t, ['find', 'search', 'look for', 'openings', 'hiring', 'leads'])) return 'find';
    if (has(t, ['interview', 'prep', 'prepare'])) return 'prep';
    if (has(t, ['track', 'follow up', 'follow-up', 'status', 'pipeline'])) return 'track';
    if (has(t, [...IMPROVE, 'ats'])) return 'improve';
    if (has(t, ['tailor', 'tune', 'cover letter', 'apply'])) return 'tune';
    if (url) return 'tune';
    return 'chat';
  }
  if (agent === 'bounty') {
    if (has(t, ['triage', 'is this valid', 'worth reporting', 'duplicate'])) return 'triage';
    if (has(t, ['report', 'write up', 'writeup draft', 'submission'])) return 'report';
    if (url && isBountyUrl(url)) return 'program';
    if (url && isRepoUrl(url)) return 'audit';
    if (has(t, ['recon', 'subdomains', 'attack surface', 'enumerate'])) return 'recon';
    if (has(t, ['audit', 'source code', 'code review'])) return 'audit';
    if (has(t, ['program', 'scope', 'policy'])) return 'program';
    if (url) return 'learn';
    if (has(t, ['learn', 'study', 'explain', 'teach', 'how does', 'what is'])) return 'learn';
    return 'chat';
  }
  if (agent === 'writer') {
    if (has(t, ['blog', 'article'])) return 'blog';
    if (has(t, ['thread', 'tweet', 'tweets'])) return 'thread';
    if (has(t, ['week', 'weekly', 'roundup'])) return 'weekly';
    if (has(t, ['voice', 'style', 'samples'])) return 'voice';
    if (has(t, ['ideas'])) return 'ideas';
    return 'post';
  }
  if (agent === 'maker') {
    if (has(t, ['build', 'code', 'script', 'app', 'implement', 'fix', 'debug', 'create', 'make'])) return 'build';
    if (has(t, ['write', 'draft', 'post', 'email', 'blog', 'thread', 'article', 'copy'])) return 'write';
    if (has(t, ['research', 'compare', 'find', 'analyze'])) return 'research';
    return 'task';
  }
  if (agent === 'chief') {
    if (has(t, ['brief', 'status', 'summary', 'recap'])) return 'brief';
    if (has(t, ['plan', 'roadmap', 'schedule', 'strategy'])) return 'plan';
    return 'task';
  }
  if (agent === 'scout') {
    if (has(t, ['watch', 'follow', 'track', 'subscribe'])) return 'watch';
    if (url || has(t, ['deep', 'dig', 'more on', 'research', 'analyze', 'compare'])) return 'deep';
    if (has(t, ['radar', 'scan', 'today', 'news', 'latest'])) return 'radar';
    return 'chat';
  }
  if (agent === 'research') {
    if (url) return 'paper';
    if (has(t, ['experiment', 'test it', 'run it'])) return 'experiment';
    if (has(t, ['review', 'critique'])) return 'review';
    if (has(t, ['agenda'])) return 'agenda';
    return 'session';
  }
  if (agent === 'random') return has(t, ['continue', 'keep going']) ? 'continue' : has(t, ['surprise']) ? 'surprise' : 'wander';
  if (agent === 'buzz') return has(t, ['brainstorm', 'ideas']) ? 'brainstorm' : 'chat';
  // learner
  if (has(t, ['evolve', 'reflect', 'consolidate'])) return 'evolve';
  if (has(t, ['quiz', 'test me', 'flashcards'])) return 'quiz';
  if (has(t, ['build', 'implement', 'project', 'lab', 'hands-on', 'code a', 'make a'])) return 'build';
  if (url) {
    const { host, path, search } = hostAndPath(url);
    if (/list=/.test(search) || /\/playlist/.test(path) || /(course|curriculum|syllabus|roadmap|bootcamp|learning-path|learn\/?$|tutorials?\/?$)/.test(host + path)) return 'course';
    if (has(t, ['course', 'curriculum', 'syllabus', 'roadmap', 'bootcamp', 'learning path', 'playlist'])) return 'course';
    return 'study';
  }
  if (has(t, ['plan', 'roadmap', 'schedule', 'curriculum'])) return 'plan';
  if (has(t, ['next', 'continue'])) return 'next';
  if (has(t, ['learn', 'study', 'understand', 'explain', 'teach me'])) return 'study';
  return 'chat';
}

/** The agent the words (or link) of a message point to, or null when nothing in it says who it is for. */
export function agentFromWords(text, agents = []) {
  const t = String(text || '');
  const url = firstUrl(t);
  const can = (k) => agents.includes(k);
  if (url) {
    if (isBountyUrl(url) || isSecurityUrl(url)) return 'bounty';
    if (isJobUrl(url)) return 'career';
  }
  // The newer agents match on the user's words only (not on URL slugs like ".../news/..." or linkedin.com/posts).
  const words = t.replace(new RegExp(URL_RE.source, 'gi'), ' ');
  if (can('maker') && has(words, ['code', 'build', 'script', 'app', 'write', 'draft', 'email', 'blog', 'post', 'implement', 'create', 'fix'])) return 'maker';
  if (can('writer') && has(words, ['linkedin', 'blog post', 'tweet', 'newsletter', 'write-up', 'writeup', 'personal brand'])) return 'writer';
  if (can('research') && has(words, ['agi', 'research agenda', 'hypothesis'])) return 'research';
  if (can('scout') && has(words, ['radar', "what's new", 'trending', 'news', 'research', 'compare', 'look up'])) return 'scout';
  if (can('bounty') && has(t, ['bug bounty', 'bounty', 'vulnerability', 'vulnerabilities', 'cve', 'xss', 'ssrf', 'idor', 'sqli', 'csrf', 'rce', 'pentest', 'exploit', 'hackerone', 'bugcrowd', 'recon', 'security audit'])) return 'bounty';
  if (can('career') && has(t, ['job', 'jobs', 'resume', 'resumes', 'cv', 'cover letter', 'apply', 'application', 'interview', 'hiring', 'recruiter', 'salary', 'role', 'position'])) return 'career';
  return null;
}

function routeAgent(text, agents = []) {
  const matched = agentFromWords(text, agents);
  if (matched) return matched;
  if (agents.includes('learner')) return 'learner';
  if (firstUrl(text) && agents.includes('scout')) return 'scout';
  if (agents.includes('chief')) return 'chief';
  if (agents.includes('maker')) return 'maker';
  return agents[0] || 'chief';
}

export function titleFor(mode, text) {
  const url = firstUrl(text);
  const rest = String(text || '').replace(URL_RE, '').replace(/\s+/g, ' ').trim();
  let subject = rest;
  if (url) {
    const { host, path } = hostAndPath(url);
    const tail = path.split('/').filter(Boolean).slice(-2).join('/');
    subject = rest && rest.length > 8 ? rest : `${host}${tail ? '/' + tail : ''}`;
  }
  subject = subject.replace(/^[@/][a-z-]+\s*/gi, '').trim() || 'task';
  const label = mode ? mode[0].toUpperCase() + mode.slice(1) : 'Task';
  return `${label}: ${subject.length > 70 ? subject.slice(0, 69) + '…' : subject}`;
}

/**
 * @param {string} text
 * @param {{agents?: string[], modes?: Record<string,string[]>}} known
 */
export function route(text, known = {}) {
  let t = String(text || '').trim();
  const agents = known.agents || ['learner', 'bounty', 'career'];
  let agent = null;
  let mode = null;
  let explicit = false;
  // Leading "@agent" and "/mode" tokens, in any order.
  for (let i = 0; i < 2; i++) {
    const m = t.match(/^([@/])([a-z][a-z-]*)\b\s*:?\s*/i);
    if (!m) break;
    const word = m[2].toLowerCase();
    const alias = { learn: 'learner', learning: 'learner', study: 'learner', job: 'career', jobs: 'career', resume: 'career', security: 'bounty', hunt: 'bounty' };
    if (m[1] === '@' && (agents.includes(word) || alias[word])) {
      agent = agents.includes(word) ? word : alias[word];
      explicit = true;
    } else if (m[1] === '/') {
      mode = word;
      explicit = true;
    } else break;
    t = t.slice(m[0].length);
  }
  if (!agent && mode && known.modes) {
    // "/audit <repo>" with no @agent: pick the agent that owns that mode, if exactly one does.
    const owners = agents.filter((a) => known.modes[a]?.includes(mode) && mode !== 'chat' && mode !== 'evolve');
    if (owners.length === 1) agent = owners[0];
  }
  if (!agent) agent = routeAgent(t, agents);
  const allowedModes = known.modes?.[agent];
  if (mode && allowedModes && !allowedModes.includes(mode)) mode = null;
  if (!mode) mode = inferMode(agent, t);
  if (allowedModes && !allowedModes.includes(mode)) mode = allowedModes.includes('chat') ? 'chat' : allowedModes[0];
  return { agent, mode, input: t, title: titleFor(mode, t), explicit, url: firstUrl(t) };
}
