// Tell feeder owners about their Community plan before (and when) photos
// start to disappear.
//
// Postgres decides who is due and at which stage (storage_plan_reminders_due
// in supabase/setup-feeder-storage-reminders.sql), so there is no date
// arithmetic here, only wording. Stages:
//
//   end_t30 / end_t7  a plan Stripe won't renew (admin comp with an end date,
//                     or a subscription set to cancel) ends in 30 / 7 days
//   ended             the plan has ended; nothing is hidden for 30 days
//   hide_t7           older photos will be hidden in 7 days
//   hidden            older photos are hidden; deleted on <date>
//   free_notice       once ever: a Free feeder's first photos expire soon
//
// Stripe already emails paying subscribers about renewals and failed cards,
// and the SQL leaves those feeders out of end_t30 / end_t7.
//
// RECIPIENTS: each owner of the feeder, separately. A feeder nobody has
// claimed goes to the site admin (storage_reminder_config) with a note
// saying so. MARK AFTER SENDING: a crash re-sends tomorrow rather than
// skipping a reminder for good.
//
// AUTH: pg_cron with the service-role key; we read the role claim (Verify
// JWT ON checks the signature), as in school-term-reminders.
//
// BODY OPTIONS (service role only):
//   {}                   normal run: send and mark
//   {"dry_run": true}    list what would be sent today, send nothing
//   {"samples": true}    compose one email per stage with made-up data,
//                        send nothing (for reviewing the wording)
//
// THIS REPO IS PUBLIC: no address is written here.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const RESEND_API_KEY        = Deno.env.get('RESEND_API_KEY') ?? '';
const SUPABASE_URL          = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const FROM_EMAIL    = Deno.env.get('LICENSE_FROM_EMAIL') ?? 'BirdWatchAI <noreply@birdwatchai.com>';
const COMMUNITY_URL = Deno.env.get('COMMUNITY_URL') ?? 'https://www.birdwatchai.com/docs/community.html';
const MY_FEEDERS    = `${COMMUNITY_URL}?myfeeders=1`;
const SUPPORT       = 'support@birdwatchai.com';

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE);

type Stage = 'end_t30' | 'end_t7' | 'ended' | 'hide_t7' | 'hidden' | 'free_notice';

interface Owner { email: string; name: string }
interface Due {
  feeder_id: string;
  feeder_name: string;
  tier: string;
  stage: Stage;
  period_end: string;
  ends_at: string | null;
  hide_from: string | null;
  days_left: number | null;
  delete_on: string | null;
  hidden_count: number;
  owners: Owner[];
  admin_email: string | null;
}

function bearerRole(auth: string): string | null {
  const parts = auth.replace(/^Bearer\s+/i, '').split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))).role ?? null;
  } catch { return null; }
}

