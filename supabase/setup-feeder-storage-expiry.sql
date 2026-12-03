-- ════════════════════════════════════════════════════════════════════
--  Feeder storage tiers — step 2: media expiry
-- ════════════════════════════════════════════════════════════════════
--
--  Needs setup-feeder-storage-tiers.sql (step 1) first.
--
--  A feeder's tier decides how long its community PHOTOS, VIDEOS and
--  AUDIO stay online (storage_tier_retention: 30 days / 1 year / 2 years).
--  Detection rows, comments, reactions and life lists are never touched:
--  only the three media URLs.
--
--  THREE STAGES, RUN NIGHTLY BY purge-expired-media
--    1. RESTORE  hidden media that fits the feeder's window again (an
--                upgrade, a late payment, an owner marking it "keep").
--                Always runs: putting things back is never harmful.
--    2. HIDE     media past the window. The URLs move to the private
--                storage_archived_media table, so the site stops showing
--                them (and the public API can't read them), but the
--                FILES STAY.
--                Gated by storage_expiry_config.hide_enabled.
--    3. DELETE   files hidden for longer than storage_hidden_hold()
--                (30 days). Only this stage removes anything, and the
--                files are removed by the edge function, not by SQL.
--                Gated by storage_expiry_config.delete_enabled.
--
--  Both switches start OFF. Use storage_expiry_preview() to see what a
--  run would do before turning either on.
--
--  LAPSED PLANS ARE DERIVED, NOT MUTATED
--  A paid plan whose storage_renews_at has passed keeps its tier for
--  storage_lapse_grace() (30 days); after that it is treated as free.
--  Nothing rewrites storage_tier when a plan lapses, so a late payment
--  is just a new storage_renews_at — the same approach as the school
--  term (community_school_state).
--
--  NEVER EXPIRES
--    * media an owner marked keep (media_kept_at); the per-tier cap on
--      how many is enforced where "keep" is set, not here
--    * media a classroom teacher question points at, so a lesson can't
--      lose its clip
--
--  Apply: paste into the Supabase SQL editor (project lsamggztfizmkyljdgwq).
--  Idempotent — safe to re-run.
-- ════════════════════════════════════════════════════════════════════


-- ── 1. Switches ─────────────────────────────────────────────────────
--
-- One row. Turn a stage on with e.g.
--   update storage_expiry_config set hide_enabled = true;

create table if not exists storage_expiry_config (
  id              boolean primary key default true check (id),
  hide_enabled    boolean not null default false,
  delete_enabled  boolean not null default false,
  hide_batch      int     not null default 2000,
  delete_batch    int     not null default 200,
  updated_at      timestamptz not null default now()
);
insert into storage_expiry_config (id) values (true) on conflict do nothing;

alter table storage_expiry_config enable row level security;
revoke all on storage_expiry_config from anon, authenticated;


-- ── 2. Columns on community_detections ──────────────────────────────

alter table community_detections
  add column if not exists media_hidden_at     timestamptz,
  add column if not exists media_deleted_at    timestamptz,
  add column if not exists media_kept_at       timestamptz;

-- Where a hidden row's links wait out the hold. A table of its own, not
-- columns on community_detections: anon can SELECT every column there
-- (the site reads it with select=*), so links parked in columns were
-- still one REST call away. No policies, no grants: maintenance only.
create table if not exists storage_archived_media (
  detection_id  uuid primary key references community_detections(id) on delete cascade,
  image_url     text,
  video_url     text,
  audio_url     text,
  archived_at   timestamptz not null default now()
);
alter table storage_archived_media enable row level security;
revoke all on storage_archived_media from public, anon, authenticated;
grant all on storage_archived_media to service_role;

-- Earlier versions parked the links in archived_* columns. Move any there
-- into the table, then drop the columns.
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'community_detections'
                and column_name = 'archived_image_url') then
    execute $m$
      insert into storage_archived_media (detection_id, image_url, video_url, audio_url, archived_at)
      select id, archived_image_url, archived_video_url, archived_audio_url, coalesce(media_hidden_at, now())
        from community_detections
       where archived_image_url is not null or archived_video_url is not null or archived_audio_url is not null
      on conflict (detection_id) do nothing$m$;
    alter table community_detections
      drop column archived_image_url,
      drop column archived_video_url,
      drop column archived_audio_url;
  end if;
