-- ════════════════════════════════════════════════════════════════════
--  Feeder storage tiers — step 3: what each plan unlocks
-- ════════════════════════════════════════════════════════════════════
--
--  Needs setup-feeder-storage-tiers.sql, -expiry.sql, -grants.sql and
--  -billing.sql first.
--
--  WHAT A PLAN UNLOCKS (per feeder, by its EFFECTIVE tier)
--                      Free   Plus   Pro
--    photos kept       30 d   1 yr   2 yr   (setup-feeder-storage-expiry.sql)
--    ⭐ keep forever    10     100    500    storage_keep_media()
--    logo on the site   -      yes    yes    site-side (community-views.js)
--    full-history CSV   -      yes    yes    storage_export_feeder_history()
--    live view          -      -      yes    live-token edge function
--    website widget     -      -      yes    docs/widget.html
--    Featured feeder    -      -      yes    community_featured_feeder()
--
--  Display-side gating only: nothing is deleted when a feeder lacks a
--  feature. A logo uploaded on Free is simply not shown until Plus.
--
--  THE SWITCH
--  storage_expiry_config.enforce_tiers (default OFF). While it is off,
--  storage_feeder_plan() calls every feeder 'pro', so nothing a feeder
--  can do today changes before plans go on sale. Turn it on at launch:
--    update storage_expiry_config set enforce_tiers = true;
--  The keep LIMIT and the CSV export always use the real tier: both are
--  only reachable from My feeders, which is hidden until launch.
--
--  Apply: paste into the Supabase SQL editor (project lsamggztfizmkyljdgwq).
--  Idempotent — safe to re-run.
-- ════════════════════════════════════════════════════════════════════


-- ── 1. Switch + plan lookup ─────────────────────────────────────────

alter table storage_expiry_config
  add column if not exists enforce_tiers boolean not null default false;

create or replace function storage_tiers_enforced()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select coalesce((select c.enforce_tiers from storage_expiry_config c where c.id), false)
$$;

-- The plan that decides features: the effective tier when enforced, else
-- 'pro'. SECURITY INVOKER, so the caller's RLS applies: anon learns nothing
-- about a private feeder it can't already see (null comes back).
create or replace function storage_feeder_plan(p_feeder_id uuid)
returns text
language sql stable
set search_path = public
as $$
  select case when storage_tiers_enforced() then
                feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at)
              else 'pro' end
    from feeders f
   where f.id = p_feeder_id
$$;

create or replace function storage_keep_limit(p_tier text)
returns int
language sql immutable as $$
  select case p_tier when 'pro' then 500 when 'plus' then 100 else 10 end
$$;


-- ── 2. ⭐ Keep this photo ────────────────────────────────────────────
--
-- Owner only (feeder_owners). Keeping marks media_kept_at, which the
-- nightly hide skips forever; keeping something already hidden puts it
-- straight back. Un-keeping just clears the mark: the next nightly run
-- hides it if it is past the window.

create or replace function storage_keep_media(p_detection_id uuid, p_keep boolean)
returns json
language plpgsql security definer
set search_path = public
as $$
declare
  d        record;
  v_tier   text;
  v_limit  int;
  v_used   int;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;

  select cd.id, cd.feeder_id, cd.media_kept_at, cd.media_hidden_at, cd.media_deleted_at,
         coalesce(cd.image_url, cd.video_url, cd.audio_url,
                  a.image_url, a.video_url, a.audio_url) as any_media
    into d
    from community_detections cd
    left join storage_archived_media a on a.detection_id = cd.id
   where cd.id = p_detection_id;
  if not found then raise exception 'Sighting not found.'; end if;

  if not exists (select 1 from feeder_owners o
                  where o.feeder_id = d.feeder_id and o.user_id = auth.uid()) then
    raise exception 'Only the feeder''s owner can keep its photos.';
  end if;

  select feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at)
    into v_tier from feeders f where f.id = d.feeder_id;
  v_limit := storage_keep_limit(v_tier);

  -- Serialise keeps per feeder so two quick clicks can't both squeeze
  -- under the limit.
  perform pg_advisory_xact_lock(hashtext('storage_keep:' || d.feeder_id::text));
  select count(*) into v_used from community_detections
   where feeder_id = d.feeder_id and media_kept_at is not null;

  if p_keep then
    if d.media_kept_at is null then
      if d.media_deleted_at is not null or d.any_media is null then
        raise exception 'This sighting has no photo to keep.';
      end if;
      if v_used >= v_limit then
        raise exception 'You''ve kept % of % photos on this feeder''s plan. Un-keep one, or upgrade for more.',
          v_used, v_limit;
      end if;
      update community_detections set media_kept_at = now() where id = d.id;
      v_used := v_used + 1;
      if d.media_hidden_at is not null then
        perform storage_restore_media(d.feeder_id);
      end if;
    end if;
  elsif d.media_kept_at is not null then
    update community_detections set media_kept_at = null where id = d.id;
    v_used := v_used - 1;
  end if;

  return json_build_object('kept', p_keep, 'used', v_used, 'limit', v_limit, 'tier', v_tier);
