/**
 * ingest — new rows land at status 'new', with the lane of their source.
 *   - Apify webhook -> /ingest: pulls the run's dataset and maps it with the source's mapper.
 *   - Daily cron -> pullHn: this month's HN "Seeking freelancer?" thread.
 *
 * Lane 1 dedupes on post_url and skips suppressed authors ('<platform>:<handle>').
 * Lane 2 dedupes on email or domain (filling gaps in rows it already has) and
 * skips suppressed emails and domains.
 */
import type { Env } from '../env';
import { datasetItems } from '../lib/apify';
import type { Budget } from '../lib/budget';
import { handleKey, now, suppressed, type Lane } from '../lib/db';
import { mappers, type LeadInput, type Mapper } from '../lib/sources';
import { findThread, threadComments } from '../lib/sources/hn';
import { safeUrl } from '../lib/sources/util';

export interface IngestResult {
  source: string;
  lane: Lane;
  items: number;
  inserted: number;
  updated: number;
  skipped: { unmapped: number; suppressed: number; duplicate_in_run: number; already_have: number };
}

interface SourceRow {
  id: string;
  lane: Lane;
  apify_actor: string | null;
  actor_input: string;
  active: number;
}

/** Apify's default webhook payload, or a hand-made { datasetId } for testing. */
interface ApifyPayload {
  eventType?: string;
  eventData?: { actorId?: string };
  resource?: { actId?: string; defaultDatasetId?: string; status?: string };
  datasetId?: string;
}

/**
 * Most items one webhook reads. Keeps JSON parsing well inside the free plan's
 * CPU limit; set the Actor's max items (maxItems...) at or below this.
 */
export const MAX_DATASET_ITEMS = 300;

export class IngestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export async function ingest(env: Env, budget: Budget, payload: ApifyPayload, sourceParam: string | null): Promise<IngestResult | { ignored: string }> {
  if (payload.eventType && payload.eventType !== 'ACTOR.RUN.SUCCEEDED') return { ignored: `event ${payload.eventType}` };

  const datasetId = payload.resource?.defaultDatasetId ?? payload.datasetId;
  if (!datasetId) throw new IngestError('payload has no resource.defaultDatasetId');

  const source = await findSource(env.DB, sourceParam, payload.resource?.actId ?? payload.eventData?.actorId);
  const mapper = mappers[source.id];
  if (!mapper) throw new IngestError(`no mapper registered for source '${source.id}'`, 500);

  const items = await datasetItems(budget, env.APIFY_TOKEN, datasetId, MAX_DATASET_ITEMS);
  return store(env, source, mapper, items);
}

/** Daily: this month's HN freelancer thread. Nothing if it hasn't been posted yet. */
export async function pullHn(env: Env, budget: Budget, at = new Date()): Promise<IngestResult | { ignored: string }> {
  const source = await findSource(env.DB, 'hn', undefined);
  const query = (parseJson(source.actor_input).query as string | undefined) ?? 'Seeking freelancer';
  const storyId = await findThread(budget, at, query);
  if (!storyId) return { ignored: 'no HN freelancer thread this month' };
  const items = await threadComments(budget, storyId);
  return store(env, source, mappers.hn, items);
}

async function store(env: Env, source: SourceRow, mapper: Mapper, items: unknown[]): Promise<IngestResult> {
  const result: IngestResult = {
    source: source.id,
    lane: source.lane,
    items: items.length,
    inserted: 0,
    updated: 0,
    skipped: { unmapped: 0, suppressed: 0, duplicate_in_run: 0, already_have: 0 },
  };

  // 1. map + normalize + dedupe inside this run
  const mapped: LeadInput[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let lead: LeadInput | null = null;
    try {
      lead = item && typeof item === 'object' ? mapper(item as Record<string, unknown>) : null;
    } catch (e) {
      console.warn(`[ingest] ${source.id} mapper threw on an item: ${e}`);
    }
    if (!lead) {
      result.skipped.unmapped++;
      continue;
    }
    lead.platform ??= source.id;
    // Scraped links are shown as links (digest, /mark): http(s) only.
    lead.post_url = safeUrl(lead.post_url);
    lead.job_url = safeUrl(lead.job_url);
    lead.email = lead.email?.toLowerCase() || null;
    lead.domain = lead.domain?.toLowerCase() || null;
    const keys = (source.lane === 1 ? [lead.post_url && `u:${lead.post_url}`] : [lead.email && `e:${lead.email}`, lead.domain && `d:${lead.domain}`]).filter(Boolean) as string[];
    if (!keys.length) {
      result.skipped.unmapped++;
      continue;
    }
    if (keys.some((k) => seen.has(k))) {
      result.skipped.duplicate_in_run++;
      continue;
    }
    keys.forEach((k) => seen.add(k));
    mapped.push(lead);
  }

  // 2. suppression list: author handle (lane 1), email and domain (lane 2)
  const keysOf = (l: LeadInput) => (source.lane === 1 ? [handleKey(l.platform, l.author_handle)] : [l.email, l.domain]);
  const blocked = await suppressed(env.DB, mapped.flatMap(keysOf));
  const fresh = mapped.filter((l) => {
    const hit = keysOf(l).some((k) => k && blocked.has(k));
    if (hit) result.skipped.suppressed++;
    return !hit;
  });

  if (source.lane === 1) await storeLane1(env, source, fresh, result);
  else await storeLane2(env, source, fresh, result);
  return result;
}

