-- Two lanes that share one leads table.
--   Lane 1 (intent): public posts asking for a developer (X, Reddit, HN).
--                    The AI scores fit and drafts a reply; a person posts it by hand.
--   Lane 2 (cold email): companies -> founder email -> Smartlead.
-- Every row that exists before this migration is lane 2. No data is dropped.

-- ------------------------------------------------------------------ sources
-- Adds lane and makes apify_actor nullable (HN uses no Actor). SQLite can't
-- drop a NOT NULL, so the table is rebuilt. leads.source_id references it:
-- foreign key checks are deferred, and the rows are copied aside and put back
-- into a table with the same name. (Renaming a new table into place would leave
-- the leads counted as orphans, and the migration would fail on commit.)
pragma defer_foreign_keys = true;

create table sources_copy as select id, apify_actor, actor_input, active from sources;
drop table sources;
create table sources (
  id           text primary key,               -- must match a mapper in src/lib/sources
  lane         integer not null default 2 check (lane in (1, 2)),
  apify_actor  text,                           -- 'username~actor-name'; null for sources pulled without Apify (hn)
  actor_input  text not null default '{}',     -- JSON input for the Actor (or the pull, for hn)
  active       integer not null default 1
);
insert into sources (id, lane, apify_actor, actor_input, active)
  select id, 2, apify_actor, actor_input, active from sources_copy;
drop table sources_copy;

-- Actor IDs and inputs live here, not in code. Each Actor (or a task made from
-- it) runs on a schedule in Apify, with a "Run succeeded" webhook to
-- /ingest?source=<id>. Check the inputs against the Actor's input tab.
insert into sources (id, lane, apify_actor, actor_input) values
  ('x', 1, 'xquik/x-tweet-scraper',
   '{"searchTerms":["\"looking for a developer\" -filter:retweets lang:en","\"need a developer\" -filter:retweets lang:en","\"looking for a freelance developer\" -filter:retweets lang:en","\"hire a freelance developer\" -filter:retweets lang:en"],"queryType":"Latest","maxItems":100}'),
  ('reddit', 1, 'ownscraper/reddit-scraper',
   '{"queries":["\"looking for a developer\"","\"need a developer\"","\"hire a developer\""],"subreddits":["forhire","startups","SaaS","Entrepreneur","smallbusiness"],"sort":"new","timeframe":"day","maxResultsPerQuery":20,"includeComments":false}'),
  ('hn', 1, null,
   '{"query":"Seeking freelancer"}'),
  ('yc', 2, 'scrapesage/ycombinator-scraper',
   '{"batches":["Fall 2026"],"enrichProfile":true,"maxItems":100}')
on conflict(id) do nothing;

-- ------------------------------------------------------------------ leads
-- ADD COLUMN can't be NOT NULL without a default, or UNIQUE: lane defaults to 2
-- (every existing row), and post_url's uniqueness is a unique index below.
alter table leads add column lane          integer not null default 2 check (lane in (1, 2));
alter table leads add column platform      text;     -- x | reddit | hn | yc | contract-jobs
alter table leads add column author_handle text;     -- lane 1: poster's handle, without @ or u/
alter table leads add column post_url      text;     -- lane 1: link to the post; dedupe key
alter table leads add column post_text     text;     -- lane 1: the post itself
alter table leads add column fit_score     integer;  -- lane 1: 0-100 from the AI
alter table leads add column reply_draft   text;     -- lane 1: public reply to post by hand
alter table leads add column listed_at     text;     -- lane 1: sent in the Discord digest
alter table leads add column posted_at     text;     -- lane 1: marked posted
alter table leads add column skip_reason   text;     -- lane 1: why it ended at 'skipped'

-- SQLite treats nulls as distinct, so lane 2 rows (no post_url) don't collide.
create unique index leads_post_url on leads (post_url);
create index leads_lane_status on leads (lane, status);

