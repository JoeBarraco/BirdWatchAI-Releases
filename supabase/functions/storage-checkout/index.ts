// storage-checkout — starts a Stripe purchase of "BirdWatchAI Community Plus/Pro",
// or opens Stripe's billing portal for an existing subscriber.
//
//   POST { action: "checkout", feeder_id, tier: "plus" | "pro" }  → { url }  Stripe Checkout
//   POST { action: "portal" }                                      → { url }  Stripe billing portal
//
// The caller must be a signed-in community user (their JWT as Bearer). Checkout also needs the
// feeder to be CLAIMED by that user (feeder_owners): plans are per account, and the renewal
// emails go to the owner's login email. Payment is confirmed only by the webhook
// (stripe-storage-webhook); nothing here changes a feeder's tier.
//
// Deploy with verify_jwt = false (like live-token): the user is checked in here, against
// /auth/v1/user, so a stale or forged token gets a 401 with a readable message.
//
// Secrets: STRIPE_SECRET_KEY (sk_test_… / sk_live_…). Optional COMMUNITY_URL for the
// return links (default https://www.birdwatchai.com/docs/community.html).
//
//   npx supabase@latest functions deploy storage-checkout --no-verify-jwt \
//       --project-ref lsamggztfizmkyljdgwq

const SUPABASE_URL  = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_KEY    = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const COMMUNITY_URL = Deno.env.get("COMMUNITY_URL") || "https://www.birdwatchai.com/docs/community.html";
const LIVEMODE      = /^(sk|rk)_live_/.test(STRIPE_KEY);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "content-type": "application/json", "cache-control": "no-store" },
  });
}

// ── Stripe (form-encoded REST, no SDK) ──────────────────────────────

function form(obj: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (typeof item === "object") form(item as Record<string, unknown>, `${key}[${i}]`, out);
        else out.append(`${key}[${i}]`, String(item));
      });
    } else if (typeof v === "object") {
      form(v as Record<string, unknown>, key, out);
    } else {
      out.append(key, String(v));
    }
  }
  return out;
}

async function stripe(path: string, params?: Record<string, unknown>, idempotencyKey?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${STRIPE_KEY}` };
  if (params) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: params ? "POST" : "GET",
    headers,
    body: params ? form(params) : undefined,
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Stripe ${path}: ${body?.error?.message ?? res.status}`);
  return body;
}

// ── Supabase (service role, REST) ───────────────────────────────────

async function rest(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${SERVICE_ROLE}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function currentUser(req: Request): Promise<{ id: string; email: string } | null> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token || token.split(".").length !== 3) return null;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const u = await res.json();
  return u?.id ? { id: u.id, email: u.email ?? "" } : null;
}

async function customerFor(user: { id: string; email: string }): Promise<string> {
  const rows = await rest(`storage_customers?user_id=eq.${user.id}&select=stripe_customer_id`);
  if (rows?.length) return rows[0].stripe_customer_id;
  // Idempotency key per user: two quick clicks can't make two customers.
  const c = await stripe("customers", {
    email: user.email || undefined,
    metadata: { user_id: user.id },
  }, `bw-customer-${user.id}`);
  await rest("storage_customers?on_conflict=user_id", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates" },
    body: JSON.stringify({ user_id: user.id, stripe_customer_id: c.id }),
  });
  const again = await rest(`storage_customers?user_id=eq.${user.id}&select=stripe_customer_id`);
  return again?.[0]?.stripe_customer_id ?? c.id;
}

function returnUrl(result: string): string {
  const u = new URL(COMMUNITY_URL);
  u.searchParams.set("plan", result);
  return u.toString();
}

// ── Handlers ────────────────────────────────────────────────────────

async function checkout(user: { id: string; email: string }, body: any): Promise<Response> {
  const feederId = String(body?.feeder_id ?? "");
  const tier = String(body?.tier ?? "");
  if (!UUID_RE.test(feederId)) return json({ error: "Pick a feeder first." }, 400);
  if (tier !== "plus" && tier !== "pro") return json({ error: "Unknown plan." }, 400);

  const owned = await rest(`feeder_owners?feeder_id=eq.${feederId}&user_id=eq.${user.id}&select=feeder_id`);
  if (!owned?.length) {
    return json({ error: "Link this feeder to your account first (My feeders → enter the code from the app)." }, 403);
  }

  const comped = await rest("rpc/storage_feeder_comped", {
    method: "POST", body: JSON.stringify({ p_feeder_id: feederId }),
  });
  if (comped === true) return json({ error: "This feeder already has a free plan from BirdWatchAI." }, 409);

  // One live plan per account. Extra feeders go on it from My feeders; a bigger plan is a
  // switch in the billing portal, not a second subscription.
  const live = await rest(
    `storage_subscriptions?user_id=eq.${user.id}&status=in.(active,trialing,past_due)&select=id,tier`);
  if (live?.length) {
    return json({
      error: `You already have a ${live[0].tier === "pro" ? "Pro" : "Plus"} plan. Add this feeder to it from My feeders, or switch plans with Manage billing.`,
      code: "already_subscribed",
      subscription_id: live[0].id,
    }, 409);
  }

  const prices = await rest(
    `storage_stripe_prices?tier=eq.${tier}&livemode=eq.${LIVEMODE}&select=price_id`);
  if (!prices?.length) return json({ error: "This plan is not on sale yet." }, 503);

  const customer = await customerFor(user);
  const meta = { user_id: user.id, feeder_id: feederId, tier };
  const session = await stripe("checkout/sessions", {
    mode: "subscription",
    customer,
    client_reference_id: user.id,
    line_items: [{ price: prices[0].price_id, quantity: 1 }],
    allow_promotion_codes: true,
    success_url: returnUrl("success"),
    cancel_url: returnUrl("cancel"),
    metadata: meta,
    subscription_data: { metadata: meta },
  });
  return json({ url: session.url });
}

async function portal(user: { id: string; email: string }): Promise<Response> {
  const rows = await rest(`storage_customers?user_id=eq.${user.id}&select=stripe_customer_id`);
  if (!rows?.length) return json({ error: "No billing account yet." }, 404);
  const session = await stripe("billing_portal/sessions", {
    customer: rows[0].stripe_customer_id,
    return_url: returnUrl("portal"),
  });
  return json({ url: session.url });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!STRIPE_KEY) return json({ error: "Billing is not set up yet." }, 503);

  const user = await currentUser(req);
  if (!user) return json({ error: "Sign in first." }, 401);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }

  try {
    if (body?.action === "checkout") return await checkout(user, body);
    if (body?.action === "portal") return await portal(user);
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(String(e));
    return json({ error: "Something went wrong talking to the payment service. Try again in a minute." }, 502);
  }
});
