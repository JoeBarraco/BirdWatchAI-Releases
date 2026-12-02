-- ════════════════════════════════════════════════════════════════════
--  Feeder storage tiers — step 1c: private grant records
-- ════════════════════════════════════════════════════════════════════
--
--  Step 1 put granted_by / granted_at / grant_note on `feeders`. Anyone
--  with the public anon key can read public feeder rows, so those fields
--  (an admin's email, a free-text reason like "family/friends beta")
--  were readable by anyone. Moved 2026-12-02 into this table, which has
--  RLS on and no policies and is revoked from anon/authenticated: only
--  security-definer functions and the service role can see it.
--
--  storage_tier and storage_renews_at stay on `feeders`: the site needs
--  the tier for the Pro badge, and neither says who or why.
--
--  Run AFTER setup-feeder-storage-tiers.sql. Idempotent.
-- ════════════════════════════════════════════════════════════════════


-- ── 1. The private table ────────────────────────────────────────────
--
-- One row per feeder whose tier was set by someone: an admin email for
-- a comp, 'stripe' for a paid plan (step 4). No row = never set.

create table if not exists feeder_storage_grants (
  feeder_id   uuid primary key references feeders(id) on delete cascade,
  granted_by  text        not null,
  granted_at  timestamptz not null default now(),
  note        text
);

alter table feeder_storage_grants enable row level security;
revoke all on table feeder_storage_grants from public, anon, authenticated;
grant all on table feeder_storage_grants to service_role;


-- ── 2. Move existing values, then drop the public columns ───────────

do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'feeders'
                and column_name = 'storage_granted_by') then
    insert into feeder_storage_grants (feeder_id, granted_by, granted_at, note)
    select id, storage_granted_by, coalesce(storage_granted_at, now()), storage_grant_note
      from feeders
     where storage_granted_by is not null or storage_grant_note is not null
    on conflict (feeder_id) do nothing;

    alter table feeders
      drop column storage_granted_by,
      drop column storage_granted_at,
      drop column storage_grant_note;
  end if;
end $$;


-- ── 3. Admin setter, now writing the private table ──────────────────
--
-- Same signature and return shape as before. Also runs
-- storage_restore_media for the feeder, so an upgrade puts back any
-- media that was hidden but now fits the new window right away,
-- instead of at the next nightly run.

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
  g           feeder_storage_grants%rowtype;
  restored    integer;
begin
  mod := moderator_session_lookup(p_token);
  if mod is null or mod ->> 'role' is distinct from 'admin' then
    raise exception 'Admin access required';
  end if;
  admin_email := mod ->> 'email';

  if p_tier is null or p_tier not in ('free', 'plus', 'pro') then
    raise exception 'Invalid tier %, expected free, plus or pro', p_tier;
  end if;

  update feeders
     set storage_tier      = p_tier,
         storage_renews_at = p_renews_at
   where id = p_feeder_id
  returning * into f;

  if f.id is null then
    raise exception 'No feeder with id %', p_feeder_id;
  end if;

  insert into feeder_storage_grants (feeder_id, granted_by, granted_at, note)
  values (f.id, coalesce(admin_email, 'admin'), now(), nullif(trim(p_note), ''))
  on conflict (feeder_id) do update
     set granted_by = excluded.granted_by,
         granted_at = excluded.granted_at,
         note       = excluded.note
  returning * into g;

  restored := storage_restore_media(f.id);

  return json_build_object(
    'feeder_id',  f.id,
    'tier',       f.storage_tier,
    'renews_at',  f.storage_renews_at,
    'granted_by', g.granted_by,
    'granted_at', g.granted_at,
    'note',       g.note,
    'restored',   restored
  );
end;
$$;

revoke all on function admin_set_feeder_storage_tier(text, uuid, text, timestamptz, text) from public;
revoke all on function admin_set_feeder_storage_tier(text, uuid, text, timestamptz, text) from anon, authenticated;
grant execute on function admin_set_feeder_storage_tier(text, uuid, text, timestamptz, text) to anon, authenticated;
