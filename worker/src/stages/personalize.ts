/**
 * personalize — cron. enriched -> drafted (or approved when REQUIRE_APPROVAL is false).
 * The AI writes a 2–3 line opener from the lead's signal.
 * Approve drafts by hand: update leads set status = 'approved' where id in (...)
 */
import { num, requireApproval, type Env } from '../env';
import { chooseVariant, writeOpener } from '../lib/ai';
import { BudgetExhausted, type Budget } from '../lib/budget';
import { fail, move, now, pick } from '../lib/db';
import type { StageResult } from './enrich';

export async function personalize(env: Env, budget: Budget): Promise<StageResult> {
  const leads = await pick(env.DB, 'enriched', num(env.BATCH_SIZE, 10));
  const r: StageResult = { picked: leads.length, done: 0, dead: 0, failed: 0, deferred: 0 };
  const autoApprove = !requireApproval(env);

  // One at a time: stays well inside Groq's 30 requests/minute.
  for (const lead of leads) {
    try {
      const variant = chooseVariant(env, lead.id);
      const { opener, provider, promptVersion } = await writeOpener(env, budget, lead, variant);
      await move(env.DB, lead.id, 'enriched', autoApprove ? 'approved' : 'drafted', {
        opener,
        ai_provider: provider,
        prompt_version: promptVersion,
        variant,
        approved_at: autoApprove ? now() : undefined,
      });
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
