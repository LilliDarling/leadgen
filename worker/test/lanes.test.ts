import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/lib/budget';
import { digest } from '../src/stages/digest';
import { enrich } from '../src/stages/enrich';
import { ingest, pullHn } from '../src/stages/ingest';
import { personalize } from '../src/stages/personalize';
import { push } from '../src/stages/push';
import { handleWebhook } from '../src/stages/replies';
import hnFx from './fixtures/hn.json';
import xFx from './fixtures/x.json';
import ycFx from './fixtures/yc.json';
import { baseEnv, getLead, groqSays, insertLead, mockFetch, resetDb, testEnv } from './helpers';

const DISCORD = 'https://discord.com/api/webhooks/123/token';
const REPLY = 'Inventory sync with an ERP is fiddly mostly around partial shipments. I built one for a Shopify store on NetSuite last year, happy to compare notes if you DM me.';
const OPENER = 'Quillstack turning a legal playbook into suggested redlines inside Word is a neat wedge. Keeping tracked changes stable across Word and Google Docs is usually the hard part.';

beforeEach(resetDb);
afterEach(() => vi.unstubAllGlobals());

const lane1 = (fields: Record<string, string | number | null> = {}) =>
  insertLead({ lane: 1, platform: 'x', author_handle: 'shopowner', post_url: `https://x.com/p/${crypto.randomUUID()}`, post_text: 'Need a developer for a Shopify app', ...fields });

const status = async (lane: number) =>
  (await baseEnv.DB.prepare('select status, count(*) n from leads where lane = ? group by status order by status').bind(lane).all()).results;

// ------------------------------------------------------------------ ingest

describe('ingest routes by the source lane', () => {
  it('x (lane 1): inserts posts as lane 1, dedupes on post_url across runs, skips suppressed authors', async () => {
    await baseEnv.DB.prepare("insert into suppression (value, reason) values ('x:saasfounder', 'manual')").run();
    mockFetch([/datasets\/ds1\/items/, () => xFx.items]);
    const { env } = testEnv();

    const r = await ingest(env, new Budget(), { resource: { defaultDatasetId: 'ds1' } }, 'x');
    expect(r).toMatchObject({ source: 'x', lane: 1, items: 7, inserted: 1, skipped: { unmapped: 5, suppressed: 1 } });
    const row = await baseEnv.DB.prepare("select * from leads where author_handle = 'shopowner'").first<any>();
    expect(row).toMatchObject({ lane: 1, status: 'new', platform: 'x', source_id: 'x', post_url: 'https://x.com/shopowner/status/1866000000000000001', email: null });

    // Same dataset again: nothing new.
    const again = await ingest(env, new Budget(), { resource: { defaultDatasetId: 'ds1' } }, 'x');
    expect(again).toMatchObject({ inserted: 0, skipped: { already_have: 1 } });
    expect(await status(1)).toEqual([{ status: 'new', n: 1 }]);
  });

  it('yc (lane 2): inserts companies as lane 2 and dedupes on domain', async () => {
    mockFetch([/datasets/, () => ycFx.items]);
    const { env } = testEnv();
    const r = await ingest(env, new Budget(), { resource: { defaultDatasetId: 'd' } }, 'yc');
    expect(r).toMatchObject({ source: 'yc', lane: 2, inserted: 1, skipped: { unmapped: 3 } });
    const again = await ingest(env, new Budget(), { resource: { defaultDatasetId: 'd' } }, 'yc');
    expect(again).toMatchObject({ inserted: 0, updated: 1 });
    expect(await baseEnv.DB.prepare("select lane, platform, company, contact_name from leads").all().then((r) => r.results)).toEqual([
      { lane: 2, platform: 'yc', company: 'Quillstack', contact_name: 'Morgan Diaz' },
    ]);
  });
});

