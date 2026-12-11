#!/usr/bin/env node
// Shows that the tests catch real breakage: for each requirement, break the
// code that implements it (one small edit), run the test file that covers it,
// and expect it to FAIL. The file is always restored afterwards.
//
//   node scripts/mutation-check.mjs            # all
//   node scripts/mutation-check.mjs mark       # only mutations whose id contains "mark"
//
// Exit code 1 if any mutation survives (its test still passes).
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** [id, file, find (must occur exactly once), replace, test file, more edits: [file, find, replace][]] */
const MUTATIONS = [
  // mappers + skip rules
  ['x: skip rules', 'src/lib/sources/x.ts', 'if (skipReason(text)) return null;', '', 'test/mappers.test.ts'],
  ['x: retweets', 'src/lib/sources/x.ts', "if (/^RT @/.test(text)", 'if (false', 'test/mappers.test.ts'],
  ['reddit: comments', 'src/lib/sources/reddit.ts', "if (pick(item, 'type') === 'comment') return null;", '', 'test/mappers.test.ts'],
  ['reddit: skip rules', 'src/lib/sources/reddit.ts', 'if (skipReason(text)) return null;', '', 'test/mappers.test.ts'],
  ['hn: SEEKING FREELANCER only', 'src/lib/sources/hn.ts', 'if (!/^SEEKING FREELANCER\\b/i.test(text)) return null;', '', 'test/mappers.test.ts'],
  ['hn: skip rules', 'src/lib/sources/hn.ts', 'if (skipReason(text)) return null;', '', 'test/mappers.test.ts'],
  ['hn: top-level comments only', 'src/lib/sources/hn.ts', 'return hits.filter((h) => String(h.parent_id) === String(storyId));', 'return hits;', 'test/lanes.test.ts'],
  ['hn: no thread this month', 'src/lib/sources/hn.ts', '&& Number(m[2]) === now.getUTCFullYear()', '|| true', 'test/lanes.test.ts'],
  ['yc: own website required', 'src/lib/sources/yc.ts', 'if (!domain || !name) return null;', 'if (!name) return null;', 'test/mappers.test.ts'],
  ...['recruiter or agency', 'unpaid or equity-only', 'seeking work'].map((rule) => [
    `rules: ${rule}`, 'src/lib/sources/util.ts', 'for (const [reason, re] of SKIP_RULES)',
    `for (const [reason, re] of SKIP_RULES.filter(([r]) => r !== '${rule}'))`, 'test/mappers.test.ts']),
  // ingest
  ['ingest: lane from source', 'src/stages/ingest.ts', "values (?, ?, 1, 'new'", "values (?, ?, 2, 'new'", 'test/lanes.test.ts'],
  ['ingest: lane 1 dedupe on post_url', 'src/stages/ingest.ts', 'on conflict(post_url) do nothing', "on conflict(post_url) do update set updated_at = excluded.updated_at", 'test/lanes.test.ts'],
  ['ingest: suppressed authors', 'src/stages/ingest.ts', '[handleKey(l.platform, l.author_handle)]', '[]', 'test/lanes.test.ts'],
  ['ingest: lane 2 dedupe on domain', 'src/stages/ingest.ts', "const id = (l.email && existing.byEmail.get(l.email)) || (l.domain && existing.byDomain.get(l.domain));", 'const id = null;', 'test/lanes.test.ts'],
  // enrich
  ['enrich: lane routing', 'src/stages/enrich.ts', 'lead.lane === 1 ? await enrichIntent', 'false ? await enrichIntent', 'test/lanes.test.ts'],
  ['enrich: fit threshold', 'src/stages/enrich.ts', 'if (fit.fit_score < threshold) {', 'if (fit.fit_score < 0) {', 'test/lanes.test.ts'],
  ['enrich: FIT_THRESHOLD from env', 'src/env.ts', 'const raw = env.FIT_THRESHOLD?.trim();', 'const raw = undefined as string | undefined;', 'test/lanes.test.ts'],
  ['enrich: 10 rows per tick', 'src/stages/enrich.ts', "pick(env.DB, 'new', batchSize(env))", "pick(env.DB, 'new', 50)", 'test/lanes.test.ts'],
  ['errors: dead after 3 attempts', 'src/lib/db.ts', 'export const MAX_ATTEMPTS = 3;', 'export const MAX_ATTEMPTS = 4;', 'test/lanes.test.ts'],
  // personalize
  ['personalize: lane routing', 'src/stages/personalize.ts', 'if (lead.lane === 1) await draftIntent', 'if (false) await draftIntent', 'test/lanes.test.ts'],
  ['personalize: X under 280 chars', 'src/lib/ai.ts', '{ x: 280,', '{ x: 2800,', 'test/lanes.test.ts'],
  ['personalize: YC opener names product', 'src/lib/ai.ts', 'if (name && !opener.toLowerCase().includes(name))', 'if (false)', 'test/lanes.test.ts'],
  ['personalize: 10 rows per tick', 'src/stages/personalize.ts', "pick(env.DB, 'enriched', batchSize(env))", "pick(env.DB, 'enriched', 50)", 'test/lanes.test.ts'],
  // digest + mark
  ['digest: lane 1 only', 'src/stages/digest.ts', "pick(env.DB, 'drafted', batchSize(env), 1)", "pick(env.DB, 'drafted', batchSize(env))", 'test/lanes.test.ts'],
  ['digest: marks rows listed', 'src/stages/digest.ts', "'drafted', 'listed', { listed_at: ts }", "'drafted', 'drafted', { listed_at: ts }", 'test/lanes.test.ts'],
  ['digest: 10 rows per run', 'src/stages/digest.ts', "pick(env.DB, 'drafted', batchSize(env), 1)", "pick(env.DB, 'drafted', 50, 1)", 'test/lanes.test.ts'],
  ['mark: HMAC check (tampered)', 'src/lib/mark.ts', "if (!timingSafeEqual(sig, expected)) return { ok: false, reason: 'invalid' };", '', 'test/mark.test.ts'],
  ['mark: expiry', 'src/lib/mark.ts', "if (nowSecs > exp) return { ok: false, reason: 'expired' };", '', 'test/mark.test.ts'],
  ['mark: GET changes nothing', 'src/stages/digest.ts', "if (req.method === 'GET') {", 'if (false) {', 'test/mark.test.ts'],
  // posted_at is set twice on purpose (the code, and the trigger for hand moves): break both.
  ['mark: posted_at set', 'src/stages/digest.ts', "'listed', 'posted', { posted_at: now() }", "'listed', 'posted', {}", 'test/mark.test.ts',
    [['migrations/0003_two_lanes.sql', "posted_at   = case when new.status = 'posted'   then coalesce(new.posted_at,   strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) else new.posted_at end,", 'posted_at = new.posted_at,']]],
  // push + replies
  ['push: lane 2 only', 'src/stages/push.ts', 'MAX_LEADS_PER_REQUEST), 2);', 'MAX_LEADS_PER_REQUEST));', 'test/lanes.test.ts'],
  ['push: 10 rows per tick', 'src/stages/push.ts', 'Math.min(batchSize(env), MAX_LEADS_PER_REQUEST)', 'MAX_LEADS_PER_REQUEST', 'test/lanes.test.ts'],
  ['replies: lane 2 only', 'src/stages/replies.ts', "'select * from leads where lane = 2 and email = ?'", "'select * from leads where email = ?'", 'test/lanes.test.ts'],
  ['replies: warm pings Discord', 'src/stages/replies.ts', "if (s.temperature === 'hot' || s.temperature === 'warm') {", "if (s.temperature === 'hot') {", 'test/lanes.test.ts'],
  // AI
  ['ai: Workers AI fallback', 'src/lib/ai.ts', "return { value: validate(parseJson(await workersAi(env, p))), provider: 'workers-ai' };", "throw new Error('no fallback');", 'test/ai.test.ts'],
  ['ai: Groq first', 'src/lib/ai.ts', 'if (env.GROQ_API_KEY && budget.has(1)) {', 'if (false) {', 'test/ai.test.ts'],
  // hard rule: never post
  ['guard: host allowlist', 'src/lib/budget.ts', 'if (!isAllowedUrl(url)) throw new ForbiddenHost(url);', '', 'test/guard.test.ts'],
  // migration + reports
  ['migration: existing rows are lane 2', 'migrations/0003_two_lanes.sql', 'select id, 2, apify_actor, actor_input, active from sources_copy', 'select id, 1, apify_actor, actor_input, active from sources_copy', 'test/migration.test.ts'],
  ['migration: rename instead of rebuild', 'migrations/0003_two_lanes.sql',
    "create table sources_copy as select id, apify_actor, actor_input, active from sources;\ndrop table sources;\ncreate table sources (",
    'create table sources_new (', 'test/migration.test.ts',
    // second edit for this one: insert from the old table, then rename it into place
    [['migrations/0003_two_lanes.sql', '  select id, 2, apify_actor, actor_input, active from sources_copy;\ndrop table sources_copy;', '  select id, 2, apify_actor, actor_input, active from sources;\ndrop table sources;\nalter table sources_new rename to sources;'],
     ['migrations/0003_two_lanes.sql', 'insert into sources (id, lane, apify_actor, actor_input, active)\n', 'insert into sources_new (id, lane, apify_actor, actor_input, active)\n']]],
  ['migration: post_url unique', 'migrations/0003_two_lanes.sql', 'create unique index leads_post_url', 'create index leads_post_url', 'test/migration.test.ts'],
  ['events: lane in status events', 'migrations/0003_two_lanes.sql', "'lane', new.lane, ", '', 'test/migration.test.ts'],
  ['reports: reached = coalesce(posted_at, first_sent_at)', 'migrations/0003_two_lanes.sql',
    "as dead,\n  sum(coalesce(posted_at, first_sent_at) is not null)", "as dead,\n  sum(first_sent_at is not null)", 'test/migration.test.ts'],
  // fixes from the PR review
  ['review S1: no URL path in ForbiddenHost', 'src/lib/budget.ts', 'is not allowed, on ${host}`);', 'is not allowed: ${url}`);', 'test/guard.test.ts'],
  ['review B7: versioned Discord webhooks', 'src/lib/budget.ts', '\\/api\\/(v\\d+\\/)?webhooks\\/', '\\/api\\/webhooks\\/', 'test/guard.test.ts'],
  ['review S2: http(s) post_url at ingest', 'src/stages/ingest.ts', 'lead.post_url = safeUrl(lead.post_url);', '', 'test/lanes.test.ts'],
  ['review S2: /mark links http(s) only', 'src/stages/digest.ts', '${safeUrl(lead.post_url) ? `<a href', '${true ? `<a href', 'test/mark.test.ts',
    [['src/stages/digest.ts', '<a href="${esc(safeUrl(lead.post_url))}"', '<a href="${esc(lead.post_url)}"']]],
  ['review S2: /mark CSP', 'src/stages/digest.ts', "'Content-Security-Policy':", "'X-Unused':", 'test/mark.test.ts'],
  ['review S3: markdown escaped in digest', 'src/stages/digest.ts', 'const quote = escapeMarkdown(', 'const quote = (', 'test/lanes.test.ts'],
  ['review B1: resort needs budget for the ping', 'src/stages/replies.ts', 'if (!budget.has(2)) break;', 'if (!budget.has(1)) break;', 'test/lanes.test.ts'],
  ['review B2: refused drafts retried alone', 'src/stages/digest.ts', 'if (e instanceof DiscordError && e.rejected) {', 'if (false) {', 'test/lanes.test.ts'],
  ['review B2: 429 is an outage', 'src/lib/notify.ts', ' && this.status !== 429;', ';', 'test/lanes.test.ts'],
  ['review B3: push capped at 400', 'src/stages/push.ts', 'Math.min(batchSize(env), MAX_LEADS_PER_REQUEST)', 'batchSize(env)', 'test/lanes.test.ts'],
  ['review B4: YC short name', 'src/lib/ai.ts', 'const name = company?.trim() ? coreName(company) : null;', 'const name = company?.trim().toLowerCase() || null;', 'test/lanes.test.ts'],
  ['review B5: only the daily cron runs daily jobs', 'src/index.ts', 'const daily = controller.cron === DAILY_CRON;', "const daily = controller.cron !== '*/15 * * * *';", 'test/routes.test.ts'],
  ['review B6: /run?daily=0', 'src/index.ts', "['1', 'true'].includes(url.searchParams.get('daily') ?? '')", "url.searchParams.get('daily')", 'test/routes.test.ts'],
  ['review B8: "no recruiters" is not a recruiter', 'src/lib/sources/util.ts', 'const t = text.replace(NEGATED, \' \');', 'const t = text;', 'test/mappers.test.ts'],
  ['review B9: header on the first sent message', 'src/stages/digest.ts', 'content: headerSent ? undefined :', 'content: i > 0 ? undefined :', 'test/lanes.test.ts'],
];

