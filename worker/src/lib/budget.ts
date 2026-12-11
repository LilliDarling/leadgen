/**
 * Every outside call goes through Budget.fetch, which does two things:
 *
 * 1. Counts calls so one invocation stays under the Workers free plan limit of
 *    50 subrequests. D1 and Workers AI are bindings and do not count. Stages
 *    check `has(n)` before starting a lead, so a lead is never left half done
 *    because the budget ran out mid-way.
 * 2. Only lets calls through to the services this Worker is meant to talk to.
 *    Nothing here can post, reply or DM on X, Reddit or HN: their hosts are not
 *    on the list. Discord is reachable only through a webhook URL, so the only
 *    Discord channel it can write to is yours (DISCORD_WEBHOOK_URL).
 */
const ALLOWED: RegExp[] = [
  /^https:\/\/api\.apify\.com\//,
  /^https:\/\/api\.groq\.com\//,
  /^https:\/\/server\.smartlead\.ai\//,
  /^https:\/\/hn\.algolia\.com\/api\/v1\/search(_by_date)?\?/, // read-only search
  /^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/(v\d+\/)?webhooks\//,
];

export const isAllowedUrl = (url: string) => ALLOWED.some((re) => re.test(url));

export class Budget {
  private used = 0;
  constructor(readonly limit = 45) {} // a little headroom under 50

  has(n = 1) {
    return this.used + n <= this.limit;
  }

  get remaining() {
    return this.limit - this.used;
  }

  async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
    const url = String(input);
    if (!isAllowedUrl(url)) throw new ForbiddenHost(url);
    if (!this.has(1)) throw new BudgetExhausted();
    this.used++;
    return fetch(url, init);
  }
}

export class BudgetExhausted extends Error {
  constructor() {
    super('outside-call budget for this run is used up');
  }
}

/**
 * Names only the host: a URL's path can be a secret (a Discord webhook path is
 * its token), and this message ends up in leads.last_error and the logs.
 */
export class ForbiddenHost extends Error {
  constructor(url: string) {
    let host = 'an invalid URL';
    try {
      host = new URL(url).host;
    } catch {}
    super(`outside call to a URL that is not allowed, on ${host}`);
  }
}
