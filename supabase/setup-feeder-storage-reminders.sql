-- ════════════════════════════════════════════════════════════════════
--  Feeder storage plans — reminder emails
-- ════════════════════════════════════════════════════════════════════
--
--  Needs setup-feeder-storage-tiers.sql, -expiry.sql, -billing.sql,
--  -grants.sql and -features.sql first. The edge function
--  functions/plan-reminders sends what storage_plan_reminders_due()
--  lists, then calls storage_plan_reminder_mark().
--
--  WHAT STRIPE ALREADY SENDS, AND WE DON'T REPEAT
--  A paid subscription that will renew gets Stripe's own emails: the
--  upcoming renewal (30 days ahead), failed payments, expiring cards.
--  So the "ends soon" stages below skip any feeder covered by a live
--  subscription that isn't set to cancel.
--
--  STAGES (one email each, per feeder, per plan period)
--    end_t30      30 days before a plan ends    only plans Stripe won't
--    end_t7        7 days before                renew: admin comps with an
--                                               end date, and subscriptions
--                                               set to cancel
--    ended        the plan has ended            "nothing is hidden until…"
--    hide_t7      7 days before older photos    only if there are photos
--                 are hidden                    that would be hidden
--    hidden       older photos are hidden       with the delete date
--    free_notice  once per feeder, ever         a Free feeder's first
--                                               photos are about to expire
--
--  Only the CURRENT stage is sent. A feeder first seen half way through
--  its grace gets 'ended' (or 'hide_t7'), not a backlog.
--
--  KEYED ON THE PLAN'S END DATE (storage_renews_at), so a renewal or a
--  new plan re-arms the whole cycle. free_notice uses a fixed key, so it
--  is sent at most once per feeder.
--
--  RECIPIENTS: every owner of the feeder (feeder_owners → auth.users).
--  A feeder nobody has claimed goes to the site admin instead
--  (storage_reminder_config.admin_user_id), except free_notice, which an
--  unclaimed feeder simply doesn't get.
--
--  THIS REPO IS PUBLIC: no email address is written here. The admin is
--  set by user id, outside this file:
--    update storage_reminder_config set admin_user_id = '<uuid>';
--
--  Apply: paste into the Supabase SQL editor. Idempotent.
-- ════════════════════════════════════════════════════════════════════

begin;

-- ── 1. What has been sent ───────────────────────────────────────────

create table if not exists storage_plan_reminders (
  id          uuid primary key default gen_random_uuid(),
  feeder_id   uuid not null references feeders(id) on delete cascade,
  stage       text not null,
  period_end  timestamptz not null,
  sent_to     text,
  sent_at     timestamptz not null default now()
);

alter table storage_plan_reminders drop constraint if exists storage_plan_reminders_stage_check;
alter table storage_plan_reminders add constraint storage_plan_reminders_stage_check
  check (stage in ('end_t30', 'end_t7', 'ended', 'hide_t7', 'hidden', 'free_notice'));

create unique index if not exists idx_storage_plan_reminders_once
  on storage_plan_reminders (feeder_id, stage, period_end);

alter table storage_plan_reminders enable row level security;
revoke all on storage_plan_reminders from public, anon, authenticated;
grant all on storage_plan_reminders to service_role;

-- ── 2. Who gets unclaimed feeders' reminders ────────────────────────

create table if not exists storage_reminder_config (
  id            boolean primary key default true check (id),
  admin_user_id uuid references auth.users(id) on delete set null,
  updated_at    timestamptz not null default now()
);
insert into storage_reminder_config (id) values (true) on conflict do nothing;

alter table storage_reminder_config enable row level security;
revoke all on storage_reminder_config from public, anon, authenticated;
grant all on storage_reminder_config to service_role;

-- free_notice is once per feeder; this stands in for "no plan period".
create or replace function storage_free_notice_key() returns timestamptz
  language sql immutable as $$ select timestamptz '1970-01-01 00:00:00+00' $$;

-- ── 3. What is due today ────────────────────────────────────────────

create or replace function storage_plan_reminders_due()
returns json
language plpgsql stable security definer
set search_path = public
as $$
declare
  cfg     storage_expiry_config%rowtype;
  v_admin text;
  result  json;
