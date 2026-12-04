-- setup-shop-stripe.sql — the Stripe shop (replacing Gumroad for licences, bundles, hardware
-- and community / school / home codes). Plan: birdwatchai-server docs/PRICING-AND-LICENSING.md,
-- "Moving the shop from Gumroad to Stripe".
--
-- Re-runnable. Additive only: nothing here changes how gumroad-license-webhook works, and no
-- existing row is touched.
--
--   shop_items          what we sell: price, what one unit grants (licences, a code), ships?
--   shop_stripe_prices  each item's Stripe product + price, per mode (sandbox / live)
--   shop_config         shipping fee + free-shipping threshold, tax switch, quantity cap
--   shop_sessions       one row per PAID Stripe Checkout session: the fulfilment ledger
--
-- Service role only (edge functions shop-checkout, stripe-shop-webhook, shop-admin). No anon or
-- authenticated access to any of it.

-- ── What we sell ───────────────────────────────────────────────────────────────
create table if not exists public.shop_items (
  key          text primary key,                 -- matches COMPONENTS / BUNDLES keys in js/main.js
  name         text not null,                    -- Stripe product name (receipt, dashboard)
  description  text,
  kind         text not null check (kind in ('licence','bundle','hardware','community','school','home')),
  unit_amount  integer not null check (unit_amount > 0),   -- US cents
  licences     integer not null default 0 check (licences >= 0),  -- licence keys per unit
  ships        boolean not null default false,   -- needs a US shipping address
  -- The code one unit mints, in the shape gumroad-license-webhook's CodeGrant uses:
  --   {"product":"community","tier":"small"}
  --   {"product":"community","tier":"medium","schoolMonths":12,"classrooms":5}   (null = unlimited)
  --   {"product":"school","months":12,"classrooms":5}                            (Classroom renewal)
  --   {"product":"school","months":12,"classrooms":4,"home":true}                (Home Classroom)
  code_grant   jsonb,
  contains     text[],                           -- bundles: the component keys, for reference
  tax_code     text,                             -- Stripe tax code; null = account default
  active       boolean not null default true,
  sort         integer not null default 0,
  updated_at   timestamptz not null default now(),
  constraint shop_items_grants_something check (licences > 0 or code_grant is not null or ships)
);

create table if not exists public.shop_stripe_prices (
  item_key     text not null references public.shop_items(key) on update cascade,
  livemode     boolean not null,
  product_id   text not null,
  price_id     text not null,
  unit_amount  integer not null,                 -- what price_id charges; re-synced if shop_items changes
  synced_at    timestamptz not null default now(),
  primary key (item_key, livemode)
);
create unique index if not exists shop_stripe_prices_price on public.shop_stripe_prices (price_id);
create unique index if not exists shop_stripe_prices_product on public.shop_stripe_prices (product_id, livemode);

create table if not exists public.shop_config (
  id                      boolean primary key default true check (id),
  shipping_fee            integer not null default 2500,    -- cents, charged below the threshold
  free_shipping_threshold integer not null default 10000,   -- cents, on the discounted subtotal
  automatic_tax           boolean not null default false,   -- Stripe Tax; turn on once set up in Stripe
  max_quantity            integer not null default 50,
  updated_at              timestamptz not null default now()
);
insert into public.shop_config (id) values (true) on conflict (id) do nothing;

-- ── Fulfilment ledger ───────────────────────────────────────────────────────────
-- One row per paid session. fulfilled_at null on a paid row = a buyer who paid and has not
-- been sent everything yet: the query to run if anything ever looks wrong is
--   select * from shop_sessions where fulfilled_at is null;
create table if not exists public.shop_sessions (
  session_id        text primary key,
  livemode          boolean not null,
  customer_email    text,
  customer_name     text,
  amount_total      integer,
  currency          text,
  items             jsonb,          -- [{key, quantity, amount}]
  ships             boolean not null default false,
  shipping          jsonb,          -- Stripe's shipping details (name, address)
  licence_count     integer not null default 0,
  code_count        integer not null default 0,
  created_at        timestamptz not null default now(),
  fulfilled_at      timestamptz,    -- every key and code minted
  buyer_emailed_at  timestamptz,    -- every buyer email accepted by Resend
  admin_notified_at timestamptz,    -- hardware order emailed to the admin
  last_error        text
);
create index if not exists shop_sessions_unfulfilled on public.shop_sessions (created_at) where fulfilled_at is null;

