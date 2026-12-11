/**
 * All AI calls live here: Groq first, Cloudflare Workers AI if Groq is down,
 * rate-limited, out of budget or returns something unusable.
 * Changing providers touches only this file.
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
async function ask<T>(env: Env, budget: Budget, p: Prompt, validate: (o: Record<string, unknown>) => T): Promise<{ value: T; provider: Provider }> {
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
  if (/[{}\[\]<>]|\b(?:lorem|placeholder|your name|company name)\b/i.test(opener)) throw new Error(`opener has placeholders: ${opener.slice(0, 80)}`);
  if (/^(hi|hello|hey|dear)\b/i.test(opener)) throw new Error('opener starts with a greeting');
  return opener;
}

export async function writeOpener(env: Env, budget: Budget, lead: Lead, variant: string) {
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
