// stripe-shop-webhook — turns a paid Stripe Checkout session from the shop into licence keys,
// community / school / home codes, the buyer's emails, and (for hardware) an order email to
// the admin. The Stripe counterpart of gumroad-license-webhook; that function is untouched and
// keeps serving Gumroad sales while both run.
//
// ── Rules this function keeps ──────────────────────────────────────────────────
//  * Nothing is trusted from the event body. The session and its line items are re-read from
//    Stripe's API, and each line is mapped to shop_items by the Stripe product's
//    metadata.item_key (set by shop-admin's catalogue sync), falling back to its price id.
//  * Only sessions the shop created are handled (metadata.shop = "1"). Storage-plan
//    subscriptions have their own webhook and are ignored here.
//  * Idempotent at every step. Each key/code row is unique on (stripe_session_id, stripe_unit),
//    so a replayed or duplicated event finds the rows it made last time and re-uses them; it
//    never mints a second set. shop_sessions records what has been minted and emailed.
//  * A failure that could leave a paying buyer without their key returns 500, so Stripe retries
//    (for up to 3 days), and emails the admin. Retries are safe because of the point above.
//  * Licence keys are minted exactly as Gumroad's are (licensing.ts is a verbatim copy):
//    same RSA key, same BASE64(JSON)|BASE64(sig) format, same payload fields. Ids are BWP-.
//  * Every paid order gets a short running order number, "BW-1001" (shop_sessions.order_number,
//    setup-shop-order-numbers.sql). That is the orderReference signed into its licence keys and
//    stored on its keys and codes, and what the buyer's licence email and the admin's emails
//    quote. The Stripe session id stays in stripe_session_id for looking the order up. Orders
//    before 2026-12-05 carry "stripe:<session id>" in their keys instead.
//  * Refunds and disputes revoke nothing (owner's decision, 2026-12-03); they email the admin
//    with the order's keys and codes so it can be done by hand if wanted.
//
// ── Modes ──────────────────────────────────────────────────────────────────────
//  Live events use STRIPE_SECRET_KEY (the same live key as the storage plans). Sandbox events
//  use STRIPE_SHOP_TEST_SECRET_KEY and are only fulfilled for sessions shop-checkout made for
//  the signed-in site admin (metadata.admin_test), because a sandbox purchase still mints a
//  real, working licence key (marked is_test).
//
// ── Secrets ────────────────────────────────────────────────────────────────────
//  STRIPE_SECRET_KEY, STRIPE_SHOP_WEBHOOK_SECRET          live
//  STRIPE_SHOP_TEST_SECRET_KEY, STRIPE_SHOP_TEST_WEBHOOK_SECRET   sandbox (remove after testing)
//  LICENSE_PRIVATE_KEY_PEM, RESEND_API_KEY, LICENSE_FROM_EMAIL, COMMUNITY_FROM_EMAIL,
//  LICENSE_TERM_DAYS, LICENSE_PRODUCT_VERSION             shared with gumroad-license-webhook
//
// ── Stripe events (Developers → Webhooks → destination for this URL) ───────────
//  checkout.session.completed, checkout.session.async_payment_succeeded,
//  checkout.session.async_payment_failed, charge.refunded, charge.dispute.created
//
// Deploy with verify_jwt = false (Stripe sends no Supabase JWT; the Stripe-Signature HMAC is
// the authentication):
//   npx supabase@latest functions deploy stripe-shop-webhook --no-verify-jwt \
//       --project-ref lsamggztfizmkyljdgwq

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  type CodeGrant, codePrefix, codeRowFor, emailCode, emailLicenses, LICENSE_PRODUCT_VERSION,
  LICENSE_TERM_DAYS, mintLicense, newLicenseId, newUnlockCode, sendAdminEmail,
} from './licensing.ts';

