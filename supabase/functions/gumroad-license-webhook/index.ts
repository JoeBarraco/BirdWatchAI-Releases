// Edge function: gumroad-license-webhook
//
// Turns a Gumroad sale into a BirdWatch AI license key. Gumroad is the
// storefront and merchant of record; the license itself is still minted here
// with OUR RSA private key, in the exact format the desktop
// LicenseGeneratorTool has always produced:
//
//     BASE64(JSON) | BASE64(RSA-SHA256-PKCS1 signature)
//
// Consequences worth being explicit about, because they are the reason this
// design was chosen over using Gumroad's native license keys:
//
//   * Every license ever issued keeps working. Validation is an offline
//     signature check against the public key embedded in the apps
//     (BirdWatchAI.Licensing.LicenseManager and BirdWatch.Core LicenseService).
//     Nothing in this function can invalidate an existing key.
//   * Hand-minting keeps working. The desktop LicenseGeneratorTool signs with
//     the same private key, so keys from either path are indistinguishable to
//     the apps. Gumroad is an ADDITIONAL minting path, not a replacement.
//   * No app release is needed to turn this on.
//
// Flow:
//   1. Authenticate the request (see "Authenticity" below — Gumroad pings are
//      not HMAC-signed the way Stripe's are, so this takes three cheap
//      precautions instead of one strong one).
//   2. Pull buyer email + name + sale id out of the form-encoded ping.
//   3. Route refunds/disputes to the revoke path.
//   4. Mint the signed key and insert into `licenses`, idempotent on
//      gumroad_sale_id (Gumroad retries pings on non-2xx).
//   5. Email the key via Resend.
//
// ── Authenticity ────────────────────────────────────────────────────────────
// Gumroad does not sign ping payloads. Three defences, in order of strength:
//   a) Shared secret in the endpoint URL (?token=…), compared in constant
//      time. Required — the function refuses to run without it configured.
//   b) Call Gumroad back to confirm the sale actually exists. Either
//      /v2/licenses/verify (when the product has Gumroad license keys
//      enabled, no auth needed) or /v2/sales/:id (needs
//      GUMROAD_ACCESS_TOKEN). Set GUMROAD_REQUIRE_CALLBACK=1 to hard-fail
//      when neither is possible.
//   c) Product allowlist — a ping for some other product (or a $1 product)
//      cannot mint a license.
//
// ── Required function secrets ───────────────────────────────────────────────
//   GUMROAD_PING_TOKEN        - long random string; also appended to the ping
//                               URL you paste into Gumroad as ?token=…
//   LICENSE_PRIVATE_KEY_PEM   - PKCS#8 PEM ("-----BEGIN PRIVATE KEY-----…").
//                               Convert the desktop tool's existing
//                               Keys/private_key.xml with
//                               tools/BirdWatch.LicenseKeyTool in the
//                               birdwatchai-server repo:
//                                 dotnet run --project tools/BirdWatch.LicenseKeyTool -- pem <path>
//                               It refuses to emit a key that doesn't match
//                               the public key shipped in the apps.
//   GUMROAD_PRODUCT_ID        - product id (or comma-separated ids) allowed to
//                               mint. Also accepts permalinks.
//
// ── Optional function secrets ───────────────────────────────────────────────
//   GUMROAD_ACCESS_TOKEN      - enables /v2/sales/:id callback verification.
//                               Needed only if Gumroad license keys are OFF
//                               for the product (the recommended setup).
//   GUMROAD_REQUIRE_CALLBACK  - "1" to reject pings that cannot be verified
//                               against Gumroad's API.
//   RESEND_API_KEY            - delivery email. Without it the key is still
//                               stored, just not emailed.
//   LICENSE_FROM_EMAIL        - From: address.
//   LICENSE_TERM_DAYS         - set to e.g. "365" to issue time-limited keys.
//                               Unset/0 = perpetual (the current product).
//   LICENSE_PRODUCT_VERSION   - stamped into the payload's productVersion.
//
// Setup in Gumroad: see README.md next to this file.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL            = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE   = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const PING_TOKEN              = Deno.env.get('GUMROAD_PING_TOKEN') ?? '';
const PRODUCT_IDS             = (Deno.env.get('GUMROAD_PRODUCT_ID') ?? '')
                                  .split(',').map(s => s.trim()).filter(Boolean);
const GUMROAD_ACCESS_TOKEN    = Deno.env.get('GUMROAD_ACCESS_TOKEN') ?? '';
const REQUIRE_CALLBACK        = (Deno.env.get('GUMROAD_REQUIRE_CALLBACK') ?? '') === '1';
const LICENSE_PRIVATE_KEY_PEM = Deno.env.get('LICENSE_PRIVATE_KEY_PEM') ?? '';
const RESEND_API_KEY          = Deno.env.get('RESEND_API_KEY') ?? '';
const LICENSE_FROM_EMAIL      = Deno.env.get('LICENSE_FROM_EMAIL') ?? 'licenses@birdwatchai.com';
const LICENSE_TERM_DAYS       = parseInt(Deno.env.get('LICENSE_TERM_DAYS') ?? '0', 10) || 0;
const LICENSE_PRODUCT_VERSION = Deno.env.get('LICENSE_PRODUCT_VERSION') ?? '';

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE);

// ── Paid communities ────────────────────────────────────────────────────────
//
// Gumroad permalink (or product id) → tier. Hard-coded rather than an env var
// on purpose: an env var that silently loses an entry means a paid sale is
// dropped as "unrelated product", and the failure looks like nothing happening.
// A constant is reviewable in the diff and moves with the code.
//
// Prices are one-time. The tier decides the feeder cap; community_tier_limit()
// in Postgres is the single source of truth for what each tier allows, so it is
// NOT duplicated here — the redeem path reads it from the code row.
//
//   small   1–5    feeders   $20   zrrzco
//   medium  6–25   feeders   $50   ppbud
//   large   26–100 feeders   $150  vdhkakw
const COMMUNITY_TIERS: Record<string, 'small' | 'medium' | 'large'> = {
  zrrzco:  'small',
  ppbud:   'medium',
  vdhkakw: 'large',
};

// Extra identifiers → tier, for values that can't be known until a real sale
// arrives. Gumroad assigns products created after Jan 2023 an opaque
// `product_id` that isn't derivable from the permalink, so if a ping ever
// carries only that, it can be mapped here without a redeploy:
//
//   GUMROAD_COMMUNITY_IDS="abc123=small,def456=medium"
const COMMUNITY_TIERS_EXTRA: Record<string, string> = Object.fromEntries(
  (Deno.env.get('GUMROAD_COMMUNITY_IDS') ?? '')
    .split(',').map(s => s.trim()).filter(Boolean)
    .map(pair => {
      const [k, v] = pair.split('=').map(x => x.trim());
      return [normalizeProductRef(k), v];
    })
    .filter(([k, v]) => k && ['small', 'medium', 'large'].includes(v)),
);

