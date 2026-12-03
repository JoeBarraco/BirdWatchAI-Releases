-- ════════════════════════════════════════════════════════════════════
--  Claim at join: a NEW feeder shares nothing until it is claimed
-- ════════════════════════════════════════════════════════════════════
--
--  Needs setup-feeder-owners.sql and setup-feeder-write-tokens.sql.
--
--  Decided 2026-12-03 (birdwatchai-server/docs/PRICING-AND-LICENSING.md):
--  claiming is part of joining the community. Every feeder needs an owner
--  so plan reminders reach someone. Feeders created BEFORE the cut-off
--  are untouched; the owner finds owners for those by hand.
--
--  HOW
--  * community_claim_config.required_after is the cut-off. Null = off.
--  * A BEFORE INSERT trigger on community_detections refuses rows from a
--    feeder created after the cut-off that has no owner. The error text
--    starts with "feeder_not_claimed", which the app recognises.
--    Registration, heartbeats, the write-token claim and claim codes keep
--    working, so an unclaimed feeder can still get to the claim step.
--  * feeder_claim_status(device_key, token) tells the app whether its
--    feeder is claimed and whether claiming is required. Proof is the
--    write token, as for claim codes (device_key alone is public).
--
--  Old app versions (and the original WinForms app) have no one-click
--  claim step; their new feeders are refused until claimed, and the error
--  says to update.
--
--  Turn on (once the app release with the link step is out):
--    update community_claim_config set required_after = now();
--  Idempotent.
-- ════════════════════════════════════════════════════════════════════

begin;

create table if not exists community_claim_config (
  id             boolean primary key default true check (id),
  required_after timestamptz,
  updated_at     timestamptz not null default now()
);
insert into community_claim_config (id) values (true) on conflict do nothing;
alter table community_claim_config enable row level security;
revoke all on community_claim_config from public, anon, authenticated;
grant all on community_claim_config to service_role;

-- Does this feeder have to be claimed before it may share?
create or replace function feeder_claim_required(p_feeder_id uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select coalesce((
    select c.required_after is not null
       and f.created_at >= c.required_after
       and not exists (select 1 from feeder_owners o where o.feeder_id = f.id)
      from community_claim_config c, feeders f
     where f.id = p_feeder_id), false)
$$;

create or replace function community_detections_require_claim()
returns trigger
language plpgsql security definer
set search_path = public
as $$
begin
  if feeder_claim_required(new.feeder_id) then
    raise exception using
      errcode = 'P0001',
      message = 'feeder_not_claimed: link this feeder to a birdwatchai.com account before it can share. '
             || 'In BirdWatchAI open Settings → Community → Link this feeder to your account '
             || '(update BirdWatchAI first if you don''t see that button).';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_community_detections_require_claim on community_detections;
create trigger trg_community_detections_require_claim
  before insert on community_detections
  for each row execute function community_detections_require_claim();

-- The app's question: am I claimed, and does it matter?
create or replace function feeder_claim_status(p_device_key text, p_token text)
returns json
language plpgsql stable security definer
set search_path = public
as $$
declare
  fid uuid;
begin
  if p_device_key is null or p_token is null or length(p_token) < 32 then
    return null;
  end if;
  select f.id into fid
    from feeders f
    join feeder_write_tokens t on t.feeder_id = f.id
   where f.device_key = p_device_key and t.token = p_token;
  if fid is null then
    return null;
  end if;
  return json_build_object(
    'claimed',  exists (select 1 from feeder_owners o where o.feeder_id = fid),
    -- Created after the cut-off: it must be claimed (whether or not it is yet).
    'required', exists (select 1 from community_claim_config c, feeders f
                         where f.id = fid and c.required_after is not null
                           and f.created_at >= c.required_after));
end;
$$;

revoke all on function feeder_claim_required(uuid) from public, anon, authenticated;
revoke all on function community_detections_require_claim() from public, anon, authenticated;
revoke all on function feeder_claim_status(text, text) from public;
grant execute on function feeder_claim_required(uuid) to service_role;
grant execute on function feeder_claim_status(text, text) to anon, authenticated, service_role;

commit;
