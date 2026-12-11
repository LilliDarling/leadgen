# Lead gen pipeline Worker

One Cloudflare Worker and one D1 database, on the free Workers plan. Two lanes share the `leads` table (`leads.lane`):

- **Lane 1 (intent):** people publicly asking for a developer on X, Reddit and Hacker News. The AI scores fit and drafts a short public reply. A daily Discord digest lists the drafts, and **you post the replies by hand**. Nothing in this Worker can post, reply or DM on X, Reddit, HN or Discord: outside calls only reach Apify, Groq, Smartlead, the read-only HN search API and your own Discord webhook (`src/lib/budget.ts`).
- **Lane 2 (cold email):** newly funded YC startups (and the `contract-jobs` source) → founder email → Smartlead campaign.

```
Lane 1   Apify (x, reddit) ─webhook─▶ /ingest ─┐
         daily cron: HN thread ────────────────┴▶ new ─▶ enrich (fit score) ─▶ enriched ─▶ personalize (reply draft) ─▶ drafted
                                                         └─ below FIT_THRESHOLD ─▶ skipped
         daily cron: digest to Discord ─▶ listed ─(you post it, click "I posted it")─▶ posted ─(by hand)─▶ replied
                                                └─(click "Skip")─▶ skipped

Lane 2   Apify (yc, contract-jobs) ─webhook─▶ /ingest ─▶ new ─▶ enrich (email + verify) ─▶ enriched ─▶ personalize (opener) ─▶ drafted
         ─(you approve, or REQUIRE_APPROVAL=false)─▶ approved ─▶ push ─▶ queued
         Smartlead ─webhook─▶ /replies ─▶ replied | bounced | unsubscribed       (hot/warm replies ping Discord)
```

Two crons:

- **`*/15 * * * *`** runs enrich, personalize and push in that order, 10 rows each (both lanes together, oldest first), then retries any replies the AI couldn't sort.
- **`0 14 * * *`** (daily, UTC) pulls this month's HN "Freelancer? Seeking freelancer?" thread, then sends the lane 1 digest (up to 10 drafts).

A row that fails stays where it is and is retried on the next tick (`attempts` + 1, reason in `last_error`). After 3 failures it becomes `dead`. Every status change is written to `events` by a SQL trigger, including changes you make by hand.

## Layout

| Path | What it is |
| --- | --- |
| `src/index.ts` | Routes (`/ingest`, `/replies`, `/run`, `/mark`) and the two crons |
| `src/stages/ingest.ts` | Apify webhook and the daily HN pull → `new`, with the source's lane |
| `src/stages/enrich.ts` | Lane 1: AI fit score. Lane 2: email finder (`findContact`), verifier, AI label |
| `src/stages/personalize.ts` | Lane 1: reply draft. Lane 2: email opener |
| `src/stages/digest.ts` | Daily Discord digest (lane 1), and the `/mark` confirm page |
| `src/stages/push.ts`, `replies.ts` | Smartlead in and out (lane 2 only) |
| `src/lib/db.ts` | D1 helpers and status moves |
| `src/lib/ai.ts` | Groq (`openai/gpt-oss-120b`) first, Workers AI on error or 429. All prompts and their versions |
| `src/lib/sender.ts` | Smartlead adapter |
| `src/lib/notify.ts` | Discord webhook |
| `src/lib/mark.ts` | HMAC-signed `/mark` links |
| `src/lib/budget.ts` | Outside-call counter (45 per run) and the host allowlist |
| `src/lib/sources/` | One mapper per source (`x`, `reddit`, `hn`, `yc`, `contract-jobs`), plus the lane 1 skip rules in `util.ts` |
| `migrations/` | Schema, triggers and report views. `0003_two_lanes.sql` adds the lanes |

## Setup

```sh
cd worker
npm install
npx wrangler login
cp .dev.vars.example .dev.vars   # fill in APIFY_TOKEN, GROQ_API_KEY, SMARTLEAD_*, DISCORD_WEBHOOK_URL
npm run setup
```

`npm run setup` can be run again safely. It does the following:

1. Finds or creates the `leadgen` D1 database and writes its id into `wrangler.toml`.
2. Applies the migrations.
3. Deploys the Worker.
4. Uploads the filled-in values from `.dev.vars` as secrets. It generates `WEBHOOK_SECRET` and `MARK_SECRET` if they're empty, sets `PUBLIC_URL` from the deploy if it's empty, and `REQUIRE_APPROVAL` defaults to `true`.
5. Prints the webhook URLs to paste into Apify and Smartlead.