/**
 * Reduce a Gumroad product reference to something comparable.
 *
 * `product_permalink` arrives as a full URL more often than as a bare code
 * ("https://birdbrainllc.gumroad.com/l/zrrzco"), so an exact-key lookup against
 * bare permalinks silently misses — the ping falls through to the licence
 * allowlist, gets logged as an unrelated product, and returns 200. Gumroad sees
 * success and never retries, so the buyer pays and no code is ever minted.
 * That is exactly what happened on the first real test purchase.
 */
function normalizeProductRef(raw: string): string {
  let s = (raw ?? '').trim().toLowerCase();
  if (!s) return '';
  s = s.split(/[?#]/)[0];                    // drop query / fragment
  s = s.replace(/\/+$/, '');                 // drop trailing slashes
  const seg = s.split('/').filter(Boolean).pop() ?? s;
  return seg;
}

// Gumroad Bundles that contain the licence product (dajhd). A bundle sale
// produces one ping for the bundle itself AND one for each product inside it,
// each with its own sale_id. The licence product's ping already mints the key,
// so a bundle's own ping must not: on 2026-11-29 The Jay — Indoor (tlvqwi,
// product_id yXIVJnU8QgXWGC24BxLudA==) minted from both pings and the buyer got
// two keys. Keep in step with BUNDLES in js/main.js. Extra ids/permalinks
// (e.g. a bundle added later) can be listed without a redeploy:
//
//   GUMROAD_BUNDLE_IDS="abc123,def456"
const LICENSE_BUNDLES = new Set<string>([
  'nuhhw', 'dtqrunq',                        // The Nest — Indoor / Outdoor
  'nbnqg', 'lyzizr',                         // The Wren — Indoor / Outdoor
  'umvcj', 'zfgmyp',                         // The Finch — Indoor / Outdoor
  'tlvqwi', 'fvypf',                         // The Jay — Indoor / Outdoor
  'nbtwam', 'siqskd',                        // The Cardinal — Indoor / Outdoor
  normalizeProductRef('yXIVJnU8QgXWGC24BxLudA=='),   // The Jay — Indoor product_id
  ...(Deno.env.get('GUMROAD_BUNDLE_IDS') ?? '')
    .split(',').map(normalizeProductRef).filter(Boolean),
]);

/** True when this ping is for a licence-bearing Bundle itself, not a product inside it. */
function isLicenseBundlePing(p: Record<string, string>, productId: string, permalink: string): boolean {
  return [productId, permalink, p['permalink'] ?? '', p['product_permalink'] ?? '', p['short_url'] ?? '']
    .map(normalizeProductRef)
    .some(ref => ref !== '' && LICENSE_BUNDLES.has(ref));
}

/**
 * Which community tier this sale is for, or undefined.
 *
 * Checks every identifier Gumroad might use, raw and normalized, against both
 * the built-in map and the env override. Generous on purpose: a false negative
 * costs a customer their purchase, whereas a false positive would require one
 * of these fields to literally equal "zrrzco".
 */
function matchCommunityTier(
  p: Record<string, string>, productId: string, permalink: string,
): 'small' | 'medium' | 'large' | undefined {
  const candidates = [
    productId, permalink,
    p['permalink'] ?? '', p['product_permalink'] ?? '',
    p['short_url'] ?? '', p['product_name'] ?? '',
  ];
  for (const c of candidates) {
    for (const key of [c?.trim(), normalizeProductRef(c)]) {
      if (!key) continue;
      const hit = COMMUNITY_TIERS[key] ?? COMMUNITY_TIERS_EXTRA[key];
      if (hit) return hit as 'small' | 'medium' | 'large';
    }
  }
  return undefined;
}

// ── School products ─────────────────────────────────────────────────────────
//
// Classroom mode is a dated term, so there are two shapes of school sale and
// they are NOT interchangeable:
//
//   renewal  — adds months to a community that already exists. Minted as
//              product='school'. Applied with community_apply_school_code.
//
//   school   — creates a community that is already a school, with the clock
//   community  running. Minted as product='community' with school_months set,
//              so it goes through the ordinary redeem path and arrives as a
//              school in one step.
//
// Selling the second as "a community code plus a school code" would be two
// purchases, two emails and two screens for one decision, and the gap between
// them is where a customer gives up.
//
// Postgres refuses the cross-product mistake either way: a renewal code is
// rejected by community_redeem_unlock_code, and a creation code is rejected
// by community_apply_school_code. Neither is spent on the wrong path.
// `classes` is the classroom allowance, and null means UNLIMITED — matching
// communities.classroom_limit, where null is the top of the ladder rather
// than an oversight. Schools are sized by classes, not feeders, so every
// school product carries the same medium (25) feeder tier.
type SchoolProduct =
  | { kind: 'renewal'; months: number; classes: number | null }
  // Home Classroom (supabase/setup-home-classroom.sql): a renewal code for
  // a family's Home Classroom, marked for_home so it cannot renew a school
  // at the family price. classes = how many children.
  | { kind: 'home'; months: number; classes: number }
  | { kind: 'community'; tier: 'small' | 'medium' | 'large'; months: number;
      classes: number | null };

// Permalink → product. Hard-coded rather than an env var for the reason the
// tier map already gives: an env var that silently loses an entry drops a
// paid sale, and the failure looks like nothing happening. A constant is
// reviewable in the diff and moves with the code.
//
//   5 classes        $99 / $49 renewal
//   25 classes      $249 / $199
//   unlimited       $499 / $449
const SCHOOL_PRODUCTS: Record<string, SchoolProduct> = {
  'bwa-school-5':            { kind: 'community', tier: 'medium', months: 12, classes: 5 },
  'bwa-school-25':           { kind: 'community', tier: 'medium', months: 12, classes: 25 },
  'bwa-school-unlimited':    { kind: 'community', tier: 'medium', months: 12, classes: null },
  'bwa-classroom-5':         { kind: 'renewal',   months: 12, classes: 5 },
  'bwa-classroom-25':        { kind: 'renewal',   months: 12, classes: 25 },
  'bwa-classroom-unlimited': { kind: 'renewal',   months: 12, classes: null },
  //   Home Classroom   $39 a year, up to 4 children (decided 2026-11-18)
  'bwa-home-classroom':      { kind: 'home',      months: 12, classes: 4 },
};

// Until then, and for the opaque product_ids Gumroad assigns to products made
// after Jan 2023, the same escape hatch COMMUNITY_TIERS_EXTRA uses:
//
//   GUMROAD_SCHOOL_IDS="abc123=renewal:12,def456=community:small:12"
const SCHOOL_PRODUCTS_EXTRA: Record<string, SchoolProduct> = Object.fromEntries(
  (Deno.env.get('GUMROAD_SCHOOL_IDS') ?? '')
    .split(',').map(s => s.trim()).filter(Boolean)
    .map(pair => {
      const [k, v] = pair.split('=').map(x => x.trim());
      const bits = (v ?? '').split(':').map(x => x.trim());
      if (!k || bits.length < 2) return ['', null];

      // An optional trailing class count; absent or "unlimited" means null.
      // Written so an override added in a hurry cannot accidentally sell an
      // unlimited plan by leaving the field off: a missing count is the TOP
      // tier, so it is spelled out rather than defaulted silently.
      const classesOf = (s: string | undefined) => {
        if (s === undefined || s === 'unlimited') return null;
        const n = Number(s);
        return (Number.isInteger(n) && n > 0) ? n : undefined;   // undefined = malformed
      };

      if (bits[0] === 'renewal') {
        const months = Number(bits[1]);
        const classes = classesOf(bits[2]);
        if (!Number.isInteger(months) || months < 1 || months > 60) return ['', null];
        if (classes === undefined) return ['', null];
        return [normalizeProductRef(k), { kind: 'renewal', months, classes }];
      }
      if (bits[0] === 'home') {
        // home:<months>[:<children>], children defaulting to 4.
        const months = Number(bits[1]);
        const kids = bits[2] === undefined ? 4 : Number(bits[2]);
        if (!Number.isInteger(months) || months < 1 || months > 60) return ['', null];
        if (!Number.isInteger(kids) || kids < 1 || kids > 10) return ['', null];
        return [normalizeProductRef(k), { kind: 'home', months, classes: kids }];
      }
      if (bits[0] === 'community' && bits.length >= 3) {
        const tier = bits[1];
        const months = Number(bits[2]);
        const classes = classesOf(bits[3]);
        if (!['small', 'medium', 'large'].includes(tier)) return ['', null];
        if (!Number.isInteger(months) || months < 1 || months > 60) return ['', null];
        if (classes === undefined) return ['', null];
        return [normalizeProductRef(k), { kind: 'community', tier, months, classes }];
      }
      return ['', null];
    })
    .filter(([k, v]) => k && v),
) as Record<string, SchoolProduct>;

/**
 * Which school product this sale is for, or undefined.
 *
 * Same generous matching as matchCommunityTier, and for the same reason: a
 * false negative costs a customer their purchase, while a false positive
 * needs one of these fields to literally equal a configured permalink.
 */
function matchSchoolProduct(
  p: Record<string, string>, productId: string, permalink: string,
): SchoolProduct | undefined {
  const candidates = [
    productId, permalink,
    p['permalink'] ?? '', p['product_permalink'] ?? '',
    p['short_url'] ?? '', p['product_name'] ?? '',
  ];
  for (const c of candidates) {
    for (const key of [c?.trim(), normalizeProductRef(c)]) {
      if (!key) continue;
      const hit = SCHOOL_PRODUCTS[key] ?? SCHOOL_PRODUCTS_EXTRA[key];
      if (hit) return hit;
    }
  }
  return undefined;
}

const COMMUNITY_FROM_EMAIL = Deno.env.get('COMMUNITY_FROM_EMAIL')
                          ?? LICENSE_FROM_EMAIL;

/** Human-readable feeder allowance, for the email only. Postgres owns the real cap. */
const TIER_FEEDERS: Record<string, number> = { small: 5, medium: 25, large: 100 };

/**
 * Unlock code, shaped to be read off a screen and typed without ambiguity:
 * BWC-XXXX-XXXX-XXXX over an alphabet with no O/0, I/1, or similar look-alikes.
 * ~10^18 combinations, and a wrong guess is indistinguishable from an unused
 * code because community_redeem_unlock_code gives one error for every failure.
 */
// BWC creates a community, BWS renews a school. The prefix is for humans: a
// support mail that quotes a code says which product it is without a lookup,
// and a customer holding both can tell them apart.
// BWH is a Home Classroom code, which renews a family's Home Classroom only.
function newUnlockCode(prefix: 'BWC' | 'BWS' | 'BWH' = 'BWC'): string {
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, b => ALPHABET[b % ALPHABET.length]);
  return `${prefix}-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`;
}

// ── Small helpers ───────────────────────────────────────────────────────────

/** Constant-time string compare, so the ping token can't be probed byte by byte. */
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

/** btoa() in chunks — spreading a big Uint8Array into String.fromCharCode blows the stack. */
function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let out = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(out);
}

