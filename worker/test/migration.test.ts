import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

type Migrations = Parameters<typeof applyD1Migrations>[1];
const e = env as unknown as { MIGRATION_DB: D1Database; TEST_MIGRATIONS: Migrations };

/**
 * A copy of the database as it was before the two-lane change (0001 + 0002,
 * with data), then 0003 on top. Every row must come through.
 */
describe('migration 0003 on an existing database', () => {
  it('applies cleanly, keeps every row, and makes them lane 2', async () => {
    const db = e.MIGRATION_DB;
    const all = e.TEST_MIGRATIONS;
    const before = all.filter((m) => m.name < '0003');
    expect(before.map((m) => m.name)).toEqual(['0001_init.sql', '0002_views.sql']);
    await applyD1Migrations(db, before);

    // Old-shape data: a source, leads at several statuses, events, suppression.
    await db.batch([
      db.prepare("update sources set apify_actor = 'someone~jobs' where id = 'contract-jobs'"),
      db.prepare("insert into leads (id, source_id, company, domain, email, status, opener, first_sent_at, replied_at, temperature) values ('L1', 'contract-jobs', 'Acme', 'acme.io', 'jo@acme.io', 'replied', 'Hi', '2026-12-01T09:00:00.000Z', '2026-12-02T09:00:00.000Z', 'hot')"),
      db.prepare("insert into leads (id, source_id, company, domain, status) values ('L2', 'contract-jobs', 'Beta', 'beta.dev', 'new')"),
      db.prepare("insert into leads (id, source_id, email, status, attempts, last_error) values ('L3', 'contract-jobs', 'x@gone.com', 'dead', 3, 'boom')"),
      db.prepare("insert into suppression (value, reason) values ('gone.com', 'bounced')"),
      db.prepare("insert into events (lead_id, type, occurred_at, dedupe_key) values ('L1', 'sent', '2026-12-01T09:00:00.000Z', 'k1')"),
    ]);
    await db.prepare("update leads set status = 'enriched' where id = 'L2'").run(); // an old-trigger event
    const count = async (t: string) => (await db.prepare(`select count(*) n from ${t}`).first<{ n: number }>())!.n;
    const counts = { leads: await count('leads'), events: await count('events'), suppression: await count('suppression') };

    await applyD1Migrations(db, all);

    expect({ leads: await count('leads'), events: await count('events'), suppression: await count('suppression') }).toEqual(counts);
    expect((await db.prepare('select * from leads order by id').all<any>()).results).toMatchObject([
      { id: 'L1', lane: 2, status: 'replied', email: 'jo@acme.io', opener: 'Hi', source_id: 'contract-jobs', post_url: null, platform: null },
      { id: 'L2', lane: 2, status: 'enriched', company: 'Beta' },
      { id: 'L3', lane: 2, status: 'dead', attempts: 3, last_error: 'boom' },
    ]);
    expect((await db.prepare('select id, lane, apify_actor from sources order by id').all()).results).toEqual([
      { id: 'contract-jobs', lane: 2, apify_actor: 'someone~jobs' },
      { id: 'hn', lane: 1, apify_actor: null },
      { id: 'reddit', lane: 1, apify_actor: 'ownscraper/reddit-scraper' },
      { id: 'x', lane: 1, apify_actor: 'xquik/x-tweet-scraper' },
      { id: 'yc', lane: 2, apify_actor: 'scrapesage/ycombinator-scraper' },
    ]);
    for (const row of (await db.prepare('select actor_input from sources').all<{ actor_input: string }>()).results) expect(() => JSON.parse(row.actor_input)).not.toThrow();

    // Foreign keys still hold, and still point at sources.
    expect((await db.prepare('pragma foreign_key_check').all()).results).toEqual([]);
    await expect(db.prepare("insert into leads (id, source_id) values ('L9', 'no-such-source')").run()).rejects.toThrow(/FOREIGN KEY/);

    // post_url is unique; lane must be 1 or 2.
    await db.prepare("insert into leads (id, lane, post_url) values ('P1', 1, 'https://x.com/a/status/1')").run();
    await expect(db.prepare("insert into leads (id, lane, post_url) values ('P2', 1, 'https://x.com/a/status/1')").run()).rejects.toThrow(/UNIQUE/);
    await expect(db.prepare("insert into leads (id, lane) values ('P3', 3)").run()).rejects.toThrow(/CHECK/);

    // The new trigger: lane in event data, posted_at stamped on a hand move.
    await db.prepare("update leads set status = 'posted' where id = 'P1'").run();
    const p1 = await db.prepare("select posted_at from leads where id = 'P1'").first<any>();
    expect(p1.posted_at).toMatch(/^\d{4}-/);
    const ev = await db.prepare("select data from events where lead_id = 'P1'").first<any>();
    expect(JSON.parse(ev.data)).toMatchObject({ from: 'new', to: 'posted', lane: 1 });

    // Views: grouped by lane first, with reached.
    const funnel = (await db.prepare('select * from v_funnel order by lane').all<any>()).results;
    expect(Object.keys(funnel[0])[0]).toBe('lane');
    expect(funnel.find((f) => f.lane === 1)).toMatchObject({ leads: 1, reached: 1 });
    expect(funnel.find((f) => f.lane === 2 && f.source_id === 'contract-jobs')).toMatchObject({ leads: 3, reached: 1, replied: 1, warm_or_hot: 1, reply_rate_pct: 100 });
    for (const v of ['v_prompts', 'v_steps', 'v_speed', 'v_health']) await db.prepare(`select * from ${v}`).all();
    expect((await db.prepare('select * from v_speed').all<any>()).results).toEqual([{ lane: 2, market: null, replied: 1, avg_hours: 24, min_hours: 24, max_hours: 24 }]);
  });
});