Commit the `database_id` change it makes. `.dev.vars` is gitignored.

**CI** (`.github/workflows/ci.yml`) runs the typecheck and tests on every push and PR.

Each push to `main` also runs `npm run setup` with values from the repo's Actions settings: secrets for keys (including `MARK_SECRET` and `DISCORD_WEBHOOK_URL`), and variables for `SMARTLEAD_CAMPAIGN_ID`, `REQUIRE_APPROVAL`, `FIT_THRESHOLD` and `PUBLIC_URL`. So once those are set in GitHub, a merge deploys everything. The deploy job is skipped until the `CLOUDFLARE_API_TOKEN` secret exists.

Then set the Actors:

- `CONTACT_ACTOR` / `CONTACT_ACTOR_INPUT` in `wrangler.toml`: finds people and work emails for a domain (lane 2). The input is a JSON template: `{{domain}}`, `{{company}}`, `{{email}}` and `{{name}}` (the founder's name, for YC) are filled in.
- `VERIFY_ACTOR` / `VERIFY_ACTOR_INPUT`: verifies one email.
- The `sources` table holds each source's lane, Actor ID and input (`x`, `reddit`, `yc` and `contract-jobs`; `hn` has no Actor). Copy each `actor_input` into a scheduled Apify task for that Actor, and change it in both places when you change it. Keep each run's max items at 300 or less (that's all `/ingest` reads per run). The `yc` input asks for the `Fall 2026` batch: update it each batch.

  ```sql
  select id, lane, apify_actor, actor_input from sources;
  update sources set apify_actor = 'user~actor' where id = 'contract-jobs';
  ```

The mappers in `src/lib/sources/` and the contact parsing in `stages/enrich.ts` were written from each Actor's docs. Run each Actor once, look at one output item, and check it against the fixture in `test/fixtures/`.

### Webhooks

- **Apify:** on each Actor task (`x`, `reddit`, `yc`, `contract-jobs`), add a webhook for *Run succeeded* pointing to
  `https://<worker>/ingest?source=<source id>&secret=<WEBHOOK_SECRET>`
  and keep the default payload template.
- **Smartlead:** add a webhook for `EMAIL_SENT`, `EMAIL_REPLY`, `EMAIL_BOUNCE` and `LEAD_UNSUBSCRIBED` pointing to
  `https://<worker>/replies?secret=<WEBHOOK_SECRET>`.
  Smartlead can't send custom headers, which is why the secret goes in the URL. If you also turn on Smartlead's webhook signing, set `SMARTLEAD_SIGNING_SECRET` (`whsec_...`) and the signature is checked too.
- **Template:** the opener is the custom field `opener`, so use `{{opener}}` in step 1. `job_title` and `title` are sent as custom fields as well.

### Discord

Create a webhook in the channel you want the digest in (Channel settings → Integrations → Webhooks) and set it as `DISCORD_WEBHOOK_URL`. It gets:

- **The daily lane 1 digest:** for each draft, the post link, fit score, the draft reply, and two links: *I posted it* and *Skip*. A link opens a confirm page, and the button on that page makes the change, so Discord's link checker or a mail scanner opening the URL changes nothing. Links are signed with `MARK_SECRET` and expire after 7 days. Changing `MARK_SECRET` breaks every link already sent.
- **Pings for hot and warm Smartlead replies.**

Messages turn mentions off, so a post or reply containing `@everyone` pings no one. Without `DISCORD_WEBHOOK_URL` there is no digest, and reply pings go to the Worker logs (`npx wrangler tail`).

## Day to day

```sh
q() { npx wrangler d1 execute leadgen --remote --command "$1"; }

# Lane 1
q "select id, platform, fit_score, post_url, reply_draft from leads where lane = 1 and status in ('drafted','listed')"
q "update leads set status = 'replied' where id = '…'"           # they answered your reply; replied_at is set automatically
q "insert into suppression (value, reason) values ('x:somehandle', 'manual')"   # never list this author again
q "select status, skip_reason, count(*) from leads where lane = 1 group by 1, 2"

# Lane 2
q "select id, company, contact_name, opener from leads where lane = 2 and status = 'drafted'"
q "update leads set status = 'approved' where id in ('…', '…')"   # approved_at is set automatically
q "update leads set status = 'dead', last_error = 'rejected draft' where id = '…'"
q "insert into suppression (value, reason) values ('competitor.com', 'manual')"

# Both
q "update leads set stage = 'call_booked', call_at = '2026-12-20T15:00:00Z' where id = '…'"
q "select * from v_funnel"     # by lane first; also v_prompts, v_steps, v_speed, v_health
q "select lane, status, last_error, count(*) from leads group by 1, 2, 3"
```

In the reports, **reached** means we posted a reply (lane 1, `posted_at`) or the first email went out (lane 2, `first_sent_at`), and the reply rate is replies over reached.

To run a cron tick now instead of waiting, use `curl -X POST "https://<worker>/run?secret=<WEBHOOK_SECRET>"`. Add `&daily=1` for the HN pull and digest. Locally, use `npm run dev` and then `curl "http://localhost:8787/__scheduled"` for a tick, or `curl "http://localhost:8787/__scheduled?cron=0+14+*+*+*"` for the daily jobs. `npm run dev` needs `wrangler login`, because the AI binding always runs on Cloudflare. To run without logging in, use `npm run dev:local` (with a local D1 from `npm run db:migrate:local`). Everything works except Workers AI, so with no `GROQ_API_KEY` the AI calls fail and are retried, as they would be in production.

To get past the lane 2 approval step, set `REQUIRE_APPROVAL` to `false`. Lane 2 drafts then go straight to `approved`. Lane 1 drafts always wait for you. Keep approval on until you have read a good number of openers: the prompts include text from the companies themselves (YC descriptions, job posts), so a description written to steer the AI could change what an auto-approved email says. The checks block links, brackets and placeholders, not wording.

## Guardrails built in

- **Lane 1 never posts.** Every outside call goes through `Budget.fetch`, which only allows Apify, Groq, Smartlead, the HN Algolia search API and Discord *webhooks*. There is no code path to the X, Reddit or HN write APIs, and a test (`test/guard.test.ts`) checks every call a full tick and a daily run make.
- **Lane 1 skip rules.** Mappers drop posts from people seeking work (`SEEKING WORK`, `[For Hire]`, "available for hire"…), recruiters, agencies and staffing firms, and unpaid or equity-only work, before the AI sees them. They're keyword rules (`src/lib/sources/util.ts`), so the AI fit score is the second filter.

- **Call limit.** Each run counts its outside calls and stops at 45, under the free plan's limit of 50. Each stage takes at most 10 rows per run (`BATCH_SIZE`). A lead is only started if there is budget to finish it. A lead that is put off this way isn't counted as a failure. D1 and Workers AI are bindings, so they don't count.
- **Suppression.** The suppression list holds emails, domains and lane 1 authors (`<platform>:<handle>`, e.g. `x:janedoe`). Emails and domains are checked at ingest, at enrich (on the email that was found) and at push. Authors are checked at ingest. Bounces, unsubscribes and "remove me" replies are added to it.
- **Email checks.** Only verified emails on the company's own domain go out. Generic inboxes (`info@`, `hello@`…) are skipped. Catch-all addresses are dropped unless `ALLOW_RISKY_EMAILS=true`.
- **Bounce rate.** Push stops adding leads while the 7-day bounce rate is over `MAX_BOUNCE_PCT` (3%). This needs at least 20 sends in that window. Pausing the campaign itself is still done in Smartlead.
- **Smartlead and Discord outages.** If Smartlead is down, approved leads wait. If Discord is down, drafts stay `drafted` for the next digest. Neither uses up their 3 attempts.
- **Duplicate webhooks.** Duplicate Smartlead webhooks are dropped using `events.dedupe_key`. If processing fails, the event row is removed, so Smartlead's retry still gets through.

## Adding a lead source

1. Write `src/lib/sources/<id>.ts` exporting `map`, a `Mapper`. It returns a `LeadInput`, or `null` to skip the item. Lane 1 mappers should call `skipReason(text)`.
2. Register it in `src/lib/sources/index.ts`.
3. Add the source row, with its lane:

   ```sql
   insert into sources (id, lane, apify_actor, actor_input) values ('<id>', 1, 'user~actor', '{...}')
   ```

4. Add an Apify webhook pointing to `/ingest?source=<id>&secret=…`.

## Tests

```sh
npm test          # runs in the Workers runtime against a local D1 with the real migrations
npm run typecheck
node scripts/mutation-check.mjs   # breaks each requirement's code in turn and checks a test fails
```

`test/migration.test.ts` applies `0001` and `0002` to an empty database, adds data, then applies `0003` and checks that every row survived.