function isTruthy(v: string | undefined): boolean {
  return v === 'true' || v === '1' || v === 'yes';
}

/**
 * Gumroad posts pings as application/x-www-form-urlencoded. Resource
 * subscriptions do too, but be liberal: accept JSON as well so a future
 * format change doesn't silently drop sales on the floor.
 */
async function parseBody(req: Request): Promise<Record<string, string>> {
  const raw = await req.text();
  const contentType = (req.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json')) {
    try {
      const obj = JSON.parse(raw);
      const flat: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) {
        flat[k] = typeof v === 'string' ? v : JSON.stringify(v);
      }
      return flat;
    } catch {
      // fall through to form parsing
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

// ── License key minting ─────────────────────────────────────────────────────
// Mirrors LicenseKeyGenerator.GenerateLicense in the desktop tool. The payload
// is camelCase because the generator serializes with
// JsonNamingPolicy.CamelCase; both verifiers read it with
// PropertyNameCaseInsensitive = true, so casing is belt-and-braces and field
// ORDER is irrelevant (the signature covers the exact bytes we emit here).
// What does matter is the field SET — keep it in sync with LicenseInfo.

const SEGMENT_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no confusable chars

function generateSegment(): string {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return Array.from(buf, b => SEGMENT_CHARS[b % SEGMENT_CHARS.length]).join('');
}

/**
 * "BWG-" (Gumroad) rather than the desktop tool's "BWA-", so the two minting
 * paths can never collide on an id and provenance is readable at a glance.
 * Nothing validates the prefix — the apps treat licenseId as an opaque string
 * and HMAC it into the community feeder id — so this is purely for humans.
 */
function newLicenseId(): string {
  return `BWG-${generateSegment()}-${generateSegment()}-${generateSegment()}`;
}

function pemToBinary(pem: string): Uint8Array {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const raw = atob(b64);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

async function loadPrivateKey(): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    'pkcs8', pemToBinary(LICENSE_PRIVATE_KEY_PEM),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign'],
  );
}

interface LicensePayload {
  licenseId:      string;
  customerName:   string;
  phone:          string;
  address:        string;
  email:          string;
  issueDate:      string;        // ISO 8601 — System.Text.Json parses this into DateTime
  expirationDate: string | null; // null = perpetual
  productVersion: string;
  orderReference: string;
}

async function mintLicense(payload: LicensePayload): Promise<string> {
  const jsonBuf = new TextEncoder().encode(JSON.stringify(payload));
  const key     = await loadPrivateKey();
  const sigBuf  = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, jsonBuf);
  return `${toBase64(jsonBuf)}|${toBase64(new Uint8Array(sigBuf))}`;
}

