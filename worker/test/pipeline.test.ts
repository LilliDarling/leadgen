import { exports } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/lib/budget';
import { enrich } from '../src/stages/enrich';
import { ingest } from '../src/stages/ingest';
import { personalize } from '../src/stages/personalize';
import { push } from '../src/stages/push';
import { baseEnv, getLead, groqSays, insertLead, mockFetch, resetDb, testEnv } from './helpers';

const OPENER = 'Saw your post about moving the Shopify checkout to a headless setup. The variant-sync part is usually where those projects stall.';

beforeEach(resetDb);
afterEach(() => vi.unstubAllGlobals());

// ------------------------------------------------------------------ ingest

describe('ingest', () => {
  const items = [
    { title: 'Senior React dev (contract)', companyName: 'Acme', companyWebsite: 'https://www.Acme.io/about', description: 'Need help   with a dashboard', skills: ['React', 'TypeScript'], salary: '$80/hr', url: 'https://jobs/1', postedAt: '2026-12-01' },
    { title: 'Dupe in same run', companyName: 'Acme again', companyWebsite: 'acme.io' },
    { title: 'Linkedin-only company', companyName: 'NoSite', companyUrl: 'https://linkedin.com/company/nosite' },
    { title: 'Suppressed one', companyName: 'Blocked', companyWebsite: 'blocked.com' },
    { title: 'Node API work', companyName: 'Beta', companyWebsite: 'beta.dev', email: 'CTO@beta.dev' },
  ];

  it('maps, dedupes, skips suppressed, and lands rows as new', async () => {
    await baseEnv.DB.prepare("insert into suppression (value, reason) values ('blocked.com', 'manual')").run();
    const calls = mockFetch([/datasets\/ds1\/items/, () => items]);
    const { env } = testEnv();

    const r = await ingest(env, new Budget(), { eventType: 'ACTOR.RUN.SUCCEEDED', resource: { defaultDatasetId: 'ds1' } }, 'contract-jobs');

    expect(r).toMatchObject({ source: 'contract-jobs', items: 5, inserted: 2, updated: 0, skipped: { unmapped: 1, suppressed: 1, duplicate_in_run: 1 } });
    expect(calls).toHaveLength(1);
    const acme = await baseEnv.DB.prepare("select * from leads where domain = 'acme.io'").first<any>();
    expect(acme).toMatchObject({ status: 'new', company: 'Acme', signal_type: 'contract_post', job_summary: 'Need help with a dashboard', budget: '$80/hr', source_id: 'contract-jobs' });
    expect(JSON.parse(acme.tech_stack)).toEqual(['React', 'TypeScript']);
    expect(acme.job_posted_at).toBe('2026-12-01T00:00:00.000Z');
    const beta = await baseEnv.DB.prepare("select email from leads where domain = 'beta.dev'").first<any>();
    expect(beta.email).toBe('cto@beta.dev');
  });

  it('upserts on domain: a second run fills gaps without adding rows or moving status', async () => {
    const id = await insertLead({ domain: 'acme.io', company: 'Acme', status: 'queued' });
    mockFetch([/datasets/, () => [{ title: 'New post', companyName: 'Other name', companyWebsite: 'acme.io', salary: '$5k' }]]);
    const { env } = testEnv();
    const r = await ingest(env, new Budget(), { resource: { defaultDatasetId: 'ds2' } }, 'contract-jobs');
    expect(r).toMatchObject({ inserted: 0, updated: 1 });
    expect(await getLead(id)).toMatchObject({ status: 'queued', company: 'Acme', job_title: 'New post', budget: '$5k' });
  });

  it('ignores runs that did not succeed', async () => {
    const { env } = testEnv();
    expect(await ingest(env, new Budget(), { eventType: 'ACTOR.RUN.FAILED' }, 'contract-jobs')).toEqual({ ignored: 'event ACTOR.RUN.FAILED' });
  });
});

// ------------------------------------------------------------------ enrich

