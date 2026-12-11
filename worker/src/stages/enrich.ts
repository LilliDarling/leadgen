/**
 * enrich — cron. new -> enriched, both lanes, 10 rows per tick in total.
 *   Lane 1: the AI scores fit 0-100 and labels the market. Below FIT_THRESHOLD -> skipped.
 *   Lane 2: finds the decision-maker and work email (findContact), verifies the
 *           email with a verifier Actor, then the AI labels market and company size.
 *           Unusable -> dead.
 */
import { batchSize, fitThreshold, isTrue, type Env } from '../env';
import { labelCompany, scoreFit } from '../lib/ai';
import { fillTemplate, runSync } from '../lib/apify';
import { BudgetExhausted, type Budget } from '../lib/budget';
import { domainOf, fail, kill, move, pick, skip, suppressed, type Lead } from '../lib/db';
import { cleanEmail, pick as field, normalizeSize } from '../lib/sources/util';

export interface StageResult {
  picked: number;
  done: number;
  dead: number;
  failed: number;
  deferred: number;
  skipped?: number;
}

export async function enrich(env: Env, budget: Budget): Promise<StageResult> {
  const leads = await pick(env.DB, 'new', batchSize(env));
  const r: StageResult = { picked: leads.length, done: 0, dead: 0, failed: 0, deferred: 0, skipped: 0 };

  // Reserve outside calls up front, so no lead starts without enough budget to finish.
  const runnable: Lead[] = [];
  let reserved = 0;
  for (const lead of leads) {
    const needed = lead.lane === 1 ? 1 : (lead.email ? 0 : 1) + 1 + 1; // lane 1: AI score. lane 2: contact lookup, verify, AI label
    if (reserved + needed > budget.remaining) {
      r.deferred++;
      continue;
    }
    reserved += needed;
    runnable.push(lead);
  }

  // A few at a time: Actor runs take a while, and this keeps Apify's concurrency sane.
  await pool(runnable, 5, async (lead) => {
    try {
      const outcome = lead.lane === 1 ? await enrichIntent(env, budget, lead) : await enrichCompany(env, budget, lead);
      if (outcome === 'done') r.done++;
      else if (outcome === 'skipped') r.skipped!++;
      else r.dead++;
    } catch (e) {
      if (e instanceof BudgetExhausted) {
        r.deferred++;
        return;
      }
      console.warn(`[enrich] ${lead.id}: ${e}`);
      await fail(env.DB, lead.id, 'new', e);
      r.failed++;
    }
  });
  return r;
}

// ---------------------------------------------------------------- lane 1

async function enrichIntent(env: Env, budget: Budget, lead: Lead): Promise<'done' | 'skipped'> {
  const { value: fit } = await scoreFit(env, budget, lead);
  const threshold = fitThreshold(env);
  const fields = { fit_score: fit.fit_score, market: fit.market };
  if (fit.fit_score < threshold) {
    await skip(env.DB, lead.id, 'new', `fit ${fit.fit_score} < ${threshold}: ${fit.reason}`, fields);
    return 'skipped';
  }
  await move(env.DB, lead.id, 'new', 'enriched', fields);
  return 'done';
}

// ---------------------------------------------------------------- lane 2

/**
 * The email-finder provider, behind one function: an Apify contact Actor
 * (CONTACT_ACTOR), whose input template gets {{domain}}, {{company}}, {{email}}
 * and {{name}} (the founder's name, when the source has it). Swap providers here.
 */
export async function findContact(env: Env, budget: Budget, lead: Lead): Promise<Contact | null> {
  if (!lead.domain) return null;
  const vars = { domain: lead.domain, company: lead.company, email: lead.email, name: lead.contact_name };
  const items = await runSync(budget, env.APIFY_TOKEN, env.CONTACT_ACTOR, fillTemplate(env.CONTACT_ACTOR_INPUT || '{"domains":["{{domain}}"]}', vars));
  return bestContact(items, lead.domain, lead.contact_name);
}

