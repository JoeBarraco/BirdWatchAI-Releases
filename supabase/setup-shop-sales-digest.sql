-- setup-shop-sales-digest.sql — the daily shop sales email (applied 2026-12-04).
--
-- 1. shop_sessions.is_test marks the owner's own test orders (for example with a 100% code) so
--    sales reports leave them out: the shop-sales-digest email and the downloads dashboard's
--    "Shop sales" section. Mark a later test order by hand:
--      update shop_sessions set is_test = true where session_id = '<cs_live_...>';
-- 2. pg_cron job "shop-sales-digest" calls the edge function every day at 13:00 UTC
--    (8 AM Eastern standard time, 9 AM in summer). The function emails yesterday's sales
--    (Eastern time) to the admin account in storage_reminder_config.

alter table public.shop_sessions add column if not exists is_test boolean not null default false;
comment on column public.shop_sessions.is_test is
  'Owner test order (e.g. 100% launch code). Left out of sales reports (shop-sales-digest, dashboard).';

select cron.schedule('shop-sales-digest', '0 13 * * *', $$
    select net.http_post(
      url     := 'https://lsamggztfizmkyljdgwq.supabase.co/functions/v1/shop-sales-digest',
      body    := '{}'::jsonb,
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')
      ),
      timeout_milliseconds := 60000
    );
  $$);

-- Try it without sending (returns the email text as JSON in net._http_response):
--   select net.http_post(url := '.../functions/v1/shop-sales-digest',
--     body := '{"date":"2026-12-04","dry_run":true}'::jsonb, headers := <as above>);