function onDate(iso: string | null): string {
  if (!iso) return 'soon';
  return new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const PLAN = (t: string) => t === 'pro' ? 'Community Pro' : t === 'plus' ? 'Community Plus' : 'Free';

const NEVER_REMOVED =
  'Sightings, stats, comments and life lists are never removed, on any plan. Your own\n' +
  'BirdWatchAI keeps its full history on your computer either way.';

const HOW_TO_KEEP = (feeder: string) =>
`To keep everything, sign in and choose a plan for ${feeder} under My Feeders:

    ${MY_FEEDERS}

Community Plus is $39 a year (photos kept 1 year); Community Pro is $89 a
year (2 years, plus live view and a website widget).`;

function footer(feeder: string): string {
  return `
-- BirdWatchAI · Bird Brain Solutions LLC
You're getting this because you own ${feeder} on the BirdWatchAI community.
Questions? Email ${SUPPORT}.
`;
}

function compose(d: Due, name: string): { subject: string; text: string } {
  const hi = name ? `Hi ${name},\n\n` : 'Hi,\n\n';
  const f = d.feeder_name;
  const plan = PLAN(d.tier);
  const days = d.days_left ?? 0;

  switch (d.stage) {
    case 'end_t30':
    case 'end_t7':
      return {
        subject: `${f}: your ${plan} plan ends ${days <= 1 ? 'tomorrow' : `in ${plural(days, 'day', 'days')}`}`,
        text: `${hi}${f}'s BirdWatchAI ${plan} plan ends on ${onDate(d.ends_at)}, in ${plural(days, 'day', 'days')}.

Nothing changes before then. After it, ${f} keeps ${plan} for 30 more days,
until ${onDate(d.hide_from)}. Then it moves to the Free plan, which keeps photos,
clips and audio online for 30 days: older ones are hidden from the community
feed, and deleted 30 days after that.

${NEVER_REMOVED}

${HOW_TO_KEEP(f)}
${footer(f)}`,
      };

    case 'ended':
      return {
        subject: `${f}: your ${plan} plan has ended — nothing is hidden until ${onDate(d.hide_from)}`,
        text: `${hi}${f}'s BirdWatchAI ${plan} plan ended on ${onDate(d.ends_at)}.

Nothing has changed yet. ${f} keeps everything ${plan} includes until
${onDate(d.hide_from)}. After that it moves to the Free plan: photos, clips and
audio older than 30 days are hidden from the community feed, and deleted
30 days later.

${NEVER_REMOVED}

${HOW_TO_KEEP(f)}
${footer(f)}`,
      };

    case 'hide_t7':
      return {
        subject: `${f}: older photos will be hidden on ${onDate(d.hide_from)}`,
        text: `${hi}${f}'s ${plan} plan ended on ${onDate(d.ends_at)}, and its 30 days of grace
end on ${onDate(d.hide_from)}.

On that day ${f} moves to the Free plan, and its photos, clips and audio
older than 30 days will be hidden from the community feed. They are kept
for 30 more days after that, and choosing a plan in that time brings them
all back.

You can also ⭐ Keep your favourite photos (on the feed, under each
sighting): kept photos are never hidden.

${NEVER_REMOVED}

${HOW_TO_KEEP(f)}
${footer(f)}`,
      };

    case 'hidden':
      return {
        subject: `${f}: older photos are hidden — they'll be deleted on ${onDate(d.delete_on)}`,
        text: `${hi}${f} is now on the Free plan, so ${plural(d.hidden_count, 'photo, clip or recording', 'photos, clips and recordings')}
older than 30 days ${d.hidden_count === 1 ? 'is' : 'are'} hidden from the community feed.

${d.hidden_count === 1 ? 'It is' : 'They are'} not gone yet. If you choose a plan before ${onDate(d.delete_on)},
everything comes straight back. After that date the hidden files are
deleted for good.

${NEVER_REMOVED}

${HOW_TO_KEEP(f)}
${footer(f)}`,
      };

    case 'free_notice':
      return {
        subject: `How long ${f}'s photos stay online`,
        text: `${hi}${f} is on the Free Community plan, which keeps photos, clips and
audio on the community feed for 30 days. ${f}'s first ones reach that
age in the next few days, and from then on each one is hidden when it turns
30 days old, then deleted 30 days later.

Two ways to keep more:

  ⭐ Keep — mark up to 10 favourite photos on the feed (under each
     sighting) and they stay online for good.

  Upgrade — Community Plus ($39/year) keeps everything for 1 year,
     Community Pro ($89/year) for 2 years. Sign in and open My Feeders:
     ${MY_FEEDERS}

${NEVER_REMOVED}

This is the only email about it; we won't send one for every photo.
${footer(f)}`,
      };
  }
}

async function sendMail(to: string, subject: string, text: string): Promise<boolean> {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM_EMAIL, to: [to], subject, text }),
  });
  if (!res.ok) { console.error('Resend delivery failed:', res.status, await res.text()); return false; }
  return true;
}

// Who gets it: the owners, or the admin with a note when there are none.
function recipients(d: Due): { to: string; name: string; note: string }[] {
  if (d.owners.length) return d.owners.map(o => ({ to: o.email, name: o.name, note: '' }));
  if (!d.admin_email) return [];
  return [{
    to: d.admin_email, name: '',
    note: `[Admin copy] Nobody has claimed ${d.feeder_name}, so this reminder came to you instead of its owner.\n\n`,
  }];
}