const SUPABASE_URL  = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const LIVE_KEY      = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
const TEST_KEY      = Deno.env.get('STRIPE_SHOP_TEST_SECRET_KEY') ?? '';
const WEBHOOK_SECRETS = [
  Deno.env.get('STRIPE_SHOP_WEBHOOK_SECRET') ?? '',
  Deno.env.get('STRIPE_SHOP_TEST_WEBHOOK_SECRET') ?? '',
].filter(Boolean);
const TOLERANCE_SECONDS = 300;

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE);

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// ── Signature (same check as stripe-storage-webhook) ─────────────────────────────

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifySignature(body: string, header: string): Promise<boolean> {
  let t = '';
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') v1.push(v);
  }
  if (!t || !v1.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;

  const enc = new TextEncoder();
  for (const secret of WEBHOOK_SECRETS) {
    const key = await crypto.subtle.importKey(
      'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${body}`)));
    const hex = Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
    if (v1.some((s) => safeEqualHex(hex, s))) return true;
  }
  return false;
}

// ── Stripe ─────────────────────────────────────────────────────────────────────

async function stripeGet(livemode: boolean, path: string): Promise<any> {
  const key = livemode ? LIVE_KEY : TEST_KEY;
  if (!key) throw new Error(`no Stripe key for ${livemode ? 'live' : 'sandbox'} mode`);
  const res = await fetch(`https://api.stripe.com/v1/${path}`, { headers: { Authorization: `Bearer ${key}` } });
  const body = await res.json();
  if (!res.ok) throw new Error(`Stripe ${path}: ${body?.error?.message ?? res.status}`);
  return body;
}

async function sessionLines(livemode: boolean, sessionId: string): Promise<any[]> {
  const out: any[] = [];
  let after = '';
  for (let page = 0; page < 20; page++) {
    const q = `limit=100&expand[]=data.price.product${after ? `&starting_after=${after}` : ''}`;
    const res = await stripeGet(livemode, `checkout/sessions/${encodeURIComponent(sessionId)}/line_items?${q}`);
    out.push(...(res.data ?? []));
    if (!res.has_more || !res.data?.length) break;
    after = res.data[res.data.length - 1].id;
  }
  return out;
}

// ── Admin ──────────────────────────────────────────────────────────────────────
// The recipient is the admin account in storage_reminder_config, looked up by id, so no address
// lives in this public repo (same as gumroad-license-webhook's alertAdmin).

async function adminEmail(): Promise<string | null> {
  const { data: cfg } = await supabase.from('storage_reminder_config').select('admin_user_id').maybeSingle();
  const id = cfg?.admin_user_id as string | undefined;
  if (!id) return null;
  const { data: u } = await supabase.auth.admin.getUserById(id);
  return u?.user?.email ?? null;
}

async function alertAdmin(subject: string, text: string): Promise<boolean> {
  try {
    const to = await adminEmail();
    if (!to) { console.warn(`no admin email — alert not sent: ${subject}`); return false; }
    return await sendAdminEmail(to, subject, text + '\n-- stripe-shop-webhook\n');
  } catch (e) {
    console.error('admin alert failed:', e);
    return false;
  }
}

const money = (cents: number | null | undefined, cur = 'usd') =>
  cents == null ? '?' : `${cur.toUpperCase() === 'USD' ? '$' : cur.toUpperCase() + ' '}${(cents / 100).toFixed(2)}`;

// Stripe Checkout can only restrict by country, so the continental-US rule is checked here.
const NOT_CONTINENTAL = new Set(['AK', 'HI', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'AA', 'AE', 'AP']);
function outsideContinental(ship: any): boolean {
  const a = ship?.address ?? {};
  if (!a.country) return false;
  return a.country !== 'US' || NOT_CONTINENTAL.has(String(a.state ?? '').toUpperCase());
}

/** One-line postal address for the licence payload ("1 Main St, Apt 2, Lutz, FL 33548, US"). */
function oneLineAddress(a: any): string {
  if (!a) return '';
  const cityLine = [a.city, [a.state, a.postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return [a.line1, a.line2, cityLine, a.country].filter(Boolean).join(', ');
}

function addressLines(ship: any): string {
  if (!ship) return '(no shipping address collected)';
  const a = ship.address ?? {};
  return [ship.name, a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(' '), a.country]
    .filter(Boolean).join('\n');
}

// ── Fulfilment ─────────────────────────────────────────────────────────────────

interface ShopItem {
  key: string; name: string; kind: string; licences: number; ships: boolean; code_grant: CodeGrant | null;
}

interface Unit { itemKey: string; grant?: CodeGrant }

async function fulfil(sessionId: string, livemode: boolean, trigger: string): Promise<Response> {
  const log = (m: string) => console.log(`[${livemode ? 'live' : 'TEST'} ${sessionId}] ${m}`);
  const sess = await stripeGet(livemode, `checkout/sessions/${encodeURIComponent(sessionId)}`);

  if (sess.metadata?.shop !== '1') return reply({ ignored: 'not a shop session' });
  if (sess.mode !== 'payment') return reply({ ignored: `mode ${sess.mode}` });
  if (sess.payment_status !== 'paid' && sess.payment_status !== 'no_payment_required') {
    // Bank-debit style payments complete first and settle later; async_payment_succeeded
    // brings us back here when the money arrives.
    log(`payment_status ${sess.payment_status} on ${trigger}; waiting`);
    return reply({ pending: sess.payment_status });
  }
  if (!livemode && !sess.metadata?.admin_test) {
    console.warn(`sandbox session ${sessionId} not made for the admin; not fulfilling`);
    return reply({ ignored: 'sandbox session without admin_test' });
  }

  const email = (sess.customer_details?.email ?? sess.customer_email ?? '').trim();
  const shipping = sess.collected_information?.shipping_details ?? sess.shipping_details ?? null;
  const custom = (k: string): string =>
    String((sess.custom_fields ?? []).find((f: any) => f?.key === k)?.text?.value ?? '').trim();
  // shop-checkout asks for a required full name (name_collection); older sessions fall back to
  // the card/billing name.
  const name = (sess.customer_details?.individual_name ?? sess.collected_information?.individual_name
    ?? sess.customer_details?.name ?? shipping?.name ?? '').trim();
  // Phone + mailing address go into the licence payload, which the app shows on activation.
  // Shipped orders: Stripe's phone field and the delivery address (both required). Digital-only
  // orders: the optional custom fields, else a full billing address if Stripe happened to take one.
  const phone = (sess.customer_details?.phone ?? '').trim() || custom('phone');
  const billing = sess.customer_details?.address;
  const mailing = shipping?.address ? oneLineAddress(shipping.address)
    : custom('mailing_address') || (billing?.line1 ? oneLineAddress(billing) : '');

  // Map every line to a shop item. An unknown line means a price we can't fulfil — stop and
  // shout rather than send a partial order.
  const lines = await sessionLines(livemode, sessionId);
  const keyOfLine = async (line: any): Promise<string | null> => {
    const fromMeta = line.price?.product?.metadata?.item_key;
    if (fromMeta) return fromMeta;
    const { data } = await supabase.from('shop_stripe_prices').select('item_key')
      .eq('price_id', line.price?.id ?? '').maybeSingle();
    return data?.item_key ?? null;
  };
  const resolved: { key: string; quantity: number; amount: number }[] = [];
  const unknown: string[] = [];
  for (const line of lines) {
    const key = await keyOfLine(line);
    if (!key) unknown.push(`${line.description ?? '?'} (${line.price?.id ?? 'no price'})`);
    else resolved.push({ key, quantity: line.quantity ?? 1, amount: line.amount_total ?? 0 });
  }
  const { data: itemRows, error: itemErr } = await supabase.from('shop_items')
    .select('key, name, kind, licences, ships, code_grant')
    .in('key', resolved.map(r => r.key).length ? resolved.map(r => r.key) : ['-']);
  if (itemErr) throw new Error(`shop_items: ${itemErr.message}`);
  const items = new Map<string, ShopItem>((itemRows ?? []).map((r: ShopItem) => [r.key, r]));
  for (const r of resolved) if (!items.has(r.key)) unknown.push(`item_key ${r.key} (not in shop_items)`);
  if (unknown.length || !lines.length) {
    const msg = `Paid order ${sessionId} has lines the shop can't fulfil: ${unknown.join('; ') || 'no line items'}`;
    console.error(msg);
    await supabase.from('shop_sessions').upsert({ session_id: sessionId, livemode, customer_email: email,
      last_error: msg }, { onConflict: 'session_id', ignoreDuplicates: false });
    await alertAdmin(`[BirdWatchAI] Stripe order NOT fulfilled: ${sessionId}`,
`A paid Stripe order could not be fulfilled, so the buyer has been sent nothing yet.

${msg}
Buyer: ${email}

Fix shop_items / shop_stripe_prices; Stripe retries the event for up to 3 days and the retry
will mint and email everything. Or resend the event from the Stripe dashboard.
`);
    return reply({ error: 'unknown line items' }, 500);
  }

  // Deterministic unit numbering: lines sorted by item key, units counted per table. A retry
  // computes the same (session, unit) pairs, which is what makes the inserts idempotent.
  resolved.sort((a, b) => a.key.localeCompare(b.key));
  const licenceUnits: Unit[] = [];
  const codeUnits: Unit[] = [];
  let ships = false;
  for (const r of resolved) {
    const it = items.get(r.key)!;
    ships ||= it.ships;
    for (let q = 0; q < r.quantity; q++) {
      for (let l = 0; l < it.licences; l++) licenceUnits.push({ itemKey: r.key });
      if (it.code_grant) codeUnits.push({ itemKey: r.key, grant: it.code_grant });
    }
  }

  // Ledger row first, so a paid order is visible even if everything after this fails. On a
  // retry this refreshes the descriptive columns only; the *_at progress stamps aren't sent,
  // so they keep whatever an earlier run recorded.
  const { error: ledgerErr } = await supabase.from('shop_sessions').upsert({
    session_id: sessionId, livemode, customer_email: email || null, customer_name: name || null,
    amount_total: sess.amount_total ?? null, currency: sess.currency ?? null,
    items: resolved, ships, shipping, licence_count: licenceUnits.length, code_count: codeUnits.length,
  }, { onConflict: 'session_id' });
  if (ledgerErr) throw new Error(`shop_sessions: ${ledgerErr.message}`);
  const { data: ledger } = await supabase.from('shop_sessions')
    .select('fulfilled_at, buyer_emailed_at, admin_notified_at').eq('session_id', sessionId).maybeSingle();

  // The order number: assigned once, the first time the ledger row exists, and returned
  // unchanged on every retry. Without one nothing is minted (500, Stripe retries).
  const { data: orderNo, error: orderErr } = await supabase.rpc('shop_assign_order_number', { p_session_id: sessionId });
  if (orderErr || orderNo == null) throw new Error(`order number: ${orderErr?.message ?? 'none returned'}`);
  const orderNumber = `BW-${orderNo}`;

  if (!email && (licenceUnits.length || codeUnits.length)) {
    await alertAdmin(`[BirdWatchAI] Stripe order without an email: ${sessionId}`,
      `Paid order ${sessionId} has no buyer email, so keys/codes can't be delivered. Look it up in Stripe.\n`);
    return reply({ error: 'no email' }, 500);
  }

  // ── Licence keys ──
  const keys: { licenseId: string; licenseKey: string }[] = [];
  // Rows minted by an earlier delivery keep the reference they were minted with.
  const orderReference = orderNumber;
  for (let unit = 0; unit < licenceUnits.length; unit++) {
    const existing = await supabase.from('licenses').select('license_id, license_key')
      .eq('stripe_session_id', sessionId).eq('stripe_unit', unit).maybeSingle();
    if (existing.data) { keys.push({ licenseId: existing.data.license_id, licenseKey: existing.data.license_key }); continue; }

    const licenseId = newLicenseId('BWP');
    const issuedAt  = new Date();
    const expiresAt = LICENSE_TERM_DAYS > 0 ? new Date(issuedAt.getTime() + LICENSE_TERM_DAYS * 86_400_000) : null;
    const licenseKey = await mintLicense({   // throws on a bad PEM → 500 → Stripe retries
      licenseId,
      customerName:   name,
      phone,
      address:        mailing,
      email,
      issueDate:      issuedAt.toISOString(),
      expirationDate: expiresAt ? expiresAt.toISOString() : null,
      productVersion: LICENSE_PRODUCT_VERSION,
      orderReference,
    });
    const { error } = await supabase.from('licenses').insert({
      license_id: licenseId, license_key: licenseKey, customer_email: email, customer_name: name || null,
      source: 'stripe', stripe_session_id: sessionId, stripe_unit: unit,
      stripe_item_key: licenceUnits[unit].itemKey,
      stripe_customer_id: typeof sess.customer === 'string' ? sess.customer : sess.customer?.id ?? null,
      is_test: !livemode, order_reference: orderReference,
      expires_at: expiresAt ? expiresAt.toISOString() : null,
    });
    if (error) {
      if ((error as { code?: string }).code !== '23505') throw new Error(`licenses insert: ${error.message}`);
      // A concurrent delivery of the same event won; use its key.
      const raced = await supabase.from('licenses').select('license_id, license_key')
        .eq('stripe_session_id', sessionId).eq('stripe_unit', unit).maybeSingle();
      if (!raced.data) throw new Error(`licenses insert raced but no row for unit ${unit}`);
      keys.push({ licenseId: raced.data.license_id, licenseKey: raced.data.license_key });
      continue;
    }
    keys.push({ licenseId, licenseKey });
    log(`issued ${licenseId} (unit ${unit}, ${licenceUnits[unit].itemKey})`);
  }

  // ── Codes ──
  const codes: { code: string; grant: CodeGrant }[] = [];
  for (let unit = 0; unit < codeUnits.length; unit++) {
    const g = codeUnits[unit].grant!;
    const existing = await supabase.from('community_unlock_codes').select('code')
      .eq('stripe_session_id', sessionId).eq('stripe_unit', unit).maybeSingle();
    if (existing.data) { codes.push({ code: existing.data.code, grant: g }); continue; }

    let code: string | undefined;
    for (let attempt = 0; attempt < 5 && !code; attempt++) {
      const candidate = newUnlockCode(codePrefix(g));
      const { error } = await supabase.from('community_unlock_codes').insert({
        code: candidate, ...codeRowFor(g),
        customer_email: email, customer_name: name || null, source: 'stripe',
        stripe_session_id: sessionId, stripe_unit: unit, stripe_item_key: codeUnits[unit].itemKey,
        order_reference: orderReference, is_test: !livemode,
      });
      if (!error) { code = candidate; break; }
      if ((error as { code?: string }).code !== '23505') throw new Error(`code insert: ${error.message}`);
      // Unique violation: either the code collided (try another) or a concurrent delivery
      // already minted this unit (use that one).
      const raced = await supabase.from('community_unlock_codes').select('code')
        .eq('stripe_session_id', sessionId).eq('stripe_unit', unit).maybeSingle();
      if (raced.data?.code) code = raced.data.code;
    }
    if (!code) throw new Error(`could not mint a unique code for unit ${unit}`);
    codes.push({ code, grant: g });
    log(`minted ${code} (unit ${unit}, ${codeUnits[unit].itemKey})`);
  }

  if (!ledger?.fulfilled_at) {
    await supabase.from('shop_sessions').update({ fulfilled_at: new Date().toISOString(), last_error: null })
      .eq('session_id', sessionId);
  }

  // ── Buyer emails (once; a failure retries the whole event, which re-uses the rows above) ──
  if (!ledger?.buyer_emailed_at) {
    let ok = await emailLicenses(email, name, keys, orderNumber);
    for (const c of codes) ok = (await emailCode(email, name, c.code, c.grant, orderNumber)) && ok;
    if (!ok) {
      const msg = 'a buyer email was not accepted by Resend';
      await supabase.from('shop_sessions').update({ last_error: msg }).eq('session_id', sessionId);
      await alertAdmin(`[BirdWatchAI] Stripe order email failed: ${orderNumber}`,
`Keys/codes for paid order ${orderNumber} (${sessionId}) are minted but an email to the buyer failed.
Stripe will retry the event and the retry re-sends the same keys/codes.

Buyer:    ${email}
Licences: ${keys.map(k => k.licenseId).join(', ') || 'none'}
Codes:    ${codes.map(c => c.code).join(', ') || 'none'}
`);
      return reply({ error: 'email failed' }, 500);
    }
    await supabase.from('shop_sessions').update({ buyer_emailed_at: new Date().toISOString(), last_error: null })
      .eq('session_id', sessionId);
  }

  // ── Hardware: tell the admin there's something to ship ──
  if (ships && !ledger?.admin_notified_at) {
    const lineText = resolved.map(r => `  ${r.quantity} x ${items.get(r.key)!.name}   ${money(r.amount, sess.currency)}`).join('\n');
    const far = outsideContinental(shipping);
    const sent = await alertAdmin(`[BirdWatchAI] ${livemode ? '' : 'TEST '}${far ? 'CHECK ADDRESS - outside continental US - ' : ''}Order to ship: ${orderNumber}, ${name || email}`,
`A paid order includes hardware to ship.
${far ? `
*** This address is OUTSIDE THE CONTINENTAL US (${shipping?.address?.state ?? ''} ${shipping?.address?.country ?? ''}).
*** The shop only ships to the lower 48 + DC. Contact the buyer before shipping, or refund.
` : ''}
${lineText}
Shipping:  ${money(sess.shipping_cost?.amount_total ?? 0, sess.currency)}
Tax:       ${money(sess.total_details?.amount_tax ?? 0, sess.currency)}
Total:     ${money(sess.amount_total, sess.currency)}

Ship to:
${addressLines(shipping)}

Order:       ${orderNumber}
Buyer email: ${email}
Buyer phone: ${phone || '-'}
Licences:    ${keys.map(k => k.licenseId).join(', ') || 'none'}
Stripe:      https://dashboard.stripe.com/${livemode ? '' : 'test/'}payments/${typeof sess.payment_intent === 'string' ? sess.payment_intent : sess.payment_intent?.id ?? ''}
Session:     ${sessionId}
`);
    if (sent) await supabase.from('shop_sessions').update({ admin_notified_at: new Date().toISOString() })
      .eq('session_id', sessionId);
  }

  log(`fulfilled ${orderNumber} (${trigger}): ${keys.length} licence(s), ${codes.length} code(s)${ships ? ', ships' : ''}`);
  return reply({ ok: true, order: orderNumber, licences: keys.length, codes: codes.length });
}

// ── Refunds / disputes / failed bank payments: tell the admin, revoke nothing ────

async function sessionForPaymentIntent(livemode: boolean, pi: string | null): Promise<any | null> {
  if (!pi) return null;
  const res = await stripeGet(livemode, `checkout/sessions?payment_intent=${encodeURIComponent(pi)}&limit=1`);
  const s = res.data?.[0];
  return s?.metadata?.shop === '1' ? s : null;
}

async function orderSummary(sessionId: string): Promise<string> {
  const [{ data: lic }, { data: codes }, { data: order }] = await Promise.all([
    supabase.from('licenses').select('license_id').eq('stripe_session_id', sessionId),
    supabase.from('community_unlock_codes').select('code, redeemed_at, community_id').eq('stripe_session_id', sessionId),
    supabase.from('shop_sessions').select('order_number').eq('session_id', sessionId).maybeSingle(),
  ]);
  return `Order:    ${order?.order_number ? `BW-${order.order_number}` : '(no order number)'}
Licences: ${(lic ?? []).map((l: any) => l.license_id).join(', ') || 'none'}
Codes:    ${(codes ?? []).map((c: any) => `${c.code}${c.redeemed_at ? ' (redeemed)' : ''}`).join(', ') || 'none'}`;
}

async function notifyMoneyEvent(livemode: boolean, kind: string, pi: string | null, amount: string): Promise<Response> {
  const sess = await sessionForPaymentIntent(livemode, pi);
  if (!sess) return reply({ ignored: 'not a shop payment' });
  const summary = await orderSummary(sess.id);
  await alertAdmin(`[BirdWatchAI] ${livemode ? '' : 'TEST '}${kind}: ${sess.customer_details?.email ?? sess.id}`,
`${kind} on a shop order. Nothing has been revoked automatically (by design).

Amount:  ${amount}
Buyer:   ${sess.customer_details?.email ?? '?'}
Session: ${sess.id}
${summary}

To revoke a licence: select revoke_license(...) (see setup-licenses.sql).
To stop an unredeemed code: update community_unlock_codes set revoked_at = now(),
revoked_reason = '...' where code = '...';
`);
  return reply({ ok: true, notified: kind });
}

// ── Handler ────────────────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);
  if (!WEBHOOK_SECRETS.length) return reply({ error: 'not configured' }, 503);

  const body = await req.text();
  if (!(await verifySignature(body, req.headers.get('Stripe-Signature') ?? ''))) {
    return reply({ error: 'invalid signature' }, 400);
  }
  let event: any;
  try { event = JSON.parse(body); } catch { return reply({ error: 'bad json' }, 400); }
  const obj = event.data?.object ?? {};
  const livemode = !!event.livemode;

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        return await fulfil(String(obj.id), livemode, event.type);

      case 'checkout.session.async_payment_failed':
        if (obj.metadata?.shop !== '1') return reply({ ignored: 'not a shop session' });
        await alertAdmin(`[BirdWatchAI] Stripe bank payment failed: ${obj.customer_details?.email ?? obj.id}`,
          `The bank payment for shop order ${obj.id} failed, so nothing was minted or sent.\n`);
        return reply({ ok: true });

      case 'charge.refunded':
        return await notifyMoneyEvent(livemode, 'Refund',
          typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id ?? null,
          `${money(obj.amount_refunded, obj.currency)} of ${money(obj.amount, obj.currency)}`);

      case 'charge.dispute.created':
        return await notifyMoneyEvent(livemode, 'Dispute (chargeback)',
          typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id ?? null,
          `${money(obj.amount, obj.currency)}, reason: ${obj.reason ?? '?'}`);

      default:
        return reply({ ignored: event.type });
    }
  } catch (e) {
    const msg = String(e);
    console.error(event.type, event.id, msg);
    if (event.type.startsWith('checkout.session.') && obj.id) {
      await supabase.from('shop_sessions').update({ last_error: msg.slice(0, 500) }).eq('session_id', obj.id);
      await alertAdmin(`[BirdWatchAI] Stripe order error: ${obj.id}`,
`Processing paid order ${obj.id} failed; Stripe will retry the event.

Error: ${msg}

The usual causes: a malformed LICENSE_PRIVATE_KEY_PEM ("mint" errors), or a missing Stripe key
for this mode. Fix it and the next retry delivers everything; nothing is minted twice.
`);
    }
    return reply({ error: 'processing failed' }, 500);   // Stripe retries
  }
});
