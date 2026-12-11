/**
 * D1 helpers and status moves. leads.status is the only thing that moves work
 * along; every status/stage change is logged to events by the SQL triggers.
 */

export type Status =
  | 'new' | 'enriched' | 'drafted' | 'approved' | 'queued' | 'replied'
  | 'dead' | 'bounced' | 'unsubscribed';

export const MAX_ATTEMPTS = 3;

export interface Lead {
  id: string;
  source_id: string | null;
  company: string | null;
  domain: string | null;
  industry: string | null;
  market: string | null;
  company_size: string | null;
  location: string | null;
  timezone: string | null;
  contact_name: string | null;
  contact_title: string | null;
  email: string | null;
  linkedin_url: string | null;
  email_verified: number;
  signal_type: string | null;
  job_title: string | null;
  job_summary: string | null;
  tech_stack: string | null;
  budget: string | null;
  job_url: string | null;
  job_posted_at: string | null;
  opener: string | null;
  ai_provider: string | null;
  prompt_version: string | null;
  campaign_id: string | null;
  variant: string | null;
  smartlead_id: string | null;
  status: Status;
  attempts: number;
  last_error: string | null;
  reply_category: string | null;
  [key: string]: unknown;
}

/** Columns a stage may write. Keeps dynamic SQL limited to known names. */
const WRITABLE = new Set([
  'source_id', 'company', 'domain', 'industry', 'market', 'company_size', 'location', 'timezone',
  'contact_name', 'contact_title', 'email', 'linkedin_url', 'email_verified',
  'signal_type', 'job_title', 'job_summary', 'tech_stack', 'budget', 'job_url', 'job_posted_at',
  'opener', 'ai_provider', 'prompt_version', 'campaign_id', 'variant', 'smartlead_id',
  'approved_at', 'queued_at', 'first_sent_at', 'last_sent_at', 'emails_sent', 'last_step',
  'replied_at', 'reply_step', 'reply_category', 'temperature', 'reply_summary', 'bounced_at', 'unsubscribed_at',
  'attempts', 'last_error',
]);

export type Fields = Record<string, string | number | null | undefined>;

export const now = () => new Date().toISOString();

function setClause(fields: Fields): { sql: string; values: (string | number | null)[] } {
  const parts: string[] = [];
  const values: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (!WRITABLE.has(k)) throw new Error(`not a writable lead column: ${k}`);
    parts.push(`${k} = ?`);
    values.push(v);
  }
  parts.push('updated_at = ?');
  values.push(now());
  return { sql: parts.join(', '), values };
}

/** Rows waiting at a status, oldest first. */
export async function pick(db: D1Database, status: Status, limit: number): Promise<Lead[]> {
  const { results } = await db
    .prepare('select * from leads where status = ? order by updated_at, created_at limit ?')
    .bind(status, limit)
    .all<Lead>();
  return results;
}

/**
 * Move a lead from one status to the next, writing fields at the same time.
 * Guarded on the current status, so a rerun or a parallel run can't move it twice.
 * Resets attempts/last_error: they count failures at the current stage.
 * Returns false if the lead was no longer at `from`.
 */
export async function move(db: D1Database, id: string, from: Status, to: Status, fields: Fields = {}): Promise<boolean> {
  return (await db.batch([moveStmt(db, id, from, to, fields)]))[0].meta.changes > 0;
}

export function moveStmt(db: D1Database, id: string, from: Status, to: Status, fields: Fields = {}): D1PreparedStatement {
  const { sql, values } = setClause({ attempts: 0, last_error: null, ...fields });
  return db.prepare(`update leads set ${sql}, status = ? where id = ? and status = ?`).bind(...values, to, id, from);
}

/** Write fields without changing status. */
export async function update(db: D1Database, id: string, fields: Fields): Promise<void> {
  const { sql, values } = setClause(fields);
  await db.prepare(`update leads set ${sql} where id = ?`).bind(...values, id).run();
}

/**
 * Record a failure: attempts + 1 and last_error. After MAX_ATTEMPTS the lead is dead.
 * The lead stays at its status otherwise, so the next tick retries it.
 */
export async function fail(db: D1Database, id: string, from: Status, error: unknown): Promise<void> {
  const msg = errorText(error);
  await db
    .prepare(
      `update leads set attempts = attempts + 1, last_error = ?, updated_at = ?,
         status = case when attempts + 1 >= ? then 'dead' else status end
       where id = ? and status = ?`,
    )
    .bind(msg, now(), MAX_ATTEMPTS, id, from)
    .run();
}

/** Give up on a lead straight away (no contact found, invalid email, suppressed...). */
export async function kill(db: D1Database, id: string, from: Status, reason: string): Promise<void> {
  await move(db, id, from, 'dead', { last_error: reason.slice(0, 500) });
}

export function errorText(error: unknown): string {
  const s = error instanceof Error ? error.message : String(error);
  return s.slice(0, 500);
}

export const domainOf = (email: string) => email.split('@')[1]?.toLowerCase() ?? '';

/** Values (emails or domains) from `candidates` that are on the suppression list. */
export async function suppressed(db: D1Database, candidates: (string | null | undefined)[]): Promise<Set<string>> {
  const values = [...new Set(candidates.filter((v): v is string => !!v).map((v) => v.toLowerCase()))];
  const hit = new Set<string>();
  // D1 allows 100 bound parameters per query.
  for (let i = 0; i < values.length; i += 90) {
    const chunk = values.slice(i, i + 90);
    const { results } = await db
      .prepare(`select value from suppression where value in (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk)
      .all<{ value: string }>();
    for (const r of results) hit.add(r.value);
  }
  return hit;
}

export function suppressStmt(db: D1Database, value: string, reason: string): D1PreparedStatement {
  return db
    .prepare('insert into suppression (value, reason) values (?, ?) on conflict(value) do nothing')
    .bind(value.toLowerCase(), reason);
}

export interface EventRow {
  lead_id: string | null;
  type: string;
  step?: number | null;
  occurred_at: string;
  dedupe_key?: string | null;
  data?: unknown;
}

/** Insert an event. Returns false if the dedupe_key was already there (a duplicate webhook). */
export async function logEvent(db: D1Database, e: EventRow): Promise<{ inserted: boolean; id: number | null }> {
  const res = await db
    .prepare(
      `insert into events (lead_id, type, step, occurred_at, dedupe_key, data)
       values (?, ?, ?, ?, ?, ?) on conflict(dedupe_key) do nothing`,
    )
    .bind(e.lead_id, e.type, e.step ?? null, e.occurred_at, e.dedupe_key ?? null,
      e.data === undefined ? null : JSON.stringify(e.data))
    .run();
  const inserted = res.meta.changes > 0;
  return { inserted, id: inserted ? Number(res.meta.last_row_id) : null };
}