describe('enrich', () => {
  const contactRoute = [/acts\/CHANGE_ME~contact-finder/, () => [
    { companySize: '35', contacts: [
      { email: 'info@acme.io', fullName: 'Generic' },
      { email: 'pat@gmail.com', fullName: 'Off domain', title: 'CEO' },
      { email: 'sam@acme.io', fullName: 'Sam Lee', title: 'Office Manager' },
      { email: 'jo@acme.io', firstName: 'Jo', lastName: 'Park', title: 'CTO & Co-founder', linkedinUrl: 'https://linkedin.com/in/jo' },
    ] },
  ]] as const;

  it('finds the best decision-maker, verifies, labels, and moves to enriched', async () => {
    const id = await insertLead({ domain: 'acme.io', company: 'Acme', job_title: 'React dev' });
    const calls = mockFetch(
      contactRoute as any,
      [/acts\/CHANGE_ME~email-verifier/, () => [{ email: 'jo@acme.io', result: 'deliverable' }]],
      [/groq/, () => groqSays({ market: 'SaaS', company_size: '51-200', industry: 'Analytics', timezone: 'Europe/Berlin' })],
    );
    const { env } = testEnv();
    const r = await enrich(env, new Budget());
    expect(r).toMatchObject({ picked: 1, done: 1 });
    expect(calls.map((c) => c.url.split('?')[0].split('/').slice(-2).join('/'))).toEqual([
      'CHANGE_ME~contact-finder/run-sync-get-dataset-items',
      'CHANGE_ME~email-verifier/run-sync-get-dataset-items',
      'chat/completions',
    ]);
    expect(calls[0].body).toEqual({ domains: ['acme.io'], maxResults: 5 });
    expect(await getLead(id)).toMatchObject({
      status: 'enriched', email: 'jo@acme.io', contact_name: 'Jo Park', contact_title: 'CTO & Co-founder',
      linkedin_url: 'https://linkedin.com/in/jo', email_verified: 1, market: 'saas',
      company_size: '11-50', // headcount from the Actor beats the AI's guess
      industry: 'Analytics', timezone: 'Europe/Berlin', attempts: 0,
    });
  });

  it('kills leads whose email fails verification, or is catch-all', async () => {
    const bad = await insertLead({ domain: 'acme.io', email: 'jo@acme.io' });
    const risky = await insertLead({ domain: 'beta.dev', email: 'al@beta.dev' });
    mockFetch([/email-verifier/, (c) => [{ email: c.body.emails[0], status: c.body.emails[0].startsWith('jo') ? 'invalid' : 'catch_all' }]]);
    const { env } = testEnv();
    const r = await enrich(env, new Budget());
    expect(r).toMatchObject({ dead: 2 });
    expect(await getLead(bad)).toMatchObject({ status: 'dead', last_error: 'email failed verification: jo@acme.io' });
    expect(await getLead(risky)).toMatchObject({ status: 'dead', last_error: 'email is catch-all/risky: al@beta.dev' });
    const ev = await baseEnv.DB.prepare("select count(*) n from events where type = 'status_change'").first<any>();
    expect(ev.n).toBe(2);
  });

  it('retries failures and gives up after 3 attempts', async () => {
    const id = await insertLead({ domain: 'acme.io' });
    mockFetch([/apify/, () => new Response('boom', { status: 502 })]);
    const { env } = testEnv();
    await enrich(env, new Budget());
    expect(await getLead(id)).toMatchObject({ status: 'new', attempts: 1 });
    await enrich(env, new Budget());
    await enrich(env, new Budget());
    const lead = await getLead(id);
    expect(lead).toMatchObject({ status: 'dead', attempts: 3 });
    expect(lead!.last_error).toContain('HTTP 502');
  });

  it('defers leads it has no outside-call budget for, without counting a failure', async () => {
    const id = await insertLead({ domain: 'acme.io' });
    const calls = mockFetch();
    const { env } = testEnv();
    const r = await enrich(env, new Budget(2));
    expect(r).toMatchObject({ deferred: 1, failed: 0 });
    expect(calls).toHaveLength(0);
    expect(await getLead(id)).toMatchObject({ status: 'new', attempts: 0 });
  });
});

