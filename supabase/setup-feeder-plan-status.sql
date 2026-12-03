-- Storage tiers: the server app's "Photo storage plan" line (Settings -> Community).
--
-- The app asks with its device key + write token (same check as
-- feeder_claim_status) and gets the feeder's plan as the site sees it:
--
--   tier            'free' | 'plus' | 'pro'  (effective: a lapsed plan past its
--                   grace period reads 'free')
--   retention_days  how long community photos stay online on that tier
--   renews_at       end of the paid period (null for free and for comps)
--   ending          true when the Stripe subscription is set to cancel, or the
--                   period has already passed and the feeder is in its grace
--   comped          admin-granted plan with no end date
--   kept / keep_limit   starred photos that never expire, and the allowance
--   expiring_7d     photos still online that will be hidden within 7 days
--                   (includes any already due tonight)
--   claimed         linked to a birdwatchai.com account (only owners can
--                   buy or manage a plan on My Feeders)
--
-- Returns null for a wrong key/token. Granted to anon: the token is the secret.

create or replace function feeder_plan_status(p_device_key text, p_token text)
returns json
language plpgsql stable security definer
set search_path = public
as $$
declare
  f      feeders%rowtype;
  tier   text;
  sub    storage_subscriptions%rowtype;
begin
  if p_device_key is null or p_token is null or length(p_token) < 32 then
    return null;
  end if;
  select fd.* into f
    from feeders fd
    join feeder_write_tokens t on t.feeder_id = fd.id
   where fd.device_key = p_device_key and t.token = p_token;
  if f.id is null then
    return null;
  end if;

  tier := case when storage_tiers_enforced()
               then feeder_effective_storage_tier(f.storage_tier, f.storage_renews_at)
               else 'pro' end;

  select s.* into sub
    from storage_subscription_feeders sf
    join storage_subscriptions s on s.id = sf.subscription_id
   where sf.feeder_id = f.id and storage_subscription_live(s.status)
   order by s.current_period_end desc nulls last
   limit 1;

  return json_build_object(
    'tier',           tier,
    'retention_days', extract(day from storage_tier_retention(tier))::int
                      + 365 * extract(year from storage_tier_retention(tier))::int,
    'renews_at',      case when tier = 'free' then null else f.storage_renews_at end,
    'ending',         tier <> 'free' and f.storage_renews_at is not null
                      and (coalesce(sub.cancel_at_period_end, false) or sub.id is null
                           or f.storage_renews_at < now()),
    'comped',         storage_feeder_comped(f.id),
    'kept',           (select count(*) from community_detections d
                        where d.feeder_id = f.id and d.media_kept_at is not null),
    'keep_limit',     storage_keep_limit(tier),
    'expiring_7d',    (select count(*) from community_detections d
                        where d.feeder_id = f.id
                          and d.media_hidden_at is null
                          and (d.image_url is not null or d.video_url is not null)
                          and d.detected_at < now() - storage_tier_retention(tier) + interval '7 days'
                          and not storage_media_protected(d.id, d.media_kept_at)),
    'claimed',        exists (select 1 from feeder_owners o where o.feeder_id = f.id)
  );
end;
$$;

revoke execute on function feeder_plan_status(text, text) from public, anon, authenticated;
grant  execute on function feeder_plan_status(text, text) to anon, authenticated;
