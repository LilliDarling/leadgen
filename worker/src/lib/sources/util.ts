/** Types and helpers shared by source mappers. */

/**
 * What a mapper returns: lead columns filled from one dataset item. The lane
 * comes from the source row, not the mapper.
 */
export interface LeadInput {
  platform?: string | null;
  // lane 1
  author_handle?: string | null;
  post_url?: string | null;
  post_text?: string | null;
  // lane 2
  company?: string | null;
  company_size?: string | null;
  domain?: string | null;
  industry?: string | null;
  location?: string | null;
  timezone?: string | null;
  contact_name?: string | null;
  contact_title?: string | null;
  email?: string | null;
  linkedin_url?: string | null;
  signal_type: 'contract_post' | 'funding' | 'need_dev_post' | 'broken_site';
  job_title?: string | null;
  job_summary?: string | null;
  tech_stack?: string[] | null;
  budget?: string | null;
  job_url?: string | null;
  job_posted_at?: string | null;
}

/** Map one dataset item, or return null to skip it (unusable, or caught by a skip rule). */
export type Mapper = (item: Record<string, unknown>) => LeadInput | null;

/** First non-empty string among several possible field names (dot paths allowed). */
export function pick(item: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    let v: unknown = item;
    for (const part of key.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined;
    if (typeof v === 'number') return String(v);
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/** Sites that host the job post, not the hiring company's own site. */
const NOT_A_COMPANY_SITE = [
  'linkedin.com', 'indeed.com', 'upwork.com', 'glassdoor.com', 'facebook.com', 'twitter.com', 'x.com',
  'instagram.com', 'google.com', 'lever.co', 'greenhouse.io', 'workable.com', 'ashbyhq.com',
  'angel.co', 'wellfound.com', 'ycombinator.com', 'freelancer.com', 'fiverr.com', 'bit.ly', 'notion.site',
];

/** Bare lower-case domain from a URL or hostname: 'https://www.Acme.io/jobs' -> 'acme.io'. */
export function toDomain(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('.')) return null;
    if (NOT_A_COMPANY_SITE.some((d) => host === d || host.endsWith(`.${d}`))) return null;
    return host;
  } catch {
    return null;
  }
}

/** The URL if it is absolute http(s), else null. Scraped URLs end up as links, so no javascript: or data:. */
export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

export function toIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const d = new Date(/^\d+$/.test(value) ? Number(value) : value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const cleanEmail = (v: string | null | undefined) => {
  const e = v?.trim().toLowerCase();
  return e && EMAIL.test(e) ? e : null;
};

export const clip = (v: string | null | undefined, n: number) => (v ? v.replace(/\s+/g, ' ').trim().slice(0, n) : null);

/** Headcount ('35', '11-50', '1,000+') to the size buckets the AI uses. */
export function normalizeSize(v: string | null | undefined): string | null {
  if (!v) return null;
  const n = Number(String(v).replace(/[,+]/g, '').split(/[-–\s]/)[0]);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n <= 10) return '1-10';
  if (n <= 50) return '11-50';
  if (n <= 200) return '51-200';
  if (n <= 500) return '201-500';
  if (n <= 1000) return '501-1000';
  return '1000+';
}

/** Decode the HTML entities HN uses (&#x2F; &#x27; &quot; &amp; ...). */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

/** HTML (HN comments) to plain text: paragraphs to blank lines, links to their URL, entities decoded. */
export function htmlText(html: string): string {
  return decodeEntities(
    html
      .replace(/<a\s[^>]*href="([^"]*)"[^>]*>[\s\S]*?<\/a>/gi, '$1')
      .replace(/<p>/gi, '\n\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------- lane 1 skip rules

/**
 * Posts lane 1 never replies to. Keyword rules, so they will miss some and
 * catch a few they shouldn't; the AI fit score is the second filter.
 */
const SKIP_RULES: [reason: string, re: RegExp][] = [
  // The author is offering work, not hiring.
  ['seeking work', /^\s*seeking work\b|\[\s*for hire\s*\]|\b(available for (hire|work|freelance|new projects)|open to (work|new projects|freelance)|#opentowork|hire me\b|my services|dm me for (your|a) (project|website|app))/i],
  // Recruiters, agencies, staffing firms posting for someone else. Needs that
  // context: a founder "recruiting a freelance dev" or building a "staffing app"
  // is a real lead, and so is a post saying "no recruiters".
  ['recruiter or agency', new RegExp([
    "\\b(i'?m|i am|we'?re|we are|as) an? ([\\w-]+ )?(recruiter|recruiting (firm|agency|company)|staffing (firm|agency|company)|agency|consultancy|dev shop|talent partner)\\b",
    '\\b(recruiting|recruitment|staffing|talent|placement) (agenc(y|ies)|firms?|partners?)\\b',
    '\\b(our|my) (recruiting |recruitment |staffing )?agency\\b',
    '\\b(our|my) (recruiting|recruitment|staffing) (firm|company|team)\\b',
    '\\btalent acquisition\\b',
    '\\bhead-?hunt\\w*',
    '\\bon behalf of (a|an|our|my) clients?\\b',
    '\\b(for|with) (a|an|our|my) clients?\\b',
    '\\bwhite[- ]label\\b',
    '\\bplacement fee\\b',
  ].join('|'), 'i')],
  // Unpaid or equity only.
  ['unpaid or equity-only', /\b(unpaid|no pay\b|without pay|for free\b|free of charge|volunteer(ing)?\b|pro bono|equity[- ]only|only equity|(paid|compensated|payment) (in|with) equity|sweat equity|rev(enue)?[- ]share only|(looking for|seeking|need|want) an? (technical |tech )?co-?founder)/i],
];

/**
 * "No recruiters or agencies, please" in a hiring post is a good sign, not a
 * recruiter: take those phrases out before the rules look.
 */
const NEGATED = /\b(no|not|without|non)[- ](\w+ )?(recruiters?|recruiting|agenc(y|ies)|staffing( firms?)?|headhunters?)(\s*(,|\/|&|and|or)\s*(\w+ )?(recruiters?|recruiting|agenc(y|ies)|staffing( firms?)?|headhunters?|consultanc(y|ies)))*|\b(recruiters?|agenc(y|ies))( (and|or|\/) (recruiters?|agenc(y|ies)))? (need not|please don'?t|do not|don'?t) (apply|contact|reach out)/gi;

/** Why a lane 1 post should be skipped, or null to keep it. */
export function skipReason(text: string | null | undefined): string | null {
  if (!text) return 'empty post';
  const t = text.replace(NEGATED, ' ');
  for (const [reason, re] of SKIP_RULES) if (re.test(t)) return reason;
  return null;
}

/** Like clip, but keeps line breaks (at most one blank line in a row): for post text. */
export const clipText = (v: string | null | undefined, n: number) =>
  v ? v.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, n) : null;
