-- setup-shop-order-numbers.sql — a short running order number for every Stripe shop order
-- (applied 2026-12-05).
--
-- Until now an order's only name was its Stripe Checkout session id (cs_live_... , about 66
-- characters), and "stripe:<session id>" was signed into each licence key as its order
-- reference, which is what the app shows as "Order ref". Each order now gets a number from one
-- sequence, shown as "BW-1001": stripe-shop-webhook signs that into the keys, stores it as
-- order_reference on keys and codes, and quotes it in the buyer's licence email and the admin's
-- emails. The session id stays where it was (shop_sessions.session_id, licenses and
-- community_unlock_codes .stripe_session_id) for looking the order up in Stripe.
--
-- Re-runnable. Keys minted before this keep "stripe:<session id>" inside them: the reference is
-- part of the signed key and cannot be changed. The server app shortens those for display.
--
-- Sandbox and owner test orders draw from the same sequence, and a number is never reused, so
-- the numbers run in order with gaps.

create sequence if not exists public.shop_order_seq start with 1001;

alter table public.shop_sessions add column if not exists order_number bigint;
comment on column public.shop_sessions.order_number is
  'Running order number, shown as BW-<n>. Assigned once by shop_assign_order_number().';
create unique index if not exists shop_sessions_order_number
  on public.shop_sessions (order_number) where order_number is not null;

-- The order's number, assigning the next one the first time it is asked for. Safe to call on
-- every delivery of the same Stripe event: the row lock makes two concurrent deliveries agree.
create or replace function public.shop_assign_order_number(p_session_id text)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  n bigint;
begin
  select order_number into n from shop_sessions where session_id = p_session_id for update;
  if not found then
    raise exception 'shop_assign_order_number: no shop_sessions row for %', p_session_id;
  end if;
  if n is null then
    n := nextval('shop_order_seq');
    update shop_sessions set order_number = n where session_id = p_session_id;
  end if;
  return n;
end;
$$;

revoke all on function public.shop_assign_order_number(text) from public, anon, authenticated;
grant execute on function public.shop_assign_order_number(text) to service_role;
revoke all on sequence public.shop_order_seq from public, anon, authenticated;

-- Orders from before this file, oldest first, so every order has a number in the ledger.
do $$
declare
  r record;
begin
  for r in select session_id from public.shop_sessions where order_number is null order by created_at, session_id loop
    perform public.shop_assign_order_number(r.session_id);
  end loop;
end;
$$;
