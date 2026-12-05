// shop-sales-digest — the daily Stripe shop sales email to the admin.
//
// Run by pg_cron every morning (job "shop-sales-digest", 13:00 UTC = 8 AM Eastern standard time).
// Reports the previous day in Eastern time, plus the last 7 days, the month so far and the total
// since the Stripe shop opened. Sent every day, also when nothing sold, so a missing email means
// something is wrong.
//
// Orders come from shop_sessions (one row per paid Stripe checkout, written by
// stripe-shop-webhook). Rows with is_test = true (the owner's own test orders, e.g. with a 100%
// code) are left out; set that column by hand for any later test order. Stripe itself supplies
// two things we don't store: where the buyer came from (session metadata.source, set by
// shop-checkout) and refunds.
//
// The recipient is the admin account in storage_reminder_config, looked up by id, so no address
// lives in this public repo (same as stripe-shop-webhook's alertAdmin).
//
// POST body (all optional): { "date": "YYYY-MM-DD" }  report that Eastern day instead of yesterday
//                           { "dry_run": true }        return the report as JSON, send nothing
//                           { "dry_run": true, "include_tests": true }  count test orders
//                                                      (is_test) too, to check the report itself
// Caller must hold the service-role key (pg_cron does). Deploy with verify_jwt = true.
//
// Secrets: STRIPE_SECRET_KEY, RESEND_API_KEY, LICENSE_FROM_EMAIL (all already set for the shop).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const STRIPE_KEY   = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
const RESEND_KEY   = Deno.env.get('RESEND_API_KEY') ?? '';
const FROM         = Deno.env.get('LICENSE_FROM_EMAIL') ?? 'licenses@birdwatchai.com';
const TZ           = 'America/New_York';
const SHOP_OPENED  = '2026-12-04';   // the flip to Stripe (Eastern date)

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE);

function bearerRole(auth: string): string | null {
  const parts = auth.replace(/^Bearer\s+/i, '').split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))).role ?? null;
  } catch { return null; }
}