begin
  select * into cfg from storage_expiry_config;
  select u.email into v_admin
    from storage_reminder_config c join auth.users u on u.id = c.admin_user_id;

  with base as (
    select f.id, f.display_name, f.storage_tier as tier, f.storage_renews_at as r,
           exists (select 1
                     from storage_subscription_feeders sf
                     join storage_subscriptions s on s.id = sf.subscription_id
                    where sf.feeder_id = f.id
                      and storage_subscription_live(s.status)
                      and not s.cancel_at_period_end) as stripe_renews
      from feeders f
  ), staged as (
    select b.*,
      case
        -- A dated plan (paid or comp).
        when b.tier in ('plus', 'pro') and b.r is not null then
          case
            -- Stripe is still renewing it (or retrying a payment): Stripe talks.
            when b.stripe_renews then null
            when now() >= b.r + storage_lapse_grace() + storage_hidden_hold() then null
            when now() >= b.r + storage_lapse_grace() then
              case when exists (select 1 from community_detections d
                                 where d.feeder_id = b.id
                                   and d.media_hidden_at is not null
                                   and d.media_deleted_at is null)
                   then 'hidden' end
            when now() >= b.r + storage_lapse_grace() - interval '7 days' then
              -- On Free, the cut-off on the day hiding starts is b.r itself.
              case when coalesce(cfg.hide_enabled, false)
                     and exists (select 1 from community_detections d
                                  where d.feeder_id = b.id
                                    and d.media_hidden_at is null
                                    and (d.image_url is not null or d.video_url is not null or d.audio_url is not null)
                                    and d.detected_at < b.r
                                    and not storage_media_protected(d.id, d.media_kept_at))
                   then 'hide_t7' end
            when now() >= b.r then 'ended'
            when now() >= b.r - interval '7 days'  then 'end_t7'
            when now() >= b.r - interval '30 days' then 'end_t30'
          end
        -- Free from the start: one heads-up, when the first photos are 5 days from expiring.
        when b.tier = 'free' and b.r is null
             and coalesce(cfg.hide_enabled, false) and coalesce(cfg.enforce_tiers, false)
             and exists (select 1 from feeder_owners o where o.feeder_id = b.id)
             and exists (select 1 from community_detections d
                          where d.feeder_id = b.id
                            and d.media_hidden_at is null
                            and (d.image_url is not null or d.video_url is not null or d.audio_url is not null)
                            and d.detected_at < now() - storage_tier_retention('free') + interval '5 days'
                            and not storage_media_protected(d.id, d.media_kept_at))
          then 'free_notice'
      end as stage
    from base b
  ), due as (
    select s.*, case when s.stage = 'free_notice' then storage_free_notice_key() else s.r end as period_end
      from staged s
     where s.stage is not null
  )
  select json_agg(row_to_json(t) order by t.feeder_name) into result
    from (
      select d.id                                   as feeder_id,
             coalesce(nullif(d.display_name, ''), 'Your feeder') as feeder_name,
             d.tier,
             d.stage,
             d.period_end,
             d.r                                    as ends_at,
             d.r + storage_lapse_grace()            as hide_from,
             floor(extract(epoch from (d.r - now())) / 86400)::int as days_left,
             (select min(c.media_hidden_at) + storage_hidden_hold()
                from community_detections c
               where c.feeder_id = d.id and c.media_hidden_at is not null and c.media_deleted_at is null)
                                                     as delete_on,
             (select count(*) from community_detections c
               where c.feeder_id = d.id and c.media_hidden_at is not null and c.media_deleted_at is null)::int
                                                     as hidden_count,
             coalesce((select json_agg(json_build_object(
                          'email', u.email,
                          'name',  coalesce(nullif(p.display_name, ''), '')) order by o.claimed_at)
                         from feeder_owners o
                         join auth.users u on u.id = o.user_id
                         left join user_profiles p on p.id = o.user_id
                        where o.feeder_id = d.id and u.email is not null), '[]'::json)
                                                     as owners,
             v_admin                                 as admin_email
        from due d
       where not exists (select 1 from storage_plan_reminders m
                          where m.feeder_id  = d.id
                            and m.stage      = d.stage
                            and m.period_end = d.period_end)
    ) t;

  return coalesce(result, '[]'::json);
end;
$$;

-- ── 4. Record that it went out (after sending, so a crash re-sends) ─

create or replace function storage_plan_reminder_mark(
  p_feeder_id uuid, p_stage text, p_period_end timestamptz, p_sent_to text default null)
returns boolean
language plpgsql security definer
set search_path = public
as $$
begin
  insert into storage_plan_reminders (feeder_id, stage, period_end, sent_to)
  values (p_feeder_id, p_stage, p_period_end, p_sent_to)
  on conflict (feeder_id, stage, period_end) do nothing;
  return found;
end;
$$;

revoke all on function storage_free_notice_key() from public, anon, authenticated;
revoke all on function storage_plan_reminders_due() from public, anon, authenticated;
revoke all on function storage_plan_reminder_mark(uuid, text, timestamptz, text) from public, anon, authenticated;
grant execute on function storage_free_notice_key() to service_role;
grant execute on function storage_plan_reminders_due() to service_role;
grant execute on function storage_plan_reminder_mark(uuid, text, timestamptz, text) to service_role;

commit;

-- ════════════════════════════════════════════════════════════════════
--  THE SCHEDULE — run once functions/plan-reminders is deployed.
--  13:30 UTC: after the 03:30 purge (so 'hidden' sees last night's
--  hiding) and half an hour after school-term-reminders.
-- ════════════════════════════════════════════════════════════════════

select cron.unschedule('plan-reminders')
 where exists (select 1 from cron.job where jobname = 'plan-reminders');

select cron.schedule(
  'plan-reminders',
  '30 13 * * *',
  $$
    select net.http_post(
      url     := 'https://lsamggztfizmkyljdgwq.supabase.co/functions/v1/plan-reminders',
      body    := '{}'::jsonb,
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')
      ),
      timeout_milliseconds := 60000
    );
  $$
);
