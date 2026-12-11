import { describe, expect, it } from 'vitest';
import { map as hn } from '../src/lib/sources/hn';
import { map as reddit } from '../src/lib/sources/reddit';
import { htmlText, safeUrl, skipReason } from '../src/lib/sources/util';
import { map as x } from '../src/lib/sources/x';
import { map as yc } from '../src/lib/sources/yc';
import hnFx from './fixtures/hn.json';
import redditFx from './fixtures/reddit.json';
import xFx from './fixtures/x.json';
import ycFx from './fixtures/yc.json';

type Item = Record<string, unknown>;
const items = (fx: { items: unknown[] }) => fx.items as Item[];

describe('x mapper', () => {
  const [legacy, flat, retweet, seekingWork, recruiter, equity, cofounder] = items(xFx);

  it('maps the Legacy output shape', () => {
    expect(x(legacy)).toEqual({
      platform: 'x',
      signal_type: 'need_dev_post',
      author_handle: 'shopowner',
      contact_name: 'Dana Shop',
      post_url: 'https://x.com/shopowner/status/1866000000000000001',
      post_text: 'Looking for a developer to build a Shopify app that syncs inventory with our ERP. Paid project, about 4 weeks. DMs open.',
      job_posted_at: '2026-12-09T15:20:00.000Z',
    });
  });

  it('maps the flat preset, normalizing twitter.com links to x.com', () => {
    expect(x(flat)).toMatchObject({ author_handle: 'saasfounder', contact_name: 'Sam Founder', post_url: 'https://x.com/saasfounder/status/1866000000000000002' });
  });

  it('skips retweets, people seeking work, recruiters, equity-only and cofounder searches', () => {
    expect(x(retweet)).toBeNull();
    expect(x(seekingWork)).toBeNull();
    expect(x(recruiter)).toBeNull();
    expect(x(equity)).toBeNull();
    expect(x(cofounder)).toBeNull();
  });

  it('skips items with no text, handle or url', () => {
    expect(x({ text: 'Need a developer' })).toBeNull();
    expect(x({ author: { username: 'a' }, url: 'https://x.com/a/status/1' })).toBeNull();
  });
});

describe('reddit mapper', () => {
  const [post, comment, forHire, deleted, agency, unpaid] = items(redditFx);

  it('maps a post: title + body, subreddit, author, permalink', () => {
    expect(reddit(post)).toEqual({
      platform: 'reddit',
      signal_type: 'need_dev_post',
      author_handle: 'clinic_owner',
      post_url: 'https://www.reddit.com/r/forhire/comments/1hx001/hiring_nextjs_developer/',
      post_text:
        'r/forhire: [Hiring] Next.js developer to finish our booking site\n\nWe have a half-built Next.js + Supabase booking site and need someone to finish payments and the admin panel. Paid, fixed price, ~$4k.',
      job_title: '[Hiring] Next.js developer to finish our booking site',
      job_posted_at: '2026-12-10T09:15:00.000Z',
    });
  });

  it('skips comments, [For Hire] posts, deleted authors, agencies and unpaid work', () => {
    expect(reddit(comment)).toBeNull();
    expect(reddit(forHire)).toBeNull();
    expect(reddit(deleted)).toBeNull();
    expect(reddit(agency)).toBeNull();
    expect(reddit(unpaid)).toBeNull();
  });
});

describe('hn mapper', () => {
  const [freelancer, seekingWork, staffing, equity] = items(hnFx);

  it('maps a SEEKING FREELANCER comment, decoding HN html', () => {
    expect(hn(freelancer)).toEqual({
      platform: 'hn',
      signal_type: 'need_dev_post',
      author_handle: 'acme_cto',
      post_url: 'https://news.ycombinator.com/item?id=50720001',
      post_text:
        "SEEKING FREELANCER | Remote (US time zones) | Python/Django, Postgres\n\nWe're a 6-person logistics SaaS and need help moving our reporting off nightly cron jobs to a proper queue. ~3 months, paid hourly.\n\nContact: see https://acme.example/jobs",
      job_title: 'Remote (US time zones) | Python/Django, Postgres',
      location: 'Remote (US time zones)',
      job_posted_at: '2026-12-02T09:00:00.000Z',
    });
  });

  it('keeps only comments starting with SEEKING FREELANCER, and applies the skip rules', () => {
    expect(hn(seekingWork)).toBeNull();
    expect(hn(staffing)).toBeNull();
    expect(hn(equity)).toBeNull();
    expect(hn({ objectID: '1', author: 'a', comment_text: 'Great thread! SEEKING FREELANCER posts are rare.' })).toBeNull();
  });
});