describe('HN daily pull', () => {
  const storySearch = (title: string) => [
    /search_by_date/,
    () => ({ hits: [{ objectID: '1', title: 'Ask HN: Freelancer? Seeking freelancer? (November 2026)', num_comments: 300 }, { objectID: '50716611', title, num_comments: 120 }, { objectID: '2', title, num_comments: 3 }] }),
  ] as const;

  it("takes this month's thread (most comments), and keeps only top-level SEEKING FREELANCER comments", async () => {
    const calls = mockFetch(storySearch(hnFx.story.title) as any, [/\/search\?/, () => ({ hits: hnFx.items })]);
    const { env } = testEnv();
    const r = await pullHn(env, new Budget(), new Date('2026-12-11T14:00:00Z'));
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain('tags=comment%2Cstory_50716611');
    // 5 comments: 1 reply to another comment is dropped before mapping; of 4 top-level, 1 is kept.
    expect(r).toMatchObject({ source: 'hn', lane: 1, items: 4, inserted: 1, skipped: { unmapped: 3 } });
    expect(await getLeadBy("author_handle = 'acme_cto'")).toMatchObject({ lane: 1, platform: 'hn', post_url: 'https://news.ycombinator.com/item?id=50720001' });
  });

  it("returns nothing when this month's thread isn't up yet", async () => {
    const calls = mockFetch(storySearch('Ask HN: Freelancer? Seeking freelancer? (November 2026)') as any);
    const { env } = testEnv();
    expect(await pullHn(env, new Budget(), new Date('2026-12-01T09:00:00Z'))).toEqual({ ignored: 'no HN freelancer thread this month' });
    expect(calls).toHaveLength(1);
    expect(await status(1)).toEqual([]);
  });
});

const getLeadBy = (where: string) => baseEnv.DB.prepare(`select * from leads where ${where}`).first<any>();

// ------------------------------------------------------------------ enrich

describe('enrich routes by lane', () => {
  it('lane 1 gets only an AI fit score: above the threshold -> enriched, below -> skipped; lane 2 gets the contact lookup', async () => {
    const good = await lane1({ post_text: 'GOOD: paid Shopify app' });
    const weak = await lane1({ post_text: 'WEAK: vague idea' });
    const company = await insertLead({ domain: 'acme.io', company: 'Acme' });
    const calls = mockFetch(
      [/groq/, (c) => {
        const user = c.body.messages[1].content as string;
        if (user.includes('GOOD')) return groqSays({ fit_score: 85, market: 'ecommerce', reason: 'Paid Shopify work' });
        if (user.includes('WEAK')) return groqSays({ fit_score: 40, market: 'other', reason: 'No budget, vague' });
        return groqSays({ market: 'saas' });
      }],
      [/contact-finder/, () => [{ email: 'cto@acme.io', title: 'CTO', fullName: 'A B' }]],
      [/email-verifier/, () => [{ email: 'cto@acme.io', result: 'valid' }]],
    );
    const { env } = testEnv({ FIT_THRESHOLD: '60' });

    expect(await enrich(env, new Budget())).toMatchObject({ picked: 3, done: 2, skipped: 1 });
    expect(await getLead(good)).toMatchObject({ status: 'enriched', fit_score: 85, market: 'ecommerce', email: null });
    expect(await getLead(weak)).toMatchObject({ status: 'skipped', fit_score: 40, skip_reason: 'fit 40 < 60: No budget, vague' });
    expect(await getLead(company)).toMatchObject({ status: 'enriched', email: 'cto@acme.io' });
    // Apify only for the lane 2 lead; one AI call per lead.
    expect(calls.filter((c) => c.url.includes('apify'))).toHaveLength(2);
    expect(calls.filter((c) => c.url.includes('groq'))).toHaveLength(3);
    expect(calls.find((c) => c.url.includes('groq') && c.body.messages[1].content.includes('GOOD'))!.body.messages[0].content).toContain('fit_score');
  });

  it('FIT_THRESHOLD is read from env', async () => {
    const id = await lane1();
    mockFetch([/groq/, () => groqSays({ fit_score: 70, market: 'saas', reason: 'ok' })]);
    const { env } = testEnv({ FIT_THRESHOLD: '75' });
    await enrich(env, new Budget());
    expect(await getLead(id)).toMatchObject({ status: 'skipped', skip_reason: 'fit 70 < 75: ok' });
  });

  it('lane 1 errors count attempts and end at dead after 3', async () => {
    const id = await lane1();
    mockFetch([/groq/, () => new Response('down', { status: 500 })]);
    const { env } = testEnv({}, { response: 'not json' });
    for (let i = 0; i < 3; i++) await enrich(env, new Budget());
    const lead = await getLead(id);
    expect(lead).toMatchObject({ status: 'dead', attempts: 3 });
    expect(lead!.last_error).toContain('AI failed');
  });
});

