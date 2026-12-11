/**
 * ingest — Apify webhook -> /ingest.
 * Pulls the run's dataset, maps items with the source's mapper, skips anything
 * suppressed, and upserts on email or domain. New rows land at status 'new'.
 */
import type { Env } from '../env';
import { datasetItems } from '../lib/apify';
import type { Budget } from '../lib/budget';
import { now, suppressed } from '../lib/db';
import { mappers, type LeadInput } from '../lib/sources';

export interface IngestResult {
  source: string;
  items: number;
  inserted: number;
  updated: number;
  skipped: { unmapped: number; suppressed: number; duplicate_in_run: number };
}

interface SourceRow {
  id: string;
  apify_actor: string;
  active: number;
}

/** Apify's default webhook payload, or a hand-made { datasetId } for testing. */
interface ApifyPayload {
  eventType?: string;
  eventData?: { actorId?: string };
  resource?: { actId?: string; defaultDatasetId?: string; status?: string };
  datasetId?: string;
}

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

  const items = await datasetItems(budget, env.APIFY_TOKEN, datasetId);
  const result: IngestResult = {
    source: source.id,
    items: items.length,
    inserted: 0,
    updated: 0,
    skipped: { unmapped: 0, suppressed: 0, duplicate_in_run: 0 },
  };

  // 1. map + normalize + dedupe inside this run
  const mapped: LeadInput[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let lead: LeadInput | null = null;
    try {
      lead = item && typeof item === 'object' ? mapper(item as Record<string, unknown>) : null;
    } catch (e) {
      console.warn(`[ingest] mapper threw on an item: ${e}`);
    }
    if (!lead) {
      result.skipped.unmapped++;
      continue;
    }
    lead.email = lead.email?.toLowerCase() || null;
    lead.domain = lead.domain?.toLowerCase() || null;
    const keys = [lead.email && `e:${lead.email}`, lead.domain && `d:${lead.domain}`].filter(Boolean) as string[];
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

  // 2. suppression list, checked on email and domain
  const blocked = await suppressed(env.DB, mapped.flatMap((l) => [l.email, l.domain]));
  const fresh = mapped.filter((l) => {
    const hit = (l.email && blocked.has(l.email)) || (l.domain && blocked.has(l.domain));
    if (hit) result.skipped.suppressed++;
    return !hit;
  });

  // 3. which ones exist already (by email or domain)
  const existing = await findExisting(env.DB, fresh);

  // 4. one atomic batch of inserts and fill-in updates
  const stmts: D1PreparedStatement[] = [];
  const ts = now();
  for (const l of fresh) {
    const id = (l.email && existing.byEmail.get(l.email)) || (l.domain && existing.byDomain.get(l.domain));
    const v = values(l);
    if (id) {
      // Fill gaps only: never overwrite what's there, never touch status.
      stmts.push(
        env.DB.prepare(
          `update leads set ${COLUMNS.map((c) => `${c} = coalesce(${c}, ?)`).join(', ')}, updated_at = ? where id = ?`,
        ).bind(...v, ts, id),
      );
      result.updated++;
    } else {
      stmts.push(
        env.DB.prepare(
          `insert into leads (id, source_id, status, ${COLUMNS.join(', ')}, created_at, updated_at)
           values (?, ?, 'new', ${COLUMNS.map(() => '?').join(', ')}, ?, ?)
           on conflict(email) do nothing`,
        ).bind(crypto.randomUUID(), source.id, ...v, ts, ts),
      );
      result.inserted++;
    }
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return result;
}

const COLUMNS = [
  'company', 'domain', 'industry', 'location', 'timezone', 'contact_name', 'contact_title', 'email', 'linkedin_url',
  'signal_type', 'job_title', 'job_summary', 'tech_stack', 'budget', 'job_url', 'job_posted_at',
] as const;

function values(l: LeadInput): (string | null)[] {
  return COLUMNS.map((c) => {
    if (c === 'tech_stack') return l.tech_stack?.length ? JSON.stringify(l.tech_stack) : null;
    const v = l[c];
    return typeof v === 'string' && v ? v : null;
  });
}

async function findSource(db: D1Database, sourceParam: string | null, actorId: string | undefined): Promise<SourceRow> {
  let row: SourceRow | null = null;
  if (sourceParam) {
    row = await db.prepare('select id, apify_actor, active from sources where id = ?').bind(sourceParam).first<SourceRow>();
  } else if (actorId) {
    row = await db
      .prepare("select id, apify_actor, active from sources where apify_actor = ? or replace(apify_actor, '/', '~') = ?")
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
        .prepare(`select id, ${col} as v from leads where ${col} in (${chunk.map(() => '?').join(',')}) order by created_at`)
        .bind(...chunk)
        .all<{ id: string; v: string }>();
      for (const r of results) if (!into.has(r.v)) into.set(r.v, r.id);
    }
  };
  await lookup('email', leads.flatMap((l) => (l.email ? [l.email] : [])), byEmail);
  await lookup('domain', leads.flatMap((l) => (l.domain ? [l.domain] : [])), byDomain);
  return { byEmail, byDomain };
}
