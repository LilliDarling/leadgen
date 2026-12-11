-- D1 (SQLite). Times are ISO 8601 UTC text, e.g. 2026-12-11T09:30:00.000Z.
-- Defaults use strftime(...) rather than current_timestamp so that every
-- timestamp has the same shape and string comparison orders them correctly.

create table sources (
  id           text primary key,               -- 'contract-jobs'; must match a mapper in src/lib/sources
  apify_actor  text not null,                  -- 'username~actor-name' or actor id
  actor_input  text not null default '{}',     -- JSON, kept here for reference / re-runs
  active       integer not null default 1
);

create table leads (
  id               text primary key,           -- crypto.randomUUID()
  source_id        text references sources(id),
  -- company and market
  company          text,
  domain           text,
  industry         text,
  market           text,                       -- AI label: 'saas', 'ecommerce', 'agency'...
  company_size     text,                       -- '1-10', '11-50'...
  location         text,
  timezone         text,
  -- contact
  contact_name     text,
  contact_title    text,
  email            text unique,
  linkedin_url     text,
  email_verified   integer default 0,
  -- the job
  signal_type      text,                       -- contract_post | funding | need_dev_post | broken_site
  job_title        text,
  job_summary      text,
  tech_stack       text,                       -- JSON array
  budget           text,                       -- as posted
  job_url          text,
  job_posted_at    text,
  -- outreach
  opener           text,
  ai_provider      text,                       -- groq | workers-ai
  prompt_version   text,
  campaign_id      text,
  variant          text,                       -- A/B label
  smartlead_id     text,
  approved_at      text,
  queued_at        text,
  first_sent_at    text,
  last_sent_at     text,
  emails_sent      integer not null default 0,
  last_step        integer,
  -- response
  replied_at       text,
  reply_step       integer,
  reply_category   text,
  temperature      text,                       -- hot | warm | cold
  reply_summary    text,
  bounced_at       text,
  unsubscribed_at  text,
  -- outcome (filled in by hand)
  stage            text not null default 'none', -- none | call_booked | proposal | won | lost
  call_at          text,
  deal_value       integer,                    -- USD
  closed_at        text,
  lost_reason      text,
  notes            text,
  -- pipeline
  status           text not null default 'new',
  attempts         integer not null default 0,
  last_error       text,
  created_at       text default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       text default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index leads_status on leads (status);
create index leads_market on leads (market);
create index leads_domain on leads (domain);

create table events (
  id           integer primary key autoincrement,
  lead_id      text references leads(id),
  type         text not null,   -- sent | replied | bounced | unsubscribed | status_change | stage_change
  step         integer,         -- sequence step, for sends and replies
  occurred_at  text not null,
  dedupe_key   text unique,     -- campaign + email + event type (+ step + timestamp when Smartlead sends them)
  data         text             -- JSON: raw webhook body or old/new values
);
create index events_lead on events (lead_id, occurred_at);
create index events_type on events (type, occurred_at);

create table suppression (
  value       text primary key,     -- email or domain, lower case
  reason      text,                 -- unsubscribed | bounced | manual
  created_at  text default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Every status or stage change writes a row to events. These are triggers so
-- that changes made by hand in the D1 console are logged too.
create trigger leads_status_change after update of status on leads
when old.status is not new.status
begin
  insert into events (lead_id, type, occurred_at, data)
  values (new.id, 'status_change', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('from', old.status, 'to', new.status, 'error', new.last_error));
  update leads set updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                   -- approving by hand is just: update leads set status = 'approved' where ...
                   approved_at = case when new.status = 'approved' then coalesce(new.approved_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) else new.approved_at end
  where id = new.id;
end;

create trigger leads_stage_change after update of stage on leads
when old.stage is not new.stage
begin
  insert into events (lead_id, type, occurred_at, data)
  values (new.id, 'stage_change', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          json_object('from', old.stage, 'to', new.stage));
end;

-- Starter source. Point apify_actor at the contract-jobs Actor you pick.
insert into sources (id, apify_actor, actor_input) values ('contract-jobs', 'CHANGE_ME~contract-jobs-actor', '{}');