// ── Gumroad callback verification ───────────────────────────────────────────

interface CallbackResult {
  verified: boolean;
  /** True when we had no way to check at all (no license key, no access token). */
  unchecked: boolean;
  detail: string;
}

/**
 * Confirm with Gumroad that this sale is real. Two routes, picked by what the
 * ping and the configured secrets make available.
 */
async function verifyWithGumroad(
  saleId: string,
  productId: string,
  gumroadLicenseKey: string,
): Promise<CallbackResult> {
  // Route 1 — /v2/licenses/verify. Public endpoint (no access token), but only
  // usable when the product has Gumroad license keys enabled so the ping
  // carries one.
  if (gumroadLicenseKey && productId) {
    try {
      const res = await fetch('https://api.gumroad.com/v2/licenses/verify', {
        method:  'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          product_id:           productId,
          license_key:          gumroadLicenseKey,
          increment_uses_count: 'false',
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success === true) {
        return { verified: true, unchecked: false, detail: 'licenses/verify ok' };
      }
      return {
        verified: false, unchecked: false,
        detail: `licenses/verify rejected (${res.status}) ${JSON.stringify(json).slice(0, 200)}`,
      };
    } catch (e) {
      return { verified: false, unchecked: false, detail: `licenses/verify threw: ${e}` };
    }
  }

  // Route 2 — /v2/sales/:id with an access token. This is the route to use when
  // Gumroad's own license keys are OFF (recommended: the buyer then receives
  // exactly one key, ours).
  if (GUMROAD_ACCESS_TOKEN && saleId) {
    try {
      const url = `https://api.gumroad.com/v2/sales/${encodeURIComponent(saleId)}` +
                  `?access_token=${encodeURIComponent(GUMROAD_ACCESS_TOKEN)}`;
      const res  = await fetch(url);
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success === true && json?.sale) {
        return { verified: true, unchecked: false, detail: 'sales/:id ok' };
      }
      return {
        verified: false, unchecked: false,
        detail: `sales/:id rejected (${res.status}) ${JSON.stringify(json).slice(0, 200)}`,
      };
    } catch (e) {
      return { verified: false, unchecked: false, detail: `sales/:id threw: ${e}` };
    }
  }

  return {
    verified: false, unchecked: true,
    detail: 'no callback route available (no Gumroad license key in ping, no access token)',
  };
}

// ── Admin alert ─────────────────────────────────────────────────────────────
//
// Emails the site admin when a sale ping is refused at the Gumroad check. A
// refusal is either a forged ping (fine to hear about) or a real buyer who paid
// and got no key because the check itself broke, e.g. GUMROAD_ACCESS_TOKEN
// revoked. With GUMROAD_REQUIRE_CALLBACK=1 the second case is the one to catch
// fast: Gumroad retries the ping, so fixing the token mints the key.
//
// The recipient is the admin account in storage_reminder_config (the same one
// the plan-reminder roll-ups go to), looked up by id, so no address lives in
// this public repo or in another secret.

async function alertAdmin(subject: string, text: string): Promise<void> {
  try {
    if (!RESEND_API_KEY) {
      console.warn(`RESEND_API_KEY unset — admin alert not sent: ${subject}`);
      return;
    }
    const { data: cfg } = await supabase
      .from('storage_reminder_config').select('admin_user_id').maybeSingle();
    const adminId = cfg?.admin_user_id as string | undefined;
    if (!adminId) {
      console.warn(`no admin_user_id in storage_reminder_config — admin alert not sent: ${subject}`);
      return;
    }
    const { data: u } = await supabase.auth.admin.getUserById(adminId);
    const to = u?.user?.email;
    if (!to) {
      console.warn(`admin account has no email — admin alert not sent: ${subject}`);
      return;
    }
    const res = await fetch('https://api.resend.com/emails', {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: LICENSE_FROM_EMAIL, to: [to], subject, text }),
    });
    if (!res.ok) console.error('Resend delivery failed (admin alert):', res.status, await res.text());
  } catch (e) {
    console.error('admin alert failed:', e);
  }
}

function refusalAlertText(
  saleId: string, productId: string, email: string, detail: string, reason: string,
): string {
  return `A Gumroad sale ping was refused, so no key was minted.

Reason:   ${reason}
Detail:   ${detail}
Sale id:  ${saleId}
Product:  ${productId}
Buyer:    ${email}

If this was a real purchase, the buyer has paid and has no key yet.
The usual cause is the Gumroad access token (GUMROAD_ACCESS_TOKEN) being
revoked or expired: make a new one in Gumroad (Settings -> Advanced ->
Applications), set it in Supabase -> Edge Functions -> Secrets, and redeploy
gumroad-license-webhook. Gumroad retries the ping for a while, and the
retry mints and emails the key. If it has stopped retrying, use "Resend
ping" on the sale in Gumroad.

If you don't recognise the sale id in Gumroad, someone sent a fake ping and
nothing needs doing.

-- gumroad-license-webhook
`;
}

/**
 * Ask Gumroad whether this sale is real before anything is minted. Returns the
 * refusal to send back, or null to carry on. Every minting path calls it: the
 * licence path and handleCodeSale (community / school / home codes). Refund and
 * dispute pings don't — they only revoke, and must keep working even if the
 * access token breaks.
 */