-- ── Stripe provenance on keys and codes ─────────────────────────────────────────
-- licenses.stripe_session_id was UNIQUE (from the 2026 Stripe sketch), which allows one key per
-- order. A multi-licence order needs one per unit, so uniqueness moves to (session, unit). No
-- row had a stripe_session_id when this was written (checked 2026-12-04).
alter table public.licenses add column if not exists stripe_unit integer;
alter table public.licenses add column if not exists stripe_item_key text;
alter table public.licenses drop constraint if exists licenses_stripe_session_id_key;
create unique index if not exists licenses_stripe_session_unit
  on public.licenses (stripe_session_id, stripe_unit) where stripe_session_id is not null;

alter table public.community_unlock_codes add column if not exists stripe_session_id text;
alter table public.community_unlock_codes add column if not exists stripe_unit integer;
alter table public.community_unlock_codes add column if not exists stripe_item_key text;
create unique index if not exists community_unlock_codes_stripe_session_unit
  on public.community_unlock_codes (stripe_session_id, stripe_unit) where stripe_session_id is not null;

-- ── Access: service role only ───────────────────────────────────────────────────
alter table public.shop_items         enable row level security;
alter table public.shop_stripe_prices enable row level security;
alter table public.shop_config        enable row level security;
alter table public.shop_sessions      enable row level security;
revoke all on public.shop_items, public.shop_stripe_prices, public.shop_config, public.shop_sessions
  from public, anon, authenticated;