async function enrichCompany(env: Env, budget: Budget, lead: Lead): Promise<'done' | 'dead'> {
  const vars = { domain: lead.domain, company: lead.company, email: lead.email };
  let contact: Contact | null = lead.email
    ? { email: lead.email, name: lead.contact_name, title: lead.contact_title, linkedin: lead.linkedin_url, extra: {} }
    : null;

  // 1. decision-maker + work email
  if (!contact) {
    if (!lead.domain) return dead(env, lead, 'no domain or email to search');
    contact = await findContact(env, budget, lead);
    if (!contact) return dead(env, lead, 'no contact found');
  }

  // 2. suppression + duplicate checks on the email we found
  const hit = await suppressed(env.DB, [contact.email, domainOf(contact.email)]);
  if (hit.size) return dead(env, lead, `suppressed: ${[...hit].join(', ')}`);
  const dup = await env.DB.prepare('select id from leads where email = ? and id != ?').bind(contact.email, lead.id).first<{ id: string }>();
  if (dup) return dead(env, lead, `duplicate of lead ${dup.id}`);

  // 3. verify
  const items = await runSync(budget, env.APIFY_TOKEN, env.VERIFY_ACTOR, fillTemplate(env.VERIFY_ACTOR_INPUT || '{"emails":["{{email}}"]}', { ...vars, email: contact.email }), 60);
  const verdict = verdictOf(items, contact.email);
  if (verdict === 'unknown') throw new Error('verifier returned no result');
  if (verdict === 'invalid') return dead(env, lead, `email failed verification: ${contact.email}`);
  if (verdict === 'risky' && !isTrue(env.ALLOW_RISKY_EMAILS)) return dead(env, lead, `email is catch-all/risky: ${contact.email}`);

  // 4. AI labels market, size, industry, timezone
  const { value: label } = await labelCompany(env, budget, { ...lead, contact_title: contact.title }, contact.extra);

  await move(env.DB, lead.id, 'new', 'enriched', {
    email: contact.email,
    contact_name: contact.name ?? lead.contact_name,
    contact_title: contact.title ?? lead.contact_title,
    linkedin_url: contact.linkedin ?? lead.linkedin_url,
    email_verified: verdict === 'valid' ? 1 : 0,
    market: label.market,
    // A headcount from the source or the contact Actor beats the AI's guess.
    company_size: (lead.company_size as string | null) ?? normalizeSize(field(contact.extra, 'companySize', 'company_size', 'employees', 'employeeCount')) ?? label.company_size,
    industry: lead.industry ?? label.industry,
    timezone: lead.timezone ?? label.timezone,
  });
  return 'done';
}

async function dead(env: Env, lead: Lead, reason: string): Promise<'dead'> {
  await kill(env.DB, lead.id, 'new', reason);
  return 'dead';
}

// ---------------------------------------------------------------- contact picking

export interface Contact {
  email: string;
  name: string | null;
  title: string | null;
  linkedin: string | null;
  extra: Record<string, unknown>;
}

/** Titles worth emailing about a dev contract, best first. */
const TITLE_RANK: RegExp[] = [
  /\b(cto|chief technology|vp,? (of )?engineering|head of (engineering|technology|product|development))\b/i,
  /\b(founder|co-?founder|ceo|chief executive|owner|managing director|president)\b/i,
  /\b(engineering manager|director of (engineering|technology|product)|tech lead|product manager|head of)\b/i,
  /\b(coo|operations|director|manager)\b/i,
];
const GENERIC_INBOX = /^(info|hello|hi|contact|support|admin|sales|team|office|jobs|careers|hr|help|noreply|no-reply|billing|press|marketing)@/i;

/**
 * The best person to email at `domain`. When the source already named someone
 * (a YC founder), that person wins over title ranking.
 */
