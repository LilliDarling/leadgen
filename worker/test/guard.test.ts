import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Budget, ForbiddenHost, isAllowedUrl } from '../src/lib/budget';
import { runDaily, runPipeline } from '../src/index';
import hnFx from './fixtures/hn.json';
import { groqSays, insertLead, mockFetch, resetDb, testEnv } from './helpers';

beforeEach(resetDb);
afterEach(() => vi.unstubAllGlobals());

describe('lane 1 only drafts: no outside call can post on X, Reddit, HN or Discord', () => {
  it('Budget.fetch refuses every host that is not on the list', async () => {
    const calls = mockFetch([/./, () => ({})]);
    for (const url of [
      'https://api.x.com/2/tweets', 'https://api.twitter.com/2/tweets', 'https://oauth.reddit.com/api/comment',
      'https://www.reddit.com/api/comment', 'https://news.ycombinator.com/comment', 'https://discord.com/api/v10/channels/1/messages',
      'https://hn.algolia.com.evil.test/api/v1/search?x', 'http://api.groq.com/openai/v1/chat/completions',
    ]) {
      await expect(new Budget().fetch(url, { method: 'POST' })).rejects.toBeInstanceOf(ForbiddenHost);
    }
    expect(calls).toHaveLength(0);
    expect(isAllowedUrl('https://discord.com/api/webhooks/1/t?wait=true')).toBe(true);
  });

  it('a full tick and a daily run, with leads in every lane-1 status, only call allowed hosts', async () => {
    for (const status of ['new', 'enriched', 'drafted', 'listed', 'posted']) {
      await insertLead({ lane: 1, status, platform: 'x', author_handle: 'a', post_url: `https://x.com/a/status/${status}`, post_text: 'Need a dev', reply_draft: 'A short draft reply here.' });
    }
    const calls = mockFetch(
      [/groq/, (c) => groqSays(c.body.messages[0].content.includes('fit_score') ? { fit_score: 90, market: 'saas', reason: 'ok' } : { reply: 'Happy to help with the Shopify sync, I have built a couple. DM me?' })],
      [/search_by_date/, () => ({ hits: [{ objectID: '50716611', title: hnFx.story.title, num_comments: 1 }] })],
      [/algolia.*\/search\?/, () => ({ hits: hnFx.items })],
      [/discord\.com\/api\/webhooks/, () => ({ id: 'm' })],
    );
    const { env } = testEnv({ DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/t' });
    vi.useFakeTimers({ now: new Date('2026-12-11T14:00:00Z'), toFake: ['Date'] });
    await runPipeline(env, new Budget());
    await runDaily(env, new Budget());
    vi.useRealTimers();
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(isAllowedUrl(c.url), c.url).toBe(true);
    expect(calls.filter((c) => c.url.includes('discord')).every((c) => c.url.startsWith('https://discord.com/api/webhooks/1/t'))).toBe(true);
  });
});

describe('allowlist details', () => {
  it('accepts versioned Discord webhook URLs', () => {
    expect(isAllowedUrl('https://discord.com/api/v10/webhooks/1/t?wait=true')).toBe(true);
    expect(isAllowedUrl('https://discord.com/api/v10/channels/1/messages')).toBe(false);
  });

  it('never puts the path in its error: a webhook path is its token', async () => {
    const err = await new Budget().fetch('https://evil.example/api/webhooks/123/SECRET-TOKEN').catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenHost);
    expect(err.message).toBe('outside call to a URL that is not allowed, on evil.example');
    expect(err.message).not.toContain('SECRET-TOKEN');
  });
});
