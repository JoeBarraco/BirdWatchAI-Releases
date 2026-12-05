// license-activation — the feeder app reports license activations here.
//
//   POST { key, machine, mode, legacy?, version?, platform? }
//     key      the full license key (BASE64(JSON)|BASE64(RSA-SHA256 signature))
//     machine  64-hex salted SHA-256 of the machine id, computed on the feeder
//              (MachineIdentity.cs); the raw machine id never leaves the feeder
//     mode     'activate' — a key is being activated on this machine (may be refused)
//              'checkin'  — report an activation that already happened (legacy = true for
//                           installs activated before reporting existed; never refused)
//              'release'  — the key was deactivated on this machine; frees its slot
//              'refresh'  — an already-registered install reporting a new app version
//              'verify'   — the daily check from a licensed feeder
//                           (refresh and verify are refused only when the key is revoked, which
//                           makes the feeder deactivate itself; never for the machine limit)
//   → 200 { ok, status: 'active'|'released'|'refused', reason?: 'limit'|'revoked' }
//     400 bad request, 401 key signature invalid, 500 database error
//
// The key's signature is verified here with the same public key the app embeds, so nobody can
// fill a customer's machine slots without holding their key. Recording and the 2-machine limit
// live in license_activation_record() (setup-license-activations.sql), service role only.
//
// Deploy with verify_jwt = false: feeders call with the publishable key, which is not a JWT.
// Stores no IP address or hostname.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Same RSA public key as LicenseService.cs (birdwatchai-server) / LicenseManager (WinForms).
const PUBLIC_MODULUS_B64 =
  "tvnJGgTYrcBL88SuQTmBm55h+nG9Ya9lEriAjfeqOClD/12xsUJIzh76/vs4XDUMCcoZ+/0iw1SXSSNRPREawmNfsk6CoJIsaSavKhKuSC4y93Q0+9SJOkyJw74g01PC4ZSfW1jW6yPQlxk8J5hFAFRanQJMsEhcgIEJfrtx/zhQEuexOM4u1AiobPS6hG9/tprH4HjZjrWLNxvGRosiEku/TCQ5PO4croJ3UXyuMyw2l9EjrB/s2QR+4HnqBthqebHQcX8x2RcHxe5iLr4SNoiAwm6Op9piG4U6mvF11wpexpnUKqxBCoqHVOQKX3mrJPguu9bxVXimMwTBD0pJ9Q==";
const PUBLIC_EXPONENT_B64 = "AQAB";

const MACHINE_RE = /^[0-9A-Fa-f]{64}$/;
const MODES = new Set(["activate", "checkin", "release", "refresh", "verify"]);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

const b64urlFromB64 = (s: string) => s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let publicKey: CryptoKey | null = null;
async function getPublicKey(): Promise<CryptoKey> {
  if (publicKey) return publicKey;
  publicKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: b64urlFromB64(PUBLIC_MODULUS_B64), e: b64urlFromB64(PUBLIC_EXPONENT_B64), alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return publicKey;
}

/** Verify the key and return its licenseId, or null when the signature or payload is bad. */
async function licenseIdFromKey(
  key: string,
): Promise<
  { id: string; expired: boolean; name: string | null; email: string | null; info: Record<string, string | null> } | null
> {
  const parts = key.trim().split("|");
  if (parts.length !== 2) return null;
  let payload: Uint8Array, sig: Uint8Array;
  try {
    payload = b64ToBytes(parts[0]);
    sig = b64ToBytes(parts[1]);
  } catch {
    return null;
  }
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", await getPublicKey(), sig, payload);
  if (!ok) return null;
  try {
    const info = JSON.parse(new TextDecoder().decode(payload));
    const id = String(info.licenseId ?? info.LicenseId ?? "").trim();
    if (!id) return null;
    const exp = info.expirationDate ?? info.ExpirationDate;
    const expired = !!exp && Date.parse(exp) < Date.now();
    // The buyer named in the signed key, so keys minted outside the shop still show who owns them.
    const name = clip(info.customerName ?? info.CustomerName, 200);
    const email = clip(info.email ?? info.Email, 200);
    // Everything else the key carries, for the admin page (keys minted outside the shop have no
    // licenses row to read it from). Known fields only, each clipped.
    const pick = (a: string, b: string) => clip(info[a] ?? info[b], 300);
    const details = {
      licenseId: id,
      customerName: name,
      email,
      phone: pick("phone", "Phone"),
      address: pick("address", "Address"),
      issueDate: pick("issueDate", "IssueDate"),
      expirationDate: pick("expirationDate", "ExpirationDate"),
      productVersion: pick("productVersion", "ProductVersion"),
      orderReference: pick("orderReference", "OrderReference"),
    };
    return { id, expired, name, email, info: details };
  } catch {
    return null;
  }
}

const clip = (v: unknown, n: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : null);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }

  const key = typeof body.key === "string" ? body.key : "";
  const machine = typeof body.machine === "string" ? body.machine : "";
  const mode = typeof body.mode === "string" ? body.mode : "";
  if (!key || key.length > 4096) return json({ error: "key required" }, 400);
  if (!MACHINE_RE.test(machine)) return json({ error: "machine must be 64 hex characters" }, 400);
  if (!MODES.has(mode)) return json({ error: "mode must be activate, checkin, release, refresh or verify" }, 400);

  const lic = await licenseIdFromKey(key);
  if (!lic) return json({ error: "invalid license key" }, 401);

  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/license_activation_record`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${SERVICE_ROLE}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      p_license_id: lic.id,
      p_machine_hash: machine.toUpperCase(),
      p_mode: mode,
      p_legacy: body.legacy === true,
      p_app_version: clip(body.version, 40),
      p_platform: clip(body.platform, 40),
      p_customer_name: lic.name,
      p_customer_email: lic.email,
      p_key_info: lic.info,
    }),
  });
  if (!res.ok) {
    console.error("license_activation_record failed", res.status, await res.text());
    return json({ error: "could not record activation" }, 500);
  }
  return json(await res.json());
});
