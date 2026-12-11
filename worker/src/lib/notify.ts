/**
 * Discord, through your own channel's webhook (DISCORD_WEBHOOK_URL): the daily
 * lane 1 digest and pings for hot/warm replies. Nothing else in this Worker
 * writes to Discord. Without the webhook URL, notify() logs instead, so a
 * missing setup never breaks the replies route.
 *
 * Text that came from strangers (posts, replies) goes into these messages, so
 * every message turns mentions off: a post saying "@everyone" pings no one.
 */
import type { Env } from '../env';
import type { Budget } from './budget';

export interface DiscordEmbed {
  title?: string;
  url?: string;
  description?: string;
  color?: number;
  footer?: { text: string };
}

export interface DiscordMessage {
  content?: string;
  embeds?: DiscordEmbed[];
  /** 4 = SUPPRESS_EMBEDS: no link previews. Don't set it on a message that has embeds. */
  flags?: number;
}

export const DISCORD_CONTENT_MAX = 2000;
export const DISCORD_EMBEDS_MAX = 10;
/** Discord's limit on all embed text in one message is 6000; keep a margin. */
export const DISCORD_EMBED_CHARS_MAX = 5500;

/** Discord answered with an error. `rejected` = it refused this message (4xx but 429): sending it again won't help. */
export class DiscordError extends Error {
  constructor(readonly status: number, body: string) {
    super(`discord HTTP ${status}: ${body.slice(0, 200)}`);
  }
  get rejected() {
    return this.status >= 400 && this.status < 500 && this.status !== 429;
  }
}

export async function postDiscord(env: Env, budget: Budget, msg: DiscordMessage): Promise<void> {
  if (!env.DISCORD_WEBHOOK_URL) throw new Error('DISCORD_WEBHOOK_URL is not set');
  const url = new URL(env.DISCORD_WEBHOOK_URL);
  url.searchParams.set('wait', 'true'); // report errors instead of a blind 204
  const res = await budget.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...msg, allowed_mentions: { parse: [] } }),
  });
  if (!res.ok) throw new DiscordError(res.status, await res.text());
}

/** A plain-text ping. Logs instead when Discord isn't set up. */
export async function notify(env: Env, budget: Budget, subject: string, text: string): Promise<'sent' | 'logged'> {
  if (!env.DISCORD_WEBHOOK_URL) {
    console.log(`[notify] ${subject}\n${text}`);
    return 'logged';
  }
  const content = `**${subject.replace(/[\r\n]+/g, ' ')}**\n${text}`;
  await postDiscord(env, budget, {
    content: content.length > DISCORD_CONTENT_MAX ? `${content.slice(0, DISCORD_CONTENT_MAX - 1)}…` : content,
    flags: 4, // reply text may hold links: no previews
  });
  return 'sent';
}
