-- ════════════════════════════════════════════════════════════════════
--  Feeder storage tiers — step 1: the tier itself + admin setter
-- ════════════════════════════════════════════════════════════════════
--
--  Per-feeder storage subscription (Stream 2 in
--  birdwatchai-server/docs/PRICING-AND-LICENSING.md). The tier decides
--  how long a feeder's community PHOTOS / VIDEOS / AUDIO stay online:
--
--    free   30 days
--    plus    1 year    (~$39/yr planned, 2 feeders per account)
--    pro     2 years   (~$89/yr planned, 10 feeders per account)
--
--  Detection rows, stats and life lists are kept forever on every tier.
--  Tiers decided 2026-12-02; see the pricing doc for the full table.
--
--  Not to be confused with setup-community-tiers.sql (small/medium/large),
--  which is the one-time paid-COMMUNITY unlock. That fee buys grouping
--  and privacy only; it never includes storage for members' media.
--
--  This step only ADDS the tier and a way for an admin to set it.
--  Nothing expires yet: the expiry job is step 2.
--
--  Rebuilt fresh on 2026-12-02 from the unmerged June draft
--  (branch claude/subscription-tiers), using today's token-based
--  admin guard (moderator_session_role) instead of email + password.
--
--  Apply: paste into the Supabase SQL editor (project lsamggztfizmkyljdgwq).
--  Idempotent — safe to re-run.
-- ════════════════════════════════════════════════════════════════════


-- ── 1. Tier columns on feeders ──────────────────────────────────────
--
-- Every existing feeder lands on 'free'. granted_by / granted_at record
-- who set the tier, so the later Stripe sync can tell a comped account
-- (granted_by = an admin email) from a paid one (granted_by = 'stripe')
-- and leave comps alone. grant_note is free text for WHY a tier was
-- set by hand ("early beta tester", "Roland Park school", "family"),
-- so a comp can still be explained a year later.

alter table feeders
  add column if not exists storage_tier        text not null default 'free',
  add column if not exists storage_renews_at   timestamptz,
  add column if not exists storage_granted_by  text,
  add column if not exists storage_granted_at  timestamptz,
  add column if not exists storage_grant_note  text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'feeders_storage_tier_chk'
  ) then
    alter table feeders
      add constraint feeders_storage_tier_chk
      check (storage_tier in ('free', 'plus', 'pro'));
  end if;
end $$;


-- ── 2. Retention lookup ─────────────────────────────────────────────
--
-- One place that maps a tier to its window, used by step 2's expiry
-- job and by anything that wants to show "1-year photos".

create or replace function storage_tier_retention(p_tier text)
returns interval
language sql immutable
as $$
  select case p_tier
    when 'free' then interval '30 days'
    when 'plus' then interval '1 year'
    when 'pro'  then interval '2 years'
  end
$$;


-- ── 3. Admin setter ─────────────────────────────────────────────────
--
-- Admin-only. Covers comping an account now and is the same call the
-- Stripe webhook will make later. p_renews_at null = indefinite (the
-- usual case for a comp); a date = the paid-through date. p_note is
-- the reason; it replaces any earlier note, and null clears it.

create or replace function admin_set_feeder_storage_tier(
  p_token      text,
  p_feeder_id  uuid,
  p_tier       text,
  p_renews_at  timestamptz default null,
  p_note       text        default null
)
returns json
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  mod         json;
  admin_email text;
  f           feeders%rowtype;
begin
  -- One lookup gives both role and email (tokens are stored hashed, so
  -- there is no cheaper way to get the email back from the token).
  mod := moderator_session_lookup(p_token);
  if mod is null or mod ->> 'role' is distinct from 'admin' then
    raise exception 'Admin access required';
  end if;
  admin_email := mod ->> 'email';

  if p_tier is null or p_tier not in ('free', 'plus', 'pro') then
    raise exception 'Invalid tier %, expected free, plus or pro', p_tier;
  end if;

  update feeders
     set storage_tier       = p_tier,
         storage_renews_at  = p_renews_at,
         storage_granted_by = coalesce(admin_email, 'admin'),
         storage_granted_at = now(),
         storage_grant_note = nullif(trim(p_note), '')
   where id = p_feeder_id
  returning * into f;

  if f.id is null then
    raise exception 'No feeder with id %', p_feeder_id;
  end if;

  return json_build_object(
    'feeder_id',  f.id,
    'tier',       f.storage_tier,
    'renews_at',  f.storage_renews_at,
    'granted_by', f.storage_granted_by,
    'granted_at', f.storage_granted_at,
    'note',       f.storage_grant_note
  );
end;
$$;

revoke all on function admin_set_feeder_storage_tier(text, uuid, text, timestamptz, text) from public;
grant execute on function admin_set_feeder_storage_tier(text, uuid, text, timestamptz, text) to anon, authenticated;