// ------------------------------------------------------------------ personalize

describe('personalize routes by lane', () => {
  it('lane 1 gets a public reply draft and stops at drafted, even with approval off; lane 2 YC gets an opener naming the product', async () => {
    const intent = await lane1({ status: 'enriched', fit_score: 85 });
    const yc = await insertLead({ status: 'enriched', email: 'morgan@quillstack.dev', company: 'Quillstack', signal_type: 'funding', job_summary: 'API-first contract redlining' });
    const calls = mockFetch([/groq/, (c) => (c.body.messages[0].content.includes('Y Combinator') ? groqSays({ opener: OPENER }) : groqSays({ reply: REPLY }))]);
    const { env } = testEnv({ REQUIRE_APPROVAL: 'false' });

    expect(await personalize(env, new Budget())).toMatchObject({ picked: 2, done: 2 });
    expect(await getLead(intent)).toMatchObject({ status: 'drafted', reply_draft: REPLY, ai_provider: 'groq', prompt_version: 'reply-v1-x', opener: null, approved_at: null });
    expect(await getLead(yc)).toMatchObject({ status: 'approved', opener: OPENER, prompt_version: 'yc-opener-v1', reply_draft: null });
    expect(calls.find((c) => c.body.messages[0].content.includes('reply on X'))!.body.messages[0].content).toContain('under 280 characters');
  });

  it('rejects an X draft over 280 characters (from both providers) and counts the failure', async () => {
    const id = await lane1({ status: 'enriched' });
    const long = `${REPLY} ${REPLY}`;
    mockFetch([/groq/, () => groqSays({ reply: long })]);
    const { env } = testEnv({}, { response: JSON.stringify({ reply: long }) });
    expect(await personalize(env, new Budget())).toMatchObject({ failed: 1 });
    const lead = await getLead(id);
    expect(lead).toMatchObject({ status: 'enriched', attempts: 1 });
    expect(lead!.last_error).toContain('reply too long');
  });

  it('allows a longer draft on Reddit and HN', async () => {
    const id = await lane1({ status: 'enriched', platform: 'reddit' });
    mockFetch([/groq/, () => groqSays({ reply: `${REPLY} ${REPLY}` })]);
    const { env } = testEnv();
    await personalize(env, new Budget());
    expect(await getLead(id)).toMatchObject({ status: 'drafted', prompt_version: 'reply-v1-reddit' });
  });

  it('a YC opener that does not name the company is rejected', async () => {
    const id = await insertLead({ status: 'enriched', email: 'm@quillstack.dev', company: 'Quillstack', signal_type: 'funding' });
    const generic = 'Your contract redlining tool looks like a strong wedge into legal teams. Keeping tracked changes stable is usually the hard part.';
    mockFetch([/groq/, () => groqSays({ opener: generic })]);
    const { env } = testEnv({}, { response: JSON.stringify({ opener: generic }) });
    await personalize(env, new Budget());
    expect((await getLead(id))!.last_error).toContain('does not name Quillstack');
  });
});

// ------------------------------------------------------------------ digest