end $$;

create index if not exists idx_community_detections_feeder_detected
  on community_detections (feeder_id, detected_at);
create index if not exists idx_community_detections_media_hidden
  on community_detections (media_hidden_at)
  where media_hidden_at is not null and media_deleted_at is null;


-- ── 3. Rules ────────────────────────────────────────────────────────

create or replace function storage_lapse_grace() returns interval
  language sql immutable as $$ select interval '30 days' $$;

create or replace function storage_hidden_hold() returns interval
  language sql immutable as $$ select interval '30 days' $$;

-- The tier a feeder gets TODAY: its own tier, unless a dated plan ended
-- more than storage_lapse_grace() ago.
create or replace function feeder_effective_storage_tier(p_tier text, p_renews_at timestamptz)
returns text
language sql stable as $$
  select case
    when p_renews_at is not null and now() > p_renews_at + storage_lapse_grace() then 'free'
    else coalesce(p_tier, 'free')
  end
$$;

create or replace function storage_media_protected(p_detection_id uuid, p_kept_at timestamptz)
returns boolean
language sql stable as $$
  select p_kept_at is not null
      or exists (select 1 from classroom_teacher_questions q
                  where q.detection_id = p_detection_id
                     or q.clip_detection_id = p_detection_id)
$$;

-- Media links come in two shapes; both name a bucket and a path.
--   https://<ref>.supabase.co/storage/v1/object/public/<bucket>/<path>
--   private://<bucket>/<path>
create or replace function storage_url_object(p_url text, out bucket text, out path text)
language sql immutable as $$
  select m[1], m[2]
    from (select coalesce(
            regexp_match(p_url, '^https?://[^/]+/storage/v1/object/(?:public|sign|authenticated)/([^/]+)/([^?#]+)'),
            regexp_match(p_url, '^private://([^/]+)/([^?#]+)')) as m) x
$$;


-- ── 4. Guard: hidden media can't be put back by an app ──────────────
--
-- The desktop app's Settings → Reconcile re-uploads any photo or clip
-- the community row is missing, and an old app version will keep doing
-- that. Without this, a reconcile would undo the hide. Only
-- storage_restore_media (which sets birdwatch.storage_restore) may
-- write the URLs of a hidden row.

create or replace function storage_guard_hidden_media()
returns trigger
language plpgsql as $$
begin
  if old.media_hidden_at is not null
     and coalesce(current_setting('birdwatch.storage_restore', true), '') <> 'on' then
    new.image_url       := old.image_url;
    new.video_url       := old.video_url;
    new.audio_url       := old.audio_url;
    -- Un-hiding is restore's job; any other change to the date is fine.
    new.media_hidden_at := coalesce(new.media_hidden_at, old.media_hidden_at);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_storage_guard_hidden_media on community_detections;
create trigger trg_storage_guard_hidden_media
  before update on community_detections
  for each row execute function storage_guard_hidden_media();


-- ── 5. Restore ──────────────────────────────────────────────────────
--
-- p_feeder_id null = every feeder. Returns how many rows came back.
-- Called nightly, and should be called straight after any tier change
-- (admin grant, Stripe webhook) so an upgrade shows at once.

