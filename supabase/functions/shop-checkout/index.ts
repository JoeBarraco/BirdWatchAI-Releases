// shop-checkout — starts a Stripe Checkout for the shop (licence, bundles, hardware,
// community / school / home codes). The Stripe replacement for the Gumroad buy links.
//
//   POST { items: [{ key, quantity }], promo_code?, return_path?, source?, test? }  →  { url }
//
// Everything that decides money is worked out HERE, from our tables, never from the browser:
//   * prices come from shop_stripe_prices (Stripe price ids made by shop-admin's catalogue
//     sync from shop_items); a price whose amount no longer matches shop_items is refused
//     rather than charged, so a stale catalogue can't charge the wrong amount;
//   * shipping: shop_config.shipping_fee below free_shipping_threshold, measured on the
//     subtotal AFTER the discount code, free at or above it, never on a digital-only order
//     (the rule js/main.js shows the buyer); US addresses only when anything ships, and the
//     checkout tells the buyer it's the continental US only (Stripe can't filter by state);
//   * a discount code is checked with Stripe here and applied to the session, so the
//     threshold uses the discounted total. Stripe's own code box stays off.
//   * buyer details (owner's decisions, 2026-12-04): name and email are required on every order.
//     Anything that ships also requires a phone number and the delivery address. A digital-only
//     order asks for phone and mailing address as OPTIONAL fields (custom_fields phone /
//     mailing_address). stripe-shop-webhook signs whatever was given into each licence key and
//     the app shows it on activation, which discourages sharing keys.
//
// Quantity: the page sends it per item (a whole build × N). On a digital-only order Stripe's
// page also lets the buyer change quantity, since nothing there depends on the total.
//
// test: true runs the session in the Stripe SANDBOX (STRIPE_SHOP_TEST_SECRET_KEY) and only for
// the signed-in site admin (storage_reminder_config.admin_user_id; their community-site token as
// Bearer). A sandbox purchase mints a real, working licence key (is_test), so it is never open
// to the public.
//
// No sign-in for real purchases. Fulfilment happens only in stripe-shop-webhook, on payment.
//
// Secrets: STRIPE_SECRET_KEY (live, shared with storage plans), STRIPE_SHOP_TEST_SECRET_KEY
// (sandbox; remove after testing), STRIPE_SHOP_WEBHOOK_SECRET (only checked for presence: live
// checkout refuses until it is set, so no one can pay before keys can be delivered).
// Optional SHOP_SITE_URL (default https://www.birdwatchai.com).
//
//   npx supabase@latest functions deploy shop-checkout --no-verify-jwt --project-ref lsamggztfizmkyljdgwq

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const LIVE_KEY     = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
const TEST_KEY     = Deno.env.get('STRIPE_SHOP_TEST_SECRET_KEY') ?? '';
// Live sales stay closed until stripe-shop-webhook can verify live events (its secret is set).
const LIVE_WEBHOOK_READY = !!Deno.env.get('STRIPE_SHOP_WEBHOOK_SECRET');
// Not the project-wide SITE_URL secret: that one is shared with older functions and still holds
// the old GitHub Pages address, which sent buyers to a 404 after paying (2026-12-04).
const SITE_URL     = (Deno.env.get('SHOP_SITE_URL') || 'https://www.birdwatchai.com').replace(/\/+$/, '');

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

// ── Stripe (form-encoded REST, no SDK) — same helper as storage-checkout ─────────

function form(obj: Record<string, unknown>, prefix = '', out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (typeof item === 'object') form(item as Record<string, unknown>, `${key}[${i}]`, out);
        else out.append(`${key}[${i}]`, String(item));
      });
    } else if (typeof v === 'object') {
      form(v as Record<string, unknown>, key, out);
    } else {
      out.append(key, String(v));
    }
  }
  return out;
}

async function stripe(key: string, path: string, params?: Record<string, unknown>) {
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (params) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: params ? 'POST' : 'GET', headers, body: params ? form(params) : undefined,
  });
  const body = await res.json();
  if (!res.ok) {
    const err = new Error(`Stripe ${path}: ${body?.error?.message ?? res.status}`);
    (err as any).stripe = body?.error;
    throw err;
  }
  return body;
}

// ── Supabase (service role, REST) ────────────────────────────────────────────────

