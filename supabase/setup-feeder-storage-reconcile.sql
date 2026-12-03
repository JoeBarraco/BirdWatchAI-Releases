-- Storage tiers: keep the server app's Reconcile from re-uploading hidden media.
--
-- Settings -> Reconcile in birdwatchai-server reads this feeder's rows through
-- community_feeder_rows and re-uploads a snapshot or clip whenever image_url /
-- video_url is empty and the file is still on disk. A photo hidden for expiry
-- (media_hidden_at set) has its URLs cleared, so Reconcile used to upload it
-- again. The guard trigger refuses to write the URL back, but the uploaded file
-- was left behind in storage as an orphan.
--
-- Fix without an app release: for hidden rows, return the marker 'hidden'
-- instead of an empty URL. Every app version only checks "is it empty", so it
-- treats the media as present and skips it. The row is still returned, so
-- Reconcile's species re-patch and orphan-row delete keep covering it.
--
-- Same signature and security as setup-communities.sql; create or replace
-- keeps the existing grants (anon, authenticated).

create or replace function community_feeder_rows(
  p_device_key text,
  p_limit      int default 1000,
  p_offset     int default 0
)
returns json
language plpgsql security definer
set search_path = public
as $$
declare
  fid    uuid;
  result json;
begin
  fid := community_feeder_id(p_device_key);
  if fid is null then
    raise exception 'Unknown device key';
  end if;

  select json_agg(row_to_json(t)) into result
  from (
    select id, local_id, detected_at, species, rarity,
           case when media_hidden_at is not null then coalesce(image_url, 'hidden') else image_url end as image_url,
           case when media_hidden_at is not null then coalesce(video_url, 'hidden') else video_url end as video_url
    from community_detections
    where feeder_id = fid
    order by detected_at desc
    limit greatest(1, least(coalesce(p_limit, 1000), 1000))
    offset greatest(0, coalesce(p_offset, 0))
  ) t;

  return coalesce(result, '[]'::json);
end;
$$;
