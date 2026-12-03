-- ════════════════════════════════════════════════════════════════════
--  Feeder storage tiers — step 4: Stripe billing
-- ════════════════════════════════════════════════════════════════════
--
--  "BirdWatchAI Community Plus / Pro" are yearly Stripe subscriptions
--  bought by an ACCOUNT (a signed-in community user) and assigned to that
--  account's claimed feeders: Plus covers 2 feeders, Pro 10. Each feeder
--  still carries its own storage_tier / storage_renews_at (step 1), and
--  everything here exists to keep those two columns in step with Stripe.
--
--    site "Upgrade" ─► edge fn storage-checkout ─► Stripe Checkout
--    Stripe ─► edge fn stripe-storage-webhook ─► storage_record_subscription()
--                                               └► storage_sync_subscription()
--
--  PAID-THROUGH DATE. A feeder on a live subscription gets
--  storage_renews_at = the subscription's current period end. Nothing
--  else is needed for lapses: feeder_effective_storage_tier() (step 2)
--  already gives 30 days of grace past renews_at, then a 30-day hold.
--  Stripe's Smart Retries (2 weeks) fit inside that grace.
--
--  Tables here are private (RLS on, no policies, revoked from the API
--  roles). The site reads them only through the RPCs below.
--
--  Run AFTER setup-feeder-storage-grants.sql. Idempotent.
-- ════════════════════════════════════════════════════════════════════


-- ── 1. Tables ───────────────────────────────────────────────────────

-- Which Stripe price is which plan. Test and live prices have different
-- IDs; going live = insert the two live price IDs with livemode = true.
create table if not exists storage_stripe_prices (
  price_id  text primary key,
  tier      text    not null check (tier in ('plus', 'pro')),
  livemode  boolean not null
);

insert into storage_stripe_prices (price_id, tier, livemode) values
  ('price_1UiNCIHdyOYsOFUbAA5WTdFH', 'plus', false),
  ('price_1UiNDUHdyOYsOFUbyg1tuTLw', 'pro',  false)
on conflict (price_id) do nothing;

-- One Stripe customer per community account.
create table if not exists storage_customers (
  user_id             uuid primary key references auth.users(id) on delete cascade,
  stripe_customer_id  text not null unique,
  created_at          timestamptz not null default now()
);

