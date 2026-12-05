// licensing.ts — licence minting, unlock codes and the buyer emails, for stripe-shop-webhook.
//
// COPIED VERBATIM from gumroad-license-webhook/index.ts (version 23, 2026-12-03) rather than
// moved into a shared module, so that building the Stripe shop never redeploys the live Gumroad
// function. If you change anything here — the key format, the payload field set, the email
// wording — make the same change there while Gumroad is still selling, or the two drift.
//
// Changes from the original, all deliberate:
//   * newLicenseId() takes a prefix; Stripe-minted keys are BWP- (Gumroad BWG-, desktop BWA-).
//   * emailLicenses() sends several keys in one email when an order has more than one licence.
//     With exactly one key the email is word for word the Gumroad one.
//   * Every email function returns whether Resend accepted it, so the webhook can retry.
//   * emailLicenses() takes the shop's order number ("BW-1001") and prints it under the
//     thank-you line. Gumroad's email has no such line.
//   * Config (PEM, Resend key, senders) is read here from the same secret names.

const LICENSE_PRIVATE_KEY_PEM = Deno.env.get('LICENSE_PRIVATE_KEY_PEM') ?? '';
const RESEND_API_KEY          = Deno.env.get('RESEND_API_KEY') ?? '';
export const LICENSE_FROM_EMAIL = Deno.env.get('LICENSE_FROM_EMAIL') ?? 'licenses@birdwatchai.com';
const COMMUNITY_FROM_EMAIL    = Deno.env.get('COMMUNITY_FROM_EMAIL') ?? LICENSE_FROM_EMAIL;
export const LICENSE_TERM_DAYS       = parseInt(Deno.env.get('LICENSE_TERM_DAYS') ?? '0', 10) || 0;
export const LICENSE_PRODUCT_VERSION = Deno.env.get('LICENSE_PRODUCT_VERSION') ?? '';

export const resendConfigured = () => !!RESEND_API_KEY;

/** Human-readable feeder allowance, for the email only. Postgres owns the real cap. */
export const TIER_FEEDERS: Record<string, number> = { small: 5, medium: 25, large: 100 };

// What one unit entitles the buyer to — same shape as gumroad-license-webhook's CodeGrant, and
// stored as shop_items.code_grant.
export type CodeGrant =
  | { product: 'community'; tier: 'small' | 'medium' | 'large';
      schoolMonths?: number; classrooms?: number | null }
  | { product: 'school'; months: number; classrooms?: number | null; home?: boolean };

// ── Codes ──────────────────────────────────────────────────────────────────────

// BWC creates a community, BWS renews a school, BWH renews a Home Classroom.
export function newUnlockCode(prefix: 'BWC' | 'BWS' | 'BWH' = 'BWC'): string {
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, b => ALPHABET[b % ALPHABET.length]);
  return `${prefix}-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`;
}

export function codePrefix(g: CodeGrant): 'BWC' | 'BWS' | 'BWH' {
  return g.product === 'school' ? (g.home ? 'BWH' : 'BWS') : 'BWC';
}

/**
 * The community_unlock_codes columns for one grant — identical to handleCodeSale's payload.
 * classroom_limit is only written when the product has an opinion: `undefined` is omitted,
 * an explicit `null` (unlimited) IS written.
 */
export function codeRowFor(g: CodeGrant): Record<string, unknown> {
  return g.product === 'school'
    ? {
        product: 'school',
        school_months: g.months,
        ...(g.classrooms !== undefined ? { classroom_limit: g.classrooms } : {}),
        ...(g.home ? { for_home: true } : {}),
      }
    : {
        product: 'community',
        tier: g.tier,
        feeder_limit: TIER_FEEDERS[g.tier],
        school_months: g.schoolMonths ?? null,
        ...(g.classrooms !== undefined ? { classroom_limit: g.classrooms } : {}),
      };
}

// ── License key minting ────────────────────────────────────────────────────────
// Mirrors LicenseKeyGenerator.GenerateLicense in the desktop tool. Keep the payload field SET
// in sync with LicenseInfo.

/** btoa() in chunks — spreading a big Uint8Array into String.fromCharCode blows the stack. */
export function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let out = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(out);
}

const SEGMENT_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no confusable chars

function generateSegment(): string {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return Array.from(buf, b => SEGMENT_CHARS[b % SEGMENT_CHARS.length]).join('');
}

/** Nothing validates the prefix — the apps treat licenseId as opaque. It's for humans. */
export function newLicenseId(prefix = 'BWP'): string {
  return `${prefix}-${generateSegment()}-${generateSegment()}-${generateSegment()}`;
}

function pemToBinary(pem: string): Uint8Array {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const raw = atob(b64);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

let cachedKey: CryptoKey | null = null;
async function loadPrivateKey(): Promise<CryptoKey> {
  if (cachedKey) return cachedKey;
  cachedKey = await crypto.subtle.importKey(
    'pkcs8', pemToBinary(LICENSE_PRIVATE_KEY_PEM),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign'],
  );
  return cachedKey;
}

export interface LicensePayload {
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

export async function mintLicense(payload: LicensePayload): Promise<string> {
  const jsonBuf = new TextEncoder().encode(JSON.stringify(payload));
  const key     = await loadPrivateKey();
  const sigBuf  = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, jsonBuf);
  return `${toBase64(jsonBuf)}|${toBase64(new Uint8Array(sigBuf))}`;
}

// ── Email ──────────────────────────────────────────────────────────────────────

async function send(from: string, to: string, subject: string, text: string, what: string): Promise<boolean> {
  if (!RESEND_API_KEY) {
    console.warn(`RESEND_API_KEY unset — ${what} stored but NOT emailed`);
    return false;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method:  'POST',
    headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject, text }),
  });
  if (!res.ok) {
    console.error(`Resend delivery failed (${what}):`, res.status, await res.text());
    return false;
  }
  return true;
}

