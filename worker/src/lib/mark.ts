/**
 * Signed /mark links for the lane 1 digest. A link carries the lead id, the
 * action (posted | skipped), an expiry (unix seconds) and an HMAC-SHA256 of
 * all three with MARK_SECRET, so it can't be edited to mark a different lead,
 * flip posted to skipped, or be used after it expires.
 */
import { timingSafeEqual } from './sender';

export type MarkAction = 'posted' | 'skipped';
export const MARK_ACTIONS: readonly MarkAction[] = ['posted', 'skipped'];

/** Links stay valid for 7 days: long enough for a week of catching up. */
export const MARK_TTL_SECS = 7 * 24 * 3600;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function signMark(secret: string, id: string, s: MarkAction, exp: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`mark|${id}|${s}|${exp}`));
  return b64url(new Uint8Array(mac));
}

export async function markUrl(base: string, secret: string, id: string, s: MarkAction, nowSecs = Math.floor(Date.now() / 1000)): Promise<string> {
  const exp = nowSecs + MARK_TTL_SECS;
  const q = new URLSearchParams({ id, s, exp: String(exp), sig: await signMark(secret, id, s, exp) });
  return `${base.replace(/\/+$/, '')}/mark?${q}`;
}

export type MarkCheck = { ok: true; id: string; s: MarkAction } | { ok: false; reason: 'invalid' | 'expired' };

/** Signature first, then expiry: an edited link is 'invalid' whatever its exp says. */
export async function verifyMark(secret: string, q: URLSearchParams, nowSecs = Math.floor(Date.now() / 1000)): Promise<MarkCheck> {
  const id = q.get('id') ?? '';
  const s = q.get('s') ?? '';
  const exp = Number(q.get('exp'));
  const sig = q.get('sig') ?? '';
  if (!secret || !id || !sig || !Number.isInteger(exp) || !(MARK_ACTIONS as readonly string[]).includes(s)) return { ok: false, reason: 'invalid' };
  const expected = await signMark(secret, id, s as MarkAction, exp);
  if (!timingSafeEqual(sig, expected)) return { ok: false, reason: 'invalid' };
  if (nowSecs > exp) return { ok: false, reason: 'expired' };
  return { ok: true, id, s: s as MarkAction };
}