function sampleRows(): Due[] {
  const day = 86400000, now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const base = { feeder_id: 'sample', feeder_name: 'Sample Backyard Feeder', tier: 'plus',
                 period_end: iso(now), hidden_count: 0, delete_on: null,
                 owners: [{ email: 'owner@example.com', name: 'Alex' }], admin_email: null };
  return [
    { ...base, stage: 'end_t30', ends_at: iso(now + 30 * day), hide_from: iso(now + 60 * day), days_left: 30 },
    { ...base, stage: 'end_t7',  ends_at: iso(now + 7 * day),  hide_from: iso(now + 37 * day), days_left: 7 },
    { ...base, stage: 'ended',   ends_at: iso(now),            hide_from: iso(now + 30 * day), days_left: 0 },
    { ...base, stage: 'hide_t7', ends_at: iso(now - 23 * day), hide_from: iso(now + 7 * day),  days_left: -23 },
    { ...base, stage: 'hidden',  ends_at: iso(now - 31 * day), hide_from: iso(now - day),      days_left: -31,
      hidden_count: 214, delete_on: iso(now + 29 * day) },
    { ...base, tier: 'free', stage: 'free_notice', ends_at: null, hide_from: null, days_left: null },
  ] as Due[];
}

Deno.serve(async (req) => {
  if (bearerRole(req.headers.get('Authorization') ?? '') !== 'service_role') {
    return new Response('Forbidden', { status: 403 });
  }
  let opts: { dry_run?: boolean; samples?: boolean } = {};
  try { opts = await req.json(); } catch { /* empty body = normal run */ }

  if (opts.samples) {
    return Response.json({ samples: sampleRows().map(d => ({ stage: d.stage, ...compose(d, d.owners[0].name) })) });
  }

  const { data, error } = await supabase.rpc('storage_plan_reminders_due');
  if (error) {
    console.error('due query failed:', error.message);
    return Response.json({ error: error.message }, { status: 500 });
  }
  const due = (data ?? []) as Due[];

  if (opts.dry_run) {
    return Response.json({
      dry_run: true, due: due.length,
      would_send: due.flatMap(d => recipients(d).map(r => ({
        feeder: d.feeder_name, stage: d.stage, to: r.to, subject: compose(d, r.name).subject }))),
    });
  }
  if (!due.length) return Response.json({ ok: true, due: 0 });
  if (!RESEND_API_KEY) {
    console.error('RESEND_API_KEY is not set; refusing to run');
    return Response.json({ error: 'not configured' }, { status: 503 });
  }

  const sent: string[] = [], skipped: string[] = [];
  for (const d of due) {
    const rs = recipients(d);
    if (!rs.length) {
      // No owner and no admin set: loud, and not marked, so it retries tomorrow.
      console.error(`${d.feeder_name}: nobody to send ${d.stage} to`);
      skipped.push(`${d.feeder_name} ${d.stage} (no recipient)`);
      continue;
    }
    const delivered: string[] = [];
    for (const r of rs) {
      const { subject, text } = compose(d, r.name);
      if (await sendMail(r.to, subject, r.note + text)) delivered.push(r.to);
    }
    if (!delivered.length) { skipped.push(`${d.feeder_name} ${d.stage} (send failed)`); continue; }

    const { data: won, error: markErr } = await supabase.rpc('storage_plan_reminder_mark', {
      p_feeder_id: d.feeder_id, p_stage: d.stage, p_period_end: d.period_end, p_sent_to: delivered.join(', '),
    });
    if (markErr) console.error(`${d.feeder_name}: mark failed: ${markErr.message}`);
    if (won === false) console.warn(`${d.feeder_name}: ${d.stage} was already marked by another run`);
    sent.push(`${d.feeder_name}: ${d.stage} → ${delivered.length} recipient(s)`);
  }

  // Roll-up to the admin, only when something happened.
  const admin = due.find(d => d.admin_email)?.admin_email;
  if (admin && (sent.length || skipped.length)) {
    await sendMail(admin, `Community plan reminders: ${sent.length} sent${skipped.length ? `, ${skipped.length} not sent` : ''}`,
      (sent.length ? `Sent today:\n  ${sent.join('\n  ')}\n` : '')
      + (skipped.length ? `\nNot sent:\n  ${skipped.join('\n  ')}\n` : ''));
  }

  return Response.json({ ok: true, due: due.length, sent: sent.length, skipped });
});