export async function sendAdminEmail(to: string, subject: string, text: string): Promise<boolean> {
  return await send(LICENSE_FROM_EMAIL, to, subject, text, 'admin alert');
}

/**
 * The licence email. With one key this is, word for word, gumroad-license-webhook's
 * emailLicense. With several, the same text lists each id and key.
 */
export async function emailLicenses(
  to: string, customerName: string, keys: { licenseId: string; licenseKey: string }[],
  orderNumber = '',
): Promise<boolean> {
  if (keys.length === 0) return true;
  const one = keys.length === 1;
  const keyBlock = one ?
`Your license ID: ${keys[0].licenseId}

License key (copy the entire block, including the | separator):

${keys[0].licenseKey}`
    : `You bought ${keys.length} licenses. Each install needs its own key: use each one once.

` + keys.map((k, i) =>
`License ${i + 1} of ${keys.length}
License ID: ${k.licenseId}
License key (copy the entire block, including the | separator):

${k.licenseKey}`).join('\n\n----------------------------------------\n\n');

  return await send(LICENSE_FROM_EMAIL, to,
    one ? 'Your BirdWatch AI license key' : `Your ${keys.length} BirdWatch AI license keys`,
`Hi ${customerName || 'there'},

Thank you for purchasing BirdWatch AI!
${orderNumber ? `
Order number: ${orderNumber}
` : ''}
${keyBlock}

To activate the Windows app: open BirdWatch AI, go to Help -> Enter License
Key, and paste ${one ? 'the key' : 'one key'} above.

To activate the server edition: open the dashboard, go to Settings -> License,
and paste the key there.

Keep this email — it is your copy of the key${one ? '' : 's'}. If you lose it, write to
support@birdwatchai.com from this address and we will send it again.

-- Bird Brain Solutions LLC
`, `license email (${keys.length})`);
}

/** Dispatches to the right code email, exactly as handleCodeSale does. */
export async function emailCode(
  email: string, name: string, code: string, g: CodeGrant, orderNumber = '',
): Promise<boolean> {
  if (g.product === 'school' && g.home) {
    return await sendHomeCodeEmail(email, name, code, g.months, g.classrooms ?? 4, orderNumber);
  } else if (g.product === 'school') {
    return await sendSchoolRenewalEmail(email, name, code, g.months, g.classrooms, orderNumber);
  }
  return await sendCommunityCodeEmail(email, name, code, g.tier, g.schoolMonths, g.classrooms, orderNumber);
}

/** The "Order number: BW-1001" paragraph for a code email, or nothing without a number. */
function orderPara(orderNumber: string): string {
  return orderNumber ? `
Order number: ${orderNumber}
` : '';
}

// `classrooms`: a number is that allowance, null is unlimited, undefined means the product
// says nothing about classes (a plain community).
async function sendCommunityCodeEmail(
  email: string, name: string, code: string, tier: string,
  schoolMonths?: number, classrooms?: number | null, orderNumber = '',
): Promise<boolean> {
  const feeders = TIER_FEEDERS[tier] ?? 5;
  const isSchool = !!schoolMonths;

  const classPhrase = !isSchool || classrooms === undefined
    ? ''
    : classrooms === null
      ? 'unlimited classes and '
      : `up to ${classrooms} class${classrooms === 1 ? '' : 'es'} and `;

  const schoolPara = isSchool ? `
Because this is a school community, Classroom mode is included and its
${schoolMonths}-month term starts the moment you redeem this code. You will get a
reminder before it ends, and renewing adds to whatever is left rather than
throwing it away.
` : '';

  return await send(COMMUNITY_FROM_EMAIL, email,
    isSchool
      ? 'Your BirdWatchAI school community unlock code'
      : 'Your BirdWatchAI community unlock code',
`${name ? name + ',\n\n' : ''}Thanks for buying a BirdWatchAI ${isSchool ? 'school ' : ''}community.
${orderPara(orderNumber)}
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
`, `community code ${code}`);
}

async function sendSchoolRenewalEmail(
  email: string, name: string, code: string, months: number,
  classrooms?: number | null, orderNumber = '',
): Promise<boolean> {
  return await send(COMMUNITY_FROM_EMAIL, email,
    'Your BirdWatchAI Classroom renewal code',
`${name ? name + ',\n\n' : ''}Thanks for renewing BirdWatchAI Classroom.
${orderPara(orderNumber)}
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
`, `school renewal ${code}`);
}

async function sendHomeCodeEmail(
  email: string, name: string, code: string, months: number, children: number, orderNumber = '',
): Promise<boolean> {
  return await send(COMMUNITY_FROM_EMAIL, email,
    'Your BirdWatchAI Home Classroom code',
`${name ? name + ',\n\n' : ''}Thanks for getting BirdWatchAI Home Classroom.
${orderPara(orderNumber)}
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
`, `home code ${code}`);
}
