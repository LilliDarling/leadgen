/**
 * push — cron. Lane 2 only: approved -> queued, 10 rows per tick.
 * Adds approved leads to the Smartlead campaign in one request, with the opener
 * as custom field `opener`. Checks the suppression list again first, and stops
 * feeding the campaign while the 7-day bounce rate is too high.
 */
import { batchSize, num, type Env } from '../env';
import type { Budget } from '../lib/budget';
import { domainOf, errorText, kill, moveStmt, now, pick, type Lead } from '../lib/db';
import { addLeads, MAX_LEADS_PER_REQUEST } from '../lib/sender';

export interface PushResult {
  picked: number;
  queued: number;
  dead: number;
  paused?: string;
  error?: string;
}

/** Don't judge the bounce rate on a handful of sends. */
const MIN_SENDS_FOR_HEALTH = 20;

export async function push(env: Env, budget: Budget): Promise<PushResult> {
  const health = await env.DB.prepare('select sent_7d, bounce_pct from v_health').first<{ sent_7d: number | null; bounce_pct: number | null }>();
  const maxBounce = num(env.MAX_BOUNCE_PCT, 3);
  if ((health?.sent_7d ?? 0) >= MIN_SENDS_FOR_HEALTH && (health?.bounce_pct ?? 0) > maxBounce) {
    const msg = `bounce rate ${health?.bounce_pct}% over ${maxBounce}% in the last 7 days: not pushing. Pause the campaign and check the list.`;
    console.warn(`[push] ${msg}`);
    return { picked: 0, queued: 0, dead: 0, paused: msg };
  }

  // Never more than one Smartlead request can take, whatever BATCH_SIZE says.
  const leads = await pick(env.DB, 'approved', Math.min(batchSize(env), MAX_LEADS_PER_REQUEST), 2);
  const r: PushResult = { picked: leads.length, queued: 0, dead: 0 };
  if (!leads.length || !budget.has(1)) return r;

  // Suppression check, again: someone may have unsubscribed or bounced since ingest.
  const blocked = await env.DB
    .prepare(
      `select l.id, s.value from leads l join suppression s
         on s.value = lower(l.email) or s.value = lower(l.domain) or s.value = substr(lower(l.email), instr(l.email, '@') + 1)
       where l.lane = 2 and l.status = 'approved'`,
    )
    .all<{ id: string; value: string }>();
  const blockedIds = new Map(blocked.results.map((b) => [b.id, b.value]));

  const ready: Lead[] = [];
  for (const lead of leads) {
    const reason = blockedIds.has(lead.id)
      ? `suppressed: ${blockedIds.get(lead.id)}`
      : !lead.email
        ? 'no email'
        : !lead.opener
          ? 'no opener'
          : null;
    if (reason) {
      await kill(env.DB, lead.id, 'approved', reason);
      r.dead++;
    } else ready.push(lead);
  }
  if (!ready.length) return r;

  let result;
  try {
    result = await addLeads(budget, env.SMARTLEAD_API_KEY, env.SMARTLEAD_CAMPAIGN_ID, ready);
  } catch (e) {
    // A Smartlead outage isn't any one lead's fault, so attempts aren't counted:
    // the leads stay approved and go out on the next tick.
    r.error = errorText(e);
    console.warn(`[push] ${r.error}`);
    const ts = now();
    await env.DB.batch(ready.map((l) => env.DB.prepare('update leads set last_error = ?, updated_at = ? where id = ?').bind(`push: ${r.error}`, ts, l.id)));
    return r;
  }

  // Leads Smartlead refused (invalid, or on its block list) are dead here too.
  const refused = new Set<string>(
    [...asList(result.raw.invalid_emails), ...asList(result.raw.blocked_emails)].map((e) => e.toLowerCase()),
  );
  const ts = now();
  const stmts: D1PreparedStatement[] = [];
  for (const lead of ready) {
    const email = lead.email!.toLowerCase();
    if (refused.has(email) || refused.has(domainOf(email))) {
      stmts.push(moveStmt(env.DB, lead.id, 'approved', 'dead', { last_error: 'refused by Smartlead (invalid or blocked)' }));
      r.dead++;
    } else {
      stmts.push(
        moveStmt(env.DB, lead.id, 'approved', 'queued', {
          queued_at: ts,
          campaign_id: env.SMARTLEAD_CAMPAIGN_ID,
          smartlead_id: result.ids.get(email) ?? null,
        }),
      );
      r.queued++;
    }
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return r;
}

function asList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? String((x as Record<string, unknown>).email ?? '') : '')).filter(Boolean);
}
