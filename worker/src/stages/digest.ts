/**
 * digest — daily cron. Lane 1 only: drafted -> listed.
 * Posts up to 10 drafted replies to your Discord channel, each with the post
 * link, fit score, the draft, and two signed links: "posted" and "skip".
 * You post the reply yourself, then click one of the links.
 *
 * /mark — those links. GET only shows a confirm page; the button on it sends a
 * POST, which moves listed -> posted (posted_at) or listed -> skipped. So
 * Discord's or a mail scanner's link checker opening the URL changes nothing.
 * The links are also inside embeds, which Discord doesn't preview.
 */
import { batchSize, type Env } from '../env';
import type { Budget } from '../lib/budget';
import { errorText, fail, move, moveStmt, now, pick, skip, type Lead } from '../lib/db';
import { markUrl, verifyMark, type MarkAction } from '../lib/mark';
import { DISCORD_EMBED_CHARS_MAX, DISCORD_EMBEDS_MAX, DiscordError, postDiscord, type DiscordEmbed } from '../lib/notify';
import { safeUrl } from '../lib/sources/util';

export interface DigestResult {
  picked: number;
  listed: number;
  messages: number;
  deferred: number;
  /** Drafts Discord refused even on their own: attempts + 1, dead after 3. */
  rejected: number;
  error?: string;
}

const PLATFORM: Record<string, string> = { x: 'X', reddit: 'Reddit', hn: 'Hacker News' };

export async function digest(env: Env, budget: Budget, nowSecs = Math.floor(Date.now() / 1000)): Promise<DigestResult> {
  const missing = (['DISCORD_WEBHOOK_URL', 'MARK_SECRET', 'PUBLIC_URL'] as const).filter((k) => !env[k]);
  if (missing.length) return { picked: 0, listed: 0, messages: 0, deferred: 0, rejected: 0, error: `not set: ${missing.join(', ')}` };

  const leads = await pick(env.DB, 'drafted', batchSize(env), 1);
  const r: DigestResult = { picked: leads.length, listed: 0, messages: 0, deferred: 0, rejected: 0 };
  if (!leads.length) return r;

  const entries: { lead: Lead; embed: DiscordEmbed; size: number }[] = [];
  for (const lead of leads) {
    const embed = await embedFor(env, lead, nowSecs);
    entries.push({ lead, embed, size: (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.footer?.text.length ?? 0) });
  }

  // As few messages as Discord's limits allow: 10 embeds, ~6000 characters.
  const chunks: (typeof entries)[] = [];
  for (const e of entries) {
    const last = chunks.at(-1);
    if (last && last.length < DISCORD_EMBEDS_MAX && last.reduce((n, x) => n + x.size, 0) + e.size <= DISCORD_EMBED_CHARS_MAX) last.push(e);
    else chunks.push([e]);
  }

  // A message Discord refuses (4xx) is split and each draft sent on its own, so
  // one bad draft can't hold back the others; that draft then counts a failure.
  // An outage (5xx, 429, network) counts nothing: the drafts go out next time.
  let headerSent = false;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (!budget.has(1)) {
      r.deferred += chunk.length;
      continue;
    }
    try {
      await postDiscord(env, budget, {
        content: headerSent ? undefined : '**Lane 1 digest:** drafts to post by hand.',
        embeds: chunk.map((c) => c.embed),
      });
    } catch (e) {
      if (e instanceof DiscordError && e.rejected) {
        if (chunk.length > 1) {
          chunks.push(...chunk.map((c) => [c]));
        } else {
          console.warn(`[digest] Discord refused lead ${chunk[0].lead.id}: ${errorText(e)}`);
          await fail(env.DB, chunk[0].lead.id, 'drafted', `digest: ${errorText(e)}`);
          r.rejected++;
        }
        continue;
      }
      r.error = errorText(e);
      console.warn(`[digest] ${r.error}`);
      const ts = now();
      await env.DB.batch(chunk.map((c) => env.DB.prepare('update leads set last_error = ?, updated_at = ? where id = ?').bind(`digest: ${r.error}`, ts, c.lead.id)));
      continue;
    }
    headerSent = true;
    r.messages++;
    const ts = now();
    const res = await env.DB.batch(chunk.map((c) => moveStmt(env.DB, c.lead.id, 'drafted', 'listed', { listed_at: ts })));
    r.listed += res.filter((x) => x.meta.changes > 0).length;
  }
  return r;
}

