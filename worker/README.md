# Lead gen pipeline Worker

One Cloudflare Worker and one D1 database. Apify finds leads, the AI writes the opener, and Smartlead sends.

```
Apify ──webhook──▶ /ingest ─▶ new ─▶ enrich ─▶ enriched ─▶ personalize ─▶ drafted ─(you approve)─▶ approved ─▶ push ─▶ queued
                                                                                                                       │
Smartlead ──webhook──▶ /replies ─▶ replied | bounced | unsubscribed ◀───────────────────────────────────────────────────┘
```

The cron (`*/15 * * * *`) runs enrich, personalize and push in that order, 10 rows each, then retries any replies the AI couldn't sort. A row that fails stays where it is and is retried on the next tick. After 3 failures it becomes `dead`, with the reason in `last_error`.

## Layout

| Path | What it is |
| --- | --- |
| `src/index.ts` | Routes (`/ingest`, `/replies`, `/run`) and the cron runner |
| `src/stages/*.ts` | One file per stage |
| `src/lib/db.ts` | D1 helpers and status moves |
| `src/lib/ai.ts` | Groq first, then Workers AI as fallback. Also all prompts, including the opener A/B variants and `PROMPT_VERSION` |
| `src/lib/sender.ts` | Smartlead adapter: adding leads and parsing webhooks. To switch to Instantly, replace this file. |
| `src/lib/apify.ts` | Apify dataset and run-sync calls |
| `src/lib/notify.ts` | Emails about interested replies |
| `src/lib/sources/` | One mapper per lead source, registered in `index.ts` |
| `migrations/` | Schema, the triggers that log every status and stage change, and the report views |

## Setup

```sh
cd worker
npm install
npx wrangler login
cp .dev.vars.example .dev.vars   # fill in APIFY_TOKEN, GROQ_API_KEY, SMARTLEAD_*, NOTIFY_EMAIL
npm run setup
```

`npm run setup` can be run again safely. It does the following:

1. Finds or creates the `leadgen` D1 database and writes its id into `wrangler.toml`.
2. Applies the migrations.
3. Deploys the Worker.
4. Uploads the filled-in values from `.dev.vars` as secrets. It generates `WEBHOOK_SECRET` if that's empty, and `REQUIRE_APPROVAL` defaults to `true`.
5. Prints the webhook URLs to paste into Apify and Smartlead.

Commit the `database_id` change it makes. `.dev.vars` is gitignored.

**CI** (`.github/workflows/ci.yml`) runs the typecheck and tests on every push and PR.

Each push to `main` also runs `npm run setup` with values from the repo's Actions settings: secrets for keys, and variables for `SMARTLEAD_CAMPAIGN_ID`, `REQUIRE_APPROVAL` and `NOTIFY_FROM`. So once those are set in GitHub, a merge deploys everything. The deploy job is skipped until the `CLOUDFLARE_API_TOKEN` secret exists.

Then set the Actors in `wrangler.toml` under `[vars]`:

- `CONTACT_ACTOR` / `CONTACT_ACTOR_INPUT`: finds people and work emails for a domain. The input is a JSON template: `{{domain}}`, `{{company}}` and `{{email}}` are filled in.
- `VERIFY_ACTOR` / `VERIFY_ACTOR_INPUT`: verifies one email.
- Point the `contract-jobs` row of `sources` at your jobs Actor:

  ```sql
  update sources set apify_actor = 'user~actor' where id = 'contract-jobs'
  ```

The contact-picking and verifier parsing in `stages/enrich.ts` reads the field names that common Actors use. Run each Actor once, look at one output item, and check that its fields are covered.

### Webhooks

- **Apify:** on the jobs Actor or task, add a webhook for *Run succeeded* pointing to
  `https://<worker>/ingest?source=contract-jobs&secret=<WEBHOOK_SECRET>`
  and keep the default payload template.