async function gumroadGate(
  saleId: string, productId: string, gumroadKey: string, email: string,
): Promise<Response | null> {
  const callback = await verifyWithGumroad(saleId, productId, gumroadKey);
  if (callback.verified) return null;
  if (!callback.unchecked) {
    // Gumroad said no. Usually a forged or stale ping, but a revoked access
    // token lands here too (sales/:id answers 401), so tell the admin.
    console.warn(`rejecting sale ${saleId}: ${callback.detail}`);
    await alertAdmin(`[BirdWatchAI] Gumroad sale refused: ${saleId}`,
      refusalAlertText(saleId, productId, email, callback.detail, 'Gumroad did not confirm the sale'));
    return new Response(JSON.stringify({ error: 'gumroad verification failed' }), { status: 403 });
  }
  if (REQUIRE_CALLBACK) {
    console.error(`rejecting sale ${saleId}: ${callback.detail} (GUMROAD_REQUIRE_CALLBACK=1)`);
    await alertAdmin(`[BirdWatchAI] Gumroad sale refused: ${saleId}`,
      refusalAlertText(saleId, productId, email, callback.detail,
        'the sale could not be checked with Gumroad (GUMROAD_REQUIRE_CALLBACK=1)'));
    return new Response(JSON.stringify({ error: 'unverifiable ping' }), { status: 403 });
  }
  console.warn(`sale ${saleId} accepted on shared secret alone: ${callback.detail}`);
  return null;
}

// ── Email delivery via Resend ───────────────────────────────────────────────

async function emailLicense(
  to: string, customerName: string, licenseId: string, licenseKey: string,
): Promise<void> {
  if (!RESEND_API_KEY) {
    console.warn('RESEND_API_KEY unset — skipping license email; key is stored in the DB');
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method:  'POST',
    headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from:    LICENSE_FROM_EMAIL,
      to:      [to],
      subject: 'Your BirdWatch AI license key',
      text:
`Hi ${customerName || 'there'},

Thank you for purchasing BirdWatch AI!

Your license ID: ${licenseId}

License key (copy the entire block, including the | separator):

${licenseKey}

To activate the Windows app: open BirdWatch AI, go to Help -> Enter License
Key, and paste the key above.

To activate the server edition: open the dashboard, go to Settings -> License,
and paste the key there.

Keep this email — it is your copy of the key. If you lose it, write to
support@birdwatchai.com from this address and we will send it again.

-- Bird Brain Solutions LLC
`,
    }),
  });
  if (!res.ok) {
    console.error('Resend delivery failed:', res.status, await res.text());
  }
}

// ── Community sales ─────────────────────────────────────────────────────────

// What one sale entitles the buyer to. The three Gumroad shapes — a plain
// community, a school community, a school renewal — differ only in the row
// that gets minted and the email that goes out. Everything else (refunds,
// disputes, duplicate pings, code collisions) is identical, so they share one
// function rather than getting a copy each: two copies of the revoke path is
// how the two drift until one of them stops revoking.
type CodeGrant =
  | { product: 'community'; tier: 'small' | 'medium' | 'large';
      schoolMonths?: number; classrooms?: number | null }
  | { product: 'school'; months: number; classrooms?: number | null; home?: boolean };

/**
 * Mint (or revoke) an unlock code for one Gumroad sale.
 *
 * Idempotent on `gumroad_sale_id`, which is UNIQUE: Gumroad retries pings, and
 * a retry must not hand the buyer a second code. A duplicate returns the code
 * that already exists and re-sends the email, because "I never got it" is the
 * common support case and re-sending is harmless.
 */
async function handleCodeSale(s: {
  grant: CodeGrant;
  saleId: string; productId: string; permalink: string;
  email: string; name: string; gumroadKey: string;
  isTest: boolean; isRefund: boolean; isDispute: boolean; disputeWon: boolean;
}): Promise<Response> {
  const g = s.grant;
  const label = g.product === 'school'
    ? `${g.home ? 'home' : 'school'}-renewal ${g.months}mo`
    : `community ${g.tier}${g.schoolMonths ? ` +school ${g.schoolMonths}mo` : ''}`;
  const log = (m: string) => console.log(`[${label} ${s.saleId}] ${m}`);

  // Refund / dispute: revoke rather than delete. The buyer may already have
  // created a community whose member feeders belong to other people, so their
  // detections are not ours to remove. Revoking stops the code being redeemed
  // if it hasn't been; an already-created community is a support decision.
  if (s.isRefund || s.isDispute) {
    const reason = s.isRefund ? 'gumroad refund' : 'gumroad dispute';
    const { data, error } = await supabase
      .from('community_unlock_codes')
      .update({ revoked_at: new Date().toISOString(), revoked_reason: reason })
      .eq('gumroad_sale_id', s.saleId)
      .is('revoked_at', null)
      .select('code, community_id');
    if (error) {
      console.error('community revoke failed:', error.message);
      return new Response(JSON.stringify({ error: error.message }), { status: 500 });
    }
    const stillLive = (data ?? []).filter(r => r.community_id).length;
    log(`revoked ${data?.length ?? 0} code(s) (${reason})`
        + (stillLive ? ` — ${stillLive} already created a community, needs a human` : ''));
    return new Response(JSON.stringify({ revoked: data?.length ?? 0, needs_review: stillLive }), { status: 200 });
  }

  if (s.disputeWon) {
    const { data, error } = await supabase
      .from('community_unlock_codes')
      .update({ revoked_at: null, revoked_reason: null })
      .eq('gumroad_sale_id', s.saleId)
      .eq('revoked_reason', 'gumroad dispute')
      .select('code');
    if (error) {
      console.error('community un-revoke failed:', error.message);
      return new Response(JSON.stringify({ error: error.message }), { status: 500 });
    }
    log(`un-revoked ${data?.length ?? 0} code(s) (dispute won)`);
    return new Response(JSON.stringify({ unrevoked: data?.length ?? 0 }), { status: 200 });
  }

  if (!s.email) {
    console.error('sale without an email; cannot deliver a code');
    return new Response(JSON.stringify({ error: 'no email' }), { status: 400 });
  }

  // Same Gumroad check as the licence path. Code sales used to skip it and
  // were accepted on the shared ping token alone.
  const refused = await gumroadGate(s.saleId, s.productId, s.gumroadKey, s.email);
  if (refused) return refused;

  // Already minted for this sale? Hand back the same code.
  const { data: existing } = await supabase
    .from('community_unlock_codes')
    .select('code, tier')
    .eq('gumroad_sale_id', s.saleId)
    .maybeSingle();

  let code = existing?.code as string | undefined;

  if (code) {
    log('duplicate ping — re-sending the existing code');
  } else {
    // The DB owns the cap; mirror it in the row so a later tier-table change
    // can't retroactively shrink somebody's purchase.
    // classroom_limit is only written when this product has an opinion about
    // it. A plain community sale must leave the column alone — `undefined`
    // is omitted from the insert, while an explicit `null` is the unlimited
    // tier and IS written. The difference matters: on a renewal, null-the-
    // value means unlimited and no-value-at-all means "keep what they have".
    const payload = g.product === 'school'
      ? {
          product: 'school',
          school_months: g.months,
          ...(g.classrooms !== undefined ? { classroom_limit: g.classrooms } : {}),
          // A home code only fits a Home Classroom; community_apply_school_code
          // refuses it on a school.
          ...(g.home ? { for_home: true } : {}),
        }
      : {
          product: 'community',
          tier: g.tier,
          feeder_limit: TIER_FEEDERS[g.tier],
          school_months: g.schoolMonths ?? null,
          ...(g.classrooms !== undefined ? { classroom_limit: g.classrooms } : {}),
        };
    // Retry on the astronomically-unlikely code collision rather than 500.
    for (let attempt = 0; attempt < 5 && !code; attempt++) {
      const candidate = newUnlockCode(g.product === 'school' ? (g.home ? 'BWH' : 'BWS') : 'BWC');
      const { error } = await supabase.from('community_unlock_codes').insert({
        code: candidate,
        ...payload,
        customer_email: s.email,
        customer_name: s.name || null,
        source: 'gumroad',
        gumroad_sale_id: s.saleId,
        gumroad_product_id: s.productId || s.permalink || null,
        is_test: s.isTest,
      });
      if (!error) { code = candidate; break; }
      // 23505 = unique violation. On `code` retry; on `gumroad_sale_id` a
      // concurrent ping won the race, so read its code and use that.
      if (error.code === '23505') {
        const { data: raced } = await supabase
          .from('community_unlock_codes')
          .select('code').eq('gumroad_sale_id', s.saleId).maybeSingle();
        if (raced?.code) { code = raced.code; log('concurrent ping won; reusing its code'); break; }
        continue; // code collision — try another
      }
      console.error('community code insert failed:', error.message);
      return new Response(JSON.stringify({ error: error.message }), { status: 500 });
    }
    if (!code) {
      console.error('could not mint a unique code after 5 attempts');
      return new Response(JSON.stringify({ error: 'code generation failed' }), { status: 500 });
    }
    log('minted');
  }

  if (g.product === 'school' && g.home) {
    await sendHomeCodeEmail(s.email, s.name, code, g.months, g.classrooms ?? 4);
  } else if (g.product === 'school') {
    await sendSchoolRenewalEmail(s.email, s.name, code, g.months, g.classrooms);
  } else {
    await sendCommunityCodeEmail(s.email, s.name, code, g.tier, g.schoolMonths,
                                 g.classrooms);
  }
  return new Response(
    JSON.stringify({ ok: true, product: g.product, code_sent: true }),
    { status: 200 });
}