create or replace function storage_restore_media(p_feeder_id uuid default null)
returns int
language plpgsql security definer
set search_path = public, extensions
as $$
declare n int;
begin
  perform set_config('birdwatch.storage_restore', 'on', true);

  update community_detections d
     set image_url       = coalesce(a.image_url, d.image_url),
         video_url       = coalesce(a.video_url, d.video_url),
         audio_url       = coalesce(a.audio_url, d.audio_url),
         media_hidden_at = null
    from feeders f, community_detections d0
    left join storage_archived_media a on a.detection_id = d0.id
   where d0.id = d.id
     and f.id = d.feeder_id
     and (p_feeder_id is null or d.feeder_id = p_feeder_id)
     and d.media_hidden_at is not null
     and d.media_deleted_at is null
     and (d.detected_at >= now() - storage_tier_retention(
            feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at))
          or storage_media_protected(d.id, d.media_kept_at));
  get diagnostics n = row_count;

  -- The links are back on their rows; drop the parked copies.
  delete from storage_archived_media a
   using community_detections d
   where d.id = a.detection_id and d.media_hidden_at is null
     and (p_feeder_id is null or d.feeder_id = p_feeder_id);

  perform set_config('birdwatch.storage_restore', 'off', true);
  return n;
end;
$$;


-- ── 6. Hide ─────────────────────────────────────────────────────────
--
-- Returns how many rows were hidden; 0 when hide_enabled is off.

create or replace function storage_hide_expired_media()
returns int
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  cfg storage_expiry_config%rowtype;
  n   int;
begin
  select * into cfg from storage_expiry_config;
  if not coalesce(cfg.hide_enabled, false) then
    return 0;
  end if;

  with due as (
    select d2.id, d2.image_url, d2.video_url, d2.audio_url
      from community_detections d2
      join feeders f on f.id = d2.feeder_id
     where d2.media_hidden_at is null
       and (d2.image_url is not null or d2.video_url is not null or d2.audio_url is not null)
       and d2.detected_at < now() - storage_tier_retention(
             feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at))
       and not storage_media_protected(d2.id, d2.media_kept_at)
     order by d2.detected_at
     limit cfg.hide_batch
  ), parked as (
    insert into storage_archived_media (detection_id, image_url, video_url, audio_url)
    select id, image_url, video_url, audio_url from due
    on conflict (detection_id) do update
       set image_url   = coalesce(excluded.image_url, storage_archived_media.image_url),
           video_url   = coalesce(excluded.video_url, storage_archived_media.video_url),
           audio_url   = coalesce(excluded.audio_url, storage_archived_media.audio_url),
           archived_at = now()
    returning detection_id
  )
  update community_detections d
     set image_url       = null,
         video_url       = null,
         audio_url       = null,
         media_hidden_at = now()
    from parked
   where d.id = parked.detection_id;
  get diagnostics n = row_count;
  return n;
end;
$$;


-- ── 7. Delete (two calls, so a failed file removal loses nothing) ───
--
-- storage_take_deletable_media() lists the files of rows hidden longer
-- than storage_hidden_hold(). The edge function removes those files,
-- then calls storage_mark_media_deleted() with the rows it cleared.
-- Returns nothing when delete_enabled is off.
--
-- A file still linked from any row that is NOT being deleted (live or
-- held) is skipped, so a shared file can never be removed from under
-- another detection.

create or replace function storage_take_deletable_media()
returns table (detection_id uuid, bucket text, path text)
language plpgsql security definer
set search_path = public, extensions
as $$
declare cfg storage_expiry_config%rowtype;
begin
  select * into cfg from storage_expiry_config;
  if not coalesce(cfg.delete_enabled, false) then
    return;
  end if;

  return query
  with due as (
    select d.id, a.image_url as a_image, a.video_url as a_video, a.audio_url as a_audio
      from community_detections d
      join storage_archived_media a on a.detection_id = d.id
     where d.media_hidden_at is not null
       and d.media_deleted_at is null
       and d.media_hidden_at < now() - storage_hidden_hold()
       and not storage_media_protected(d.id, d.media_kept_at)
     order by d.media_hidden_at
     limit cfg.delete_batch
  ), files as (
    select due.id, u.url
      from due
      cross join lateral (values (due.a_image), (due.a_video), (due.a_audio)) u(url)
     where u.url is not null
  )
  select files.id, (storage_url_object(files.url)).bucket, (storage_url_object(files.url)).path
    from files
   where (storage_url_object(files.url)).bucket is not null
     and not exists (
       select 1 from community_detections o
        where o.id not in (select due.id from due)
          and files.url in (o.image_url, o.video_url, o.audio_url))
     and not exists (
       select 1 from storage_archived_media oa
        where oa.detection_id not in (select due.id from due)
          and files.url in (oa.image_url, oa.video_url, oa.audio_url));
