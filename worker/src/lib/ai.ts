/**
 * All AI calls live here: Groq first, Cloudflare Workers AI if Groq errors,
 * is rate-limited (429), is out of budget, or returns something unusable.
 * Changing providers touches only this file.
 *
 * Prompts: lane 1 fit score + public reply draft; lane 2 company label + email
 * opener (job-post variants, and a YC variant that names the product); reply sorting.
 */
import type { Env } from '../env';
import { BudgetExhausted, type Budget } from './budget';
import type { Lead } from './db';

export type Provider = 'groq' | 'workers-ai';

interface Prompt {
  system: string;
  user: string;
  maxTokens: number;
}

// ---------------------------------------------------------------- providers

async function groq(env: Env, budget: Budget, p: Prompt): Promise<string> {
  const res = await budget.fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env.GROQ_MODEL || 'openai/gpt-oss-120b',
      messages: [
        { role: 'system', content: p.system },
        { role: 'user', content: p.user },
      ],
      response_format: { type: 'json_object' },
      reasoning_effort: 'low',
      // gpt-oss spends some tokens reasoning before it answers.
      max_completion_tokens: p.maxTokens + 1024,
      temperature: 0.7,
    }),
  });
  if (!res.ok) throw new Error(`groq HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const text = body.choices?.[0]?.message?.content;
  if (!text) throw new Error('groq: empty response');
  return text;
}

async function workersAi(env: Env, p: Prompt): Promise<string> {
  const out = (await env.AI.run((env.WORKERS_AI_MODEL || '@cf/meta/llama-3.1-8b-instruct') as keyof AiModels, {
    messages: [
      { role: 'system', content: p.system },
      { role: 'user', content: p.user },
    ],
    max_tokens: p.maxTokens,
    temperature: 0.7,
  } as never)) as { response?: unknown };
  const r = out?.response;
  if (r && typeof r === 'object') return JSON.stringify(r); // some models return parsed JSON
  if (typeof r !== 'string' || !r) throw new Error('workers-ai: empty response');
  return r;
}

/**
 * Run a JSON prompt and validate the result. Tries Groq, then Workers AI.
 * `validate` returns the typed value or throws; a Groq answer that fails
 * validation also falls through to Workers AI.
 */
export async function ask<T>(env: Env, budget: Budget, p: Prompt, validate: (o: Record<string, unknown>) => T): Promise<{ value: T; provider: Provider }> {
  const errors: string[] = [];
  if (env.GROQ_API_KEY && budget.has(1)) {
    try {
      return { value: validate(parseJson(await groq(env, budget, p))), provider: 'groq' };
    } catch (e) {
      if (e instanceof BudgetExhausted) throw e;
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  try {
    return { value: validate(parseJson(await workersAi(env, p))), provider: 'workers-ai' };
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }
  throw new Error(`AI failed: ${errors.join(' | ')}`);
}

/** Parse a JSON object out of model output, tolerating code fences or chatter around it. */
export function parseJson(text: string): Record<string, unknown> {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`not JSON: ${text.slice(0, 120)}`);
  const o = JSON.parse(text.slice(start, end + 1));
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('not a JSON object');
  return o as Record<string, unknown>;
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Lead facts the prompts use, without empty fields. */
function leadFacts(lead: Lead): string {
  const facts: Record<string, unknown> = {
    company: lead.company,
    domain: lead.domain,
    industry: lead.industry,
    location: lead.location,
    contact_name: lead.contact_name,
    contact_title: lead.contact_title,
    signal_type: lead.signal_type,
    job_title: lead.job_title,
    job_summary: lead.job_summary,
    tech_stack: lead.tech_stack ? safeArray(lead.tech_stack) : null,
    budget: lead.budget,
    job_posted_at: lead.job_posted_at,
  };
  return JSON.stringify(Object.fromEntries(Object.entries(facts).filter(([, v]) => v != null && v !== '')), null, 1);
}

function safeArray(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
}

/** Lane 1 facts the prompts use: the post, not a company. */
function postFacts(lead: Lead): string {
  const facts: Record<string, unknown> = {
    platform: lead.platform,
    author: lead.author_handle,
    posted_at: lead.job_posted_at,
    budget: lead.budget,
    location: lead.location,
    post: lead.post_text?.slice(0, 3000),
  };
  return JSON.stringify(Object.fromEntries(Object.entries(facts).filter(([, v]) => v != null && v !== '')), null, 1);
}

const PLACEHOLDER = /[{}\[\]<>]|\b(?:lorem|placeholder|your name|company name)\b/i;

// ---------------------------------------------------------------- lane 1 enrich: fit score

export const FIT_PROMPT_VERSION = 'fit-v1';

export interface Fit {
  fit_score: number;
  market: string;
  reason: string;
}

export function validateFit(o: Record<string, unknown>): Fit {
  const n = typeof o.fit_score === 'number' ? o.fit_score : Number(str(o.fit_score));
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`bad fit_score: ${String(o.fit_score)}`);
  const market = str(o.market)?.toLowerCase().replace(/[\s-]+/g, '_');
  return {
    fit_score: Math.round(n),
    market: market && (MARKETS as readonly string[]).includes(market) ? market : 'other',
    reason: (str(o.reason) ?? '').slice(0, 300),
  };
}

export function scoreFit(env: Env, budget: Budget, lead: Lead) {
  return ask<Fit>(
    env,
    budget,
    {
      system:
        'You screen public posts for an independent full-stack software developer (web apps, APIs, SaaS, ' +
        'integrations, automation, AI features). Decide how good a lead the post is: is the author asking to hire ' +
        'and pay someone for development work this developer could do? Answer with JSON only: ' +
        `{"fit_score": integer 0-100, "market": one of ${JSON.stringify(MARKETS)}, "reason": one short sentence}. ` +
        'Score 80-100: a concrete, paid software project or role a freelancer can take. 50-79: probably paid dev work, ' +
        'but vague. 20-49: unclear, or mostly non-dev work (design only, marketing, data entry). 0-19: not hiring ' +
        '(the author is offering their own services, a recruiter or agency, unpaid, equity-only, a joke, or news).',
      user: `Post:\n${postFacts(lead)}`,
      maxTokens: 120,
    },
    validateFit,
  );
}

// ---------------------------------------------------------------- lane 1 personalize: public reply

export const REPLY_PROMPT_VERSION = 'reply-v1';

/** Max reply length per platform. X counts 280; Reddit and HN are kept short on purpose. */
export const REPLY_LIMITS: Record<string, number> = { x: 280, reddit: 600, hn: 600 };
export const replyLimit = (platform: string | null) => REPLY_LIMITS[platform ?? ''] ?? 600;

export function validateReply(o: Record<string, unknown>, limit: number): string {
  const reply = str(o.reply)?.replace(/^["']|["']$/g, '');
  if (!reply) throw new Error('reply missing');
  if (reply.length < 20) throw new Error('reply too short');
  if (reply.length > limit) throw new Error(`reply too long: ${reply.length} > ${limit} chars`);
  if (PLACEHOLDER.test(reply)) throw new Error(`reply has placeholders: ${reply.slice(0, 80)}`);
  if (/https?:\/\/|www\./i.test(reply)) throw new Error('reply has a link');
  if (/(^|\s)#\w/.test(reply)) throw new Error('reply has a hashtag');
  return reply;
}

export async function draftReply(env: Env, budget: Budget, lead: Lead) {
  const limit = replyLimit(lead.platform);
  const where = lead.platform === 'x' ? 'a reply on X' : lead.platform === 'hn' ? 'a reply on Hacker News' : 'a comment on Reddit';
  const { value, provider } = await ask(
    env,
    budget,
    {
      system:
        `You write ${where} from an independent software developer to someone who publicly asked for a developer. ` +
        'Sound like a real person who read the post: warm, direct, specific. Not salesy: no pitch, no list of ' +
        'skills, no superlatives, no "I can help you with that!". Mention one concrete detail from their post and ' +
        'either one relevant thing you have built or one short, useful question. End by inviting them to DM. ' +
        `Rules: under ${limit} characters in total, plain text, no greeting line, no sign-off, no links, no hashtags, ` +
        'no emojis, no placeholders or brackets, do not mention AI, do not invent facts that are not in the post. ' +
        'Answer with JSON only: {"reply": "..."}',
      user: `Post:\n${postFacts(lead)}`,
      maxTokens: 200,
    },
    (o) => validateReply(o, limit),
  );
  return { reply: value, provider, promptVersion: `${REPLY_PROMPT_VERSION}-${lead.platform ?? 'any'}` };
}

// ---------------------------------------------------------------- enrich: market + size

export const MARKETS = ['saas', 'ecommerce', 'agency', 'fintech', 'healthcare', 'education', 'marketplace', 'media', 'real_estate', 'nonprofit', 'other'] as const;
export const SIZES = ['1-10', '11-50', '51-200', '201-500', '501-1000', '1000+'] as const;

export interface CompanyLabel {
  market: string;
  company_size: string | null;
  industry: string | null;
  timezone: string | null;
}

export function labelCompany(env: Env, budget: Budget, lead: Lead, extra: Record<string, unknown> = {}) {
  return ask<CompanyLabel>(
    env,
    budget,
    {
      system:
        'You label B2B companies for a sales pipeline. Answer with JSON only: ' +
        `{"market": one of ${JSON.stringify(MARKETS)}, "company_size": one of ${JSON.stringify(SIZES)} or null if you cannot tell, ` +
        '"industry": a 1-3 word industry, "timezone": the IANA timezone of the location (e.g. "America/New_York") or null}.',
      user: `Company facts:\n${leadFacts(lead)}\n${Object.keys(extra).length ? `More facts:\n${JSON.stringify(extra)}` : ''}`,
      maxTokens: 120,
    },
    (o) => {
      const market = str(o.market)?.toLowerCase().replace(/[\s-]+/g, '_');
      const size = str(o.company_size);
      const tz = str(o.timezone);
      return {
        market: market && (MARKETS as readonly string[]).includes(market) ? market : 'other',
        company_size: size && (SIZES as readonly string[]).includes(size) ? size : null,
        industry: str(o.industry)?.slice(0, 60) ?? null,
        timezone: tz && /^[A-Za-z_]+\/[A-Za-z_\/+-]+$/.test(tz) ? tz : null,
      };
    },
  );
}

// ---------------------------------------------------------------- personalize: opener

/**
 * Opener prompts by A/B variant. Bump PROMPT_VERSION whenever a prompt changes,
 * so v_prompts compares like with like. Add a variant here and list it in
 * OPENER_VARIANTS to start an A/B test.
 */
export const PROMPT_VERSION = 'opener-v1';

const OPENER_RULES =
  'Rules: 2 or 3 short sentences, under 60 words in total. Plain text, no greeting, no sign-off, no links, ' +
  'no emojis, no placeholders or brackets. Refer to one concrete detail from their post. ' +
  'Do not pitch, do not mention AI, do not invent facts that are not in the data. ' +
  'It must read naturally right before the line where the offer starts. ' +
  'Answer with JSON only: {"opener": "..."}';

export const OPENER_VARIANTS: Record<string, string> = {
  A:
    'You write the first lines of a cold email from an independent software developer to a company that just posted ' +
    'a need for development help. Sound like a peer who read their post, not a salesperson. ' + OPENER_RULES,
  B:
    'You write the first lines of a cold email from an independent software developer. Open with a short, specific ' +
    'observation about the problem their post describes and why it is tricky, as an engineer would. ' + OPENER_RULES,
};

/** Stable variant per lead, from the variants listed in OPENER_VARIANTS. */
export function chooseVariant(env: Env, leadId: string): string {
  const listed = (env.OPENER_VARIANTS || 'A').split(',').map((v) => v.trim()).filter((v) => v in OPENER_VARIANTS);
  const variants = listed.length ? listed : ['A'];
  let h = 0;
  for (const c of leadId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return variants[h % variants.length];
}

export function validateOpener(o: Record<string, unknown>): string {
  const opener = str(o.opener)?.replace(/^["']|["']$/g, '');
  if (!opener) throw new Error('opener missing');
  if (opener.length < 40) throw new Error('opener too short');
  if (opener.length > 450) throw new Error('opener too long');
  if (PLACEHOLDER.test(opener)) throw new Error(`opener has placeholders: ${opener.slice(0, 80)}`);
  if (/^(hi|hello|hey|dear)\b/i.test(opener)) throw new Error('opener starts with a greeting');
  return opener;
}

/** YC (signal_type 'funding') openers: about their product, not a job post. */
export const YC_PROMPT_VERSION = 'yc-opener-v1';

const YC_SYSTEM =
  'You write the first lines of a cold email from an independent software developer to a founder of a startup ' +
  'that just went through Y Combinator. Name their product by its name and say in your own words what it does, ' +
  'using only the data given; then one specific, honest observation about building it (a hard part, a likely ' +
  'next step). Sound like a peer engineer, not a salesperson. Rules: 2 or 3 short sentences, under 60 words in ' +
  'total. Plain text, no greeting, no sign-off, no links, no emojis, no placeholders or brackets. Do not pitch, ' +
  'do not congratulate on YC, do not mention AI unless their product is AI, do not invent facts. ' +
  'Answer with JSON only: {"opener": "..."}';

/** Words that are part of a company's legal or full name but not what people call it. */
const NAME_NOISE = new Set(['inc', 'llc', 'ltd', 'limited', 'corp', 'corporation', 'co', 'company', 'gmbh', 'plc', 'sa', 'bv', 'the', 'labs', 'lab', 'technologies', 'technology', 'tech', 'hq', 'ai', 'app', 'io', 'dev', 'com', 'software', 'systems', 'group', 'holdings']);

/**
 * The short name an opener would use: 'Pylon Labs, Inc.' -> 'pylon', 'Acme.dev' -> 'acme',
 * 'The Browser Company' -> 'browser'. Falls back to the whole name, lower case.
 */
export function coreName(company: string): string {
  const words = company.toLowerCase().replace(/\.[a-z]{2,}\b/g, ' ').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.find((w) => !NAME_NOISE.has(w)) ?? company.trim().toLowerCase();
}

/** A YC opener must name the company (the product), or it isn't specific enough. */
export function validateYcOpener(o: Record<string, unknown>, company: string | null): string {
  const opener = validateOpener(o);
  const name = company?.trim() ? coreName(company) : null;
  if (name && !opener.toLowerCase().includes(name)) throw new Error(`opener does not name ${company}`);
  return opener;
}

export async function writeOpener(env: Env, budget: Budget, lead: Lead, variant: string) {
  if (lead.signal_type === 'funding') {
    const { value, provider } = await ask(
      env,
      budget,
      { system: YC_SYSTEM, user: `Company data:\n${leadFacts(lead)}`, maxTokens: 200 },
      (o) => validateYcOpener(o, lead.company),
    );
    return { opener: value, provider, promptVersion: YC_PROMPT_VERSION };
  }
  const { value, provider } = await ask(
    env,
    budget,
    { system: OPENER_VARIANTS[variant] ?? OPENER_VARIANTS.A, user: `Lead data:\n${leadFacts(lead)}`, maxTokens: 200 },
    validateOpener,
  );
  return { opener: value, provider, promptVersion: `${PROMPT_VERSION}-${variant}` };
}

// ---------------------------------------------------------------- replies: sorting

export const CATEGORIES = ['interested', 'question', 'referral', 'not_now', 'not_interested', 'wrong_person', 'out_of_office', 'unsubscribe'] as const;
export const TEMPERATURES = ['hot', 'warm', 'cold'] as const;

export interface ReplySort {
  category: (typeof CATEGORIES)[number];
  temperature: (typeof TEMPERATURES)[number];
  summary: string;
}

export function sortReply(env: Env, budget: Budget, replyText: string, lead: Partial<Lead> | null) {
  return ask<ReplySort>(
    env,
    budget,
    {
      system:
        'You sort replies to cold emails sent by an independent software developer. Answer with JSON only: ' +
        `{"category": one of ${JSON.stringify(CATEGORIES)}, "temperature": "hot" | "warm" | "cold", "summary": one line, at most 20 words}. ` +
        'Temperature: hot = asks for a call, pricing, or availability. warm = positive or curious, asks a question, or refers to the right person. ' +
        'cold = not now, not interested, wrong person with no referral, out of office, or unsubscribe. ' +
        'Category "unsubscribe" is for any request to stop emailing or be removed.',
      user:
        `Original outreach to ${lead?.company ?? 'the company'}${lead?.job_title ? ` about "${lead.job_title}"` : ''}.\n` +
        `Their reply (quoted history removed):\n"""\n${replyText.slice(0, 4000)}\n"""`,
      maxTokens: 120,
    },
    (o) => {
      const category = str(o.category)?.toLowerCase().replace(/[\s-]+/g, '_');
      const temperature = str(o.temperature)?.toLowerCase();
      if (!category || !(CATEGORIES as readonly string[]).includes(category)) throw new Error(`bad category: ${category}`);
      if (!temperature || !(TEMPERATURES as readonly string[]).includes(temperature)) throw new Error(`bad temperature: ${temperature}`);
      return {
        category: category as ReplySort['category'],
        temperature: temperature as ReplySort['temperature'],
        summary: (str(o.summary) ?? '').slice(0, 200),
      };
    },
  );
}
