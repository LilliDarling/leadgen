/**
 * replies — Smartlead webhook -> /replies. Lane 2 only (lane 1 replies happen
 * on X/Reddit/HN, and you mark them by hand).
 * Logs every event (sent, replied, bounced, unsubscribed) to events, deduped.
 * On a reply the AI sets category, temperature and a one-line summary, and
 * hot/warm replies ping Discord. Bounces and unsubscribes
 * go on the suppression list.
 *
 * The cron also runs `resortReplies`, which retries sorting for replies the AI
 * couldn't sort when the webhook came in.
 */
import type { Env } from '../env';
import { sortReply, type ReplySort } from '../lib/ai';
import type { Budget } from '../lib/budget';
import { errorText, logEvent, now, suppressStmt, type Lead } from '../lib/db';
import { notify } from '../lib/notify';
import { parseWebhook, type SenderEvent } from '../lib/sender';

export type ReplyOutcome =
  | { ok: true; result: 'ignored' | 'duplicate' | 'logged'; type?: string; lead?: string | null; sorted?: ReplySort | null }
  | { ok: false; status: number; error: string };

/** Terminal states a later event must not move a lead out of. */
const FINAL = "('bounced', 'unsubscribed')";

export async function handleWebhook(env: Env, budget: Budget, body: Record<string, unknown>): Promise<ReplyOutcome> {
  let ev: SenderEvent | null;
  try {
    ev = parseWebhook(body);
  } catch (e) {
    // 400: Smartlead does not retry these, which is right for a malformed body.
    return { ok: false, status: 400, error: errorText(e) };
  }
  if (!ev) return { ok: true, result: 'ignored', type: String(body.event_type ?? '') };

  const lead = await env.DB.prepare('select * from leads where lane = 2 and email = ?').bind(ev.email).first<Lead>();
  const occurredAt = ev.occurredAt ?? now();

  // Smartlead may deliver the same webhook twice: dedupe on campaign + email +
  // type, plus step and the event's own timestamp when the payload has them.
  const dedupeKey = [ev.campaignId ?? '', ev.email, ev.type, ev.step ?? '', ev.occurredAt ?? ''].join('|');
  const logged = await logEvent(env.DB, {
    lead_id: lead?.id ?? null,
    type: ev.type,
    step: ev.step,
    occurred_at: occurredAt,
    dedupe_key: dedupeKey,
    data: trimBody(body),
  });
  if (!logged.inserted) return { ok: true, result: 'duplicate', type: ev.type, lead: lead?.id ?? null };

  try {
    const sorted = await apply(env, budget, ev, lead, occurredAt);
    return { ok: true, result: 'logged', type: ev.type, lead: lead?.id ?? null, sorted };
  } catch (e) {
    // Undo the event row so Smartlead's retry isn't dropped as a duplicate.
    await env.DB.prepare('delete from events where id = ?').bind(logged.id).run();
    return { ok: false, status: 500, error: errorText(e) };
  }
}

async function apply(env: Env, budget: Budget, ev: SenderEvent, lead: Lead | null, at: string): Promise<ReplySort | null> {
  const db = env.DB;
  const ts = now();

  switch (ev.type) {
    case 'sent': {
      if (!lead) return null;
      await db
        .prepare(
          `update leads set first_sent_at = coalesce(first_sent_at, ?),
             last_sent_at = case when last_sent_at is null or last_sent_at < ? then ? else last_sent_at end,
             emails_sent = emails_sent + 1,
             last_step = max(coalesce(last_step, 0), coalesce(?, 0)),
             smartlead_id = coalesce(smartlead_id, ?),
             updated_at = ?
           where id = ?`,
        )
        .bind(at, at, at, ev.step, ev.senderLeadId, ts, lead.id)
        .run();
      return null;
    }

    case 'bounced': {
      const stmts = [suppressStmt(db, ev.email, 'bounced')];
      if (lead) stmts.push(db.prepare(`update leads set bounced_at = coalesce(bounced_at, ?), status = 'bounced', updated_at = ? where id = ?`).bind(at, ts, lead.id));
      await db.batch(stmts);
      return null;
    }

    case 'unsubscribed': {
      const stmts = [suppressStmt(db, ev.email, 'unsubscribed')];
      if (lead) stmts.push(db.prepare(`update leads set unsubscribed_at = coalesce(unsubscribed_at, ?), status = 'unsubscribed', updated_at = ? where id = ?`).bind(at, ts, lead.id));
      await db.batch(stmts);
      return null;
    }

    case 'replied': {
      if (lead) {
        // Record the reply first, so it isn't lost if sorting fails.
        await db
          .prepare(
            `update leads set replied_at = coalesce(replied_at, ?), reply_step = coalesce(reply_step, ?),
               smartlead_id = coalesce(smartlead_id, ?), updated_at = ?,
               status = case when status in ${FINAL} then status else 'replied' end
             where id = ?`,
          )
          .bind(at, ev.step, ev.senderLeadId, ts, lead.id)
          .run();
      }
      if (!ev.replyText) {
        if (lead) await db.prepare('update leads set last_error = ? where id = ?').bind('reply had no text to sort', lead.id).run();
        return null;
      }
      try {
        const { value } = await sortReply(env, budget, ev.replyText, lead);
        await saveSort(env, budget, lead, ev.email, value, ev.replyText);
        return value;
      } catch (e) {
        // Leave reply_category empty; resortReplies picks it up on the next tick.
        if (lead) await db.prepare('update leads set attempts = attempts + 1, last_error = ? where id = ?').bind(`sort: ${errorText(e)}`, lead.id).run();
        else console.warn(`[replies] could not sort reply from unknown lead ${ev.email}: ${e}`);
        return null;
      }
    }
  }
}

