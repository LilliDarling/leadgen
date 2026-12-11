import { afterEach, describe, expect, it, vi } from 'vitest';
import { ask, scoreFit } from '../src/lib/ai';
import { Budget } from '../src/lib/budget';
import type { Lead } from '../src/lib/db';
import { groqSays, mockFetch, testEnv } from './helpers';

afterEach(() => vi.unstubAllGlobals());

const prompt = { system: 'Answer JSON {"n": number}', user: 'go', maxTokens: 10 };
const validate = (o: Record<string, unknown>) => {
  if (typeof o.n !== 'number') throw new Error('n missing');
  return o.n;
};

describe('Groq first, Workers AI on error or 429', () => {
  it('uses Groq (gpt-oss-120b) when it answers, and never calls Workers AI', async () => {
    const calls = mockFetch([/api\.groq\.com/, () => groqSays({ n: 1 })]);
    const { env, ai } = testEnv({}, { response: '{"n": 2}' });
    expect(await ask(env, new Budget(), prompt, validate)).toEqual({ value: 1, provider: 'groq' });
    expect(calls[0].body.model).toBe('openai/gpt-oss-120b');
    expect(ai.run).not.toHaveBeenCalled();
  });

  it('falls back on 429', async () => {
    mockFetch([/groq/, () => new Response('rate limited', { status: 429 })]);
    const { env, ai } = testEnv({}, { response: '{"n": 2}' });
    expect(await ask(env, new Budget(), prompt, validate)).toEqual({ value: 2, provider: 'workers-ai' });
    expect(ai.run).toHaveBeenCalledOnce();
  });

  it('falls back on a 5xx, a network error, and an unusable answer', async () => {
    for (const respond of [() => new Response('x', { status: 503 }), () => Promise.reject(new TypeError('network down')), () => groqSays({ wrong: true })]) {
      mockFetch([/groq/, respond]);
      const { env, ai } = testEnv({}, { response: '{"n": 2}' });
      expect(await ask(env, new Budget(), prompt, validate)).toEqual({ value: 2, provider: 'workers-ai' });
      expect(ai.run).toHaveBeenCalledOnce();
    }
  });

  it('goes straight to Workers AI when there is no Groq key or no outside-call budget left', async () => {
    const calls = mockFetch();
    for (const [overrides, budget] of [[{ GROQ_API_KEY: undefined }, new Budget()], [{}, new Budget(0)]] as const) {
      const { env } = testEnv(overrides, { response: '{"n": 2}' });
      expect((await ask(env, budget, prompt, validate)).provider).toBe('workers-ai');
    }
    expect(calls).toHaveLength(0);
  });

  it('fails with both errors when both providers fail', async () => {
    mockFetch([/groq/, () => new Response('down', { status: 500 })]);
    const { env } = testEnv({}, { response: 'nope' });
    await expect(ask(env, new Budget(), prompt, validate)).rejects.toThrow(/groq HTTP 500.*\|.*not JSON/);
  });

  it('scoreFit validates the score range', async () => {
    mockFetch([/groq/, () => groqSays({ fit_score: 140, market: 'saas', reason: 'x' })]);
    const { env } = testEnv({}, { response: '{"fit_score": "72", "market": "Real Estate", "reason": "ok"}' });
    expect(await scoreFit(env, new Budget(), { post_text: 'p' } as Lead)).toEqual({ value: { fit_score: 72, market: 'real_estate', reason: 'ok' }, provider: 'workers-ai' });
  });
});
