/**
 * Lead gen pipeline Worker.
 *   fetch():     POST /ingest   (Apify webhook)
 *                POST /replies  (Smartlead webhook)
 *                POST /run      (run the cron stages now, for testing)
 *   scheduled(): enrich -> personalize -> push, plus a retry of unsorted replies
 *
 * Webhooks authenticate with WEBHOOK_SECRET, sent as ?secret=... (Smartlead
 * can't add headers) or an X-Webhook-Secret header.
 */
import type { Env } from './env';
import { Budget } from './lib/budget';
import { errorText } from './lib/db';
import { timingSafeEqual, verifySignature } from './lib/sender';
import { enrich } from './stages/enrich';
import { ingest, IngestError } from './stages/ingest';
import { personalize } from './stages/personalize';
import { push } from './stages/push';
import { handleWebhook, resortReplies } from './stages/replies';

const json = (body: unknown, status = 200) => Response.json(body, { status });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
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
          return json(await runPipeline(env, budget));
      }
    } catch (e) {
      const status = e instanceof IngestError ? e.status : 500;
      console.error(`[${url.pathname}] ${errorText(e)}`);
      return json({ error: errorText(e) }, status);
    }
    return json({ error: 'not found' }, 404);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runPipeline(env, new Budget()).then((r) => console.log(`[cron] ${JSON.stringify(r)}`)));
  },
} satisfies ExportedHandler<Env>;

/**
 * Run the cron stages in order. Each is isolated: one failing doesn't stop the
 * others, and any row that fails is retried on the next tick.
 */
export async function runPipeline(env: Env, budget: Budget) {
  const stages = {
    enrich: () => enrich(env, budget),
    personalize: () => personalize(env, budget),
    push: () => push(env, budget),
    resort: () => resortReplies(env, budget),
  };
  const out: Record<string, unknown> = {};
  for (const [name, run] of Object.entries(stages)) {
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