-- suppression.value may now also hold an author handle, as '<platform>:<handle>'
-- in lower case, e.g. 'x:janedoe', 'reddit:janedoe', 'hn:janedoe'.

-- ------------------------------------------------------------------ status trigger
-- Same as before, plus: lane in the event data, and listed_at / posted_at /
-- replied_at stamped when the status is changed by hand (e.g. lane 1 'replied').
drop trigger leads_status_change;
create trigger leads_status_change after update of status on leads
when old.status is not new.status
begin
  insert into events (lead_id, type, occurred_at, data)
  values (new.id, 'status_change', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('from', old.status, 'to', new.status, 'lane', new.lane, 'error', new.last_error));
  update leads set updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    approved_at = case when new.status = 'approved' then coalesce(new.approved_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) else new.approved_at end,
    listed_at   = case when new.status = 'listed'   then coalesce(new.listed_at,   strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) else new.listed_at end,
    posted_at   = case when new.status = 'posted'   then coalesce(new.posted_at,   strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) else new.posted_at end,
    replied_at  = case when new.status = 'replied'  then coalesce(new.replied_at,  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) else new.replied_at end
  where id = new.id;
end;

-- ------------------------------------------------------------------ report views
-- Grouped by lane first. "reached" = we posted a reply (lane 1) or the first
-- email went out (lane 2). v_health is unchanged: it measures Smartlead only.
drop view v_funnel;
drop view v_prompts;
drop view v_steps;
drop view v_speed;

create view v_funnel as
select lane, platform, source_id, market, signal_type,
  count(*)                                                       as leads,
  sum(status = 'skipped')                                        as skipped,
  sum(status = 'dead')                                           as dead,
  sum(coalesce(posted_at, first_sent_at) is not null)            as reached,
  sum(replied_at is not null)                                    as replied,
  sum(temperature in ('hot','warm'))                             as warm_or_hot,
  sum(stage in ('call_booked','proposal','won'))                 as calls,
  sum(stage = 'won')                                             as won,
  round(100.0 * sum(replied_at is not null)
        / nullif(sum(coalesce(posted_at, first_sent_at) is not null), 0), 1) as reply_rate_pct
from leads
group by lane, platform, source_id, market, signal_type;

create view v_prompts as
select lane, prompt_version, variant, ai_provider,
  sum(coalesce(posted_at, first_sent_at) is not null)            as reached,
  sum(replied_at is not null)                                    as replied,
  sum(temperature in ('hot','warm'))                             as warm_or_hot,
  round(100.0 * sum(replied_at is not null)
        / nullif(sum(coalesce(posted_at, first_sent_at) is not null), 0), 1) as reply_rate_pct,
  round(100.0 * sum(temperature in ('hot','warm'))
        / nullif(sum(coalesce(posted_at, first_sent_at) is not null), 0), 1) as warm_or_hot_pct
from leads
where prompt_version is not null
group by lane, prompt_version, variant, ai_provider;

create view v_steps as
select lane, reply_step as step,
  count(*)                                                       as replies,
  sum(temperature in ('hot','warm'))                             as warm_or_hot,
  round(100.0 * count(*)
        / (select count(*) from leads l2 where l2.lane = leads.lane and l2.replied_at is not null and l2.reply_step is not null), 1) as share_pct
from leads
where replied_at is not null and reply_step is not null
group by lane, reply_step
order by lane, reply_step;

create view v_speed as
select lane, market,
  count(*)                                                                                  as replied,
  round(avg((julianday(replied_at) - julianday(coalesce(posted_at, first_sent_at))) * 24), 1) as avg_hours,
  round(min((julianday(replied_at) - julianday(coalesce(posted_at, first_sent_at))) * 24), 1) as min_hours,
  round(max((julianday(replied_at) - julianday(coalesce(posted_at, first_sent_at))) * 24), 1) as max_hours
from leads
where replied_at is not null and coalesce(posted_at, first_sent_at) is not null
group by lane, market;
