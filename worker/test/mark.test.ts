import { exports } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markUrl, MARK_TTL_SECS, verifyMark } from '../src/lib/mark';
import { baseEnv, getLead, insertLead, resetDb } from './helpers';

beforeEach(resetDb);
afterEach(() => vi.useRealTimers());

const worker = (exports as unknown as { default: Fetcher }).default;
const listed = () => insertLead({ lane: 1, status: 'listed', platform: 'x', post_url: `https://x.com/a/status/${crypto.randomUUID()}`, reply_draft: 'Draft <b>here</b>', fit_score: 80 });
const link = (id: string, s: 'posted' | 'skipped', secret = 'mark-secret', now?: number) => markUrl('https://w.test', secret, id, s, now);
const get = (url: string) => worker.fetch(new Request(url));
const post = (url: string) => worker.fetch(new Request(url, { method: 'POST' }));

describe('/mark links', () => {
  it('valid: GET only shows a confirm page; POST moves listed -> posted and sets posted_at', async () => {
    const id = await listed();
    const url = await link(id, 'posted');

    const page = await get(url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<form method="post"');
    expect(html).toContain('Draft &lt;b&gt;here&lt;/b&gt;'); // escaped
    expect((await getLead(id))!.status).toBe('listed'); // a link preview / scanner changes nothing

    const done = await post(url);
    expect(done.status).toBe(200);
    expect(await done.text()).toContain('Marked <b>posted</b>');
    const lead = await getLead(id);
    expect(lead).toMatchObject({ status: 'posted' });
    expect(lead!.posted_at).toMatch(/^\d{4}-\d\d-\d\dT/);

    // Second click: already done, no change.
    expect((await post(url)).status).toBe(409);
  });

  it('valid: skip moves listed -> skipped with a reason', async () => {
    const id = await listed();
    expect((await post(await link(id, 'skipped'))).status).toBe(200);
    expect(await getLead(id)).toMatchObject({ status: 'skipped', skip_reason: 'skipped from digest', posted_at: null });
  });

  it('tampered: changing the action, the id or the expiry, or signing with another secret, is refused', async () => {
    const id = await listed();
    const other = await listed();
    const url = new URL(await link(id, 'posted'));

    const flip = new URL(url); flip.searchParams.set('s', 'skipped');
    const swap = new URL(url); swap.searchParams.set('id', other);
    const extend = new URL(url); extend.searchParams.set('exp', String(Number(url.searchParams.get('exp')) + 3600));
    const noSig = new URL(url); noSig.searchParams.delete('sig');
    for (const bad of [flip, swap, extend, noSig, new URL(await link(id, 'posted', 'wrong-secret'))]) {
      expect((await post(String(bad))).status).toBe(403);
      expect((await get(String(bad))).status).toBe(403);
    }
    expect((await getLead(id))!.status).toBe('listed');
    expect((await getLead(other))!.status).toBe('listed');
  });

  it('expired: a link older than 7 days is refused', async () => {
    const id = await listed();
    const now = Math.floor(Date.now() / 1000);
    const old = await link(id, 'posted', 'mark-secret', now - MARK_TTL_SECS - 60);
    expect((await post(old)).status).toBe(410);
    expect((await getLead(id))!.status).toBe('listed');
    // ...and one just inside the window still works.
    expect((await post(await link(id, 'posted', 'mark-secret', now - MARK_TTL_SECS + 60))).status).toBe(200);
  });

  it('only moves lane 1 rows that are listed', async () => {
    const drafted = await insertLead({ lane: 1, status: 'drafted', post_url: 'https://x.com/a/status/2' });
    const lane2 = await insertLead({ status: 'listed', email: 'jo@acme.io' });
    expect((await post(await link(drafted, 'posted'))).status).toBe(409);
    expect((await post(await link(lane2, 'posted'))).status).toBe(404);
    expect((await getLead(drafted))!.status).toBe('drafted');
  });

  it('verifyMark checks the signature before the expiry', async () => {
    const q = new URL(await link('abc', 'posted', 'mark-secret', 0)).searchParams;
    expect(await verifyMark('mark-secret', q, 10)).toEqual({ ok: true, id: 'abc', s: 'posted' });
    expect(await verifyMark('mark-secret', q, MARK_TTL_SECS + 1)).toEqual({ ok: false, reason: 'expired' });
    q.set('sig', q.get('sig')!.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')));
    expect(await verifyMark('mark-secret', q, MARK_TTL_SECS + 1)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('needs no WEBHOOK_SECRET, and other routes still do', async () => {
    const id = await listed();
    expect((await get(await link(id, 'posted'))).status).toBe(200);
    expect((await worker.fetch(new Request('https://w.test/run', { method: 'POST' }))).status).toBe(401);
  });
});

describe('/mark page hardening', () => {
  it('sends a strict CSP and never links a non-http(s) post URL', async () => {
    const id = await insertLead({ lane: 1, status: 'listed', platform: 'x', post_url: 'javascript:alert(1)', reply_draft: 'd' });
    const res = await get(await link(id, 'posted'));
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('javascript:alert(1)'); // shown as text only
  });
});