const filter = process.argv[2];
const vitest = join(root, 'node_modules/.bin/vitest');
const rows = [];
let survived = 0;

for (const [id, file, find, replace, test, extra = []] of MUTATIONS) {
  if (filter && !id.includes(filter)) continue;
  const edits = [[file, find, replace], ...extra];
  const originals = new Map(edits.map(([f]) => [f, readFileSync(join(root, f), 'utf8')]));
  const mutated = new Map(originals);
  for (const [f, find_, replace_] of edits) {
    const text = mutated.get(f);
    const n = text.split(find_).length - 1;
    if (n !== 1) {
      console.error(`✗ ${id}: expected 1 match in ${f}, found ${n}: ${JSON.stringify(find_.slice(0, 60))}`);
      process.exit(2);
    }
    mutated.set(f, text.replace(find_, replace_));
  }
  const restore = () => originals.forEach((text, f) => writeFileSync(join(root, f), text));
  const onInt = () => (restore(), process.exit(130));
  process.once('SIGINT', onInt);
  try {
    mutated.forEach((text, f) => writeFileSync(join(root, f), text));
    const run = spawnSync(vitest, ['run', test], { cwd: root, encoding: 'utf8', env: { ...process.env, CI: '1' } });
    const out = `${run.stdout}${run.stderr}`;
    const failed = run.status !== 0;
    const failing = [...out.matchAll(/^\s*× (.+?)(?: \d+ms)?$/gm)].map((m) => m[1].trim());
    if (!failed) survived++;
    rows.push({ id, test, failed, failing });
    console.log(`${failed ? '✓ caught ' : '✗ SURVIVED'}  ${id}  (${test}${failing.length ? `: ${failing.slice(0, 2).join('; ')}` : ''})`);
  } finally {
    restore();
    process.off('SIGINT', onInt);
  }
}

console.log(`\n${rows.length - survived}/${rows.length} mutations caught by the tests.`);
process.exit(survived ? 1 : 0);