/** Lane 1: insert; a post we already have (same post_url) is left alone. */
async function storeLane1(env: Env, source: SourceRow, leads: LeadInput[], result: IngestResult) {
  const ts = now();
  const stmts = leads.map((l) =>
    env.DB.prepare(
      `insert into leads (id, source_id, lane, status, ${COLUMNS.join(', ')}, created_at, updated_at)
       values (?, ?, 1, 'new', ${COLUMNS.map(() => '?').join(', ')}, ?, ?)
       on conflict(post_url) do nothing`,
    ).bind(crypto.randomUUID(), source.id, ...values(l), ts, ts),
  );
  for (let i = 0; i < stmts.length; i += 100) {
    for (const r of await env.DB.batch(stmts.slice(i, i + 100))) {
      if (r.meta.changes > 0) result.inserted++;
      else result.skipped.already_have++;
    }
  }
}

/** Lane 2: upsert on email or domain, filling gaps only. */
async function storeLane2(env: Env, source: SourceRow, leads: LeadInput[], result: IngestResult) {
  const existing = await findExisting(env.DB, leads);
  const stmts: D1PreparedStatement[] = [];
  const ts = now();
  for (const l of leads) {
    const id = (l.email && existing.byEmail.get(l.email)) || (l.domain && existing.byDomain.get(l.domain));
    const v = values(l);
    if (id) {
      // Fill gaps only: never overwrite what's there, never touch status.
      stmts.push(
        env.DB.prepare(`update leads set ${COLUMNS.map((c) => `${c} = coalesce(${c}, ?)`).join(', ')}, updated_at = ? where id = ?`).bind(...v, ts, id),
      );
      result.updated++;
    } else {
      stmts.push(
        env.DB.prepare(
          `insert into leads (id, source_id, lane, status, ${COLUMNS.join(', ')}, created_at, updated_at)
           values (?, ?, 2, 'new', ${COLUMNS.map(() => '?').join(', ')}, ?, ?)
           on conflict(email) do nothing`,
        ).bind(crypto.randomUUID(), source.id, ...v, ts, ts),
      );
      result.inserted++;
    }
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

const COLUMNS = [
  'platform', 'author_handle', 'post_url', 'post_text',
  'company', 'company_size', 'domain', 'industry', 'location', 'timezone', 'contact_name', 'contact_title', 'email', 'linkedin_url',
  'signal_type', 'job_title', 'job_summary', 'tech_stack', 'budget', 'job_url', 'job_posted_at',
] as const;

function values(l: LeadInput): (string | null)[] {
  return COLUMNS.map((c) => {
    if (c === 'tech_stack') return l.tech_stack?.length ? JSON.stringify(l.tech_stack) : null;
    const v = l[c];
    return typeof v === 'string' && v ? v : null;
  });
}

function parseJson(s: string): Record<string, unknown> {
  try {
    const o = JSON.parse(s);
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
}

async function findSource(db: D1Database, sourceParam: string | null, actorId: string | undefined): Promise<SourceRow> {
  const cols = 'id, lane, apify_actor, actor_input, active';
  let row: SourceRow | null = null;
  if (sourceParam) {
    row = await db.prepare(`select ${cols} from sources where id = ?`).bind(sourceParam).first<SourceRow>();
  } else if (actorId) {
    row = await db
      .prepare(`select ${cols} from sources where apify_actor = ? or replace(apify_actor, '/', '~') = ?`)
      .bind(actorId, actorId)
      .first<SourceRow>();
  }
  if (!row) throw new IngestError(`unknown source (pass ?source=<id> in the webhook URL)`);
  if (!row.active) throw new IngestError(`source '${row.id}' is not active`);
  return row;
}

async function findExisting(db: D1Database, leads: LeadInput[]) {
  const byEmail = new Map<string, string>();
  const byDomain = new Map<string, string>();
  const lookup = async (col: 'email' | 'domain', values: string[], into: Map<string, string>) => {
    const unique = [...new Set(values)];
    for (let i = 0; i < unique.length; i += 90) {
      const chunk = unique.slice(i, i + 90);
      const { results } = await db
        .prepare(`select id, ${col} as v from leads where lane = 2 and ${col} in (${chunk.map(() => '?').join(',')}) order by created_at`)
        .bind(...chunk)
        .all<{ id: string; v: string }>();
      for (const r of results) if (!into.has(r.v)) into.set(r.v, r.id);
    }
  };
  await lookup('email', leads.flatMap((l) => (l.email ? [l.email] : [])), byEmail);
  await lookup('domain', leads.flatMap((l) => (l.domain ? [l.domain] : [])), byDomain);
  return { byEmail, byDomain };
}
