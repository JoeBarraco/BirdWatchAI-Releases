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
-- Every existing feeder lands on 'free'. WHO set a tier and WHY live in
-- the private feeder_storage_grants table (setup-feeder-storage-grants.sql),
-- not here: feeders rows are readable with the public anon key.

alter table feeders
  add column if not exists storage_tier        text not null default 'free',
  add column if not exists storage_renews_at   timestamptz;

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
-- admin_set_feeder_storage_tier() now lives in
-- setup-feeder-storage-grants.sql, which writes the private grants table.
-- (Moved 2026-12-02; the first version stored the grant on feeders.)
