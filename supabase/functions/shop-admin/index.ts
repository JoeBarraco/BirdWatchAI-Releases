// shop-admin — keeps the Stripe product catalogue in step with shop_items.
//
//   POST { action: "sync", mode: "test" | "live", dry_run?: true }  → { mode, changes: [...] }
//
// For every active shop_items row it makes sure Stripe has a product (name, description,
// metadata.item_key, tax code) and a one-time USD price for exactly shop_items.unit_amount,
// and records both ids in shop_stripe_prices. A changed amount gets a NEW price (Stripe prices
// are immutable); the old one is archived and stops being sold because shop-checkout only ever
// uses the id in shop_stripe_prices. Inactive items are left alone (their Stripe objects stay,
// shop-checkout refuses them).
//
// Safe to re-run: creates use idempotency keys, and anything already in step is skipped.
//
// Service role only. Deploy WITH JWT verification, and it also checks the token's role:
//   npx supabase@latest functions deploy shop-admin --project-ref lsamggztfizmkyljdgwq
// Call it from SQL (the cron jobs' pattern), e.g.
//   select net.http_post(
//     url := 'https://lsamggztfizmkyljdgwq.supabase.co/functions/v1/shop-admin',
//     body := '{"action":"sync","mode":"test","dry_run":true}'::jsonb,
//     headers := jsonb_build_object('Content-Type','application/json','Authorization',
//       'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
//     timeout_milliseconds := 60000);
//   -- then: select status_code, content from net._http_response order by id desc limit 1;

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const LIVE_KEY     = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
const TEST_KEY     = Deno.env.get('STRIPE_SHOP_TEST_SECRET_KEY') ?? '';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 1), { status, headers: { 'content-type': 'application/json' } });
}

function form(obj: Record<string, unknown>, prefix = '', out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object' && !Array.isArray(v)) form(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function stripe(key: string, path: string, params?: Record<string, unknown>, idem?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (params) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (idem) headers['Idempotency-Key'] = idem;
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: params ? 'POST' : 'GET', headers, body: params ? form(params) : undefined,
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Stripe ${path}: ${body?.error?.message ?? res.status}`);
  return body;
}

async function rest(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${SERVICE_ROLE}`, 'Content-Type': 'application/json',
               ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

/** The gateway already verified the JWT's signature; require that it is the service role. */
function isServiceRole(req: Request): boolean {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (token === SERVICE_ROLE) return true;
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return payload?.role === 'service_role';
  } catch { return false; }
}

async function sync(mode: 'test' | 'live', dryRun: boolean) {
  const livemode = mode === 'live';
  const key = livemode ? LIVE_KEY : TEST_KEY;
  if (!key) throw new Error(`no Stripe key for ${mode}`);
  if (livemode !== /^(sk|rk)_live_/.test(key)) throw new Error(`the ${mode} key is not a ${mode} key`);

  const items = await rest('shop_items?active=eq.true&select=*&order=sort');
  const rows = await rest(`shop_stripe_prices?livemode=eq.${livemode}&select=*`);
  const have = new Map(rows.map((r: any) => [r.item_key, r]));
  const changes: string[] = [];

  for (const it of items) {
    const row: any = have.get(it.key);
    const wantProduct: Record<string, unknown> = {
      name: it.name,
      ...(it.description ? { description: it.description } : {}),
      ...(it.tax_code ? { tax_code: it.tax_code } : {}),
      metadata: { item_key: it.key, kind: it.kind },
      shippable: !!it.ships,
    };

    // Product
    let productId: string | undefined = row?.product_id;
    if (!productId) {
      changes.push(`${it.key}: create product "${it.name}"`);
      if (!dryRun) productId = (await stripe(key, 'products', wantProduct, `bw-shop-product-${mode}-${it.key}`)).id;
    } else {
      const p = await stripe(key, `products/${productId}`);
      const drift = p.name !== it.name || (it.description && p.description !== it.description)
        || p.metadata?.item_key !== it.key || (it.tax_code && p.tax_code !== it.tax_code) || p.active === false;
      if (drift) {
        changes.push(`${it.key}: update product ${productId}`);
        if (!dryRun) await stripe(key, `products/${productId}`, { ...wantProduct, active: true });
      }
    }

    // Price
    if (!row || row.unit_amount !== it.unit_amount) {
      changes.push(`${it.key}: ${row ? `replace price ${row.price_id} (${row.unit_amount})` : 'create price'} at ${it.unit_amount}`);
      if (dryRun) continue;
      const price = await stripe(key, 'prices', {
        product: productId, currency: 'usd', unit_amount: it.unit_amount, tax_behavior: 'exclusive',
        metadata: { item_key: it.key },
      }, `bw-shop-price-${mode}-${it.key}-${it.unit_amount}`);
      await stripe(key, `products/${productId}`, { default_price: price.id });
      await rest('shop_stripe_prices?on_conflict=item_key,livemode', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({ item_key: it.key, livemode, product_id: productId, price_id: price.id,
                               unit_amount: it.unit_amount, synced_at: new Date().toISOString() }),
      });
      if (row && row.price_id !== price.id) await stripe(key, `prices/${row.price_id}`, { active: false });
    }
  }
  return { mode, dry_run: dryRun, items: items.length, changes };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (!isServiceRole(req)) return json({ error: 'service role only' }, 403);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
  try {
    if (body?.action === 'sync' && (body.mode === 'test' || body.mode === 'live')) {
      return json(await sync(body.mode, body.dry_run === true));
    }
    return json({ error: 'unknown action' }, 400);
  } catch (e) {
    console.error(String(e));
    return json({ error: String(e) }, 500);
  }
});
