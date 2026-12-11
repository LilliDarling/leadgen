/**
 * Lead gen pipeline Worker: two lanes sharing one leads table.
 *   fetch():     POST /ingest   (Apify webhook)                      WEBHOOK_SECRET
 *                POST /replies  (Smartlead webhook)                  WEBHOOK_SECRET
 *                POST /run      (run the cron now; ?daily=1 for the daily one)  WEBHOOK_SECRET
 *                GET|POST /mark (signed links from the Discord digest)          HMAC (MARK_SECRET)
 *   scheduled(): DAILY_CRON      HN pull, then the lane 1 digest
 *                any other cron  enrich -> personalize -> push, plus a retry of unsorted replies
 *
 * Webhooks authenticate with WEBHOOK_SECRET, sent as ?secret=... (Smartlead
 * can't add headers) or an X-Webhook-Secret header.
 */
import type { Env } from './env';
import { Budget } from './lib/budget';
import { errorText } from './lib/db';
import { timingSafeEqual, verifySignature } from './lib/sender';
import { digest, handleMark } from './stages/digest';
import { enrich } from './stages/enrich';
import { ingest, IngestError, pullHn } from './stages/ingest';
import { personalize } from './stages/personalize';
import { push } from './stages/push';
import { handleWebhook, resortReplies } from './stages/replies';

/**
 * Must match the second cron in wrangler.toml. Only this cron runs the daily
 * jobs; any other (the 15-minute one, or wrangler dev's /__scheduled with no
 * cron) runs the normal tick, which is safe to run at any time.
 */
export const DAILY_CRON = '0 14 * * *';

const json = (body: unknown, status = 200) => Response.json(body, { status });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/mark' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        return await handleMark(env, req);
      } catch (e) {
        console.error(`[/mark] ${errorText(e)}`);
        return new Response('error', { status: 500 });
      }
    }
    if (req.method === 'GET' && url.pathname === '/') return json({ ok: true, service: 'leadgen' });
    if (req.method !== 'POST') return json({ error: 'not found' }, 404);
    if (!['/ingest', '/replies', '/run'].includes(url.pathname)) return json({ error: 'not found' }, 404);

    if (!env.WEBHOOK_SECRET) return json({ error: 'WEBHOOK_SECRET is not set' }, 500);
    const given = url.searchParams.get('secret') ?? req.headers.get('x-webhook-secret') ?? '';
    if (!timingSafeEqual(given, env.WEBHOOK_SECRET)) return json({ error: 'unauthorized' }, 401);

    const raw = await req.text();
    let body: Record<string, unknown> = {};
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        return json({ error: 'body is not JSON' }, 400);
      }
    }

    const budget = new Budget();
    try {
      switch (url.pathname) {
        case '/ingest': {
          const result = await ingest(env, budget, body, url.searchParams.get('source'));
          console.log(`[ingest] ${JSON.stringify(result)}`);
          return json(result);
        }
        case '/replies': {
          if (env.SMARTLEAD_SIGNING_SECRET && !(await verifySignature(env.SMARTLEAD_SIGNING_SECRET, req.headers, raw))) {
            return json({ error: 'bad signature' }, 401);
          }
          const out = await handleWebhook(env, budget, body);
          console.log(`[replies] ${JSON.stringify(out)}`);
          return out.ok ? json(out) : json({ error: out.error }, out.status);
        }
        case '/run':
          return json(['1', 'true'].includes(url.searchParams.get('daily') ?? '') ? await runDaily(env, budget) : await runPipeline(env, budget));
      }
    } catch (e) {
      const status = e instanceof IngestError ? e.status : 500;
      console.error(`[${url.pathname}] ${errorText(e)}`);
      return json({ error: errorText(e) }, status);
    }
    return json({ error: 'not found' }, 404);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const daily = controller.cron === DAILY_CRON;
    const run = daily ? runDaily(env, new Budget()) : runPipeline(env, new Budget());
    ctx.waitUntil(run.then((r) => console.log(`[cron${daily ? ' daily' : ''}] ${JSON.stringify(r)}`)));
  },
} satisfies ExportedHandler<Env>;

/** Run named jobs in order, each isolated: one failing doesn't stop the rest. */
async function runAll(budget: Budget, jobs: Record<string, () => Promise<unknown>>) {
  const out: Record<string, unknown> = {};
  for (const [name, run] of Object.entries(jobs)) {
    try {
      out[name] = await run();
    } catch (e) {
      console.error(`[cron] ${name} failed: ${errorText(e)}`);
      out[name] = { error: errorText(e) };
    }
  }
  out.outside_calls_left = budget.remaining;
  return out;
}

/** Every 15 minutes: the stages in order, 10 rows each. A failed row is retried next tick. */
export function runPipeline(env: Env, budget: Budget) {
  return runAll(budget, {
    enrich: () => enrich(env, budget),
    personalize: () => personalize(env, budget),
    push: () => push(env, budget),
    resort: () => resortReplies(env, budget),
  });
}

/** Once a day: the HN freelancer thread, then the lane 1 digest to Discord. */
export function runDaily(env: Env, budget: Budget) {
  return runAll(budget, {
    hn: () => pullHn(env, budget),
    digest: () => digest(env, budget),
  });
}