/** Escape Discord markdown, so post text can't add links or formatting to the digest. */
export const escapeMarkdown = (s: string) => s.replace(/[\\`*_~|>#<\[\]()-]/g, '\\$&');

/** A URL safe to put inside a markdown link: http(s) only, no parentheses or spaces. */
const linkUrl = (url: string | null | undefined) => safeUrl(url)?.replace(/\(/g, '%28').replace(/\)/g, '%29') ?? null;

async function embedFor(env: Env, lead: Lead, nowSecs: number): Promise<DiscordEmbed> {
  const [posted, skipped] = await Promise.all(
    (['posted', 'skipped'] as const).map((s) => markUrl(env.PUBLIC_URL!, env.MARK_SECRET!, lead.id, s, nowSecs)),
  );
  const draft = (lead.reply_draft ?? '').replace(/`/g, "'");
  const quote = escapeMarkdown((lead.post_text ?? '').replace(/\s+/g, ' ').slice(0, 300));
  const postUrl = linkUrl(lead.post_url);
  return {
    title: `${PLATFORM[lead.platform ?? ''] ?? lead.platform} · ${lead.author_handle ?? 'unknown'} · fit ${lead.fit_score ?? '?'}`.slice(0, 256),
    url: postUrl ?? undefined,
    description: [
      `> ${quote}${(lead.post_text?.length ?? 0) > 300 ? '…' : ''}`,
      '',
      `**Draft reply** (${draft.length} chars):`,
      '```',
      draft,
      '```',
      [postUrl && `[Open post](${postUrl})`, `[I posted it](${posted})`, `[Skip](${skipped})`].filter(Boolean).join(' · '),
    ].join('\n'),
    footer: { text: `lead ${lead.id}` },
  };
}

// ---------------------------------------------------------------- /mark

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<meta name="robots" content="noindex"><title>${esc(title)}</title>` +
      `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem}` +
      `blockquote{white-space:pre-wrap;border-left:3px solid #ccc;margin:1rem 0;padding-left:1rem}` +
      `button{font:inherit;padding:.6rem 1.2rem;cursor:pointer}</style></head>` +
      `<body><h1>${esc(title)}</h1>${body}</body></html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        // No scripts at all; the only thing the page does is post its own form back.
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      },
    },
  );
}

const VERB: Record<MarkAction, string> = { posted: 'Mark as posted', skipped: 'Skip this lead' };

/** GET: check the link and show a confirm button. POST: make the move. */
export async function handleMark(env: Env, req: Request, nowSecs = Math.floor(Date.now() / 1000)): Promise<Response> {
  if (!env.MARK_SECRET) return page(500, 'Not set up', '<p>MARK_SECRET is not set.</p>');
  const url = new URL(req.url);
  const check = await verifyMark(env.MARK_SECRET, url.searchParams, nowSecs);
  if (!check.ok) {
    return check.reason === 'expired'
      ? page(410, 'Link expired', '<p>This link is more than 7 days old. Change the status in D1 instead.</p>')
      : page(403, 'Invalid link', '<p>This link is not valid.</p>');
  }

  const lead = await env.DB.prepare('select * from leads where id = ? and lane = 1').bind(check.id).first<Lead>();
  if (!lead) return page(404, 'Not found', '<p>No lane 1 lead with this id.</p>');
  if (lead.status !== 'listed') return page(409, 'Already done', `<p>This lead is already <b>${esc(lead.status)}</b>.</p>`);

  if (req.method === 'GET') {
    return page(
      200,
      VERB[check.s],
      `<p>${safeUrl(lead.post_url) ? `<a href="${esc(safeUrl(lead.post_url))}" rel="noreferrer">${esc(lead.post_url)}</a>` : esc(lead.post_url)} · fit ${esc(lead.fit_score)}</p>` +
        `<blockquote>${esc(lead.reply_draft)}</blockquote>` +
        `<form method="post" action="${esc(url.pathname + url.search)}"><button type="submit">${VERB[check.s]}</button></form>`,
    );
  }

  const moved =
    check.s === 'posted'
      ? await move(env.DB, lead.id, 'listed', 'posted', { posted_at: now() })
      : await skip(env.DB, lead.id, 'listed', 'skipped from digest');
  if (!moved) return page(409, 'Already done', '<p>Someone marked this lead a moment ago.</p>');
  return page(200, 'Done', `<p>Marked <b>${check.s}</b>. You can close this tab.</p>`);
}
