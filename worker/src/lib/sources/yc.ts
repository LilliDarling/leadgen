/**
 * Lane 2 mapper for scrapesage/ycombinator-scraper (company records).
 *
 * Field names are from the Actor's README (not yet checked against a real run):
 * type 'company', name, website, oneLiner, batchName, industry, subindustry,
 * location, teamSize, ycUrl, founders[{ name, title, linkedin }]. The README
 * promises a long description but names no field for it, so a few likely
 * names are read; check one real item.
 *
 * Companies without a website are skipped: no domain, nothing to dedupe on or
 * to find an email for.
 */
import { clip, normalizeSize, pick, toDomain, type LeadInput, type Mapper } from './util';

const FOUNDER_RANK = [/\b(ceo|chief executive)\b/i, /\b(cto|chief technology)\b/i, /founder/i];

export const map: Mapper = (item) => {
  const type = pick(item, 'type');
  if (type && type !== 'company') return null; // job records
  const domain = toDomain(pick(item, 'website', 'url', 'companyUrl'));
  const name = pick(item, 'name', 'companyName');
  if (!domain || !name) return null;

  const founders = (Array.isArray(item.founders) ? item.founders : []).filter((f): f is Record<string, unknown> => !!f && typeof f === 'object');
  const rank = (f: Record<string, unknown>) => {
    const t = pick(f, 'title') ?? '';
    const i = FOUNDER_RANK.findIndex((re) => re.test(t));
    return i < 0 ? FOUNDER_RANK.length : i;
  };
  const founder = [...founders].sort((a, b) => rank(a) - rank(b))[0];

  const oneLiner = pick(item, 'oneLiner', 'one_liner', 'tagline');
  const longDesc = pick(item, 'longDescription', 'long_description', 'description');
  const batch = pick(item, 'batchName', 'batch');
  const lead: LeadInput = {
    platform: 'yc',
    signal_type: 'funding',
    company: clip(name, 200),
    domain,
    company_size: normalizeSize(pick(item, 'teamSize', 'team_size')),
    industry: clip([pick(item, 'industry'), pick(item, 'subindustry')].filter(Boolean).join(' / '), 100),
    location: clip(pick(item, 'location'), 200),
    contact_name: founder ? clip(pick(founder, 'name'), 200) : null,
    contact_title: founder ? clip(pick(founder, 'title'), 200) : null,
    linkedin_url: founder ? pick(founder, 'linkedin', 'linkedinUrl') : null,
    job_title: batch ? `YC ${batch}` : 'YC',
    job_summary: clip([oneLiner, longDesc && longDesc !== oneLiner ? longDesc : null].filter(Boolean).join(' — '), 1500),
    job_url: pick(item, 'ycUrl', 'yc_url'),
  };
  return lead;
};
