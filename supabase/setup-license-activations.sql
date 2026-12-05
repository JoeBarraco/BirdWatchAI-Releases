-- ════════════════════════════════════════════════════════════════════
-- BirdWatchAI — license activations
-- Run in: Supabase Dashboard > SQL Editor > New Query. Idempotent.
--
-- One row per (license, machine). The feeder app reports to the
-- `license-activation` edge function when a key is activated, deactivated,
-- or (for installs activated before this existed) on its first start after
-- updating. The edge function verifies the key's RSA signature and then
-- calls license_activation_record() with the service role.
--
-- Machine limit
--   * A license may be ACTIVE on at most 2 machines (not advertised: the shop
--     says one key per feeder). A 3rd activation is refused and logged as a
--     'refused' row so the admin panel shows the attempt.
--   * license_activation_limits overrides the limit per license (admin panel).
--     It is keyed on license_id text, not a FK, so it also covers keys minted
--     offline with LicenseKeyTool that never reached the licenses table.
--   * Test licenses (licenses.is_test) have no limit.
--   * "Legacy" check-ins (keys activated before reporting existed) are always
--     recorded, never refused: those customers already have working installs.
--
-- What is stored: license id, a salted SHA-256 of the machine id (computed on
-- the feeder — the raw id never leaves it), app version, platform, times.
-- No IP address, no hostname.
--
-- Admin RPCs take a moderator session token whose role is 'admin'.
-- ════════════════════════════════════════════════════════════════════

create table if not exists license_activations (
  id             uuid primary key default gen_random_uuid(),
  license_id     text not null,
  machine_hash   text not null,
  status         text not null check (status in ('active', 'released', 'refused')),
  legacy         boolean not null default false,
  app_version    text,
  platform       text,
  first_seen_at  timestamptz not null default now(),
  last_seen_at   timestamptz not null default now(),
  activated_at   timestamptz,
  released_at    timestamptz,
  released_by    text,
  attempts       int not null default 1,
  unique (license_id, machine_hash)
);
create index if not exists license_activations_license_idx on license_activations (license_id);

create table if not exists license_activation_limits (
  license_id    text primary key,
  max_machines  int not null check (max_machines between 1 and 100),
  updated_at    timestamptz not null default now(),
  updated_by    text
);

alter table license_activations       enable row level security;
alter table license_activation_limits enable row level security;
revoke all on table license_activations       from anon, authenticated;
revoke all on table license_activation_limits from anon, authenticated;


