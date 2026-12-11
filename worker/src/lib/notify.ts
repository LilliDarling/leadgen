/**
 * Emails NOTIFY_EMAIL about interested replies, through Cloudflare Email
 * Routing's send_email binding. Without the binding it logs instead, so a
 * missing setup never breaks the replies route.
 */
import { EmailMessage } from 'cloudflare:email';
import type { Env } from '../env';

export async function notify(env: Env, subject: string, text: string): Promise<'sent' | 'logged'> {
  if (!env.NOTIFY || !env.NOTIFY_EMAIL || !env.NOTIFY_FROM) {
    console.log(`[notify] ${subject}\n${text}`);
    return 'logged';
  }
  const raw = [
    `From: Lead pipeline <${env.NOTIFY_FROM}>`,
    `To: ${env.NOTIFY_EMAIL}`,
    `Subject: ${subject.replace(/[\r\n]+/g, ' ')}`,
    `Message-ID: <${crypto.randomUUID()}@${env.NOTIFY_FROM.split('@')[1]}>`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    text,
  ].join('\r\n');
  await env.NOTIFY.send(new EmailMessage(env.NOTIFY_FROM, env.NOTIFY_EMAIL, raw));
  return 'sent';
}
