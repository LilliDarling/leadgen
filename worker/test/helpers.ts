import { env as realEnv } from 'cloudflare:workers';
import { vi } from 'vitest';
import type { Env } from '../src/env';

export const baseEnv = realEnv as unknown as Env;

export interface Call {
  url: string;
  method: string;
  body: any;
}

type Route = [match: RegExp, respond: (call: Call) => unknown | Response | Promise<unknown | Response>];

/** Stub global fetch with URL-matched handlers; returns the list of calls made. */
export function mockFetch(...routes: Route[]): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const raw = init?.body ? String(init.body) : '';
    const call: Call = { url, method: init?.method ?? 'GET', body: raw ? JSON.parse(raw) : null };
    calls.push(call);
    const route = routes.find(([re]) => re.test(url));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    const out = await route[1](call);
    return out instanceof Response ? out : Response.json(out);
  });
  return calls;
}

/** A Groq chat-completions response whose content is `obj` as JSON. */
export const groqSays = (obj: unknown) => ({ choices: [{ message: { content: JSON.stringify(obj) } }] });

export function testEnv(overrides: Partial<Env> = {}, aiResponse: unknown = { response: '{}' }) {
  const ai = { run: vi.fn(async () => aiResponse) };
  return { env: { ...baseEnv, AI: ai as unknown as Ai, ...overrides } as Env, ai };
}

export async function resetDb() {
  await baseEnv.DB.batch([
    baseEnv.DB.prepare('delete from events'),
    baseEnv.DB.prepare('delete from leads'),
    baseEnv.DB.prepare('delete from suppression'),
  ]);
}

export async function insertLead(fields: Record<string, string | number | null>) {
  const row = { id: crypto.randomUUID(), status: 'new', ...fields };
  const cols = Object.keys(row);
  await baseEnv.DB.prepare(`insert into leads (${cols.join(',')}) values (${cols.map(() => '?').join(',')})`)
    .bind(...Object.values(row))
    .run();
  return row.id as string;
}

export const getLead = (id: string) => baseEnv.DB.prepare('select * from leads where id = ?').bind(id).first<Record<string, any>>();