// `classrooms` follows the same three-way convention as everywhere else:
// a number is that allowance, null is unlimited, undefined means the product
// says nothing about classes (a plain community).
async function sendCommunityCodeEmail(
  email: string, name: string, code: string, tier: string,
  schoolMonths?: number, classrooms?: number | null,
): Promise<void> {
  if (!RESEND_API_KEY) {
    console.warn(`RESEND_API_KEY unset — community code ${code} stored but NOT emailed to ${email}`);
    return;
  }
  const feeders = TIER_FEEDERS[tier] ?? 5;
  const isSchool = !!schoolMonths;

  // The class allowance is the thing a school is actually paying for, so the
  // email has to say it. The first test purchase of the 5-class product
  // produced a code whose email mentioned only feeders — which are now fixed
  // at 25 on every school product and therefore the one number that does NOT
  // vary between them.
  const classPhrase = !isSchool || classrooms === undefined
    ? ''
    : classrooms === null
      ? 'unlimited classes and '
      : `up to ${classrooms} class${classrooms === 1 ? '' : 'es'} and `;

  // The school paragraph goes in the middle rather than at the end. A school
  // that has just paid for classroom mode needs to know the term is already
  // running and roughly when it ends, and nobody reads to the bottom of a
  // receipt.
  const schoolPara = isSchool ? `
Because this is a school community, Classroom mode is included and its
${schoolMonths}-month term starts the moment you redeem this code. You will get a
reminder before it ends, and renewing adds to whatever is left rather than
throwing it away.
` : '';

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: COMMUNITY_FROM_EMAIL,
      to: [email],
      subject: isSchool
        ? 'Your BirdWatchAI school community unlock code'
        : 'Your BirdWatchAI community unlock code',
      text: `${name ? name + ',\n\n' : ''}Thanks for buying a BirdWatchAI ${isSchool ? 'school ' : ''}community.

Your unlock code is:

    ${code}

It creates one community with room for ${classPhrase}up to ${feeders} feeders, and you
choose whether that community is public or private.
${schoolPara}
To use it:

  1. Sign in at https://www.birdwatchai.com/docs/community.html
  2. Open Communities -> Create a community
  3. Paste the code, pick a name and a web address, and choose public or private

You become the owner, and you can invite others as ${isSchool ? 'teachers, ' : ''}moderators or
viewers by email from the same screen.

Two things worth knowing up front:

  - Each feeder still needs its own BirdWatchAI Server license. The community
    fee groups feeders and controls privacy; it isn't the software.
  - It doesn't include cloud photo storage. Your feeders' own retention
    settings still apply.

The code can only be used once, so keep this email until you've redeemed it.
If anything goes wrong, write to support@birdwatchai.com from this address.

-- Bird Brain Solutions LLC
`,
    }),
  });
  if (!res.ok) {
    console.error('Resend delivery failed (community code):', res.status, await res.text());
  }
}

/**
 * A renewal, which is a different email from a purchase.
 *
 * It must not read like a code that creates something — a school that already
 * has classes and a year of results does not want to be told to "create a
 * community", and redeeming it on the wrong screen is the one mistake that
 * would cost them the year. Postgres refuses that, but the email should not
 * invite it in the first place.
 */
async function sendSchoolRenewalEmail(
  email: string, name: string, code: string, months: number,
  classrooms?: number | null,
): Promise<void> {
  if (!RESEND_API_KEY) {
    console.warn(`RESEND_API_KEY unset — school code ${code} stored but NOT emailed to ${email}`);
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: COMMUNITY_FROM_EMAIL,
      to: [email],
      subject: 'Your BirdWatchAI Classroom renewal code',
      text: `${name ? name + ',\n\n' : ''}Thanks for renewing BirdWatchAI Classroom.

Your renewal code is:

    ${code}

It adds ${months} months of Classroom mode to a community you already own${
  classrooms === undefined ? ', keeping\nwhatever class allowance that community is already on'
  : classrooms === null ? ', with no\nlimit on the number of classes'
  : `, covering up to\n${classrooms} class${classrooms === 1 ? '' : 'es'}`}.${
  typeof classrooms === 'number' ? `

Applying it SETS the allowance to ${classrooms}. If your school is currently on a
larger plan, use the matching renewal instead, or you will lose the difference.` : ''}

To use it:

  1. Sign in at https://www.birdwatchai.com/docs/community.html
  2. Open Communities and choose your school
  3. Paste the code into the box under "This community is a school", and
     press Apply code

Applying it early does not cost you anything: the ${months} months are added to
whatever is left of the current term, not started over.

This code renews an existing community. It will not create a new one — if you
are setting up a school for the first time, you want a school community code
instead, and we can swap this one for you.

Only the community's owner can apply it, so if you are not the owner, forward
this to whoever is. The code can only be used once.

If anything goes wrong, write to support@birdwatchai.com from this address.

-- Bird Brain Solutions LLC
`,
    }),
  });
  if (!res.ok) {
    console.error('Resend delivery failed (school renewal):', res.status, await res.text());
  }
}