-- ── Catalogue (prices as on the site 2026-12-04; Gumroad permalink in the comment) ─
insert into public.shop_items (key, name, description, kind, unit_amount, licences, ships, code_grant, contains, sort) values
  ('software',        'BirdWatchAI License',                         'One perpetual licence for one install (Windows app or server).', 'licence',  7500, 1, false, null, null, 10),  -- dajhd
  ('feederIndoor',    'Indoor Feeder',                               null, 'hardware',  2000, 0, true, null, null, 20),   -- ittcdq
  ('feederOutdoor',   'Outdoor Feeder',                              null, 'hardware',  4000, 0, true, null, null, 21),   -- pqwifk
  ('camera',          'Camera',                                      null, 'hardware',  4000, 0, true, null, null, 22),   -- mnrvz
  ('macro',           'Macro Lens',                                  null, 'hardware',  2500, 0, true, null, null, 23),   -- ujgfpc
  ('computerStdStd',  'Standard Computer, 32 GB',                    null, 'hardware', 11000, 0, true, null, null, 24),   -- icpxmz
  ('computerStdExt',  'Standard Computer, 256 GB',                   null, 'hardware', 16500, 0, true, null, null, 25),   -- mkvszs
  ('computerHighStd', 'High Performance Computer, 32 GB',            null, 'hardware', 16000, 0, true, null, null, 26),   -- unfzhr
  ('computerHighExt', 'High Performance Computer, 256 GB',           null, 'hardware', 21500, 0, true, null, null, 27),   -- cnnotb
  ('nest-indoor',     'The Nest — Indoor',      'BirdWatchAI License, Indoor Feeder, Camera',                                    'bundle', 11000, 1, true, null, array['software','feederIndoor','camera'], 30),                    -- nuhhw
  ('nest-outdoor',    'The Nest — Outdoor',     'BirdWatchAI License, Outdoor Feeder, Camera',                                   'bundle', 13000, 1, true, null, array['software','feederOutdoor','camera'], 31),                   -- dtqrunq
  ('wren-indoor',     'The Wren — Indoor',      'BirdWatchAI License, Indoor Feeder, Camera, Standard Computer 32 GB',           'bundle', 22000, 1, true, null, array['software','feederIndoor','camera','computerStdStd'], 32),   -- nbnqg
  ('finch-indoor',    'The Finch — Indoor',     'BirdWatchAI License, Indoor Feeder, Camera, Standard Computer 256 GB',          'bundle', 27500, 1, true, null, array['software','feederIndoor','camera','computerStdExt'], 33),   -- umvcj
  ('jay-indoor',      'The Jay — Indoor',       'BirdWatchAI License, Indoor Feeder, Camera, High Performance Computer 32 GB',   'bundle', 27000, 1, true, null, array['software','feederIndoor','camera','computerHighStd'], 34),  -- tlvqwi
  ('cardinal-indoor', 'The Cardinal — Indoor',  'BirdWatchAI License, Indoor Feeder, Camera, High Performance Computer 256 GB',  'bundle', 32500, 1, true, null, array['software','feederIndoor','camera','computerHighExt'], 35),  -- nbtwam
  ('wren-outdoor',    'The Wren — Outdoor',     'BirdWatchAI License, Outdoor Feeder, Camera, Standard Computer 32 GB',          'bundle', 24000, 1, true, null, array['software','feederOutdoor','camera','computerStdStd'], 36),  -- lyzizr
  ('finch-outdoor',   'The Finch — Outdoor',    'BirdWatchAI License, Outdoor Feeder, Camera, Standard Computer 256 GB',         'bundle', 29500, 1, true, null, array['software','feederOutdoor','camera','computerStdExt'], 37),  -- zfgmyp
  ('jay-outdoor',     'The Jay — Outdoor',      'BirdWatchAI License, Outdoor Feeder, Camera, High Performance Computer 32 GB',  'bundle', 29000, 1, true, null, array['software','feederOutdoor','camera','computerHighStd'], 38), -- fvypf
  ('cardinal-outdoor','The Cardinal — Outdoor', 'BirdWatchAI License, Outdoor Feeder, Camera, High Performance Computer 256 GB', 'bundle', 34500, 1, true, null, array['software','feederOutdoor','camera','computerHighExt'], 39), -- siqskd
  ('community-small',  'BirdWatchAI Community — Small (1–5 feeders)',    'One community, up to 5 feeders. One-time.',   'community',  2000, 0, false, '{"product":"community","tier":"small"}',  null, 50),   -- zrrzco
  ('community-medium', 'BirdWatchAI Community — Medium (6–25 feeders)',  'One community, up to 25 feeders. One-time.',  'community',  5000, 0, false, '{"product":"community","tier":"medium"}', null, 51),   -- ppbud
  ('community-large',  'BirdWatchAI Community — Large (26–100 feeders)', 'One community, up to 100 feeders. One-time.', 'community', 15000, 0, false, '{"product":"community","tier":"large"}',  null, 52),   -- vdhkakw
  ('school-5',         'BirdWatchAI School Community — up to 5 classes',  'A school community with 12 months of Classroom mode.', 'school',  9900, 0, false, '{"product":"community","tier":"medium","schoolMonths":12,"classrooms":5}',    null, 60),  -- bwa-school-5
  ('school-25',        'BirdWatchAI School Community — up to 25 classes', 'A school community with 12 months of Classroom mode.', 'school', 24900, 0, false, '{"product":"community","tier":"medium","schoolMonths":12,"classrooms":25}',   null, 61),  -- bwa-school-25
  ('school-unlimited', 'BirdWatchAI School Community — unlimited classes','A school community with 12 months of Classroom mode.', 'school', 49900, 0, false, '{"product":"community","tier":"medium","schoolMonths":12,"classrooms":null}', null, 62),  -- bwa-school-unlimited
  ('classroom-5',         'BirdWatchAI Classroom Renewal — up to 5 classes',  'Adds 12 months of Classroom mode to an existing school.', 'school',  4900, 0, false, '{"product":"school","months":12,"classrooms":5}',    null, 70),  -- bwa-classroom-5
  ('classroom-25',        'BirdWatchAI Classroom Renewal — up to 25 classes', 'Adds 12 months of Classroom mode to an existing school.', 'school', 19900, 0, false, '{"product":"school","months":12,"classrooms":25}',   null, 71),  -- bwa-classroom-25
  ('classroom-unlimited', 'BirdWatchAI Classroom Renewal — unlimited classes','Adds 12 months of Classroom mode to an existing school.', 'school', 44900, 0, false, '{"product":"school","months":12,"classrooms":null}', null, 72),  -- bwa-classroom-unlimited
  ('home-classroom',      'BirdWatchAI Home Classroom — 1 year',              '12 months of Home Classroom, up to 4 children.',          'home',    3900, 0, false, '{"product":"school","months":12,"classrooms":4,"home":true}', null, 80)  -- bwa-home-classroom
on conflict (key) do nothing;   -- never overwrite a price someone changed by hand