async function rest(path: string): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${SERVICE_ROLE}` },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return await res.json();
}

async function adminUserId(req: Request): Promise<string | null> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token || token.split('.').length !== 3) return null;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const u = await res.json();
  const cfg = await rest('storage_reminder_config?select=admin_user_id');
  return u?.id && cfg?.[0]?.admin_user_id === u.id ? u.id : null;
}

// ── Discount codes ───────────────────────────────────────────────────────────────

interface Line { key: string; quantity: number; unit: number; price_id: string; product_id: string; ships: boolean; licences: number }

/** Finds an active promotion code and works out what it takes off these lines (cents). */
async function promo(key: string, code: string, lines: Line[], subtotal: number)
  : Promise<{ id: string; discount: number }> {
  const res = await stripe(key, `promotion_codes?active=true&limit=1&code=${encodeURIComponent(code)}`);
  const pc = res.data?.[0];
  if (!pc) throw new UserError('That discount code isn’t valid.');
  // API versions differ: older ones have pc.coupon, newer ones pc.promotion.coupon.
  let coupon = pc.coupon ?? pc.promotion?.coupon;
  if (typeof coupon === 'string') coupon = await stripe(key, `coupons/${encodeURIComponent(coupon)}?expand[]=applies_to`);
  if (!coupon || coupon.valid === false) throw new UserError('That discount code has expired.');

  const min = pc.restrictions?.minimum_amount;
  if (min && subtotal < min) {
    throw new UserError(`That code needs an order of at least $${(min / 100).toFixed(2)}.`);
  }
  const only: string[] | undefined = coupon.applies_to?.products;
  const eligible = lines
    .filter(l => !only || only.includes(l.product_id))
    .reduce((s, l) => s + l.unit * l.quantity, 0);
  if (only && eligible === 0) throw new UserError('That discount code doesn’t apply to these items.');

  let discount = 0;
  if (coupon.percent_off) discount = Math.round(eligible * coupon.percent_off / 100);
  else if (coupon.amount_off && (coupon.currency ?? 'usd') === 'usd') discount = Math.min(eligible, coupon.amount_off);
  return { id: pc.id, discount };
}

// ── Checkout ─────────────────────────────────────────────────────────────────────

function returnUrl(path: string, result: string): string {
  const u = new URL(path, SITE_URL);
  u.searchParams.set('order', result);
  // Stripe substitutes the real id; kept literal (URLSearchParams would encode the braces).
  return result === 'success' ? `${u.toString()}&session_id={CHECKOUT_SESSION_ID}` : u.toString();
}

async function checkout(req: Request, body: any): Promise<Response> {
  const wantTest = body?.test === true;
  let livemode = true;
  let key = LIVE_KEY;
  let adminTest: string | null = null;
  if (wantTest) {
    if (!TEST_KEY) throw new UserError('Sandbox testing is not set up (no STRIPE_SHOP_TEST_SECRET_KEY).', 503);
    adminTest = await adminUserId(req);
    if (!adminTest) throw new UserError('Sandbox checkout is for the site admin: sign in to the community site first.', 403);
    livemode = false;
    key = TEST_KEY;
  } else if (!/^(sk|rk)_live_/.test(LIVE_KEY) || !LIVE_WEBHOOK_READY) {
    // No live webhook secret = nothing would deliver the keys, so take no money.
    throw new UserError('The shop is not open yet.', 503);
  }

  const cfg = (await rest('shop_config?select=*'))?.[0];
  if (!cfg) throw new Error('shop_config row missing');
  const maxQ = cfg.max_quantity ?? 50;

  // Items: merge repeats, validate quantities.
  const raw = Array.isArray(body?.items) ? body.items : [];
  if (!raw.length || raw.length > 30) throw new UserError('Your cart is empty.');
  const qty = new Map<string, number>();
  for (const it of raw) {
    const k = String(it?.key ?? '');
    const q = Number(it?.quantity ?? 1);
    if (!/^[A-Za-z0-9-]{1,40}$/.test(k) || !Number.isInteger(q) || q < 1 || q > maxQ) {
      throw new UserError('Something in your cart isn’t valid. Please reload the page and try again.');
    }
    qty.set(k, (qty.get(k) ?? 0) + q);
  }
  for (const q of qty.values()) if (q > maxQ) throw new UserError(`At most ${maxQ} of one item per order.`);
  const keys = [...qty.keys()];
  const inList = `(${keys.map(k => `"${k}"`).join(',')})`;

  const items = await rest(`shop_items?active=eq.true&key=in.${encodeURIComponent(inList)}&select=key,unit_amount,ships,licences`);
  const prices = await rest(`shop_stripe_prices?livemode=eq.${livemode}&item_key=in.${encodeURIComponent(inList)}&select=item_key,price_id,product_id,unit_amount`);
  const itemBy = new Map(items.map((i: any) => [i.key, i]));
  const priceBy = new Map(prices.map((p: any) => [p.item_key, p]));

  const lines: Line[] = [];
  for (const k of keys) {
    const it: any = itemBy.get(k);
    const pr: any = priceBy.get(k);
    if (!it) throw new UserError('Something in your cart is no longer for sale. Please reload the page.');
    if (!pr) throw new UserError('That item isn’t on sale here yet.', 503);
    if (pr.unit_amount !== it.unit_amount) {
      console.error(`price out of sync for ${k}: shop_items ${it.unit_amount}, Stripe ${pr.unit_amount} (${livemode ? 'live' : 'test'}). Run shop-admin sync.`);
      throw new UserError('That item isn’t on sale here yet.', 503);
    }
    lines.push({ key: k, quantity: qty.get(k)!, unit: it.unit_amount, price_id: pr.price_id,
                 product_id: pr.product_id, ships: !!it.ships, licences: Number(it.licences ?? 0) });
  }

  const ships = lines.some(l => l.ships);
  const subtotal = lines.reduce((s, l) => s + l.unit * l.quantity, 0);

  const code = typeof body?.promo_code === 'string' ? body.promo_code.trim() : '';
  const discount = code ? await promo(key, code, lines, subtotal) : null;
  const paid = subtotal - (discount?.discount ?? 0);
  const shippingFee = ships && paid < cfg.free_shipping_threshold ? cfg.shipping_fee : 0;

  // A site path only: "//host/…" would be read as another website.
  const path = typeof body?.return_path === 'string' && /^\/(?!\/)[A-Za-z0-9/_.-]{0,100}$/.test(body.return_path)
    ? body.return_path : '/shop.html';
  const itemsMeta = lines.map(l => `${l.key}:${l.quantity}`).join(',').slice(0, 490);
  const meta: Record<string, string> = { shop: '1', items: itemsMeta };
  if (adminTest) meta.admin_test = adminTest;
  // Where the buyer came from (js/source-tag.js), for "which places bring customers".
  // Same cleaning as source-tag.js; informational only, nothing depends on it.
  const source = typeof body?.source === 'string'
    ? body.source.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40) : '';
  if (source) meta.source = source;

  const params: Record<string, unknown> = {
    mode: 'payment',
    line_items: lines.map(l => ({
      price: l.price_id,
      quantity: l.quantity,
      // Only where the total can't change what anyone owes for shipping.
      ...(ships ? {} : { adjustable_quantity: { enabled: true, minimum: 1, maximum: maxQ } }),
    })),
    customer_creation: 'always',
    // Email is always collected by Checkout; the full name is a required top-level field.
    name_collection: { individual: { enabled: true, optional: false } },
    ...(ships ? { phone_number_collection: { enabled: true } } : {
      custom_fields: [
        { key: 'phone', type: 'text', optional: true,
          label: { type: 'custom', custom: 'Phone number (optional)' },
          text: { maximum_length: 40 } },
        { key: 'mailing_address', type: 'text', optional: true,
          label: { type: 'custom', custom: 'Mailing address (optional)' },
          text: { maximum_length: 255 } },
      ],
    }),
    automatic_tax: { enabled: !!cfg.automatic_tax },
    success_url: returnUrl(path, 'success'),
    cancel_url: returnUrl(path, 'cancel'),
    metadata: meta,
    payment_intent_data: { metadata: meta, description: 'BirdWatchAI shop order' },
    ...(discount ? { discounts: [{ promotion_code: discount.id }] } : {}),
    ...(ships ? { custom_text: { shipping_address: { message:
      'We ship within the continental US only (the lower 48 states and DC). For Alaska, Hawaii, a US territory or an APO/FPO address, please email support@birdwatchai.com before ordering.' } } } : {}),
    ...(ships ? {
      shipping_address_collection: { allowed_countries: ['US'] },
      // Stripe can only limit by country, so the lower-48 rule is stated here and checked in
      // stripe-shop-webhook (an AK/HI/territory/military address gets a warning in the order email).
      shipping_options: [{
        shipping_rate_data: {
          type: 'fixed_amount',
          display_name: shippingFee ? 'Shipping & Handling' : 'Free shipping',
          fixed_amount: { amount: shippingFee, currency: 'usd' },
        },
      }],
    } : {}),
  };

  try {
    const session = await stripe(key, 'checkout/sessions', params);
    console.log(JSON.stringify({ session: session.id, livemode, items: itemsMeta, subtotal, discount: discount?.discount ?? 0, shippingFee }));
    return json({ url: session.url });
  } catch (e) {
    const se = (e as any).stripe;
    // A code Stripe itself refuses (first-time-only, per-customer limits, …).
    if (discount && se && /promotion|coupon|discount/i.test(se.message ?? '')) {
      throw new UserError('That discount code can’t be used on this order.');
    }
    throw e;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400); }

  try {
    return await checkout(req, body);
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, e.status);
    console.error(String(e));
    return json({ error: 'Something went wrong talking to the payment service. Please try again in a minute.' }, 502);
  }
});