async function sendHomeCodeEmail(
  email: string, name: string, code: string, months: number, children: number,
): Promise<void> {
  if (!RESEND_API_KEY) {
    console.warn(`RESEND_API_KEY unset — home code ${code} stored but NOT emailed to ${email}`);
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: COMMUNITY_FROM_EMAIL,
      to: [email],
      subject: 'Your BirdWatchAI Home Classroom code',
      text: `${name ? name + ',\n\n' : ''}Thanks for getting BirdWatchAI Home Classroom.

Your code is:

    ${code}

It adds ${months} months of Home Classroom, for up to ${children} child${children === 1 ? '' : 'ren'}.

To use it:

  1. Sign in at https://www.birdwatchai.com/docs/community.html
     with the same account you started your Home Classroom with
  2. Open Classroom
  3. Paste the code into the "Have a code?" box at the top, and press Apply

No Home Classroom yet? Open Classroom and press "Start my Home Classroom"
first, then apply the code.

Applying it early does not cost you anything: the ${months} months are added to
whatever is left of your current term or trial, not started over. The code
can only be used once, and it is for a Home Classroom: it will not renew a
school's Classroom.

If anything goes wrong, write to support@birdwatchai.com from this address.

-- Bird Brain Solutions LLC
`,
    }),
  });
  if (!res.ok) {
    console.error('Resend delivery failed (home code):', res.status, await res.text());
  }
}