-- ────────────────────────────────────────────────────────────────────
-- Record an activation event. Service role only (called by the edge
-- function after it has verified the key's signature).
--   p_mode: 'activate' | 'checkin' | 'release'
-- Returns {ok, status, reason?, active, limit}.
-- ────────────────────────────────────────────────────────────────────
create or replace function license_activation_record(
  p_license_id   text,
  p_machine_hash text,
  p_mode         text,
  p_legacy       boolean default false,
  p_app_version  text default null,
  p_platform     text default null
)
returns json
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_row      license_activations%rowtype;
  v_revoked  boolean := false;
  v_is_test  boolean := false;
  v_limit    int;
  v_active   int;
begin
  if coalesce(p_license_id, '') = '' or coalesce(p_machine_hash, '') = '' then
    raise exception 'license_activation_record: license id and machine required';
  end if;
  if p_mode not in ('activate', 'checkin', 'release') then
    raise exception 'license_activation_record: bad mode %', p_mode;
  end if;

  -- Serialise per license so two simultaneous activations can't both squeeze under the limit.
  perform pg_advisory_xact_lock(hashtext('license_activation:' || p_license_id));

  select l.revoked_at is not null, l.is_test into v_revoked, v_is_test
    from licenses l where l.license_id = p_license_id
    order by l.issued_at desc limit 1;
  v_revoked := coalesce(v_revoked, false);
  v_is_test := coalesce(v_is_test, false);

  v_limit := coalesce((select max_machines from license_activation_limits where license_id = p_license_id), 2);

  select * into v_row from license_activations
   where license_id = p_license_id and machine_hash = p_machine_hash;

  -- Deactivation: free the slot. Unknown machine → nothing to do.
  if p_mode = 'release' then
    if found then
      update license_activations
         set status = 'released', released_at = now(), released_by = 'app',
             last_seen_at = now(), app_version = coalesce(p_app_version, app_version)
       where id = v_row.id;
    end if;
    return json_build_object('ok', true, 'status', 'released');
  end if;

  if v_revoked and not coalesce(p_legacy, false) then
    insert into license_activations (license_id, machine_hash, status, legacy, app_version, platform)
    values (p_license_id, p_machine_hash, 'refused', false, p_app_version, p_platform)
    on conflict (license_id, machine_hash) do update
      set status = case when license_activations.status = 'active' then 'active' else 'refused' end,
          last_seen_at = now(), attempts = license_activations.attempts + 1,
          app_version = excluded.app_version, platform = excluded.platform;
    return json_build_object('ok', false, 'status', 'refused', 'reason', 'revoked');
  end if;

  -- Already active on this machine: just refresh it.
  if found and v_row.status = 'active' then
    update license_activations
       set last_seen_at = now(), attempts = attempts + 1,
           app_version = coalesce(p_app_version, app_version),
           platform    = coalesce(p_platform, platform)
     where id = v_row.id;
    select count(*) into v_active from license_activations
     where license_id = p_license_id and status = 'active';
    return json_build_object('ok', true, 'status', 'active', 'active', v_active, 'limit', v_limit);
  end if;

  select count(*) into v_active from license_activations
   where license_id = p_license_id and status = 'active';

  if not v_is_test and not coalesce(p_legacy, false) and v_active >= v_limit then
    insert into license_activations (license_id, machine_hash, status, legacy, app_version, platform)
    values (p_license_id, p_machine_hash, 'refused', false, p_app_version, p_platform)
    on conflict (license_id, machine_hash) do update
      set status = 'refused', last_seen_at = now(), attempts = license_activations.attempts + 1,
          app_version = excluded.app_version, platform = excluded.platform;
    return json_build_object('ok', false, 'status', 'refused', 'reason', 'limit',
                             'active', v_active, 'limit', v_limit);
  end if;

  insert into license_activations (license_id, machine_hash, status, legacy, app_version, platform, activated_at)
  values (p_license_id, p_machine_hash, 'active', coalesce(p_legacy, false), p_app_version, p_platform, now())
  on conflict (license_id, machine_hash) do update
    set status = 'active', legacy = excluded.legacy, activated_at = now(),
        released_at = null, released_by = null, last_seen_at = now(),
        attempts = license_activations.attempts + 1,
        app_version = excluded.app_version, platform = excluded.platform;

  return json_build_object('ok', true, 'status', 'active', 'active', v_active + 1, 'limit', v_limit);
end;
$$;


-- ────────────────────────────────────────────────────────────────────
-- Admin: every license (from the licenses table, plus any license id
-- that has reported in without a licenses row), with its machines.
-- ────────────────────────────────────────────────────────────────────
create or replace function license_activations_admin_list(p_token text)
returns json
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if moderator_session_role(p_token) is distinct from 'admin' then
    raise exception 'license_activations_admin_list: admin moderator session required';
  end if;

  return coalesce((
    with ids as (
      select license_id from licenses
      union
      select license_id from license_activations
    ),
    lic as (
      select distinct on (l.license_id) l.*
        from licenses l order by l.license_id, l.issued_at desc
    )
    select json_agg(json_build_object(
             'license_id',     i.license_id,
             'customer_name',  lic.customer_name,
             'customer_email', lic.customer_email,
             'source',         lic.source,
             'is_test',        coalesce(lic.is_test, false),
             'in_table',       lic.license_id is not null,
             'issued_at',      lic.issued_at,
             'revoked_at',     lic.revoked_at,
             'limit',          coalesce(lim.max_machines, 2),
             'limit_override', lim.max_machines is not null,
             'active',         (select count(*) from license_activations a
                                 where a.license_id = i.license_id and a.status = 'active'),
             'last_seen_at',   (select max(a.last_seen_at) from license_activations a
                                 where a.license_id = i.license_id),
             'machines',       coalesce((
                 select json_agg(json_build_object(
                          'id',            a.id,
                          'machine',       left(a.machine_hash, 10),
                          'status',        a.status,
                          'legacy',        a.legacy,
                          'app_version',   a.app_version,
                          'platform',      a.platform,
                          'first_seen_at', a.first_seen_at,
                          'last_seen_at',  a.last_seen_at,
                          'released_at',   a.released_at,
                          'released_by',   a.released_by,
                          'attempts',      a.attempts
                        ) order by (a.status = 'active') desc, a.last_seen_at desc)
                   from license_activations a where a.license_id = i.license_id), '[]'::json)
           ) order by coalesce((select max(a.last_seen_at) from license_activations a
                                 where a.license_id = i.license_id), lic.issued_at) desc nulls last)
      from ids i
      left join lic on lic.license_id = i.license_id
      left join license_activation_limits lim on lim.license_id = i.license_id
  ), '[]'::json);
end;
$$;


-- Admin: free one machine's slot (e.g. a customer replaced their Pi).
create or replace function license_activation_admin_release(p_token text, p_id uuid)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if moderator_session_role(p_token) is distinct from 'admin' then
    raise exception 'license_activation_admin_release: admin moderator session required';
  end if;
  update license_activations
     set status = 'released', released_at = now(), released_by = 'admin'
   where id = p_id and status <> 'released';
end;
$$;


-- Admin: set (or with null, clear) a license's machine limit.
create or replace function license_activation_admin_set_limit(p_token text, p_license_id text, p_max int)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_by text := moderator_session_lookup(p_token) ->> 'email';
begin
  if moderator_session_role(p_token) is distinct from 'admin' then
    raise exception 'license_activation_admin_set_limit: admin moderator session required';
  end if;
  if p_max is null then
    delete from license_activation_limits where license_id = p_license_id;
  else
    insert into license_activation_limits (license_id, max_machines, updated_by)
    values (p_license_id, p_max, v_by)
    on conflict (license_id) do update
      set max_machines = excluded.max_machines, updated_at = now(), updated_by = excluded.updated_by;
  end if;
end;
$$;


-- All three revokes, always (see birdwatchai-server CLAUDE.md: PUBLIC holds EXECUTE by default).
revoke execute on function license_activation_record(text, text, text, boolean, text, text) from public, anon, authenticated;
revoke execute on function license_activations_admin_list(text)                          from public, anon, authenticated;
revoke execute on function license_activation_admin_release(text, uuid)                   from public, anon, authenticated;
revoke execute on function license_activation_admin_set_limit(text, text, int)            from public, anon, authenticated;

grant execute on function license_activation_record(text, text, text, boolean, text, text) to service_role;
grant execute on function license_activations_admin_list(text)                          to anon, authenticated;
grant execute on function license_activation_admin_release(text, uuid)                   to anon, authenticated;
grant execute on function license_activation_admin_set_limit(text, text, int)            to anon, authenticated;



-- ════════════════════════════════════════════════════════════════════
-- 2026-12-05 (later): buyer name/email from the signed key + 'refresh' mode.
-- Keys minted outside the shop (LicenseKeyTool BWA-… beta keys) have no
-- licenses row, so the admin list showed "(offline key)". The edge function
-- now passes the customerName/email signed into the key; stored per row and
-- used as the fallback in the admin list. 'refresh' = an already-registered
-- install reporting a new app version: never refused, never changes status.
-- These definitions replace the ones above (applied to production as
-- migration license_activations_names_and_refresh).
-- ════════════════════════════════════════════════════════════════════
alter table license_activations add column if not exists customer_name text;
alter table license_activations add column if not exists customer_email text;

drop function if exists license_activation_record(text, text, text, boolean, text, text);

create or replace function license_activation_record(
  p_license_id     text,
  p_machine_hash   text,
  p_mode           text,
  p_legacy         boolean default false,
  p_app_version    text default null,
  p_platform       text default null,
  p_customer_name  text default null,
  p_customer_email text default null
)
returns json
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_row      license_activations%rowtype;
  v_revoked  boolean := false;
  v_is_test  boolean := false;
  v_limit    int;
  v_active   int;
begin
  if coalesce(p_license_id, '') = '' or coalesce(p_machine_hash, '') = '' then
    raise exception 'license_activation_record: license id and machine required';
  end if;
  if p_mode not in ('activate', 'checkin', 'release', 'refresh') then
    raise exception 'license_activation_record: bad mode %', p_mode;
  end if;

  perform pg_advisory_xact_lock(hashtext('license_activation:' || p_license_id));

  update license_activations
     set customer_name  = coalesce(nullif(p_customer_name, ''), customer_name),
         customer_email = coalesce(nullif(p_customer_email, ''), customer_email)
   where license_id = p_license_id
     and (nullif(p_customer_name, '') is not null or nullif(p_customer_email, '') is not null);

  select l.revoked_at is not null, l.is_test into v_revoked, v_is_test
    from licenses l where l.license_id = p_license_id
    order by l.issued_at desc limit 1;
  v_revoked := coalesce(v_revoked, false);
  v_is_test := coalesce(v_is_test, false);

  v_limit := coalesce((select max_machines from license_activation_limits where license_id = p_license_id), 2);

  select * into v_row from license_activations
   where license_id = p_license_id and machine_hash = p_machine_hash;

  if p_mode = 'release' then
    if found then
      update license_activations
         set status = 'released', released_at = now(), released_by = 'app',
             last_seen_at = now(), app_version = coalesce(p_app_version, app_version)
       where id = v_row.id;
    end if;
    return json_build_object('ok', true, 'status', 'released');
  end if;

  if p_mode = 'refresh' then
    if found then
      update license_activations
         set last_seen_at = now(),
             app_version  = coalesce(p_app_version, app_version),
             platform     = coalesce(p_platform, platform)
       where id = v_row.id;
      return json_build_object('ok', true, 'status', v_row.status);
    end if;
    insert into license_activations (license_id, machine_hash, status, legacy, app_version, platform,
                                     activated_at, customer_name, customer_email)
    values (p_license_id, p_machine_hash, 'active', true, p_app_version, p_platform, now(),
            nullif(p_customer_name, ''), nullif(p_customer_email, ''));
    return json_build_object('ok', true, 'status', 'active');
  end if;

  if v_revoked and not coalesce(p_legacy, false) then
    insert into license_activations (license_id, machine_hash, status, legacy, app_version, platform,
                                     customer_name, customer_email)
    values (p_license_id, p_machine_hash, 'refused', false, p_app_version, p_platform,
            nullif(p_customer_name, ''), nullif(p_customer_email, ''))
    on conflict (license_id, machine_hash) do update
      set status = case when license_activations.status = 'active' then 'active' else 'refused' end,
          last_seen_at = now(), attempts = license_activations.attempts + 1,
          app_version = excluded.app_version, platform = excluded.platform;
    return json_build_object('ok', false, 'status', 'refused', 'reason', 'revoked');
  end if;

  if found and v_row.status = 'active' then
    update license_activations
       set last_seen_at = now(), attempts = attempts + 1,
           app_version = coalesce(p_app_version, app_version),
           platform    = coalesce(p_platform, platform)
     where id = v_row.id;
    select count(*) into v_active from license_activations
     where license_id = p_license_id and status = 'active';
    return json_build_object('ok', true, 'status', 'active', 'active', v_active, 'limit', v_limit);
  end if;

  select count(*) into v_active from license_activations
   where license_id = p_license_id and status = 'active';

  if not v_is_test and not coalesce(p_legacy, false) and v_active >= v_limit then
    insert into license_activations (license_id, machine_hash, status, legacy, app_version, platform,
                                     customer_name, customer_email)
    values (p_license_id, p_machine_hash, 'refused', false, p_app_version, p_platform,
            nullif(p_customer_name, ''), nullif(p_customer_email, ''))
    on conflict (license_id, machine_hash) do update
      set status = 'refused', last_seen_at = now(), attempts = license_activations.attempts + 1,
          app_version = excluded.app_version, platform = excluded.platform;
    return json_build_object('ok', false, 'status', 'refused', 'reason', 'limit',
                             'active', v_active, 'limit', v_limit);
  end if;

  insert into license_activations (license_id, machine_hash, status, legacy, app_version, platform,
                                   activated_at, customer_name, customer_email)
  values (p_license_id, p_machine_hash, 'active', coalesce(p_legacy, false), p_app_version, p_platform, now(),
          nullif(p_customer_name, ''), nullif(p_customer_email, ''))
  on conflict (license_id, machine_hash) do update
    set status = 'active', legacy = excluded.legacy, activated_at = now(),
        released_at = null, released_by = null, last_seen_at = now(),
        attempts = license_activations.attempts + 1,
        app_version = excluded.app_version, platform = excluded.platform;

  return json_build_object('ok', true, 'status', 'active', 'active', v_active + 1, 'limit', v_limit);
end;
$$;

revoke execute on function license_activation_record(text, text, text, boolean, text, text, text, text) from public, anon, authenticated;
grant execute on function license_activation_record(text, text, text, boolean, text, text, text, text) to service_role;

create or replace function license_activations_admin_list(p_token text)
returns json
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if moderator_session_role(p_token) is distinct from 'admin' then
    raise exception 'license_activations_admin_list: admin moderator session required';
  end if;

  return coalesce((
    with ids as (
      select license_id from licenses
      union
      select license_id from license_activations
    ),
    lic as (
      select distinct on (l.license_id) l.*
        from licenses l order by l.license_id, l.issued_at desc
    ),
    keyinfo as (
      select license_id, max(customer_name) as customer_name, max(customer_email) as customer_email
        from license_activations group by license_id
    )
    select json_agg(json_build_object(
             'license_id',     i.license_id,
             'customer_name',  coalesce(lic.customer_name, k.customer_name),
             'customer_email', coalesce(lic.customer_email, k.customer_email),
             'source',         lic.source,
             'is_test',        coalesce(lic.is_test, false),
             'in_table',       lic.license_id is not null,
             'issued_at',      lic.issued_at,
             'revoked_at',     lic.revoked_at,
             'limit',          coalesce(lim.max_machines, 2),
             'limit_override', lim.max_machines is not null,
             'active',         (select count(*) from license_activations a
                                 where a.license_id = i.license_id and a.status = 'active'),
             'last_seen_at',   (select max(a.last_seen_at) from license_activations a
                                 where a.license_id = i.license_id),
             'machines',       coalesce((
                 select json_agg(json_build_object(
                          'id',            a.id,
                          'machine',       left(a.machine_hash, 10),
                          'status',        a.status,
                          'legacy',        a.legacy,
                          'app_version',   a.app_version,
                          'platform',      a.platform,
                          'first_seen_at', a.first_seen_at,
                          'last_seen_at',  a.last_seen_at,
                          'released_at',   a.released_at,
                          'released_by',   a.released_by,
                          'attempts',      a.attempts
                        ) order by (a.status = 'active') desc, a.last_seen_at desc)
                   from license_activations a where a.license_id = i.license_id), '[]'::json)
           ) order by coalesce((select max(a.last_seen_at) from license_activations a
                                 where a.license_id = i.license_id), lic.issued_at) desc nulls last)
      from ids i
      left join lic on lic.license_id = i.license_id
      left join keyinfo k on k.license_id = i.license_id
      left join license_activation_limits lim on lim.license_id = i.license_id
  ), '[]'::json);
end;
$$;
