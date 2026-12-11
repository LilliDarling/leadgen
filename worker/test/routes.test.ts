import { exports } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { DAILY_CRON } from '../src/index';
import { baseEnv, insertLead, mockFetch, resetDb, testEnv } from './helpers';

beforeEach(resetDb);
afterEach(() => vi.unstubAllGlobals());

async function fire(cron: string, env = testEnv({ DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/t' }).env) {
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  await worker.scheduled({ cron, scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env, ctx);
  await Promise.all(waits);
}

describe('cron dispatch', () => {
  beforeEach(() => insertLead({ lane: 1, status: 'drafted', platform: 'x', post_url: 'https://x.com/a/status/1', reply_draft: 'A short draft reply.' }));

  it('only the daily cron runs the HN pull and the digest', async () => {
    const calls = mockFetch([/algolia/, () => ({ hits: [] })], [/discord/, () => ({ id: 'm' })]);
    await fire(DAILY_CRON);
    expect(calls.map((c) => new URL(c.url).host)).toEqual(['hn.algolia.com', 'discord.com']);
  });

  it('the 15-minute cron, and an empty cron (wrangler dev /__scheduled), run the normal tick', async () => {
    const calls = mockFetch();
    await fire('*/15 * * * *');
    await fire('');
    expect(calls).toHaveLength(0); // nothing for the tick to do; no digest
  });

  it('matches the second cron in wrangler.toml', async () => {
    const toml = (await import('../wrangler.toml?raw')).default as string;
    expect(toml).toMatch(new RegExp(`crons = \\["\\*/15 \\* \\* \\* \\*", "${DAILY_CRON.replace(/\*/g, '\\*')}"\\]`));
  });
});

describe('/run', () => {
  const run = (q: string) =>
    (exports as unknown as { default: Fetcher }).default.fetch(new Request(`https://w.test/run?secret=test-secret${q}`, { method: 'POST' })).then((r) => r.json<any>());

  it('runs the daily jobs only for daily=1 or daily=true', async () => {
    mockFetch([/algolia/, () => ({ hits: [] })]);
    expect(Object.keys(await run('&daily=0'))).toContain('enrich');
    expect(Object.keys(await run('&daily=false'))).toContain('enrich');
    expect(Object.keys(await run('&daily=1'))).toContain('hn');
    expect(Object.keys(await run('&daily=true'))).toContain('hn');
  });
});

void baseEnv;
