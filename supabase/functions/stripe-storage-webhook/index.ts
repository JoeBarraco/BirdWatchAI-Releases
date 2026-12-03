// stripe-storage-webhook — keeps feeders' Community Plus/Pro plans in step with Stripe.
//
// Stripe → this function → storage_record_subscription() (setup-feeder-storage-billing.sql),
// which upserts the subscription and rewrites the tier / paid-through date on every feeder the
// subscription covers.
//
// ORDER-PROOF: whatever the event, we re-read the subscription from Stripe's API and pass its
// CURRENT state, so late or duplicated events can't leave anything stale. Every event is safe to
// replay.
//
// Events to subscribe in Stripe (Developers → Webhooks → endpoint for this function):
//   checkout.session.completed
//   customer.subscription.created
//   customer.subscription.updated
//   customer.subscription.deleted
//   invoice.paid                (renewals: moves the paid-through date)
//   invoice.payment_failed      (status → past_due; grace covers the retries)
//
// The first two attach the feeder the buyer pressed "Upgrade" on (from metadata). Later events
// never re-attach a feeder, so an owner removing one from their plan sticks.
//
// Deploy with verify_jwt = false: Stripe sends no Supabase JWT. Authenticity is the
// Stripe-Signature check against STRIPE_STORAGE_WEBHOOK_SECRET (whsec_…), with a 5-minute
// replay window.
//
// Secrets: STRIPE_SECRET_KEY, STRIPE_STORAGE_WEBHOOK_SECRET.
//
//   npx supabase@latest functions deploy stripe-storage-webhook --no-verify-jwt \
//       --project-ref lsamggztfizmkyljdgwq

const SUPABASE_URL   = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE   = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const STRIPE_KEY     = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const WEBHOOK_SECRET = Deno.env.get("STRIPE_STORAGE_WEBHOOK_SECRET") ?? "";
const TOLERANCE_SECONDS = 300;

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// ── Signature ───────────────────────────────────────────────────────
// Stripe signs `${t}.${body}` with HMAC-SHA256. The header can carry several v1 values
// (during secret rotation); any match passes. Compared in constant time.

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verify(body: string, header: string): Promise<boolean> {
  let t = "";
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") v1.push(v);
  }
  if (!t || !v1.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${body}`)));
  const hex = Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
  return v1.some((s) => safeEqualHex(hex, s));
}

// ── Stripe + Supabase ───────────────────────────────────────────────

async function getSubscription(id: string): Promise<any> {
  const res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${STRIPE_KEY}` },
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Stripe subscription ${id}: ${body?.error?.message ?? res.status}`);
  return body;
}

async function rpc(fn: string, args: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${SERVICE_ROLE}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${fn}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

const iso = (sec: number | null | undefined) => (sec ? new Date(sec * 1000).toISOString() : null);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function record(subId: string, initialFeeder: string | null) {
  const sub = await getSubscription(subId);
  const item = sub.items?.data?.[0];
  // Newer Stripe API versions moved the period end onto the subscription item.
  const periodEnd = sub.current_period_end ?? item?.current_period_end ?? null;
  const userId = sub.metadata?.user_id;
  return await rpc("storage_record_subscription", {
    p_sub_id: sub.id,
    p_user_id: UUID_RE.test(userId ?? "") ? userId : null,
    p_customer_id: typeof sub.customer === "string" ? sub.customer : sub.customer?.id,
    p_price_id: item?.price?.id,
    p_status: sub.status,
    p_period_end: iso(periodEnd),
    // Newer API versions schedule a portal cancel with `cancel_at` (a date) and leave
    // cancel_at_period_end false; older ones set the flag. Either means "won't renew".
    p_cancel_at_period_end: !!sub.cancel_at_period_end || !!sub.cancel_at,
    p_ended_at: iso(sub.ended_at),
    p_livemode: !!sub.livemode,
    p_initial_feeder: initialFeeder && UUID_RE.test(initialFeeder) ? initialFeeder : null,
  });
}

// Invoices name their subscription in different places depending on the API version.
function invoiceSubscription(inv: any): string | null {
  const s = inv.subscription ?? inv.parent?.subscription_details?.subscription
    ?? inv.lines?.data?.[0]?.subscription ?? inv.lines?.data?.[0]?.parent?.subscription_item_details?.subscription;
  return typeof s === "string" ? s : s?.id ?? null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);
  if (!WEBHOOK_SECRET || !STRIPE_KEY) return reply({ error: "not configured" }, 503);

  const body = await req.text();
  if (!(await verify(body, req.headers.get("Stripe-Signature") ?? ""))) {
    return reply({ error: "invalid signature" }, 400);
  }

  let event: any;
  try { event = JSON.parse(body); } catch { return reply({ error: "bad json" }, 400); }
  const obj = event.data?.object ?? {};

  try {
    let result: unknown = null;
    switch (event.type) {
      case "checkout.session.completed":
        if (obj.mode === "subscription" && obj.subscription) {
          result = await record(String(obj.subscription), obj.metadata?.feeder_id ?? null);
        }
        break;
      case "customer.subscription.created":
        result = await record(obj.id, obj.metadata?.feeder_id ?? null);
        break;
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        result = await record(obj.id, null);
        break;
      case "invoice.paid":
      case "invoice.payment_failed": {
        const subId = invoiceSubscription(obj);
        if (subId) result = await record(subId, null);
        break;
      }
      default:
        return reply({ ignored: event.type });
    }
    console.log(JSON.stringify({ event: event.type, id: event.id, result }));
    return reply({ ok: true, result });
  } catch (e) {
    // A subscription for some other product (e.g. a future license plan) has a price this
    // table doesn't know: acknowledge it so Stripe stops retrying, but log it.
    const msg = String(e);
    console.error(event.type, event.id, msg);
    if (msg.includes("Unknown Stripe price")) return reply({ ignored: "other product" });
    return reply({ error: "processing failed" }, 500); // Stripe retries
  }
});