// ------------------------------------------------------------------ personalize

describe('personalize', () => {
  it('writes an opener with Groq and stops at drafted when approval is on', async () => {
    const id = await insertLead({ status: 'enriched', email: 'jo@acme.io', company: 'Acme', job_title: 'Headless Shopify' });
    const calls = mockFetch([/groq/, () => groqSays({ opener: OPENER })]);
    const { env } = testEnv();
    expect(await personalize(env, new Budget())).toMatchObject({ done: 1 });
    expect(calls[0].body.model).toBe('openai/gpt-oss-120b');
    expect(calls[0].body.messages[1].content).toContain('Headless Shopify');
    expect(await getLead(id)).toMatchObject({ status: 'drafted', opener: OPENER, ai_provider: 'groq', prompt_version: 'opener-v1-A', variant: 'A', approved_at: null });
  });

  it('falls back to Workers AI when Groq is rate limited, and auto-approves when approval is off', async () => {
    const id = await insertLead({ status: 'enriched', email: 'jo@acme.io' });
    mockFetch([/groq/, () => new Response('rate limited', { status: 429 })]);
    const { env, ai } = testEnv({ REQUIRE_APPROVAL: 'false' }, { response: `Sure! {"opener": "${OPENER}"}` });
    expect(await personalize(env, new Budget())).toMatchObject({ done: 1 });
    expect(ai.run).toHaveBeenCalledOnce();
    const lead = await getLead(id);
    expect(lead).toMatchObject({ status: 'approved', ai_provider: 'workers-ai', opener: OPENER });
    expect(lead!.approved_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('rejects openers with placeholders and counts the failure', async () => {
    const id = await insertLead({ status: 'enriched', email: 'jo@acme.io' });
    mockFetch([/groq/, () => groqSays({ opener: 'Hi {{first_name}}, I saw your post about [project] and loved it a lot.' })]);
    const { env } = testEnv({}, { response: '{"opener": "too short"}' });
    expect(await personalize(env, new Budget())).toMatchObject({ failed: 1 });
    expect(await getLead(id)).toMatchObject({ status: 'enriched', attempts: 1 });
  });

  it('approving by hand stamps approved_at and logs the change', async () => {
    const id = await insertLead({ status: 'drafted', email: 'jo@acme.io', opener: OPENER });
    await baseEnv.DB.prepare("update leads set status = 'approved' where id = ?").bind(id).run();
    expect((await getLead(id))!.approved_at).toBeTruthy();
    const ev = await baseEnv.DB.prepare("select data from events where lead_id = ? and type = 'status_change'").bind(id).first<any>();
    expect(JSON.parse(ev.data)).toMatchObject({ from: 'drafted', to: 'approved' });
  });
});

// ------------------------------------------------------------------ push

describe('push', () => {
  it('adds approved leads to the campaign with the opener custom field, and queues them', async () => {
    const a = await insertLead({ status: 'approved', email: 'jo@acme.io', contact_name: 'Jo Van Park', company: 'Acme', domain: 'acme.io', opener: OPENER });
    const b = await insertLead({ status: 'approved', email: 'al@beta.dev', domain: 'beta.dev', opener: OPENER });
    const sup = await insertLead({ status: 'approved', email: 'x@gone.com', domain: 'gone.com', opener: OPENER });
    const refused = await insertLead({ status: 'approved', email: 'bad@nope.com', domain: 'nope.com', opener: OPENER });
    await baseEnv.DB.prepare("insert into suppression (value, reason) values ('gone.com', 'manual')").run();
    const calls = mockFetch([/smartlead/, () => ({
      ok: true, upload_count: 2, invalid_emails: ['bad@nope.com'],
      emailToLeadIdMap: { newlyAddedLeads: { 'jo@acme.io': 111 }, existingLeads: { 'al@beta.dev': 222 } },
    })]);
    const { env } = testEnv();

    expect(await push(env, new Budget())).toMatchObject({ picked: 4, queued: 2, dead: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/campaigns/777/leads?api_key=sl-key');
    const jo = calls[0].body.lead_list.find((l: any) => l.email === 'jo@acme.io');
    expect(jo).toMatchObject({ first_name: 'Jo', last_name: 'Van Park', company_name: 'Acme', custom_fields: { opener: OPENER } });
    expect(calls[0].body.lead_list.map((l: any) => l.email)).not.toContain('x@gone.com');
    expect(calls[0].body.settings.ignore_unsubscribe_list).toBe(false);

    expect(await getLead(a)).toMatchObject({ status: 'queued', smartlead_id: '111', campaign_id: '777' });
    expect(await getLead(b)).toMatchObject({ status: 'queued', smartlead_id: '222' });
    expect(await getLead(sup)).toMatchObject({ status: 'dead', last_error: 'suppressed: gone.com' });
    expect((await getLead(refused))!.status).toBe('dead');
  });

  it('leaves leads approved, without counting attempts, when Smartlead is down', async () => {
    const id = await insertLead({ status: 'approved', email: 'jo@acme.io', opener: OPENER });
    mockFetch([/smartlead/, () => new Response('down', { status: 503 })]);
    const { env } = testEnv();
    expect((await push(env, new Budget())).error).toContain('503');
    expect(await getLead(id)).toMatchObject({ status: 'approved', attempts: 0 });
  });

  it('treats ok:false (lead limit hit) as a failure', async () => {
    const id = await insertLead({ status: 'approved', email: 'jo@acme.io', opener: OPENER });
    mockFetch([/smartlead/, () => ({ ok: false, is_lead_limit_exhausted: true })]);
    const { env } = testEnv();
    expect((await push(env, new Budget())).error).toContain('refused');
    expect((await getLead(id))!.status).toBe('approved');
  });

  it('stops pushing while the 7-day bounce rate is over the limit', async () => {
    await insertLead({ status: 'approved', email: 'jo@acme.io', opener: OPENER });
    const ts = new Date().toISOString();
    const stmts = [];
    for (let i = 0; i < 30; i++) stmts.push(baseEnv.DB.prepare("insert into events (type, occurred_at) values ('sent', ?)").bind(ts));
    stmts.push(baseEnv.DB.prepare("insert into events (type, occurred_at) values ('bounced', ?)").bind(ts));
    await baseEnv.DB.batch(stmts);
    const calls = mockFetch();
    const { env } = testEnv();
    const r = await push(env, new Budget());
    expect(r.paused).toContain('3.33%');
    expect(calls).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ routes + replies

const post = (path: string, body: unknown, secret = 'test-secret') => {
  const url = new URL(path, 'https://w.test');
  if (secret) url.searchParams.set('secret', secret);
  return (exports as unknown as { default: Fetcher }).default.fetch(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
};

describe('routes', () => {
  it('rejects webhooks without the secret', async () => {
    expect((await post('/replies', {}, '')).status).toBe(401);
    expect((await post('/ingest', {}, 'wrong')).status).toBe(401);
    expect((await post('/nope', {})).status).toBe(404);
  });

  it('ingest route returns 400 for an unknown source', async () => {
    const res = await post('/ingest', { resource: { defaultDatasetId: 'd', actId: 'unknown' } });
    expect(res.status).toBe(400);
  });
});

describe('replies webhook', () => {
  const sent = (step: number, time: string) => ({ event_type: 'EMAIL_SENT', to_email: 'Jo@Acme.io', campaign_id: 777, sequence_number: step, time_sent: time });

  it('logs sends, ignores duplicate deliveries, and tracks steps', async () => {
    const id = await insertLead({ status: 'queued', email: 'jo@acme.io' });
    mockFetch();
    expect(await (await post('/replies', sent(1, '2026-12-01T09:00:00Z'))).json()).toMatchObject({ result: 'logged', type: 'sent' });
    expect(await (await post('/replies', sent(1, '2026-12-01T09:00:00Z'))).json()).toMatchObject({ result: 'duplicate' });
    await post('/replies', sent(2, '2026-12-04T09:00:00Z'));
    expect(await getLead(id)).toMatchObject({
      status: 'queued', emails_sent: 2, last_step: 2,
      first_sent_at: '2026-12-01T09:00:00.000Z', last_sent_at: '2026-12-04T09:00:00.000Z',
    });
    const n = await baseEnv.DB.prepare("select count(*) n from events where type = 'sent'").first<any>();
    expect(n.n).toBe(2);
  });

  it('sorts a reply with the AI, marks the lead replied, and notifies on interest', async () => {
    const id = await insertLead({ status: 'queued', email: 'jo@acme.io', company: 'Acme', first_sent_at: '2026-12-01T09:00:00.000Z' });
    const calls = mockFetch([/groq/, () => groqSays({ category: 'interested', temperature: 'hot', summary: 'Wants a call Thursday' })]);
    const log = vi.spyOn(console, 'log');
    const res = await post('/replies', {
      event_type: 'EMAIL_REPLY', to_email: 'jo@acme.io', campaign_id: 777, sequence_number: 2,
      time_replied: '2026-12-03T15:00:00Z', sl_email_lead_id: 999,
      reply_message: { html: '<p>Yes, let&#39;s talk. Free Thursday?</p><blockquote>On Mon you wrote: old stuff</blockquote>' },
    });
    expect(res.status).toBe(200);
    expect(calls[0].body.messages[1].content).toContain("Yes, let's talk. Free Thursday?");
    expect(calls[0].body.messages[1].content).not.toContain('old stuff');
    expect(await getLead(id)).toMatchObject({
      status: 'replied', replied_at: '2026-12-03T15:00:00.000Z', reply_step: 2, reply_category: 'interested',
      temperature: 'hot', reply_summary: 'Wants a call Thursday', smartlead_id: '999',
    });
    expect(log.mock.calls.some(([m]) => String(m).includes('[notify] [hot] Reply from Acme'))).toBe(true);
    const speed = await baseEnv.DB.prepare('select avg_hours from v_speed').first<any>();
    expect(speed.avg_hours).toBe(54);
  });

  it('keeps the reply when sorting fails, and the cron re-sorts it later', async () => {
    const id = await insertLead({ status: 'queued', email: 'jo@acme.io' });
    mockFetch([/groq/, () => new Response('down', { status: 500 })]);
    const failingAi = { run: vi.fn(async () => { throw new Error('ai down'); }) };
    const { handleWebhook, resortReplies } = await import('../src/stages/replies');
    const body = { event_type: 'EMAIL_REPLY', to_email: 'jo@acme.io', campaign_id: 777, sequence_number: 1, time_replied: '2026-12-03T15:00:00Z', reply_message: { text: 'Not right now, maybe in Q2.\n\nOn Mon, Dec 1, 2026 at 9:00 AM Lil <x@y.com> wrote:\n> pitch' } };
    const out = await handleWebhook({ ...baseEnv, AI: failingAi as any }, new Budget(), body);
    expect(out).toMatchObject({ ok: true, sorted: null });
    let lead = await getLead(id);
    expect(lead).toMatchObject({ status: 'replied', reply_category: null, attempts: 1 });
    expect(lead!.last_error).toMatch(/^sort: /);

    mockFetch([/groq/, () => groqSays({ category: 'not_now', temperature: 'cold', summary: 'Maybe in Q2' })]);
    expect(await resortReplies(baseEnv, new Budget())).toEqual({ picked: 1, sorted: 1 });
    lead = await getLead(id);
    expect(lead).toMatchObject({ status: 'replied', reply_category: 'not_now', temperature: 'cold', attempts: 0, last_error: null });
  });

  it('bounces and unsubscribes end the lead and go on the suppression list', async () => {
    const a = await insertLead({ status: 'queued', email: 'jo@acme.io' });
    const b = await insertLead({ status: 'replied', email: 'al@beta.dev' });
    mockFetch();
    await post('/replies', { event_type: 'EMAIL_BOUNCE', to_email: 'jo@acme.io', campaign_id: 777, sequence_number: 1 });
    await post('/replies', { event_type: 'LEAD_UNSUBSCRIBED', lead_email: 'al@beta.dev', campaign_id: 777 });
    await post('/replies', { event_type: 'LEAD_UNSUBSCRIBED', lead_email: 'stranger@x.com', campaign_id: 777 });
    expect(await getLead(a)).toMatchObject({ status: 'bounced' });
    expect((await getLead(a))!.bounced_at).toBeTruthy();
    expect(await getLead(b)).toMatchObject({ status: 'unsubscribed' });
    const { results } = await baseEnv.DB.prepare('select value, reason from suppression order by value').all();
    expect(results).toEqual([
      { value: 'al@beta.dev', reason: 'unsubscribed' },
      { value: 'jo@acme.io', reason: 'bounced' },
      { value: 'stranger@x.com', reason: 'unsubscribed' },
    ]);
  });

  it('an "unsubscribe me" reply suppresses the lead', async () => {
    const id = await insertLead({ status: 'queued', email: 'jo@acme.io' });
    mockFetch([/groq/, () => groqSays({ category: 'unsubscribe', temperature: 'cold', summary: 'Asked to be removed' })]);
    await post('/replies', { event_type: 'EMAIL_REPLY', to_email: 'jo@acme.io', campaign_id: 777, reply_message: { text: 'Remove me from your list.' } });
    expect(await getLead(id)).toMatchObject({ status: 'unsubscribed', reply_category: 'unsubscribe' });
    expect(await baseEnv.DB.prepare("select reason from suppression where value = 'jo@acme.io'").first()).toEqual({ reason: 'unsubscribed' });
  });

  it('ignores event types it does not track, and 400s a body with no email', async () => {
    mockFetch();
    expect(await (await post('/replies', { event_type: 'EMAIL_OPEN', to_email: 'a@b.co' })).json()).toMatchObject({ result: 'ignored' });
    expect((await post('/replies', { event_type: 'EMAIL_SENT' })).status).toBe(400);
  });
});

// ------------------------------------------------------------------ whole cron tick

describe('cron', () => {
  it('runs the stages in order inside the outside-call budget', async () => {
    for (let i = 0; i < 12; i++) await insertLead({ domain: `co${i}.com`, company: `Co ${i}` });
    mockFetch(
      [/contact-finder/, (c) => [{ email: `cto@${c.body.domains[0]}`, title: 'CTO', fullName: 'A B' }]],
      [/email-verifier/, (c) => [{ email: c.body.emails[0], result: 'valid' }]],
      [/groq/, (c) => groqSays(c.body.messages[0].content.includes('label B2B') ? { market: 'saas' } : { opener: OPENER })],
      [/smartlead/, () => ({ ok: true, upload_count: 0 })],
    );
    const { runPipeline } = await import('../src/index');
    const { env } = testEnv({ REQUIRE_APPROVAL: 'false' });
    const out: any = await runPipeline(env, new Budget());
    // 10 leads x 3 calls for enrich, 10 openers, 1 push request = 41 of 45
    expect(out.enrich).toMatchObject({ picked: 10, done: 10 });
    expect(out.personalize).toMatchObject({ picked: 10, done: 10 });
    expect(out.push).toMatchObject({ queued: 10 });
    expect(out.outside_calls_left).toBe(4);
    const counts = await baseEnv.DB.prepare('select status, count(*) n from leads group by status order by status').all();
    expect(counts.results).toEqual([{ status: 'new', n: 2 }, { status: 'queued', n: 10 }]);
  });
});