end;
$$;


-- ── 3. Full-history CSV (Plus / Pro, owner only) ────────────────────
--
-- Pages of up to 5000 rows, newest first, keyed on (detected_at, id) so a
-- page boundary never drops or repeats a row. The site loops until a page
-- comes back short. Returns json, not a set, so PostgREST's row cap
-- doesn't truncate it. The owner gets their own expired photos' links too:
-- it's their data.

create or replace function storage_export_feeder_history(
  p_feeder_id uuid, p_before_at timestamptz default null, p_before_id uuid default null,
  p_limit int default 5000)
returns json
language plpgsql stable security definer
set search_path = public
as $$
declare v_tier text;
begin
  if auth.uid() is null then raise exception 'Sign in first.'; end if;
  if not exists (select 1 from feeder_owners o
                  where o.feeder_id = p_feeder_id and o.user_id = auth.uid()) then
    raise exception 'Only the feeder''s owner can download its history.';
  end if;
  select feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at)
    into v_tier from feeders f where f.id = p_feeder_id;
  if v_tier not in ('plus', 'pro') then
    raise exception 'Full-history download comes with Community Plus or Pro.';
  end if;

  return coalesce((
    select json_agg(r order by r.detected_at desc, r.id desc)
      from (
        select d.id, d.detected_at, d.species, d.confidence, d.rarity, d.is_bird, d.is_heard,
               d.temperature, d.zip_code, d.latitude, d.longitude,
               coalesce(d.image_url, a.image_url) as image_url,
               coalesce(d.video_url, a.video_url) as video_url,
               coalesce(d.audio_url, a.audio_url) as audio_url,
               case when d.media_deleted_at is not null then 'deleted'
                    when d.media_hidden_at  is not null then 'expired'
                    else 'online' end as media_status,
               d.media_kept_at is not null as kept
          from community_detections d
          left join storage_archived_media a on a.detection_id = d.id
         where d.feeder_id = p_feeder_id
           and (p_before_at is null
                or (d.detected_at, d.id) < (p_before_at, coalesce(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
         order by d.detected_at desc, d.id desc
         limit least(greatest(coalesce(p_limit, 5000), 1), 5000)
      ) r), '[]'::json);
end;
$$;


-- ── 4. Featured feeder ──────────────────────────────────────────────
--
-- One public Pro feeder with sightings in the last 14 days, rotating each
-- ISO week (a stable hash of feeder id + week, so everyone sees the same
-- one all week). An admin pin overrides it until it expires or is cleared.

create table if not exists storage_featured_pin (
  id         boolean primary key default true check (id),
  feeder_id  uuid not null references feeders(id) on delete cascade,
  pinned_by  text not null,
  pinned_at  timestamptz not null default now(),
  until      timestamptz
);
alter table storage_featured_pin enable row level security;
revoke all on storage_featured_pin from public, anon, authenticated;
grant all on storage_featured_pin to service_role;

create or replace function community_featured_feeder()
returns json
language sql stable security definer
set search_path = public
as $$
  with pick as (
    select p.feeder_id as id, true as pinned
      from storage_featured_pin p join feeders f on f.id = p.feeder_id
     where f.is_public and (p.until is null or p.until > now())
    union all
    select c.id, false from (
      select f.id from feeders f
       where f.is_public
         and (not storage_tiers_enforced()
              or feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at) = 'pro')
         and exists (select 1 from community_detections d
                      where d.feeder_id = f.id and d.detected_at > now() - interval '14 days')
       order by md5(f.id::text || to_char(now() at time zone 'utc', 'IYYY-IW'))
       limit 1) c
  ), chosen as (
    select * from pick order by pinned desc limit 1
  )
  select json_build_object(
           'feeder_id',    f.id,
           'display_name', f.display_name,
           'zip_code',     f.zip_code,
           'logo_url',     case when f.logo_url like 'https://%' then f.logo_url end,
           'pinned',       ch.pinned,
           'sightings_7d', (select count(*) from community_detections d
                             where d.feeder_id = f.id and d.detected_at > now() - interval '7 days'),
           'species_7d',   (select count(distinct d.species) from community_detections d
                             where d.feeder_id = f.id and d.detected_at > now() - interval '7 days'
                               and coalesce(d.is_bird, true)),
           'photo', (select json_build_object('image_url', d.image_url, 'species', d.species,
                                              'detected_at', d.detected_at, 'id', d.id)
                       from community_detections d
                      where d.feeder_id = f.id and d.image_url is not null
                        and not coalesce(d.is_heard, false)
                        and d.detected_at > now() - interval '14 days'
                      order by d.confidence desc nulls last, d.detected_at desc
                      limit 1))
    from chosen ch join feeders f on f.id = ch.id
$$;

create or replace function admin_set_featured_feeder(
  p_token text, p_feeder_id uuid default null, p_until timestamptz default null)
returns json
language plpgsql security definer
set search_path = public
as $$
declare mod json;
begin
  mod := moderator_session_lookup(p_token);
  if mod is null or mod ->> 'role' is distinct from 'admin' then
    raise exception 'Admin access required';
  end if;
  if p_feeder_id is null then
    delete from storage_featured_pin where id;
    return json_build_object('pinned', false);
  end if;
  if not exists (select 1 from feeders where id = p_feeder_id and is_public) then
    raise exception 'Only a public feeder can be featured.';
  end if;
  insert into storage_featured_pin (id, feeder_id, pinned_by, pinned_at, until)
  values (true, p_feeder_id, mod ->> 'email', now(), p_until)
  on conflict (id) do update
     set feeder_id = excluded.feeder_id, pinned_by = excluded.pinned_by,
         pinned_at = excluded.pinned_at, until = excluded.until;
  return json_build_object('pinned', true, 'feeder_id', p_feeder_id, 'until', p_until);
end;
$$;


-- ── 5. Admin: every feeder's plan (Site admin → Plans) ──────────────

-- Not STABLE: moderator_session_lookup touches the session's last-used time,
-- and a stable function runs read-only ("cannot execute UPDATE").
create or replace function admin_list_feeder_plans(p_token text)
returns json
language plpgsql volatile security definer
set search_path = public, auth
as $$
declare mod json;
begin
  mod := moderator_session_lookup(p_token);
  if mod is null or mod ->> 'role' is distinct from 'admin' then
    raise exception 'Admin access required';
  end if;

  return json_build_object(
    'enforced', storage_tiers_enforced(),
    'pin', (select json_build_object('feeder_id', p.feeder_id, 'pinned_by', p.pinned_by,
                                     'pinned_at', p.pinned_at, 'until', p.until)
              from storage_featured_pin p),
    'feeders', coalesce((
      select json_agg(x order by x.display_name)
        from (
          select f.id as feeder_id, f.display_name, f.is_public,
                 f.storage_tier, f.storage_renews_at,
                 feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at) as effective_tier,
                 g.granted_by, g.granted_at, g.note,
                 sf.subscription_id,
                 (select string_agg(u.email, ', ' order by u.email)
                    from feeder_owners o join auth.users u on u.id = o.user_id
                   where o.feeder_id = f.id) as owners,
                 (select count(*) from community_detections d
                   where d.feeder_id = f.id and d.media_kept_at is not null) as kept,
                 (select max(d.detected_at) from community_detections d
                   where d.feeder_id = f.id) as last_detection_at
            from feeders f
            left join feeder_storage_grants g on g.feeder_id = f.id
            left join storage_subscription_feeders sf on sf.feeder_id = f.id
        ) x), '[]'::json));
end;
$$;


-- ── 6. Grants ───────────────────────────────────────────────────────
-- All three revokes, always (see CLAUDE.md: PUBLIC holds EXECUTE by default).

revoke all on function storage_tiers_enforced()                     from public, anon, authenticated;
revoke all on function storage_feeder_plan(uuid)                    from public, anon, authenticated;
revoke all on function storage_keep_limit(text)                     from public, anon, authenticated;
revoke all on function storage_keep_media(uuid, boolean)            from public, anon, authenticated;
revoke all on function storage_export_feeder_history(uuid, timestamptz, uuid, int) from public, anon, authenticated;
revoke all on function community_featured_feeder()                  from public, anon, authenticated;
revoke all on function admin_set_featured_feeder(text, uuid, timestamptz) from public, anon, authenticated;
revoke all on function admin_list_feeder_plans(text)                from public, anon, authenticated;

-- Public facts: whether tiers are enforced, a feeder's plan (RLS applies),
-- the featured feeder.
grant execute on function storage_tiers_enforced()   to anon, authenticated, service_role;
grant execute on function storage_feeder_plan(uuid)  to anon, authenticated, service_role;
grant execute on function storage_keep_limit(text)   to anon, authenticated, service_role;
grant execute on function community_featured_feeder() to anon, authenticated, service_role;
-- Signed-in owners.
grant execute on function storage_keep_media(uuid, boolean) to authenticated, service_role;
grant execute on function storage_export_feeder_history(uuid, timestamptz, uuid, int) to authenticated, service_role;
-- Admin RPCs check the moderator token themselves (same as admin_set_feeder_storage_tier).
grant execute on function admin_set_featured_feeder(text, uuid, timestamptz) to anon, authenticated;
grant execute on function admin_list_feeder_plans(text)                to anon, authenticated;
