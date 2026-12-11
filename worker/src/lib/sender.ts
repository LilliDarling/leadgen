/**
 * Smartlead adapter. Everything that knows Smartlead's API or webhook shape is
 * here; to switch to Instantly, write the same two functions for it.
 * Smartlead owns sending, warmup, follow-ups and unsubscribes; we only add
 * leads and read its webhooks.
 */
import type { Budget } from './budget';
import type { Lead } from './db';

const API = 'https://server.smartlead.ai/api/v1';
export const MAX_LEADS_PER_REQUEST = 400; // Smartlead allows 1,000; we stay well under

export interface AddResult {
  /** email -> Smartlead lead id, for leads Smartlead reported back. */
  ids: Map<string, string>;
  uploaded: number;
  raw: Record<string, unknown>;
}

function splitName(name: string | null) {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return { first_name: parts[0] ?? '', last_name: parts.slice(1).join(' ') };
}

/** Add leads to the campaign. The opener goes in as custom field `opener` -> {{opener}} in the template. */
export async function addLeads(budget: Budget, apiKey: string, campaignId: string, leads: Lead[]): Promise<AddResult> {
  if (leads.length > MAX_LEADS_PER_REQUEST) throw new Error(`at most ${MAX_LEADS_PER_REQUEST} leads per request`);
  const lead_list = leads.map((l) => ({
    email: l.email,
    ...splitName(l.contact_name),
    company_name: l.company ?? '',
    website: l.domain ?? '',
    location: l.location ?? '',
    linkedin_profile: l.linkedin_url ?? '',
    custom_fields: { opener: l.opener ?? '', job_title: l.job_title ?? '', title: l.contact_title ?? '' },
  }));
  const res = await budget.fetch(`${API}/campaigns/${encodeURIComponent(campaignId)}/leads?api_key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      lead_list,
      settings: {
        // never re-contact anyone Smartlead knows has unsubscribed, bounced or is blocked
        ignore_global_block_list: false,
        ignore_unsubscribe_list: false,
        ignore_community_bounce_list: false,
        ignore_duplicate_leads_in_other_campaign: false,
        return_lead_ids: true,
      },
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`smartlead add leads: HTTP ${res.status} ${text.slice(0, 200)}`);
  const raw = JSON.parse(text) as Record<string, unknown>;
  // A 200 with ok:false means the lead limit was hit; nothing should be marked queued.
  if (raw.ok === false) throw new Error(`smartlead add leads refused: ${text.slice(0, 200)}`);

  const ids = new Map<string, string>();
  const map = raw.emailToLeadIdMap as Record<string, Record<string, unknown>> | undefined;
  for (const group of Object.values(map ?? {})) {
    if (group && typeof group === 'object') for (const [email, id] of Object.entries(group)) ids.set(email.toLowerCase(), String(id));
  }
  return { ids, uploaded: Number(raw.upload_count ?? 0), raw };
}

// ---------------------------------------------------------------- webhooks

export type SenderEventType = 'sent' | 'replied' | 'bounced' | 'unsubscribed';

export interface SenderEvent {
  type: SenderEventType;
  email: string;
  campaignId: string | null;
  step: number | null;
  /** The event's own time from the payload, if it has one. */
  occurredAt: string | null;
  senderLeadId: string | null;
  replyText: string | null;
  isTest: boolean;
}

const TYPES: Record<string, SenderEventType> = {
  EMAIL_SENT: 'sent',
  EMAIL_REPLY: 'replied',
  EMAIL_BOUNCE: 'bounced',
  EMAIL_BOUNCED: 'bounced', // the docs use both spellings
  LEAD_UNSUBSCRIBED: 'unsubscribed',
};

const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/**
 * Normalize a Smartlead webhook body. Returns null for event types we don't track.
 * Field names differ between event types and between Smartlead's own docs, so
 * this reads every known spelling.
 */
export function parseWebhook(body: Record<string, unknown>): SenderEvent | null {
  const type = TYPES[String(body.event_type ?? '').toUpperCase()];
  if (!type) return null;

  const email = s(body.to_email) ?? s(body.lead_email) ?? s(body.sl_lead_email) ?? s(obj(body.lead).email);
  if (!email) throw new Error(`webhook ${body.event_type} has no lead email`);

  const reply = obj(body.reply_message);
  const time = s(body.time_replied) ?? s(body.time_sent) ?? s(body.time_bounced) ?? s(body.event_timestamp) ?? s(reply.time);
  const step = Number(body.sequence_number);

  const html = s(reply.html) ?? s(body.reply_body);
  const replyText = s(reply.text) ?? (html ? htmlToText(html) : null) ?? s(body.preview_text);

  return {
    type,
    email: email.toLowerCase(),
    campaignId: s(body.campaign_id),
    step: Number.isFinite(step) && step > 0 ? step : null,
    occurredAt: time ? toIso(time) : null,
    senderLeadId: s(body.sl_email_lead_id) ?? s(body.lead_id),
    replyText: type === 'replied' && replyText ? stripQuoted(replyText) : null,
    isTest: body.is_test === true,
  };
}

function toIso(v: string) {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '') // quoted history
    .replace(/<br\s*\/?>|<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Cut the quoted original ("On Tue, ... wrote:" / "> ...") off a plain-text reply. */
export function stripQuoted(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*On .{5,200}wrote:\s*$/i.test(line) || /^-{2,}\s*Original Message/i.test(line) || /^\s*From:\s.+@/i.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  const t = out.join('\n').trim();
  return t || text.trim();
}

/**
 * Verify a Standard Webhooks signature (Smartlead's optional signing:
 * headers webhook-id, webhook-timestamp, webhook-signature "v1,<base64>").
 */
export async function verifySignature(secret: string, headers: Headers, body: string, toleranceSecs = 300): Promise<boolean> {
  const id = headers.get('webhook-id');
  const ts = headers.get('webhook-timestamp');
  const sigs = headers.get('webhook-signature');
  if (!id || !ts || !sigs) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSecs) return false;

  const keyBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`)));
  const expected = btoa(String.fromCharCode(...mac));
  return sigs.split(' ').some((part) => {
    const [version, sig] = part.split(',');
    return version === 'v1' && !!sig && timingSafeEqual(sig, expected);
  });
}

export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}
