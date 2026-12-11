/** Types and helpers shared by source mappers. */

/** What a mapper returns: lead columns filled from one Apify dataset item. */
export interface LeadInput {
  company?: string | null;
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

/** Map one dataset item, or return null to skip it. */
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