describe('yc mapper (lane 2)', () => {
  const [company, job, noSite, ycOnly] = items(ycFx);

  it('maps a company, with the CEO as the contact', () => {
    expect(yc(company)).toEqual({
      platform: 'yc',
      signal_type: 'funding',
      company: 'Quillstack',
      domain: 'quillstack.dev',
      company_size: '1-10',
      industry: 'B2B / Legal',
      location: 'San Francisco, CA',
      contact_name: 'Morgan Diaz',
      contact_title: 'Co-Founder & CEO',
      linkedin_url: 'https://www.linkedin.com/in/morgandiaz',
      job_title: 'YC Fall 2026',
      job_summary: 'API-first contract redlining for legal teams — Quillstack plugs into Word and Google Docs and suggests redlines from your playbook.',
      job_url: 'https://www.ycombinator.com/companies/quillstack',
    });
  });

  it('skips job records and companies without their own website', () => {
    expect(yc(job)).toBeNull();
    expect(yc(noSite)).toBeNull();
    expect(yc(ycOnly)).toBeNull();
  });
});

describe('skip rules and html', () => {
  it('names the rule that matched', () => {
    expect(skipReason('SEEKING WORK | Remote')).toBe('seeking work');
    expect(skipReason('Hiring on behalf of our client')).toBe('recruiter or agency');
    expect(skipReason('Pay is sweat equity')).toBe('unpaid or equity-only');
    expect(skipReason('Need a developer to build a paid MVP, $5k')).toBeNull();
  });

  it('decodes entities once (no double decoding)', () => {
    expect(htmlText('a &amp;lt; b &#x2F; c<p>d')).toBe('a &lt; b / c\n\nd');
  });
});

describe('recruiter rule needs recruiter context', () => {
  it('keeps founders who are recruiting, building staffing products, or say "no recruiters"', () => {
    expect(skipReason("We're recruiting a freelance React dev for our staffing app, paid $80/h")).toBeNull();
    expect(skipReason('No recruiters or agencies please. Need a Rails dev for a paid 3-month project.')).toBeNull();
    expect(skipReason('Recruiters and agencies need not apply. Paid contract, Django.')).toBeNull();
    expect(skipReason('Paid Django contract. No recruiting agencies or staffing firms, please.')).toBeNull();
    expect(skipReason('Our law firm needs a developer to fix our client portal, paid')).toBeNull();
  });

  it('still skips recruiters, staffing firms and agencies', () => {
    expect(skipReason("I'm a tech recruiter looking for a senior Go developer")).toBe('recruiter or agency');
    expect(skipReason('Staffing agency seeking React contractors')).toBe('recruiter or agency');
    expect(skipReason('Staffing agencies welcome to send React contractors')).toBe('recruiter or agency');
    expect(skipReason('Our agency is hiring freelance devs')).toBe('recruiter or agency');
    expect(skipReason('Hiring a Node dev on behalf of a client')).toBe('recruiter or agency');
  });
});

describe('safeUrl', () => {
  it('keeps http(s) only', () => {
    expect(safeUrl('https://x.com/a/status/1')).toBe('https://x.com/a/status/1');
    expect(safeUrl('javascript:alert(1)')).toBeNull();
    expect(safeUrl('data:text/html,hi')).toBeNull();
    expect(safeUrl('/r/forhire/1')).toBeNull();
  });
});