export function bestContact(items: unknown[], domain: string, preferName?: string | null): Contact | null {
  const candidates: (Contact & { rank: number })[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    // Some Actors return one item per company with a nested list of people.
    const people = Array.isArray(item.contacts) ? item.contacts : Array.isArray(item.people) ? item.people : Array.isArray(item.emails) && typeof item.emails[0] === 'object' ? item.emails : [item];
    for (const p of people) {
      if (!p || typeof p !== 'object') continue;
      const person = p as Record<string, unknown>;
      const email = cleanEmail(field(person, 'email', 'workEmail', 'work_email', 'value', 'emailAddress'));
      if (!email || GENERIC_INBOX.test(email)) continue;
      // Work email only: must be on the company's domain (or a subdomain of it).
      const ed = domainOf(email);
      if (ed !== domain && !ed.endsWith(`.${domain}`)) continue;
      const name =
        field(person, 'fullName', 'full_name', 'name') ??
        ([field(person, 'firstName', 'first_name'), field(person, 'lastName', 'last_name')].filter(Boolean).join(' ') || null);
      const title = field(person, 'title', 'jobTitle', 'job_title', 'position', 'headline');
      const rankIdx = title ? TITLE_RANK.findIndex((re) => re.test(title)) : -1;
      candidates.push({
        email,
        name,
        title,
        linkedin: field(person, 'linkedinUrl', 'linkedin_url', 'linkedin', 'linkedinProfile'),
        extra: item,
        rank: rankIdx < 0 ? TITLE_RANK.length : rankIdx,
      });
    }
  }
  const preferred = preferName?.trim().toLowerCase();
  for (const c of candidates) if (preferred && c.name?.trim().toLowerCase() === preferred) c.rank = -1;
  candidates.sort((a, b) => a.rank - b.rank);
  const best = candidates[0];
  if (!best) return null;
  const { rank: _rank, ...contact } = best;
  // Only send AI the company-level facts, not every person in the list.
  const extra: Record<string, unknown> = {};
  for (const k of ['companySize', 'company_size', 'employees', 'employeeCount', 'industry', 'companyIndustry', 'country', 'city', 'companyDescription', 'description']) {
    if (k in contact.extra && contact.extra[k] != null && typeof contact.extra[k] !== 'object') extra[k] = String(contact.extra[k]).slice(0, 300);
  }
  return { ...contact, extra };
}

// ---------------------------------------------------------------- verification

export type Verdict = 'valid' | 'risky' | 'invalid' | 'unknown';

/** Read a verifier Actor's answer for `email`, whatever its field names. */
export function verdictOf(items: unknown[], email: string): Verdict {
  const rows = items.filter((i): i is Record<string, unknown> => !!i && typeof i === 'object');
  const row = rows.find((i) => cleanEmail(field(i, 'email', 'address', 'emailAddress')) === email) ?? rows[0];
  if (!row) return 'unknown';
  for (const k of ['isValid', 'valid', 'is_valid', 'deliverable']) {
    if (typeof row[k] === 'boolean') {
      if (!row[k]) return 'invalid';
      return row.isCatchAll === true || row.catch_all === true || row.catchAll === true ? 'risky' : 'valid';
    }
  }
  const s = (field(row, 'result', 'status', 'verdict', 'state', 'verification.status', 'quality') ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  if (!s) return 'unknown';
  if (['valid', 'deliverable', 'ok', 'safe', 'verified', 'good'].includes(s)) return 'valid';
  if (['invalid', 'undeliverable', 'bad', 'disposable', 'spamtrap', 'rejected', 'bounce', 'doesnotexist'].includes(s)) return 'invalid';
  if (['catchall', 'acceptall', 'risky', 'unknown', 'accept', 'unverifiable', 'role'].includes(s)) return 'risky';
  return 'unknown';
}

/** Run `fn` over `items`, at most `limit` at a time. */
async function pool<T>(items: T[], limit: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  });
  await Promise.all(workers);
}