-- Mirror of each Stripe subscription, rewritten from Stripe's current
-- state on every webhook (so out-of-order events can't leave it stale).
create table if not exists storage_subscriptions (
  id                    text primary key,              -- sub_…
  user_id               uuid references auth.users(id) on delete set null,
  stripe_customer_id    text not null,
  price_id              text not null,
  tier                  text not null check (tier in ('plus', 'pro')),
  status                text not null,                 -- Stripe's status
  current_period_end    timestamptz,
  cancel_at_period_end  boolean not null default false,
  ended_at              timestamptz,
  livemode              boolean not null default false,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index if not exists storage_subscriptions_user_idx on storage_subscriptions (user_id);

-- Which feeders a subscription covers. A feeder is on at most one.
create table if not exists storage_subscription_feeders (
  feeder_id        uuid primary key references feeders(id) on delete cascade,
  subscription_id  text not null references storage_subscriptions(id) on delete cascade,
  assigned_at      timestamptz not null default now()
);
create index if not exists storage_subscription_feeders_sub_idx
  on storage_subscription_feeders (subscription_id);

do $$
declare t text;
begin
  foreach t in array array['storage_stripe_prices', 'storage_customers',
                           'storage_subscriptions', 'storage_subscription_feeders'] loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on table %I from public, anon, authenticated', t);
    execute format('grant all on table %I to service_role', t);
  end loop;
end $$;


-- ── 2. Helpers ──────────────────────────────────────────────────────

create or replace function storage_plan_feeder_limit(p_tier text)
returns int
language sql immutable
as $$
  select case p_tier when 'plus' then 2 when 'pro' then 10 else 0 end
$$;

-- Statuses where the customer is still paying (or Stripe is still
-- retrying). Anything else means the plan is over.
create or replace function storage_subscription_live(p_status text)
returns boolean
language sql immutable
as $$
  select p_status in ('active', 'trialing', 'past_due')
$$;

-- True when a feeder has an open-ended comp from an admin. Paying for
-- such a feeder would buy nothing, so checkout and assignment refuse it.
create or replace function storage_feeder_comped(p_feeder_id uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1
      from feeders f
      join feeder_storage_grants g on g.feeder_id = f.id
     where f.id = p_feeder_id
       and g.granted_by <> 'stripe'
       and f.storage_tier <> 'free'
       and f.storage_renews_at is null
  )
$$;


-- ── 3. Sync one subscription onto its feeders ───────────────────────
--
-- Live subscription: each assigned feeder (up to the plan's limit, oldest
-- assignment first) gets the plan's tier, paid through the period end.
-- Ended subscription: feeders keep the tier with renews_at = the end, so
-- the normal 30-day grace + 30-day hold applies. Over the limit (e.g. a
-- Pro→Plus switch with 5 feeders on it): the newest extras are released,
-- and their grace starts now. 'incomplete' (first payment not done yet)
-- touches nothing.

create or replace function storage_sync_subscription(p_sub_id text)
returns int
language plpgsql security definer
set search_path = public
as $$
declare
  s         storage_subscriptions%rowtype;
  paid_to   timestamptz;
  lim       int;
  r         record;
  n         int := 0;
begin
  select * into s from storage_subscriptions where id = p_sub_id;
  if s.id is null or s.status in ('incomplete') then
    return 0;
  end if;

  if storage_subscription_live(s.status) then
    paid_to := coalesce(s.current_period_end, now());
  else
    paid_to := least(coalesce(s.ended_at, s.current_period_end, now()), now());
  end if;

  lim := storage_plan_feeder_limit(s.tier);

  -- Release extras beyond the limit (newest first).
  for r in
    select feeder_id from storage_subscription_feeders
     where subscription_id = s.id
     order by assigned_at, feeder_id
     offset lim
  loop
    delete from storage_subscription_feeders where feeder_id = r.feeder_id;
    update feeders
       set storage_renews_at = least(coalesce(storage_renews_at, now()), now())
     where id = r.feeder_id and storage_tier <> 'free';
  end loop;

  for r in
    select feeder_id from storage_subscription_feeders where subscription_id = s.id
  loop
    update feeders
       set storage_tier      = s.tier,
           storage_renews_at = paid_to
     where id = r.feeder_id;

    insert into feeder_storage_grants (feeder_id, granted_by, granted_at, note)
    values (r.feeder_id, 'stripe', now(), 'Stripe subscription ' || s.id)
    on conflict (feeder_id) do update
       set granted_by = excluded.granted_by,
           granted_at = excluded.granted_at,
           note       = excluded.note;

    perform storage_restore_media(r.feeder_id);
    n := n + 1;
  end loop;

  return n;
end;
$$;


-- ── 4. Webhook entry point (service role only) ──────────────────────
--
-- The webhook always re-reads the subscription from Stripe and passes the
-- current state here, so this is a plain upsert. p_initial_feeder is the
-- feeder the buyer pressed "Upgrade" on; it's only passed for
-- checkout.session.completed / customer.subscription.created, so a later
-- update can't re-attach a feeder the owner deliberately removed.

create or replace function storage_record_subscription(
  p_sub_id               text,
  p_user_id              uuid,
  p_customer_id          text,
  p_price_id             text,
  p_status               text,
  p_period_end           timestamptz,
  p_cancel_at_period_end boolean,
  p_ended_at             timestamptz,
  p_livemode             boolean,
  p_initial_feeder       uuid default null
)
returns json
language plpgsql security definer
set search_path = public
as $$
declare
  v_tier  text;
  v_user  uuid;
  synced  int;
  added   boolean := false;
begin
  select tier into v_tier from storage_stripe_prices where price_id = p_price_id;
  if v_tier is null then
    raise exception 'Unknown Stripe price %', p_price_id;
  end if;

  v_user := coalesce(p_user_id,
                     (select user_id from storage_customers where stripe_customer_id = p_customer_id));

  insert into storage_subscriptions as t
    (id, user_id, stripe_customer_id, price_id, tier, status, current_period_end,
     cancel_at_period_end, ended_at, livemode, updated_at)
  values
    (p_sub_id, v_user, p_customer_id, p_price_id, v_tier, p_status, p_period_end,
     coalesce(p_cancel_at_period_end, false), p_ended_at, coalesce(p_livemode, false), now())
  on conflict (id) do update
     set user_id              = coalesce(excluded.user_id, t.user_id),
         stripe_customer_id   = excluded.stripe_customer_id,
         price_id             = excluded.price_id,
         tier                 = excluded.tier,
         status               = excluded.status,
         current_period_end   = excluded.current_period_end,
         cancel_at_period_end = excluded.cancel_at_period_end,
         ended_at             = excluded.ended_at,
         livemode             = excluded.livemode,
         updated_at           = now();

  if v_user is not null and p_customer_id is not null then
    insert into storage_customers (user_id, stripe_customer_id)
    values (v_user, p_customer_id)
    on conflict (user_id) do nothing;
  end if;

  -- Attach the feeder the buyer chose, if they (still) own it, it isn't
  -- comped, and the plan has room. Moves it off another of their plans.
  if p_initial_feeder is not null and v_user is not null
     and storage_subscription_live(p_status)
     and exists (select 1 from feeder_owners
                  where feeder_id = p_initial_feeder and user_id = v_user)
     and not storage_feeder_comped(p_initial_feeder)
     and not exists (select 1 from storage_subscription_feeders
                      where feeder_id = p_initial_feeder and subscription_id = p_sub_id)
     and (select count(*) from storage_subscription_feeders where subscription_id = p_sub_id)
           < storage_plan_feeder_limit(v_tier)
  then
    insert into storage_subscription_feeders (feeder_id, subscription_id)
    values (p_initial_feeder, p_sub_id)
    on conflict (feeder_id) do update
       set subscription_id = excluded.subscription_id,
           assigned_at     = now();
    added := true;
  end if;

  synced := storage_sync_subscription(p_sub_id);

  return json_build_object('subscription', p_sub_id, 'tier', v_tier,
                           'status', p_status, 'feeder_added', added,
                           'feeders_synced', synced);
end;
$$;


-- ── 5. Site RPCs (signed-in owners) ─────────────────────────────────

-- My feeders, now with each feeder's plan. Replaces the step-0 version;
-- the old fields are unchanged so the existing page keeps working.
create or replace function my_feeders()
returns json
language sql stable security definer
set search_path = public
as $$
  select coalesce(json_agg(json_build_object(
           'feeder_id',         f.id,
           'display_name',      f.display_name,
           'is_public',         f.is_public,
           'last_heartbeat_at', f.last_heartbeat_at,
           'claimed_at',        o.claimed_at,
           'storage_tier',      f.storage_tier,
           'effective_tier',    feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at),
           'storage_renews_at', f.storage_renews_at,
           'comped',            storage_feeder_comped(f.id),
           'subscription_id',   sf.subscription_id
         ) order by f.display_name), '[]'::json)
    from feeder_owners o
    join feeders f on f.id = o.feeder_id
    left join storage_subscription_feeders sf on sf.feeder_id = f.id
   where o.user_id = auth.uid();
$$;

-- My plans: one row per subscription this account has paid for.
create or replace function my_storage_plans()
returns json
language sql stable security definer
set search_path = public
as $$
  select coalesce(json_agg(json_build_object(
           'subscription_id',      s.id,
           'tier',                 s.tier,
           'status',               s.status,
           'live',                 storage_subscription_live(s.status),
           'current_period_end',   s.current_period_end,
           'cancel_at_period_end', s.cancel_at_period_end,
           'feeder_limit',         storage_plan_feeder_limit(s.tier),
           'feeders_used',         (select count(*) from storage_subscription_feeders sf
                                     where sf.subscription_id = s.id)
         ) order by s.created_at desc), '[]'::json)
    from storage_subscriptions s
   where s.user_id = auth.uid()
     and (storage_subscription_live(s.status)
          or coalesce(s.ended_at, s.updated_at) > now() - interval '90 days');
$$;

-- Put one of my feeders on one of my live plans.
create or replace function storage_assign_feeder(p_feeder_id uuid, p_subscription_id text)
returns json
language plpgsql security definer
set search_path = public
as $$
declare
  s storage_subscriptions%rowtype;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;

  if not exists (select 1 from feeder_owners
                  where feeder_id = p_feeder_id and user_id = auth.uid()) then
    raise exception 'That feeder is not linked to your account';
  end if;

  select * into s from storage_subscriptions
   where id = p_subscription_id and user_id = auth.uid();
  if s.id is null then raise exception 'Plan not found'; end if;
  if not storage_subscription_live(s.status) then
    raise exception 'That plan has ended';
  end if;
  if storage_feeder_comped(p_feeder_id) then
    raise exception 'This feeder already has a free plan from BirdWatchAI';
  end if;
  if exists (select 1 from storage_subscription_feeders
              where feeder_id = p_feeder_id and subscription_id = s.id) then
    return json_build_object('ok', true, 'already', true);
  end if;
  if (select count(*) from storage_subscription_feeders where subscription_id = s.id)
       >= storage_plan_feeder_limit(s.tier) then
    raise exception 'Your % plan already covers % feeders. Remove one first, or switch to Pro.',
      initcap(s.tier), storage_plan_feeder_limit(s.tier);
  end if;

  insert into storage_subscription_feeders (feeder_id, subscription_id)
  values (p_feeder_id, s.id)
  on conflict (feeder_id) do update
     set subscription_id = excluded.subscription_id,
         assigned_at     = now();

  perform storage_sync_subscription(s.id);
  return json_build_object('ok', true);
end;
$$;

-- Take one of my feeders off its plan. It keeps its tier for the usual
-- 30-day grace from now, so nothing disappears the same day.
create or replace function storage_unassign_feeder(p_feeder_id uuid)
returns json
language plpgsql security definer
set search_path = public
as $$
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;

  delete from storage_subscription_feeders sf
   using storage_subscriptions s
   where sf.feeder_id = p_feeder_id
     and s.id = sf.subscription_id
     and s.user_id = auth.uid();
  if not found then
    raise exception 'That feeder is not on one of your plans';
  end if;

  update feeders
     set storage_renews_at = least(coalesce(storage_renews_at, now()), now())
   where id = p_feeder_id and storage_tier <> 'free';
  return json_build_object('ok', true);
end;
$$;


-- ── 6. Grants (all three revokes, always — see birdwatchai-server CLAUDE.md)

revoke all on function storage_plan_feeder_limit(text)            from public, anon, authenticated;
revoke all on function storage_subscription_live(text)            from public, anon, authenticated;
revoke all on function storage_feeder_comped(uuid)                from public, anon, authenticated;
revoke all on function storage_sync_subscription(text)            from public, anon, authenticated;
revoke all on function storage_record_subscription(text, uuid, text, text, text, timestamptz, boolean, timestamptz, boolean, uuid)
                                                                   from public, anon, authenticated;
grant execute on function storage_sync_subscription(text) to service_role;
grant execute on function storage_record_subscription(text, uuid, text, text, text, timestamptz, boolean, timestamptz, boolean, uuid)
  to service_role;
grant execute on function storage_plan_feeder_limit(text)  to service_role;
grant execute on function storage_subscription_live(text)  to service_role;
grant execute on function storage_feeder_comped(uuid)      to service_role;

revoke all on function my_feeders()                              from public, anon;
revoke all on function my_storage_plans()                        from public, anon;
revoke all on function storage_assign_feeder(uuid, text)         from public, anon;
revoke all on function storage_unassign_feeder(uuid)             from public, anon;
grant execute on function my_feeders()                      to authenticated;
grant execute on function my_storage_plans()                to authenticated;
grant execute on function storage_assign_feeder(uuid, text) to authenticated;
grant execute on function storage_unassign_feeder(uuid)     to authenticated;
