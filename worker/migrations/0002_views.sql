-- Weekly report views. Query with:
--   npx wrangler d1 execute leadgen --remote --command "select * from v_funnel"

create view v_funnel as
select market, signal_type, source_id,
  count(*)                                              as leads,
  sum(first_sent_at is not null)                        as sent,
  sum(replied_at is not null)                           as replied,
  sum(temperature in ('hot','warm'))                    as warm_or_hot,
  sum(stage in ('call_booked','proposal','won'))        as calls,
  sum(stage = 'won')                                    as won,
  round(100.0 * sum(replied_at is not null)
        / nullif(sum(first_sent_at is not null), 0), 1) as reply_rate_pct
from leads
group by market, signal_type, source_id;

-- Reply rate and hot/warm rate per prompt version, variant and AI provider.
create view v_prompts as
select prompt_version, variant, ai_provider,
  sum(first_sent_at is not null)                        as sent,
  sum(replied_at is not null)                           as replied,
  sum(temperature in ('hot','warm'))                    as warm_or_hot,
  round(100.0 * sum(replied_at is not null)
        / nullif(sum(first_sent_at is not null), 0), 1) as reply_rate_pct,
  round(100.0 * sum(temperature in ('hot','warm'))
        / nullif(sum(first_sent_at is not null), 0), 1) as warm_or_hot_pct
from leads
where prompt_version is not null
group by prompt_version, variant, ai_provider;

-- Which sequence step gets the replies.
create view v_steps as
select reply_step as step,
  count(*)                                              as replies,
  sum(temperature in ('hot','warm'))                    as warm_or_hot,
  round(100.0 * count(*)
        / (select count(*) from leads where replied_at is not null and reply_step is not null), 1) as share_pct
from leads
where replied_at is not null and reply_step is not null
group by reply_step
order by reply_step;

-- Hours from first send to reply, by market.
create view v_speed as
select market,
  count(*)                                                           as replied,
  round(avg((julianday(replied_at) - julianday(first_sent_at)) * 24), 1) as avg_hours,
  round(min((julianday(replied_at) - julianday(first_sent_at)) * 24), 1) as min_hours,
  round(max((julianday(replied_at) - julianday(first_sent_at)) * 24), 1) as max_hours
from leads
where replied_at is not null and first_sent_at is not null
group by market;

-- Bounce and unsubscribe rate over the last 7 days. Pause the campaign over 3% bounces.
create view v_health as
with recent as (
  select type from events
  where occurred_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
)
select
  sum(type = 'sent')                                                  as sent_7d,
  sum(type = 'bounced')                                               as bounced_7d,
  sum(type = 'unsubscribed')                                          as unsubscribed_7d,
  sum(type = 'replied')                                               as replied_7d,
  round(100.0 * sum(type = 'bounced') / nullif(sum(type = 'sent'), 0), 2)      as bounce_pct,
  round(100.0 * sum(type = 'unsubscribed') / nullif(sum(type = 'sent'), 0), 2) as unsubscribe_pct,
  case when 100.0 * sum(type = 'bounced') / nullif(sum(type = 'sent'), 0) > 3
       then 'PAUSE CAMPAIGN' else 'ok' end                            as verdict
from recent;
