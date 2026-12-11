/**
 * Mapper for a contract / freelance jobs Actor.
 *
 * The Actor isn't picked yet, so this reads the field names the common job
 * scrapers use (LinkedIn, Indeed, Wellfound style). Once you pick one, run it
 * once, look at an item in the dataset, and trim the `pick` lists to its names.
 *
 * Items with no company website (and no email) are skipped: without a domain
 * there is nothing to dedupe on and nothing for enrich to search.
 */
import { clip, cleanEmail, pick, toDomain, toIso, type LeadInput, type Mapper } from './util';

export const mapContractJobs: Mapper = (item) => {
  const website = pick(item, 'companyWebsite', 'company_website', 'companyUrl', 'website', 'company.website', 'companyInfo.website', 'employer.website');
  const domain = toDomain(website);
  const email = cleanEmail(pick(item, 'email', 'contactEmail', 'applyEmail'));
  if (!domain && !email) return null;

  const skills = item.skills ?? item.techStack ?? item.tags;
  const tech = Array.isArray(skills)
    ? skills.map((s) => (typeof s === 'string' ? s : pick(s as Record<string, unknown>, 'name', 'label'))).filter((s): s is string => !!s).slice(0, 15)
    : null;

  const lead: LeadInput = {
    signal_type: 'contract_post',
    company: clip(pick(item, 'companyName', 'company', 'company.name', 'employer.name'), 200),
    domain,
    email,
    industry: clip(pick(item, 'industry', 'companyIndustry', 'company.industry'), 100),
    location: clip(pick(item, 'location', 'jobLocation', 'company.location'), 200),
    job_title: clip(pick(item, 'title', 'jobTitle', 'positionName', 'position'), 200),
    job_summary: clip(pick(item, 'descriptionText', 'description', 'jobDescription', 'snippet'), 1500),
    tech_stack: tech?.length ? tech : null,
    budget: clip(pick(item, 'budget', 'salary', 'hourlyRate', 'rate', 'compensation', 'salaryInfo'), 100),
    job_url: pick(item, 'url', 'jobUrl', 'link', 'applyUrl'),
    job_posted_at: toIso(pick(item, 'postedAt', 'publishedAt', 'postedDate', 'datePosted', 'postingDateParsed')),
  };
  return lead;
};