- **Smartlead:** add a webhook for `EMAIL_SENT`, `EMAIL_REPLY`, `EMAIL_BOUNCE` and `LEAD_UNSUBSCRIBED` pointing to
  `https://<worker>/replies?secret=<WEBHOOK_SECRET>`.
  Smartlead can't send custom headers, which is why the secret goes in the URL. If you also turn on Smartlead's webhook signing, set `SMARTLEAD_SIGNING_SECRET` (`whsec_...`) and the signature is checked too.
- **Template:** the opener is the custom field `opener`, so use `{{opener}}` in step 1. `job_title` and `title` are sent as custom fields as well.

### Notification email (optional)

Interested or hot replies are emailed through Cloudflare Email Routing:

1. Enable Email Routing on a domain you have on Cloudflare.
2. Verify `NOTIFY_EMAIL` as a destination address.
3. Uncomment `[[send_email]]` in `wrangler.toml`.
4. Set `NOTIFY_FROM` to an address on that domain.

Until then, notifications go to the Worker logs (`npx wrangler tail`).

## Day to day

```sh
q() { npx wrangler d1 execute leadgen --remote --command "$1"; }

q "select id, company, contact_name, opener from leads where status = 'drafted'"
q "update leads set status = 'approved' where id in ('…', '…')"   # approved_at is set automatically
q "update leads set status = 'dead', last_error = 'rejected draft' where id = '…'"
q "update leads set stage = 'call_booked', call_at = '2026-12-20T15:00:00Z' where id = '…'"
q "insert into suppression (value, reason) values ('competitor.com', 'manual')"
q "select * from v_funnel"     # also v_prompts, v_steps, v_speed, v_health
q "select status, last_error, count(*) from leads group by 1, 2"
```

Every status and stage change, including the ones you make by hand, is logged to `events` by a SQL trigger.

To run a cron tick now instead of waiting, use `curl -X POST "https://<worker>/run?secret=<WEBHOOK_SECRET>"`. Locally, use `npm run dev` and then `curl "http://localhost:8787/__scheduled"`. `npm run dev` needs `wrangler login`, because the AI binding always runs on Cloudflare. To run without logging in, use `npm run dev:local` (with a local D1 from `npm run db:migrate:local`). Everything works except Workers AI, so with no `GROQ_API_KEY` the AI calls fail and are retried, as they would be in production.

To get past the approval step, set `REQUIRE_APPROVAL` to `false`. Drafts then go straight to `approved`.

## Guardrails built in

- **Call limit.** Each run counts its outside calls and stops at 45, under the free plan's limit of 50. A lead is only started if there is budget to finish it. A lead that is put off this way isn't counted as a failure. D1 and Workers AI are bindings, so they don't count.
- **Suppression.** The suppression list (email or domain) is checked at ingest, at enrich (on the email that was found) and at push. Bounces, unsubscribes and "remove me" replies are added to it.
- **Email checks.** Only verified emails on the company's own domain go out. Generic inboxes (`info@`, `hello@`…) are skipped. Catch-all addresses are dropped unless `ALLOW_RISKY_EMAILS=true`.
- **Bounce rate.** Push stops adding leads while the 7-day bounce rate is over `MAX_BOUNCE_PCT` (3%). This needs at least 20 sends in that window. Pausing the campaign itself is still done in Smartlead.
- **Smartlead outages.** If Smartlead is down, approved leads wait. They don't use up their 3 attempts.
- **Duplicate webhooks.** Duplicate Smartlead webhooks are dropped using `events.dedupe_key`. If processing fails, the event row is removed, so Smartlead's retry still gets through.

## Adding a lead source

1. Write `src/lib/sources/<id>.ts` exporting a `Mapper`. It returns a `LeadInput`, or `null` to skip the item.
2. Register it in `src/lib/sources/index.ts`.
3. Add the source row:

   ```sql
   insert into sources (id, apify_actor) values ('<id>', 'user~actor')
   ```

4. Add an Apify webhook pointing to `/ingest?source=<id>&secret=…`.

## Tests

```sh
npm test          # runs in the Workers runtime against a local D1 with the real migrations
npm run typecheck
```