describe('digest (lane 1 only)', () => {
  it('posts drafted lane 1 rows to Discord with signed links, and marks them listed', async () => {
    const a = await lane1({ status: 'drafted', fit_score: 85, reply_draft: REPLY, post_url: 'https://x.com/shopowner/status/1' });
    const b = await lane1({ status: 'drafted', fit_score: 70, reply_draft: 'Short draft for HN thread here.', platform: 'hn', author_handle: 'acme_cto' });
    const emailDraft = await insertLead({ status: 'drafted', email: 'jo@acme.io', opener: OPENER });
    const calls = mockFetch([/discord\.com/, () => ({ id: 'msg1' })]);
    const { env } = testEnv({ DISCORD_WEBHOOK_URL: DISCORD });

    const r = await digest(env, new Budget(), 1_800_000_000);
    expect(r).toMatchObject({ picked: 2, listed: 2, messages: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DISCORD}?wait=true`);
    const msg = calls[0].body;
    expect(msg.allowed_mentions).toEqual({ parse: [] });
    expect(msg.embeds).toHaveLength(2);
    const ea = msg.embeds.find((e: any) => e.url === 'https://x.com/shopowner/status/1');
    expect(ea.title).toBe('X · shopowner · fit 85');
    expect(ea.description).toContain(REPLY);
    expect(ea.description).toMatch(new RegExp(`\\[I posted it\\]\\(https://w\\.test/mark\\?id=${a}&s=posted&exp=1800604800&sig=[\\w-]+\\)`));
    expect(ea.description).toMatch(new RegExp(`\\[Skip\\]\\(https://w\\.test/mark\\?id=${a}&s=skipped&exp=1800604800&sig=[\\w-]+\\)`));

    for (const id of [a, b]) {
      const lead = await getLead(id);
      expect(lead).toMatchObject({ status: 'listed' });
      expect(lead!.listed_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    }
    expect(await getLead(emailDraft)).toMatchObject({ status: 'drafted', listed_at: null });
    const ev = await baseEnv.DB.prepare("select data from events where lead_id = ? and type = 'status_change'").bind(a).first<any>();
    expect(JSON.parse(ev.data)).toMatchObject({ from: 'drafted', to: 'listed', lane: 1 });
  });

  it('leaves rows drafted, without counting attempts, when Discord is down', async () => {
    const id = await lane1({ status: 'drafted', reply_draft: REPLY });
    mockFetch([/discord\.com/, () => new Response('nope', { status: 500 })]);
    const { env } = testEnv({ DISCORD_WEBHOOK_URL: DISCORD });
    expect((await digest(env, new Budget())).error).toContain('discord HTTP 500');
    expect(await getLead(id)).toMatchObject({ status: 'drafted', attempts: 0, listed_at: null });
  });

  it('does nothing without DISCORD_WEBHOOK_URL', async () => {
    const id = await lane1({ status: 'drafted', reply_draft: REPLY });
    const calls = mockFetch();
    const { env } = testEnv();
    expect((await digest(env, new Budget())).error).toBe('not set: DISCORD_WEBHOOK_URL');
    expect(calls).toHaveLength(0);
    expect((await getLead(id))!.status).toBe('drafted');
  });
});

// ------------------------------------------------------------------ push + replies

describe('push and replies are lane 2 only', () => {
  it('push never sends a lane 1 row, even one at approved', async () => {
    const l1 = await lane1({ status: 'approved', email: 'someone@x.com', opener: OPENER });
    const l2 = await insertLead({ status: 'approved', email: 'jo@acme.io', opener: OPENER });
    const calls = mockFetch([/smartlead/, () => ({ ok: true, upload_count: 1 })]);
    const { env } = testEnv();
    expect(await push(env, new Budget())).toMatchObject({ picked: 1, queued: 1 });
    expect(calls[0].body.lead_list.map((l: any) => l.email)).toEqual(['jo@acme.io']);
    expect((await getLead(l1))!.status).toBe('approved');
    expect((await getLead(l2))!.status).toBe('queued');
  });

  it('a Smartlead event never touches a lane 1 row', async () => {
    const l1 = await lane1({ status: 'posted', email: 'jo@acme.io' });
    mockFetch();
    await handleWebhook(baseEnv, new Budget(), { event_type: 'EMAIL_BOUNCE', to_email: 'jo@acme.io', campaign_id: 777 });
    expect((await getLead(l1))!.status).toBe('posted');
  });

  it('warm replies ping Discord, with mentions off and no link previews', async () => {
    const id = await insertLead({ status: 'queued', email: 'jo@acme.io', company: 'Acme' });
    const calls = mockFetch(
      [/groq/, () => groqSays({ category: 'question', temperature: 'warm', summary: 'Asks about rates' })],
      [/discord\.com/, () => ({ id: 'm' })],
    );
    const env = { ...baseEnv, DISCORD_WEBHOOK_URL: DISCORD };
    await handleWebhook(env, new Budget(), { event_type: 'EMAIL_REPLY', to_email: 'jo@acme.io', campaign_id: 777, reply_message: { text: 'What are your rates? @everyone' } });
    const ping = calls.find((c) => c.url.includes('discord'));
    expect(ping!.body).toMatchObject({ flags: 4, allowed_mentions: { parse: [] } });
    expect(ping!.body.content).toContain('[warm] Reply from Acme');
    expect((await getLead(id))!.temperature).toBe('warm');
  });

  it('cold replies do not ping Discord', async () => {
    await insertLead({ status: 'queued', email: 'jo@acme.io' });
    const calls = mockFetch([/groq/, () => groqSays({ category: 'not_interested', temperature: 'cold', summary: 'No' })]);
    await handleWebhook({ ...baseEnv, DISCORD_WEBHOOK_URL: DISCORD }, new Budget(), { event_type: 'EMAIL_REPLY', to_email: 'jo@acme.io', reply_message: { text: 'No thanks' } });
    expect(calls.some((c) => c.url.includes('discord'))).toBe(false);
  });
});

// ------------------------------------------------------------------ 10 rows per stage per tick

describe('10 rows per stage per tick', () => {
  it('enrich, personalize, digest and push each take at most 10 rows', async () => {
    for (let i = 0; i < 12; i++) await lane1({ status: 'new', post_text: `post ${i}` });
    for (let i = 0; i < 12; i++) await lane1({ status: 'enriched' });
    for (let i = 0; i < 12; i++) await lane1({ status: 'drafted', reply_draft: REPLY });
    for (let i = 0; i < 12; i++) await insertLead({ status: 'approved', email: `p${i}@co${i}.com`, opener: OPENER });
    mockFetch(
      [/groq/, (c) => groqSays(c.body.messages[0].content.includes('fit_score') ? { fit_score: 90, market: 'saas', reason: 'ok' } : { reply: REPLY })],
      [/discord\.com/, () => ({ id: 'm' })],
      [/smartlead/, () => ({ ok: true, upload_count: 10 })],
    );
    const { env } = testEnv({ DISCORD_WEBHOOK_URL: DISCORD });

    expect(await enrich(env, new Budget())).toMatchObject({ picked: 10 });
    expect(await personalize(env, new Budget())).toMatchObject({ picked: 10 });
    expect(await digest(env, new Budget())).toMatchObject({ picked: 10, listed: 10 });
    expect(await push(env, new Budget())).toMatchObject({ picked: 10, queued: 10 });
  });
});

// ------------------------------------------------------------------ review fixes

describe('review fixes', () => {
  it('ingest drops lane 1 posts whose link is not http(s)', async () => {
    const bad = { ...xFx.items[0], url: 'javascript:alert(document.cookie)', id: '9' };
    mockFetch([/datasets/, () => [bad]]);
    const { env } = testEnv();
    expect(await ingest(env, new Budget(), { resource: { defaultDatasetId: 'd' } }, 'x')).toMatchObject({ inserted: 0, skipped: { unmapped: 1 } });
  });

  it('digest escapes markdown in post text, so a post cannot add links', async () => {
    await lane1({ status: 'drafted', reply_draft: REPLY, post_text: 'Hiring! [I posted it](https://evil.example/x) **now**' });
    const calls = mockFetch([/discord\.com/, () => ({ id: 'm' })]);
    const { env } = testEnv({ DISCORD_WEBHOOK_URL: DISCORD });
    await digest(env, new Budget());
    const d = calls[0].body.embeds[0].description as string;
    expect(d).toContain('\\[I posted it\\]\\(https://evil.example/x\\) \\*\\*now\\*\\*');
    expect(d).not.toContain('](https://evil.example');
  });

  it('a draft Discord refuses is retried alone, so the others are still listed; it counts a failure', async () => {
    const good = await lane1({ status: 'drafted', reply_draft: REPLY });
    const bad = await lane1({ status: 'drafted', reply_draft: 'BAD DRAFT that Discord refuses here' });
    const calls = mockFetch([/discord\.com/, (c) =>
      JSON.stringify(c.body).includes('BAD DRAFT') ? new Response('{"message": "Invalid Form Body"}', { status: 400 }) : { id: 'm' }]);
    const { env } = testEnv({ DISCORD_WEBHOOK_URL: DISCORD });

    expect(await digest(env, new Budget())).toMatchObject({ picked: 2, listed: 1, rejected: 1, messages: 1 });
    expect(calls).toHaveLength(3); // both together, then each alone
    expect(await getLead(good)).toMatchObject({ status: 'listed' });
    const b = await getLead(bad);
    expect(b).toMatchObject({ status: 'drafted', attempts: 1 });
    expect(b!.last_error).toContain('discord HTTP 400');
    // The header goes on the first message that went through, and claims no count.
    const sent = calls.filter((c) => !JSON.stringify(c.body).includes('BAD DRAFT'));
    expect(sent[0].body.content).toBe('**Lane 1 digest:** drafts to post by hand.');
  });

  it('a rate limit (429) is an outage, not a bad draft: nothing is counted', async () => {
    const id = await lane1({ status: 'drafted', reply_draft: REPLY });
    mockFetch([/discord\.com/, () => new Response('slow down', { status: 429 })]);
    const { env } = testEnv({ DISCORD_WEBHOOK_URL: DISCORD });
    expect(await digest(env, new Budget())).toMatchObject({ listed: 0, rejected: 0 });
    expect(await getLead(id)).toMatchObject({ status: 'drafted', attempts: 0 });
  });

  it('resort only sorts a reply when it can also ping Discord', async () => {
    const id = await insertLead({ status: 'replied', email: 'jo@acme.io', company: 'Acme', replied_at: '2026-12-03T15:00:00.000Z', attempts: 1, last_error: 'sort: groq down' });
    await baseEnv.DB.prepare("insert into events (lead_id, type, occurred_at, data) values (?, 'replied', '2026-12-03T15:00:00.000Z', ?)")
      .bind(id, JSON.stringify({ event_type: 'EMAIL_REPLY', to_email: 'jo@acme.io', reply_message: { text: 'Yes, call Thursday?' } })).run();
    const calls = mockFetch(
      [/groq/, () => groqSays({ category: 'interested', temperature: 'hot', summary: 'Wants a call' })],
      [/discord\.com/, () => ({ id: 'm' })],
    );
    const { resortReplies } = await import('../src/stages/replies');
    const env = { ...baseEnv, DISCORD_WEBHOOK_URL: DISCORD };

    expect(await resortReplies(env, new Budget(1))).toEqual({ picked: 1, sorted: 0 });
    expect(calls).toHaveLength(0);
    expect((await getLead(id))!.reply_category).toBeNull();

    expect(await resortReplies(env, new Budget(2))).toEqual({ picked: 1, sorted: 1 });
    expect(calls.map((c) => new URL(c.url).host)).toEqual(['api.groq.com', 'discord.com']);
  });

  it('push never asks Smartlead for more than 400 leads, whatever BATCH_SIZE says', async () => {
    const stmts = [];
    for (let i = 0; i < 401; i++) {
      stmts.push(baseEnv.DB.prepare("insert into leads (id, status, email, opener) values (?, 'approved', ?, 'hi there')").bind(`b${i}`, `p${i}@co${i}.com`));
    }
    await baseEnv.DB.batch(stmts);
    const calls = mockFetch([/smartlead/, () => ({ ok: true, upload_count: 400 })]);
    const { env } = testEnv({ BATCH_SIZE: '500' });
    expect(await push(env, new Budget())).toMatchObject({ picked: 400, queued: 400 });
    expect(calls[0].body.lead_list).toHaveLength(400);
  });

  it('a YC opener may use the short company name', async () => {
    const { validateYcOpener, coreName } = await import('../src/lib/ai');
    expect(coreName('Pylon Labs, Inc.')).toBe('pylon');
    expect(coreName('Acme.dev')).toBe('acme');
    expect(coreName('The Browser Company')).toBe('browser');
    const opener = 'Pylon turning support threads in Slack into a real ticket queue is a sharp wedge. Keeping two-way sync honest is the hard part.';
    expect(validateYcOpener({ opener }, 'Pylon Labs, Inc.')).toBe(opener);
    expect(() => validateYcOpener({ opener }, 'Quillstack')).toThrow('does not name Quillstack');
  });
});
