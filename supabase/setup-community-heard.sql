-- ════════════════════════════════════════════════════════════════════════
--  Heard birds on the community feed
-- ════════════════════════════════════════════════════════════════════════
--
--  Feeders on BirdWatchAI Server 0.5.477+ can identify birds by their song
--  (Settings → Camera → "Listen for birdsong"). A heard bird has a recording
--  of its song instead of a video, and a spectrogram of it instead of a photo.
--  The site must know which rows those are: to play the song, and to keep the
--  spectrogram out of everything that shows bird photos (Gallery, slideshow,
--  map thumbnails, classroom photo questions).
--
--  1. community_detections.is_heard, default false. Every row already here was
--     seen, and a feeder that never sends the flag keeps writing seen birds.
--  2. community_detections.audio_url: the song (.m4a, AAC). A separate column
--     rather than video_url, because the Clips tab, the classroom and the
--     restore path all treat video_url as a video.
--  3. community_detection_insert gains p_is_heard (default false) and
--     p_audio_url (default null). The feeder only sends them for heard birds,
--     so every other call is unchanged; and a feeder that sends them to a
--     backend WITHOUT this migration gets "function not found" (PostgREST
--     matches by parameter names) and deliberately does not share the bird,
--     rather than posting a spectrogram as a photo.
--  4. The public detection-videos bucket also accepts audio/mp4. (The private
--     bucket has no type list.)
--
--  DROP + CREATE rather than CREATE OR REPLACE: a new parameter is a new
--  signature, and two overloads accepting the old argument list would make
--  every existing feeder's call ambiguous. Same reasoning as
--  setup-community-visitors.sql, whose version this replaces.
--
--  Grants: as before (anon, authenticated, service_role), PUBLIC revoked
--  explicitly — Postgres grants EXECUTE to PUBLIC on every new function, and a
--  revoke naming only anon/authenticated would not remove it (see CLAUDE.md in
--  birdwatchai-server).
--
--  Idempotent: safe to run twice.
-- ════════════════════════════════════════════════════════════════════════

alter table community_detections
  add column if not exists is_heard boolean not null default false;
alter table community_detections
  add column if not exists audio_url text;

comment on column community_detections.is_heard is
  'True for a bird identified by its song (Listen for birdsong). Its image_url is a spectrogram, not a photo, and audio_url is the recording.';
comment on column community_detections.audio_url is
  'Recording of a heard bird''s song (.m4a). A private:// marker for private feeders, like image_url.';

drop function if exists community_detection_insert(text, text, double precision, timestamptz, text, text, double precision, text, text, double precision, double precision, text, text, boolean);

create function community_detection_insert(
  p_device_key  text,
  p_species     text,
  p_confidence  double precision,
  p_detected_at timestamptz,
  p_local_id    text,
  p_rarity      text             default null,
  p_temperature double precision default null,
  p_image_url   text             default null,
  p_video_url   text             default null,
  p_latitude    double precision default null,
  p_longitude   double precision default null,
  p_zip_code    text             default null,
  p_write_token text             default null,
  p_is_bird     boolean          default true,
  p_is_heard    boolean          default false,
  p_audio_url   text             default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  fid uuid;
  rid uuid;
begin
  if p_device_key is null or length(trim(p_device_key)) = 0 then
    raise exception 'community_detection_insert: device_key is required';
  end if;
  if p_species is null or p_detected_at is null then
    raise exception 'community_detection_insert: species and detected_at are required';
  end if;

  select id into fid from feeders where device_key = p_device_key limit 1;
  if fid is null then
    return null;
  end if;
  if not community_feeder_write_ok(fid, p_write_token) then
    raise exception 'community_detection_insert: write token required or incorrect';
  end if;

  insert into community_detections
    (feeder_id, species, confidence, detected_at, local_id, rarity,
     temperature, image_url, video_url, latitude, longitude, zip_code, is_bird,
     is_heard, audio_url)
  values
    (fid, p_species, p_confidence, p_detected_at, p_local_id, p_rarity,
     p_temperature, p_image_url, p_video_url, p_latitude, p_longitude, p_zip_code,
     coalesce(p_is_bird, true),
     coalesce(p_is_heard, false), p_audio_url)
  returning id into rid;

  return rid;
end;
$$;

revoke all on function community_detection_insert(text, text, double precision, timestamptz, text, text, double precision, text, text, double precision, double precision, text, text, boolean, boolean, text) from public;
grant execute on function community_detection_insert(text, text, double precision, timestamptz, text, text, double precision, text, text, double precision, double precision, text, text, boolean, boolean, text) to anon, authenticated, service_role;

update storage.buckets
   set allowed_mime_types = array_append(allowed_mime_types, 'audio/mp4')
 where id = 'detection-videos'
   and allowed_mime_types is not null
   and not ('audio/mp4' = any(allowed_mime_types));