// ── Eastern-time days ──────────────────────────────────────────────────────────
// The UTC instant of 00:00 Eastern on a YYYY-MM-DD date (handles EST/EDT).
function easternMidnight(day: string): Date {
  const guess = new Date(`${day}T05:00:00Z`);            // 00:00 EST
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' })
    .format(guess));
  return new Date(guess.getTime() - hour * 3600_000);     // 01:00 there in EDT → step back an hour
}
function easternDay(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);  // YYYY-MM-DD
}
function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function longDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US',
    { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
function shortDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US',
    { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}
const money = (cents: number) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// ── Stripe ─────────────────────────────────────────────────────────────────────
async function stripeGet(path: string): Promise<any> {
  if (!STRIPE_KEY) throw new Error('STRIPE_SECRET_KEY unset');
  const res = await fetch(`https://api.stripe.com/v1/${path}`, { headers: { Authorization: `Bearer ${STRIPE_KEY}` } });
  const body = await res.json();
  if (!res.ok) throw new Error(`Stripe ${path.split('?')[0]}: ${body?.error?.message ?? res.status}`);
  return body;
}
async function stripeList(path: string, max = 2000): Promise<any[]> {
  const out: any[] = [];
  let after = '';
  while (out.length < max) {
    const res = await stripeGet(`${path}${path.includes('?') ? '&' : '?'}limit=100${after ? `&starting_after=${after}` : ''}`);
    out.push(...(res.data ?? []));
    if (!res.has_more || !res.data?.length) break;
    after = res.data[res.data.length - 1].id;
  }
  return out;
}

// ── The report ─────────────────────────────────────────────────────────────────
type Order = {
  session_id: string; order_number: number | null; amount_total: number; items: { key: string; amount: number; quantity: number }[];
  ships: boolean; created_at: string; fulfilled_at: string | null; buyer_emailed_at: string | null;
  admin_notified_at: string | null; last_error: string | null; customer_email: string | null;
  licence_count: number | null; code_count: number | null; is_test: boolean;
};

/** "BW-1001", or the Stripe session id for an order that never got a number. */
const orderName = (o: Order) => o.order_number ? `BW-${o.order_number}` : o.session_id;

async function buildReport(day: string, includeTests = false) {
  const dayStart = easternMidnight(day), dayEnd = easternMidnight(addDays(day, 1));
  const weekStart = easternMidnight(addDays(day, -6));
  const monthStart = easternMidnight(day.slice(0, 8) + '01');
  const openedStart = easternMidnight(SHOP_OPENED);

  const { data: rows, error } = await supabase.from('shop_sessions')
    .select('session_id, order_number, amount_total, items, ships, created_at, fulfilled_at, buyer_emailed_at, admin_notified_at, last_error, customer_email, licence_count, code_count, is_test')
    .eq('livemode', true).gte('created_at', openedStart.toISOString()).lt('created_at', dayEnd.toISOString())
    .order('created_at');
  if (error) throw new Error(`shop_sessions: ${error.message}`);
  const orders = (rows as Order[]).filter((o) => includeTests || !o.is_test);
  const inRange = (o: Order, from: Date) => new Date(o.created_at) >= from;
  const sum = (list: Order[]) => list.reduce((s, o) => s + (o.amount_total ?? 0), 0);

  const today = orders.filter((o) => inRange(o, dayStart));
  const week = orders.filter((o) => inRange(o, weekStart));
  const month = orders.filter((o) => inRange(o, monthStart));

  // Item names.
  const { data: items } = await supabase.from('shop_items').select('key, name');
  const nameOf = new Map((items ?? []).map((i: any) => [i.key, i.name]));
  const byItem = new Map<string, { name: string; qty: number; cents: number }>();
  for (const o of today) for (const it of o.items ?? []) {
    const e = byItem.get(it.key) ?? { name: nameOf.get(it.key) ?? it.key, qty: 0, cents: 0 };
    e.qty += it.quantity ?? 1; e.cents += it.amount ?? 0;
    byItem.set(it.key, e);
  }

  // Where the day's buyers came from (Stripe session metadata.source), and the day's refunds.
  const warnings: string[] = [];
  const bySource = new Map<string, number>();
  let refunds: { session: string; order: string; cents: number }[] = [];
  const gte = Math.floor(dayStart.getTime() / 1000), lt = Math.floor(dayEnd.getTime() / 1000);
  try {
    if (today.length) {
      const ids = new Set(today.map((o) => o.session_id));
      const sessions = await stripeList(`checkout/sessions?created[gte]=${gte - 3600}&created[lt]=${lt}`);
      const src = new Map(sessions.filter((s) => ids.has(s.id)).map((s) => [s.id, s.metadata?.source || '']));
      for (const o of today) {
        const k = src.get(o.session_id) || 'unknown (direct, search or no tag)';
        bySource.set(k, (bySource.get(k) ?? 0) + 1);
      }
    }
    const all = await stripeList(`refunds?created[gte]=${gte}&created[lt]=${lt}`);
    for (const r of all) {
      if (r.status === 'failed' || r.status === 'canceled' || !r.payment_intent) continue;
      const s = await stripeGet(`checkout/sessions?payment_intent=${encodeURIComponent(r.payment_intent)}&limit=1`);
      const sid = s.data?.[0]?.id;
      if (!sid) continue;
      const { data: shop } = await supabase.from('shop_sessions').select('is_test, order_number').eq('session_id', sid).maybeSingle();
      if (shop && (includeTests || !shop.is_test)) refunds.push({ session: sid, order: shop.order_number ? `BW-${shop.order_number}` : sid, cents: r.amount ?? 0 });   // storage-plan refunds are not shop sales
    }
  } catch (e) {
    warnings.push(`Could not read Stripe for sources/refunds: ${(e as Error).message}`);
    refunds = [];
  }

  // Anything stuck in the last 7 days.
  const problems: string[] = [];
  const hourAgo = Date.now() - 3600_000;
  for (const o of week) {
    const who = `${orderName(o)} ${o.customer_email ?? ''}`.trim();
    if (o.last_error) problems.push(`${shortDay(easternDay(new Date(o.created_at)))}: ${who}: ${o.last_error}`);
    else if (!o.fulfilled_at) problems.push(`${shortDay(easternDay(new Date(o.created_at)))}: ${who}: not fulfilled`);
    else if (!o.buyer_emailed_at && new Date(o.created_at).getTime() < hourAgo && ((o.licence_count ?? 0) + (o.code_count ?? 0)) > 0)
      problems.push(`${shortDay(easternDay(new Date(o.created_at)))}: ${who}: buyer email not sent`);
  }

  return {
    day, dayLabel: longDay(day),
    today: { orders: today.length, cents: sum(today), ships: today.filter((o) => o.ships).length },
    orderLines: today.map((o) => ({ order: orderName(o), cents: o.amount_total ?? 0, ships: o.ships })),
    week: { orders: week.length, cents: sum(week) },
    month: { orders: month.length, cents: sum(month) },
    sinceOpen: { orders: orders.length, cents: sum(orders) },
    items: [...byItem.values()].sort((a, b) => b.cents - a.cents || b.qty - a.qty),
    sources: [...bySource.entries()].sort((a, b) => b[1] - a[1]),
    refunds, problems, warnings,
  };
}

function render(r: Awaited<ReturnType<typeof buildReport>>): { subject: string; text: string } {
  const refundCents = r.refunds.reduce((s, x) => s + x.cents, 0);
  const subject = `[BirdWatchAI] Sales ${shortDay(r.day)}: ${plural(r.today.orders, 'order', 'orders')}, ${money(r.today.cents)}`
    + (r.problems.length ? ' (needs attention)' : '');
  const L: string[] = [];
  L.push(`${r.dayLabel} (Eastern time)`, '');
  L.push(`Orders:   ${r.today.orders}`);
  L.push(`Revenue:  ${money(r.today.cents)}   (what buyers paid: items, shipping and tax, before Stripe fees)`);
  if (r.refunds.length) L.push(`Refunds:  ${r.refunds.length}, ${money(refundCents)}   (${r.refunds.map((x) => x.order).join(', ')})`);
  if (r.today.ships) L.push(`To ship:  ${plural(r.today.ships, 'order', 'orders')} with hardware (each one had its own "Order to ship" email)`);
  if (r.orderLines.length) {
    L.push('', 'Orders today:');
    for (const o of r.orderLines) L.push(`  ${o.order}   ${money(o.cents)}${o.ships ? '   (ships)' : ''}`);
  }
  if (r.items.length) {
    L.push('', 'By item:');
    for (const i of r.items) L.push(`  ${i.name} x${i.qty}   ${money(i.cents)}`);
  }
  if (r.sources.length) {
    L.push('', 'Where buyers came from:');
    for (const [s, n] of r.sources) L.push(`  ${s}: ${n}`);
  }
  L.push('', 'Totals:');
  L.push(`  Last 7 days:     ${plural(r.week.orders, 'order', 'orders')}, ${money(r.week.cents)}`);
  L.push(`  Month so far:    ${plural(r.month.orders, 'order', 'orders')}, ${money(r.month.cents)}`);
  L.push(`  Since Stripe shop opened (${SHOP_OPENED}): ${plural(r.sinceOpen.orders, 'order', 'orders')}, ${money(r.sinceOpen.cents)}`);
  L.push('  (Totals are before refunds. Your own test orders are left out.)');
  if (r.problems.length) {
    L.push('', 'NEEDS ATTENTION (last 7 days):');
    for (const p of r.problems) L.push(`  ${p}`);
  }
  if (r.warnings.length) { L.push(''); for (const w of r.warnings) L.push(w); }
  L.push('', 'Full detail: https://dashboard.stripe.com/payments', '-- shop-sales-digest');
  return { subject, text: L.join('\n') + '\n' };
}

async function adminEmail(): Promise<string | null> {
  const { data: cfg } = await supabase.from('storage_reminder_config').select('admin_user_id').maybeSingle();
  const id = cfg?.admin_user_id as string | undefined;
  if (!id) return null;
  const { data: u } = await supabase.auth.admin.getUserById(id);
  return u?.user?.email ?? null;
}

Deno.serve(async (req) => {
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);
  if (bearerRole(req.headers.get('Authorization') ?? '') !== 'service_role') return reply({ error: 'forbidden' }, 403);

  const body = await req.json().catch(() => ({}));
  const day = typeof body?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
    ? body.date : addDays(easternDay(new Date()), -1);

  try {
    const report = await buildReport(day, !!body?.dry_run && !!body?.include_tests);
    const mail = render(report);
    if (body?.dry_run) return reply({ ...mail, report });
    if (!RESEND_KEY) return reply({ error: 'RESEND_API_KEY unset' }, 500);
    const to = await adminEmail();
    if (!to) return reply({ error: 'no admin email' }, 500);
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [to], subject: mail.subject, text: mail.text }),
    });
    if (!res.ok) {
      const t = await res.text();
      console.error('Resend failed:', res.status, t);
      return reply({ error: `Resend ${res.status}` }, 502);
    }
    console.log(`sent: ${mail.subject}`);
    return reply({ sent: true, subject: mail.subject });
  } catch (e) {
    console.error('digest failed:', e);
    return reply({ error: (e as Error).message }, 500);
  }
});
