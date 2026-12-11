/**
 * personalize — cron. enriched -> drafted, both lanes, 10 rows per tick in total.
 *   Lane 1: the AI drafts a short public reply (under 280 chars for X).
 *           Always stops at 'drafted': you post it by hand from the digest.
 *   Lane 2: the AI writes a 2-3 line opener (YC companies: naming their product).
 *           Goes straight to 'approved' when REQUIRE_APPROVAL=false.
 * Approve lane 2 drafts by hand: update leads set status = 'approved' where id in (...)
 */
import { batchSize, requireApproval, type Env } from '../env';
import { chooseVariant, draftReply, writeOpener } from '../lib/ai';
import { BudgetExhausted, type Budget } from '../lib/budget';
import { fail, move, now, pick, type Lead } from '../lib/db';
import type { StageResult } from './enrich';

export async function personalize(env: Env, budget: Budget): Promise<StageResult> {
  const leads = await pick(env.DB, 'enriched', batchSize(env));
  const r: StageResult = { picked: leads.length, done: 0, dead: 0, failed: 0, deferred: 0 };

  // One at a time: stays well inside Groq's 30 requests/minute.
  for (const lead of leads) {
    try {
      if (lead.lane === 1) await draftIntent(env, budget, lead);
      else await draftEmail(env, budget, lead);
      r.done++;
    } catch (e) {
      if (e instanceof BudgetExhausted) {
        r.deferred++;
        continue;
      }
      console.warn(`[personalize] ${lead.id}: ${e}`);
      await fail(env.DB, lead.id, 'enriched', e);
      r.failed++;
    }
  }
  return r;
}

async function draftIntent(env: Env, budget: Budget, lead: Lead) {
  const { reply, provider, promptVersion } = await draftReply(env, budget, lead);
  await move(env.DB, lead.id, 'enriched', 'drafted', { reply_draft: reply, ai_provider: provider, prompt_version: promptVersion });
}

async function draftEmail(env: Env, budget: Budget, lead: Lead) {
  const autoApprove = !requireApproval(env);
  const variant = chooseVariant(env, lead.id);
  const { opener, provider, promptVersion } = await writeOpener(env, budget, lead, variant);
  await move(env.DB, lead.id, 'enriched', autoApprove ? 'approved' : 'drafted', {
    opener,
    ai_provider: provider,
    prompt_version: promptVersion,
    variant: lead.signal_type === 'funding' ? null : variant,
    approved_at: autoApprove ? now() : undefined,
  });
}