async function saveSort(env: Env, budget: Budget, lead: Lead | null, email: string, s: ReplySort, replyText: string) {
  const db = env.DB;
  const ts = now();
  if (lead) {
    const stmts = [
      db
        .prepare('update leads set reply_category = ?, temperature = ?, reply_summary = ?, attempts = 0, last_error = null, updated_at = ? where id = ?')
        .bind(s.category, s.temperature, s.summary, ts, lead.id),
    ];
    if (s.category === 'unsubscribe') {
      // "Please remove me" by reply counts as an unsubscribe.
      stmts.push(suppressStmt(db, email, 'unsubscribed'));
      stmts.push(db.prepare(`update leads set status = 'unsubscribed', unsubscribed_at = coalesce(unsubscribed_at, ?) where id = ? and status != 'bounced'`).bind(ts, lead.id));
    }
    await db.batch(stmts);
  } else if (s.category === 'unsubscribe') {
    await suppressStmt(db, email, 'unsubscribed').run();
  }

  if (s.temperature === 'hot' || s.temperature === 'warm') {
    const who = [lead?.contact_name, lead?.contact_title, lead?.company].filter(Boolean).join(', ') || email;
    try {
      await notify(
        env,
        budget,
        `[${s.temperature}] Reply from ${who}`,
        [
          `${s.summary}`,
          '',
          `From: ${email}`,
          `Category: ${s.category} · Temperature: ${s.temperature}`,
          lead?.job_title ? `About: ${lead.job_title}${lead.job_url ? ` (${lead.job_url})` : ''}` : '',
          lead ? `Lead id: ${lead.id}` : 'Lead not found in the database.',
          '',
          '--- their reply ---',
          replyText.slice(0, 3000),
        ]
          .filter((l) => l !== '')
          .join('\n'),
      );
    } catch (e) {
      // A failed notification must not lose the reply; it's in the database either way.
      console.error(`[replies] notify failed: ${e}`);
    }
  }
}

/** Cron: retry sorting replies that came in while the AI was failing. */
export async function resortReplies(env: Env, budget: Budget, limit = 5): Promise<{ picked: number; sorted: number }> {
  const { results } = await env.DB
    .prepare(
      `select * from leads where lane = 2 and replied_at is not null and reply_category is null
         and status not in ('bounced') and attempts < 3 and last_error like 'sort:%'
       order by replied_at limit ?`,
    )
    .bind(limit)
    .all<Lead>();
  let sorted = 0;
  for (const lead of results) {
    // Two calls: the AI sort, and the Discord ping if it comes back hot or warm.
    // With only one left the ping would fail after the sort is saved, and never be retried.
    if (!budget.has(2)) break;
    const ev = await env.DB
      .prepare(`select data from events where lead_id = ? and type = 'replied' order by occurred_at desc limit 1`)
      .bind(lead.id)
      .first<{ data: string }>();
    const parsed = ev?.data ? parseWebhook(JSON.parse(ev.data)) : null;
    if (!parsed?.replyText) {
      await env.DB.prepare('update leads set attempts = 3, last_error = ? where id = ?').bind('sort: no reply text stored', lead.id).run();
      continue;
    }
    try {
      const { value } = await sortReply(env, budget, parsed.replyText, lead);
      await saveSort(env, budget, lead, parsed.email, value, parsed.replyText);
      sorted++;
    } catch (e) {
      await env.DB.prepare('update leads set attempts = attempts + 1, last_error = ? where id = ?').bind(`sort: ${errorText(e)}`, lead.id).run();
    }
  }
  return { picked: results.length, sorted };
}

/** Keep event bodies a sensible size: drop the long HTML copies of sent messages. */
function trimBody(body: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...body };
  delete copy.secret_key;
  for (const k of ['custom_email_message', 'sent_message', 'leadCorrespondence']) {
    if (k in copy && JSON.stringify(copy[k] ?? '').length > 2000) copy[k] = '[trimmed]';
  }
  const json = JSON.stringify(copy);
  if (json.length > 60_000 && typeof copy.reply_body === 'string') copy.reply_body = copy.reply_body.slice(0, 40_000);
  return copy;
}