end;
$$;

-- Clears the archive links of rows whose files are gone. Re-checks that
-- each row is still hidden and past the hold, so a row restored in the
-- meantime is left alone. Returns how many rows were marked.
create or replace function storage_mark_media_deleted(p_ids uuid[])
returns int
language plpgsql security definer
set search_path = public, extensions
as $$
declare n int;
begin
  update community_detections d
     set media_deleted_at = now()
   where d.id = any(p_ids)
     and d.media_hidden_at is not null
     and d.media_deleted_at is null
     and d.media_hidden_at < now() - storage_hidden_hold();
  get diagnostics n = row_count;

  delete from storage_archived_media a
   using community_detections d
   where d.id = a.detection_id and d.id = any(p_ids) and d.media_deleted_at is not null;
  return n;
end;
$$;


-- ── 8. Preview ──────────────────────────────────────────────────────
--
-- What a run would do, per feeder, ignoring the switches:
--   select * from storage_expiry_preview();

create or replace function storage_expiry_preview()
returns table (
  feeder           text,
  tier             text,
  effective_tier   text,
  renews_at        date,
  would_hide       bigint,
  would_restore    bigint,
  held_now         bigint,
  would_delete     bigint,
  protected_rows   bigint
)
language sql stable security definer
set search_path = public, extensions
as $$
  select f.display_name,
         f.storage_tier,
         feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at),
         f.storage_renews_at::date,
         count(*) filter (where d.media_hidden_at is null
                            and (d.image_url is not null or d.video_url is not null or d.audio_url is not null)
                            and d.detected_at < now() - storage_tier_retention(
                                  feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at))
                            and not storage_media_protected(d.id, d.media_kept_at)),
         count(*) filter (where d.media_hidden_at is not null and d.media_deleted_at is null
                            and (d.detected_at >= now() - storage_tier_retention(
                                   feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at))
                                 or storage_media_protected(d.id, d.media_kept_at))),
         count(*) filter (where d.media_hidden_at is not null and d.media_deleted_at is null),
         count(*) filter (where d.media_hidden_at is not null and d.media_deleted_at is null
                            and d.media_hidden_at < now() - storage_hidden_hold()
                            and not storage_media_protected(d.id, d.media_kept_at)),
         count(*) filter (where storage_media_protected(d.id, d.media_kept_at))
    from feeders f
    left join community_detections d on d.feeder_id = f.id
   group by f.id, f.display_name, f.storage_tier, f.storage_renews_at
   order by f.display_name
$$;


-- ── 9. Who may call what ────────────────────────────────────────────
--
-- All of these are maintenance: the nightly edge function (service
-- role) and the SQL editor. None is callable with the public anon key.
-- PUBLIC is revoked explicitly — revoking only anon/authenticated
-- leaves a function callable (see birdwatchai-server/CLAUDE.md).

do $$
declare fn text;
begin
  foreach fn in array array[
    'storage_restore_media(uuid)',
    'storage_hide_expired_media()',
    'storage_take_deletable_media()',
    'storage_mark_media_deleted(uuid[])',
    'storage_expiry_preview()'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end $$;


-- ── 10. Nightly schedule ────────────────────────────────────────────
--
-- 03:30 UTC, outside the other jobs. With both switches off a run only
-- restores (nothing to restore yet) and reports zeros.

select cron.unschedule('purge-expired-media')
 where exists (select 1 from cron.job where jobname = 'purge-expired-media');

select cron.schedule(
  'purge-expired-media',
  '30 3 * * *',
  $$
    select net.http_post(
      url     := 'https://lsamggztfizmkyljdgwq.supabase.co/functions/v1/purge-expired-media',
      body    := '{}'::jsonb,
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')
      ),
      timeout_milliseconds := 60000
    );
  $$
);