// ── Handler ─────────────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  // (a) Shared secret. Refuse to run at all if it isn't configured — an
  // unauthenticated mint endpoint is a licence printing press.
  if (!PING_TOKEN) {
    console.error('GUMROAD_PING_TOKEN is not set; refusing every request');
    return new Response('Not configured', { status: 503 });
  }
  const url      = new URL(req.url);
  const supplied = url.searchParams.get('token')
                ?? req.headers.get('x-gumroad-ping-token')
                ?? '';
  if (!timingSafeEqual(supplied, PING_TOKEN)) {
    console.warn('Rejected ping with bad/missing token');
    return new Response('Forbidden', { status: 403 });
  }

  const p = await parseBody(req);

  const saleId       = p['sale_id'] ?? '';
  const productId    = p['product_id'] ?? '';
  const permalink    = p['product_permalink'] ?? p['permalink'] ?? '';
  const email        = (p['email'] ?? '').trim();
  const name         = (p['full_name'] ?? p['custom_fields[Name]'] ?? '').trim();
  const gumroadKey   = p['license_key'] ?? '';
  const isTest       = isTruthy(p['test']);
  const isRefund     = isTruthy(p['refunded']);
  // dispute_won means the SELLER won the chargeback — the sale stands, so this
  // is the opposite of a revoke trigger. Only an open/lost dispute revokes.
  const disputeWon   = isTruthy(p['dispute_won']);
  const isDispute    = isTruthy(p['dispute']) && !disputeWon;
  const orderNumber  = p['order_number'] ?? '';

  if (!saleId) {
    console.error('ping without sale_id; ignoring');
    return new Response(JSON.stringify({ error: 'no sale_id' }), { status: 400 });
  }

  // (b2) Community-tier sales branch off HERE, before the licence allowlist —
  // they are deliberately not in GUMROAD_PRODUCT_ID, so falling through would
  // get them "ignored: product not allowlisted" and silently drop a paid sale.
  //
  // One function rather than a second edge function because Gumroad's Ping is a
  // single account-level endpoint: pointing community sales elsewhere would mean
  // moving the licence webhook's ping too, on a path that is live and minting
  // real keys. This branch returns before touching any licence logic, so the
  // licence flow is unchanged unless a community product matches.
  // School products are matched FIRST. A school product has its own permalink
  // and would not hit COMMUNITY_TIERS anyway, but if one were ever mapped in
  // both places the school entry is the more specific of the two — and
  // quietly selling it as a plain community would drop the Classroom term the
  // customer actually paid for, in a way nobody notices until a teacher
  // cannot start a lesson.
  const schoolProduct = matchSchoolProduct(p, productId, permalink);
  if (schoolProduct) {
    const grant: CodeGrant = schoolProduct.kind === 'home'
      ? { product: 'school', months: schoolProduct.months,
          classrooms: schoolProduct.classes, home: true }
      : schoolProduct.kind === 'renewal'
      ? { product: 'school', months: schoolProduct.months,
          classrooms: schoolProduct.classes }
      : { product: 'community', tier: schoolProduct.tier,
          schoolMonths: schoolProduct.months,
          classrooms: schoolProduct.classes };
    return await handleCodeSale({
      grant, saleId, productId, permalink, email, name, gumroadKey,
      isTest, isRefund, isDispute, disputeWon,
    });
  }

  const communityTier = matchCommunityTier(p, productId, permalink);
  if (communityTier) {
    return await handleCodeSale({
      grant: { product: 'community', tier: communityTier },
      saleId, productId, permalink, email, name, gumroadKey,
      isTest, isRefund, isDispute, disputeWon,
    });
  }

  // (c) Product allowlist. Gumroad sends `product_id` for products created
  // after Jan 2023 and permalinks for older ones — accept a match on either.
  if (PRODUCT_IDS.length > 0) {
    const matches = PRODUCT_IDS.includes(productId)
                 || PRODUCT_IDS.includes(permalink)
                 || PRODUCT_IDS.includes(p['permalink'] ?? '');
    if (!matches) {
      // WARN, and dump every identifier the ping carried. This branch is where a
      // paid sale goes to die quietly: it returns 200, so Gumroad marks the ping
      // delivered and never retries, and the buyer is left with no code and no
      // error anywhere. The first real community purchase landed here because
      // product_permalink arrived as a full URL rather than a bare code, and the
      // old log line didn't print enough to see that. If you are reading this
      // because someone paid and got nothing, the fields below are the answer.
      console.warn(
        'IGNORED a sale — product matched neither the licence allowlist nor a community tier. '
        + 'If this was a real purchase, the buyer has paid and received nothing.',
        JSON.stringify({
          sale_id:           saleId,
          product_id:        productId,
          product_permalink: p['product_permalink'] ?? null,
          permalink:         p['permalink'] ?? null,
          short_url:         p['short_url'] ?? null,
          product_name:      p['product_name'] ?? null,
          email:             email || null,
          allowlist:         PRODUCT_IDS,
          community_keys:    Object.keys(COMMUNITY_TIERS),
          community_extra:   Object.keys(COMMUNITY_TIERS_EXTRA),
          school_keys:       Object.keys(SCHOOL_PRODUCTS),
          school_extra:      Object.keys(SCHOOL_PRODUCTS_EXTRA),
        }),
      );
      return new Response(JSON.stringify({ ignored: 'product not allowlisted' }), { status: 200 });
    }
  } else {
    console.warn('GUMROAD_PRODUCT_ID unset — every product on the account can mint licenses');
  }

  // ── dispute_won: the seller won, so un-revoke ─────────────────────────────
  // Reached from the `dispute_won` resource subscription. The sale stands, so
  // undo the revocation the earlier `dispute` ping wrote. Checked before the
  // revoke branch below, since a dispute_won payload also carries dispute=true.
  if (disputeWon) {
    const { data, error } = await supabase
      .from('licenses')
      .update({ revoked_at: null, revoked_reason: null })
      .eq('gumroad_sale_id', saleId)
      .eq('revoked_reason', 'gumroad dispute')
      .select('license_id');
    if (error) {
      console.error('un-revoke failed:', error.message);
      return new Response(JSON.stringify({ error: error.message }), { status: 500 });
    }
    console.log(`dispute won for sale ${saleId}: restored ${data?.length ?? 0} key(s)`);
    return new Response(JSON.stringify({ success: true, restored: data?.length ?? 0 }), { status: 200 });
  }

  // ── Refund / lost dispute: revoke rather than mint ────────────────────────
  // Reached when Gumroad's `refund` or `dispute` resource subscription points
  // at this same URL. Revocation is bookkeeping — an already-activated install
  // keeps working because validation is offline (see setup-licenses.sql).
  if (isRefund || isDispute) {
    const reason = isDispute ? 'gumroad dispute' : 'gumroad refund';
    const { data, error } = await supabase
      .from('licenses')
      .update({ revoked_at: new Date().toISOString(), revoked_reason: reason })
      .eq('gumroad_sale_id', saleId)
      .is('revoked_at', null)
      .select('license_id');
    if (error) {
      console.error('revoke failed:', error.message);
      return new Response(JSON.stringify({ error: error.message }), { status: 500 });
    }
    console.log(`${reason} for sale ${saleId}: revoked ${data?.length ?? 0} key(s)`);
    return new Response(JSON.stringify({ success: true, revoked: data?.length ?? 0 }), { status: 200 });
  }

  // A Bundle's own ping never mints: the licence product inside it sends its own
  // ping and gets the key. Minting here too gave every bundle buyer two keys.
  if (isLicenseBundlePing(p, productId, permalink)) {
    console.log(`sale ${saleId} is a bundle ping (${permalink || productId}); `
      + 'the licence inside it mints the key. Skipping.');
    return new Response(JSON.stringify({ ignored: 'bundle ping; licence minted from its licence product' }), { status: 200 });
  }

  if (!email) {
    console.error('sale ping without an email:', saleId);
    return new Response(JSON.stringify({ error: 'no email' }), { status: 400 });
  }

  // (b) Callback verification.
  const refused = await gumroadGate(saleId, productId, gumroadKey, email);
  if (refused) return refused;

  // Idempotency: Gumroad retries pings on any non-2xx response, so a repeat of
  // a sale we've already served must return the existing key, not mint a
  // second one. The unique index on gumroad_sale_id is the real backstop.
  const { data: existing } = await supabase
    .from('licenses')
    .select('license_id')
    .eq('gumroad_sale_id', saleId)
    .maybeSingle();
  if (existing) {
    console.log(`sale ${saleId} already issued ${existing.license_id}; no-op`);
    return new Response(
      JSON.stringify({ success: true, license_id: existing.license_id, duplicate: true }),
      { status: 200 },
    );
  }

  const licenseId = newLicenseId();
  const issuedAt  = new Date();
  const expiresAt = LICENSE_TERM_DAYS > 0
    ? new Date(issuedAt.getTime() + LICENSE_TERM_DAYS * 86_400_000)
    : null;

  const payload: LicensePayload = {
    licenseId,
    customerName:   name,
    phone:          '',
    address:        '',
    email,
    issueDate:      issuedAt.toISOString(),
    expirationDate: expiresAt ? expiresAt.toISOString() : null,
    productVersion: LICENSE_PRODUCT_VERSION,
    orderReference: orderNumber ? `gumroad:${orderNumber}` : `gumroad:${saleId}`,
  };

  let licenseKey: string;
  try {
    licenseKey = await mintLicense(payload);
  } catch (e) {
    // Almost always a malformed LICENSE_PRIVATE_KEY_PEM. Return 500 so Gumroad
    // retries — once the secret is fixed, the retry succeeds on its own.
    console.error('mint failed:', e);
    return new Response(JSON.stringify({ error: 'mint failed' }), { status: 500 });
  }

  const { error: insErr } = await supabase.from('licenses').insert({
    license_id:           licenseId,
    license_key:          licenseKey,
    customer_email:       email,
    customer_name:        name || null,
    source:               'gumroad',
    gumroad_sale_id:      saleId,
    gumroad_product_id:   productId || permalink || null,
    gumroad_license_key:  gumroadKey || null,
    is_test:              isTest,
    order_reference:      payload.orderReference,
    expires_at:           expiresAt ? expiresAt.toISOString() : null,
  });
  if (insErr) {
    // Unique-violation on gumroad_sale_id means two pings raced; the other one
    // won and the buyer has their key. Treat as success so Gumroad stops.
    if ((insErr as { code?: string }).code === '23505') {
      console.log(`sale ${saleId} raced with a concurrent ping; treating as duplicate`);
      return new Response(JSON.stringify({ success: true, duplicate: true }), { status: 200 });
    }
    console.error('licenses insert failed:', insErr.message);
    return new Response(JSON.stringify({ error: insErr.message }), { status: 500 });
  }

  await emailLicense(email, name, licenseId, licenseKey);

  console.log(`issued ${licenseId} for sale ${saleId}${isTest ? ' (TEST)' : ''}`);
  return new Response(
    JSON.stringify({ success: true, license_id: licenseId, test: isTest }),
    { status: 200 },
  );
});
