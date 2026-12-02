// Nightly media expiry for feeder storage tiers.
//
// WHAT IT DOES, IN ORDER
//   1. restore  storage_restore_media()        — always; putting back is safe
//   2. hide     storage_hide_expired_media()   — only if hide_enabled
//   3. delete   storage_take_deletable_media() → remove the files here →
//               storage_mark_media_deleted()   — only if delete_enabled
//
// All the deciding lives in Postgres (supabase/setup-feeder-storage-expiry.sql),
// including both switches, so this function never does date arithmetic and
// can't disagree with storage_expiry_preview(). With both switches off a run
// restores nothing (nothing is hidden) and reports zeros.
//
// FILES ARE REMOVED BEFORE ROWS ARE MARKED. If a bucket's removal fails, its
// rows are not marked and are simply listed again tomorrow. A row is marked
// only when every one of its files was removed.
//
// AUTHORISATION — same as school-term-reminders: called by pg_cron with the
// service-role key, read from the bearer's `role` claim (works with both the
// legacy JWT and the new key system). Relies on "Verify JWT" being ON, which
// is what checks the signature.
//
// DEPLOY
//   npx supabase@latest functions deploy purge-expired-media \
//       --project-ref lsamggztfizmkyljdgwq

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL          = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE);

function bearerRole(auth: string): string | null {
  const token = auth.replace(/^Bearer\s+/i, '');
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    return JSON.parse(payload).role ?? null;
  } catch {
    return null;
  }
}

interface DeletableFile { detection_id: string; bucket: string; path: string; }

async function rpcNumber(name: string): Promise<number> {
  const { data, error } = await supabase.rpc(name);
  if (error) throw new Error(`${name}: ${error.message}`);
  return (data as number) ?? 0;
}

async function deleteStage() {
  const { data, error } = await supabase.rpc('storage_take_deletable_media');
  if (error) throw new Error(`storage_take_deletable_media: ${error.message}`);
  const files = (data ?? []) as DeletableFile[];
  if (files.length === 0) return { listed: 0, filesRemoved: 0, rowsMarked: 0, failedBuckets: [] as string[] };

  // Group by bucket: storage removes many paths per call, per bucket.
  const byBucket = new Map<string, DeletableFile[]>();
  for (const f of files) {
    if (!byBucket.has(f.bucket)) byBucket.set(f.bucket, []);
    byBucket.get(f.bucket)!.push(f);
  }

  const failedRows = new Set<string>();
  const failedBuckets: string[] = [];
  let filesRemoved = 0;
  for (const [bucket, list] of byBucket) {
    // remove() succeeds for paths that are already gone, which is what we want.
    const { error: rmError } = await supabase.storage.from(bucket).remove(list.map((f) => f.path));
    if (rmError) {
      console.error(`remove from ${bucket} failed: ${rmError.message}`);
      failedBuckets.push(bucket);
      list.forEach((f) => failedRows.add(f.detection_id));
    } else {
      filesRemoved += list.length;
    }
  }

  const done = [...new Set(files.map((f) => f.detection_id))].filter((id) => !failedRows.has(id));
  let rowsMarked = 0;
  if (done.length > 0) {
    const { data: n, error: markError } = await supabase.rpc('storage_mark_media_deleted', { p_ids: done });
    if (markError) throw new Error(`storage_mark_media_deleted: ${markError.message}`);
    rowsMarked = (n as number) ?? 0;
  }
  return { listed: files.length, filesRemoved, rowsMarked, failedBuckets };
}

Deno.serve(async (req) => {
  if (bearerRole(req.headers.get('Authorization') ?? '') !== 'service_role') {
    return new Response('Forbidden', { status: 403 });
  }

  try {
    const restored = await rpcNumber('storage_restore_media');
    const hidden   = await rpcNumber('storage_hide_expired_media');
    const deleted  = await deleteStage();
    const summary  = { restored, hidden, deleted };
    console.log(JSON.stringify(summary));
    return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
  } catch (e) {
    console.error(String(e));
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    });
  }
});
