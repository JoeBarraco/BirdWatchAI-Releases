// ── My feeders: link this account to the feeders it owns ─────────────────
//
// Server side: supabase/setup-feeder-owners.sql. The desktop app shows a
// one-time code (made with the feeder's secret write token); typing it here
// calls feeder_claim(), which records this account as an owner. Owned
// feeders are what make "🏠 At my feeder" appear on the life list.
//
// MY_FEEDERS_READY gates the menu entry: the website half is useless until
// the desktop app can show a code. Flip it to true when an app release with
// "Link to my account" is out. The dialog itself works either way, and
// ?myfeeders=1 opens it for testing.
const MY_FEEDERS_READY = true;

function updateMyFeedersNavUI() {
    const btn = document.getElementById('navbar-my-feeders');
    if (!btn) return;
    const signedIn = typeof hasAuthSession === 'function' && hasAuthSession();
    btn.style.display = (MY_FEEDERS_READY && signedIn) ? '' : 'none';
}

function openMyFeeders() {
    if (typeof hasAuthSession !== 'function' || !hasAuthSession()) { openUserLogin(); return; }
    document.getElementById('my-feeders-modal').classList.add('open');
    document.getElementById('my-feeders-status').textContent = '';
    loadMyFeeders();
}

function closeMyFeeders() {
    document.getElementById('my-feeders-modal').classList.remove('open');
    if (typeof closeAllFeederFood === 'function') closeAllFeederFood();
}

async function loadMyFeeders() {
    const list = document.getElementById('my-feeders-list');
    if (typeof closeAllFeederFood === 'function') closeAllFeederFood();
    list.innerHTML = '<li class="classroom-muted">Loading…</li>';
    const showPlans = storagePlansVisible();
    const [feedersRes, plansRes, backupsRes] = await Promise.all([
        sbRpc('my_feeders', {}, true),
        showPlans ? sbRpc('my_storage_plans', {}, true) : Promise.resolve({ data: [] }),
        sbRpc('my_feeder_backups', {}, true),
        typeof loadFeederLinks === 'function' ? loadFeederLinks() : null,
    ]);
    // `available` is false until some feeder has saved a backup, so the button
    // can't appear before there is an app release that knows what to do with it.
    const canRestore = !!(backupsRes.data && backupsRes.data.available);
    const backupAt = new Map(((backupsRes.data && backupsRes.data.backups) || []).map(b => [b.feeder_id, b.backup_at]));
    const { data, error } = feedersRes;
    if (error) { list.innerHTML = `<li class="classroom-muted">${esc(error.message || 'Could not load your feeders.')}</li>`; return; }
    const rows = Array.isArray(data) ? data : [];
    const plans = Array.isArray(plansRes.data) ? plansRes.data : [];
    renderMyPlans(showPlans ? plans : []);
    if (!rows.length) {
        list.innerHTML = '<li class="classroom-muted">No feeders linked yet.</li>';
        document.getElementById('my-feeders-link').open = true;
        return;
    }
    const livePlan = plans.find(p => p.live) || null;
    const online = iso => iso && (Date.now() - new Date(iso).getTime()) < 10 * 60 * 1000;
    // Every feeder gets the same card: the two everyday buttons side by side in the same
    // order, and the rest behind More, so the cards line up whatever plan a feeder is on.
    list.innerHTML = rows.map(f => {
        const id = escJs(f.feeder_id);
        const isOnline = online(f.last_heartbeat_at);
        const planButtons = showPlans ? feederPlanActions(f, livePlan) : '';
        return `
        <li class="mf-row">
            <div class="mf-head">
                <strong class="mf-name">${esc(f.display_name || 'Feeder')}</strong>
                <span class="mf-state"><span class="classroom-dot ${isOnline ? 'on' : 'off'}"></span>${isOnline ? 'Online' : 'Offline'} · ${f.is_public ? 'Public' : 'Private'}</span>
            </div>
            ${showPlans ? feederPlanLine(f) : ''}
            ${typeof feederLinkButtons === 'function' ? `<div class="mf-actions">${feederLinkButtons(f)}</div>${feederHomeLine(f)}` : ''}
            ${planButtons && !f.subscription_id ? `<div class="mf-actions">${planButtons}</div>` : ''}
            <details class="mf-more">
                <summary>More</summary>
                <div class="mf-more-list">
                    ${showPlans && ['plus', 'pro'].includes(f.effective_tier) ? `<button type="button" class="classroom-btn" onclick="downloadFeederHistory('${id}', '${escJs(f.display_name || 'feeder')}', this)">Download full history
                        <small>Every sighting it has shared, as a spreadsheet</small></button>` : ''}
                    ${canRestore ? `<button type="button" class="classroom-btn" onclick="createRestoreCode('${id}', '${escJs(f.display_name || 'this feeder')}', ${backupAt.get(f.feeder_id) ? 'true' : 'false'}, this)">Restore to a new device
                        <small>${backupAt.get(f.feeder_id) ? `Settings backed up ${esc(planDate(backupAt.get(f.feeder_id)))}` : 'Settings not backed up yet'}</small></button>` : ''}
                    ${f.subscription_id ? planButtons : ''}
                    <button type="button" class="classroom-btn" onclick="unclaimMyFeeder('${id}', '${escJs(f.display_name || 'this feeder')}')">Unlink from my account
                        <small>The feeder keeps working</small></button>
                </div>
            </details>
        </li>`;
    }).join('');
    // Keep the feed's ⭐ Keep buttons in step with what was just claimed or unlinked.
    if (typeof loadOwnedFeeders === 'function') loadOwnedFeeders();
}

// ── Community Plus / Pro (supabase/setup-feeder-storage-billing.sql) ─────
//
// Plans are bought per ACCOUNT and put on that account's feeders: Plus
// covers 2, Pro 10. Checkout and the billing portal go through the
// storage-checkout edge function; the tier itself only changes when
// Stripe's webhook (stripe-storage-webhook) confirms payment.
//
// STORAGE_PLANS_ON_SALE hides all of it until launch. ?plans=1 shows it for
// testing (remembered for this tab, so it survives the trip to Stripe).
const STORAGE_PLANS_ON_SALE = true;
const PLAN_NAMES = { free: 'Free', plus: 'Community Plus', pro: 'Community Pro' };
const PLAN_KEEP  = { free: '30 days', plus: '1 year', pro: '2 years' };

function storagePlansVisible() {
    if (STORAGE_PLANS_ON_SALE) return true;
    try {
        const q = new URLSearchParams(location.search);
        if (q.get('plans') === '1' || q.has('plan')) sessionStorage.setItem('bw-plans', '1');
        return sessionStorage.getItem('bw-plans') === '1';
    } catch (_) { return false; }
}

function planDate(iso) {
    return iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
}

function feederPlanLine(f) {
    const tier = f.effective_tier || f.storage_tier || 'free';
    let when = '';
    if (f.comped && tier !== 'free') when = ' · free from BirdWatchAI';
    else if (tier !== 'free' && f.storage_renews_at) {
        const ends = new Date(f.storage_renews_at);
        when = ends > new Date()
            ? (f.subscription_id ? ` · paid through ${planDate(f.storage_renews_at)}` : ` · until ${planDate(f.storage_renews_at)}`)
            : ' · ended, photos kept for a grace period';
    }
    return `<span class="mf-plan mf-plan-${esc(tier)}">${esc(PLAN_NAMES[tier] || tier)}`
        + `<span class="classroom-muted"> · photos kept ${esc(PLAN_KEEP[tier] || '')}${esc(when)}</span></span>`;
}

function feederPlanActions(f, livePlan) {
    const id = escJs(f.feeder_id);
    if (f.comped) return '';
    if (f.subscription_id) {
        return `<button type="button" class="classroom-btn" onclick="removeFeederFromPlan('${id}')">Remove from plan
                    <small>Photos stay online for 30 more days</small></button>`;
    }
    if (livePlan) {
        const full = livePlan.feeders_used >= livePlan.feeder_limit;
        return `<button type="button" class="classroom-btn-primary mf-plan-btn" ${full ? 'disabled title="Your plan is full"' : ''}
                    onclick="addFeederToPlan('${id}', '${escJs(livePlan.subscription_id)}')">Add to my plan</button>`;
    }
    return `<button type="button" class="classroom-btn-primary mf-plan-btn" onclick="startPlanCheckout('${id}', 'plus', this)">Plus $39/yr</button>`
         + `<button type="button" class="classroom-btn-primary mf-plan-btn" onclick="startPlanCheckout('${id}', 'pro', this)">Pro $89/yr</button>`;
}

function renderMyPlans(plans) {
    const box = document.getElementById('my-plans');
    if (!box) return;
    if (!plans.length) { box.innerHTML = ''; box.style.display = 'none'; return; }
    box.style.display = '';
    box.innerHTML = plans.map(p => {
        const status = !p.live ? 'ended'
            : p.status === 'past_due' ? 'payment failed, update your card'
            : p.cancel_at_period_end ? `cancels ${planDate(p.current_period_end)}`
            : `renews ${planDate(p.current_period_end)}`;
        return `<div class="mf-plan-summary">
                    <span><strong>${esc(PLAN_NAMES[p.tier] || p.tier)}</strong>
                    <span class="classroom-muted"> · ${p.feeders_used} of ${p.feeder_limit} feeders · ${esc(status)}</span></span>
                    <button type="button" class="classroom-btn" onclick="openBillingPortal(this)">Manage billing</button>
                </div>`;
    }).join('');
}

async function storageCheckoutCall(payload) {
    const functionsUrl = SUPABASE_URL.replace('.supabase.co', '.supabase.co/functions/v1');
    const res = await fetch(`${functionsUrl}/storage-checkout`, {
        method: 'POST', headers: sbHeaders(true), body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.url) throw new Error(body.error || 'Could not reach the payment page.');
    return body.url;
}

async function startPlanCheckout(feederId, tier, btn) {
    const status = document.getElementById('my-feeders-status');
    if (btn) btn.disabled = true;
    status.textContent = 'Opening the secure payment page…';
    try {
        location.href = await storageCheckoutCall({ action: 'checkout', feeder_id: feederId, tier });
    } catch (e) {
        status.textContent = e.message;
        if (btn) btn.disabled = false;
    }
}

async function openBillingPortal(btn) {
    const status = document.getElementById('my-feeders-status');
    if (btn) btn.disabled = true;
    try {
        location.href = await storageCheckoutCall({ action: 'portal' });
    } catch (e) {
        status.textContent = e.message;
        if (btn) btn.disabled = false;
    }
}

async function addFeederToPlan(feederId, subscriptionId) {
    const status = document.getElementById('my-feeders-status');
    const { error } = await sbRpc('storage_assign_feeder', { p_feeder_id: feederId, p_subscription_id: subscriptionId }, true);
    if (error) { status.textContent = error.message || 'Could not add it.'; return; }
    status.textContent = '';
    showToast('Added to your plan');
    loadMyFeeders();
}

async function removeFeederFromPlan(feederId) {
    if (!confirm('Take this feeder off your plan?\n\nIts photos stay online for a 30-day grace period. Add it back within that time and nothing is lost.')) return;
    const status = document.getElementById('my-feeders-status');
    const { error } = await sbRpc('storage_unassign_feeder', { p_feeder_id: feederId }, true);
    if (error) { status.textContent = error.message || 'Could not remove it.'; return; }
    status.textContent = '';
    loadMyFeeders();
}

// Full-history CSV (Plus / Pro, owner only): storage_export_feeder_history pages of 5000,
// newest first, until a page comes back short. The on-screen CSV button in the feed stays free
// and exports only what is loaded.
async function downloadFeederHistory(feederId, name, btn) {
    const status = document.getElementById('my-feeders-status');
    if (btn) btn.disabled = true;
    const rows = [];
    let before = null;
    try {
        for (let page = 0; page < 200; page++) {
            status.textContent = `Preparing download… ${rows.length.toLocaleString()} sightings`;
            const { data, error } = await sbRpc('storage_export_feeder_history', {
                p_feeder_id: feederId,
                p_before_at: before ? before.detected_at : null,
                p_before_id: before ? before.id : null,
            }, true);
            if (error) throw new Error(error.message || 'Could not download the history.');
            const batch = Array.isArray(data) ? data : [];
            rows.push(...batch);
            if (batch.length < 5000) break;
            before = batch[batch.length - 1];
        }
        const cols = ['detected_at', 'species', 'confidence', 'rarity', 'is_bird', 'is_heard', 'temperature',
                      'zip_code', 'latitude', 'longitude', 'media_status', 'kept', 'image_url', 'video_url', 'audio_url'];
        const cell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const csv = [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join(String.fromCharCode(10));
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `birdwatchai-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-full-history-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        status.textContent = `Downloaded ${rows.length.toLocaleString()} sightings.`;
    } catch (e) {
        status.textContent = e.message;
    } finally {
        if (btn) btn.disabled = false;
    }
}

// Back from Stripe: ?plan=success | cancel | portal. Payment is confirmed by the
// webhook a moment later, so reload the list a few times rather than once.
function handlePlanReturn() {
    let result = null;
    try { result = new URLSearchParams(location.search).get('plan'); } catch (_) { return; }
    if (!result) return;
    try {
        const u = new URL(location.href);
        u.searchParams.delete('plan');
        history.replaceState(null, '', u.toString());
    } catch (_) { /* keep the param */ }
    if (result === 'cancel') { showToast('Checkout cancelled. Nothing was charged.'); return; }
    const open = () => {
        if (typeof hasAuthSession !== 'function' || !hasAuthSession()) return false;
        openMyFeeders();
        if (result === 'success') {
            showToast('Thank you! Your plan is being set up…');
            [3000, 8000, 15000].forEach(ms => setTimeout(() => {
                if (document.getElementById('my-feeders-modal').classList.contains('open')) loadMyFeeders();
            }, ms));
        }
        return true;
    };
    // Sign-in is restored asynchronously; wait for it briefly.
    let tries = 0;
    const timer = setInterval(() => { if (open() || ++tries > 20) clearInterval(timer); }, 500);
}

// ── One-click link from the app: ?claim=ABCD-EFGH ────────────────────
// The app's "Link this feeder to your account" opens this page with its claim
// code (setup-feeder-claim-required.sql: a new feeder shares nothing until it is
// claimed). The code is kept for its 15 minutes in localStorage, so it survives
// signing up, including an email-confirmation link that opens a new tab. Once
// signed in, My feeders opens with the code filled in and the owner presses Link.
const CLAIM_KEY = 'bw-pending-claim';

function pendingClaim() {
    try {
        const p = JSON.parse(localStorage.getItem(CLAIM_KEY) || 'null');
        if (p && p.code && p.until > Date.now()) return p.code;
        localStorage.removeItem(CLAIM_KEY);
    } catch (_) { /* storage blocked */ }
    return null;
}

function clearPendingClaim() {
    try { localStorage.removeItem(CLAIM_KEY); } catch (_) { /* no */ }
}

function handleClaimLink() {
    try {
        const u = new URL(location.href);
        const code = u.searchParams.get('claim');
        if (code) {
            try { localStorage.setItem(CLAIM_KEY, JSON.stringify({ code, until: Date.now() + 15 * 60000 })); } catch (_) { /* no */ }
            u.searchParams.delete('claim');
            history.replaceState(null, '', u.toString());
            window.__bwClaimCode = code;   // in case storage is blocked
        }
    } catch (_) { return; }
    const code = () => pendingClaim() || window.__bwClaimCode || null;
    if (!code()) return;

    let tries = 0, askedToSignIn = false;
    const timer = setInterval(() => {
        const c = code();
        if (!c) { clearInterval(timer); return; }
        const signedIn = typeof hasAuthSession === 'function' && hasAuthSession();
        if (!signedIn) {
            // Sign-in is restored asynchronously: give it a few seconds before asking.
            if (!askedToSignIn && ++tries > 6) {
                askedToSignIn = true;
                showToast('Sign in or create an account to link your feeder.');
                if (typeof openUserLogin === 'function') openUserLogin();
            }
            return;   // keep waiting while they sign in or sign up
        }
        clearInterval(timer);
        openMyFeeders();
        document.getElementById('my-feeders-link').open = true;
        const input = document.getElementById('my-feeders-code');
        const status = document.getElementById('my-feeders-status');
        if (input) input.value = c;
        if (status) {
            status.style.color = 'var(--color-gray-700)';
            status.textContent = 'Press Link to add this feeder to your account.';
        }
        input?.closest('div')?.querySelector('button')?.focus();
    }, 500);
}

async function claimMyFeeder() {
    const input = document.getElementById('my-feeders-code');
    const status = document.getElementById('my-feeders-status');
    status.style.color = '#c0392b';
    const code = (input.value || '').trim();
    if (!code) { status.textContent = 'Type the code shown in the BirdWatchAI app.'; return; }
    status.textContent = 'Linking…';
    const { data, error } = await sbRpc('feeder_claim', { p_code: code }, true);
    if (error) {
        if (/not valid|expired/i.test(error.message || '')) clearPendingClaim();
        status.textContent = error.message || 'That code did not work.';
        return;
    }
    clearPendingClaim();
    window.__bwClaimCode = null;
    input.value = '';
    status.textContent = '';
    showToast(`Linked: ${(data && data.display_name) || 'your feeder'}`);
    loadMyFeeders();
    if (typeof loadAndRenderLifeList === 'function'
        && document.getElementById('life-list-modal').classList.contains('open')) {
        loadAndRenderLifeList(currentUser.id, true);
    }
}

// ── Restore to a new device (supabase/setup-feeder-backup.sql) ───────────
// For a feeder whose card or computer died. The code is typed on the NEW
// device, the reverse of linking. It hands over the feeder's license and
// identity, so the warning comes first: using it on a second device while the
// first still runs would stop the first one sharing.
async function createRestoreCode(feederId, name, hasBackup, btn) {
    if (!confirm(`Restore ${name} to a new device?\n\n`
        + (hasBackup ? 'Its settings, license and shared sightings come back. You type the passwords in again.'
                     : 'Its settings were never backed up, so you set those up again. Its place in the community and its shared sightings come back.')
        + '\n\nOnce the code is used, the old device stops sharing.')) return;
    const status = document.getElementById('my-feeders-status');
    if (btn) btn.disabled = true;
    const { data, error } = await sbRpc('feeder_restore_code_create', { p_feeder_id: feederId }, true);
    if (btn) btn.disabled = false;
    if (error || !data) {
        status.style.color = '#c0392b';
        status.textContent = (error && error.message) || 'Could not make a code.';
        return;
    }
    status.style.color = 'var(--color-gray-700)';
    status.innerHTML = `Restore code for ${esc(name)}:
        <strong style="display:block;font-size:1.4rem;letter-spacing:0.12em;margin:0.3rem 0;user-select:all;">${esc(data.code)}</strong>
        On the new device, open setup and choose <strong>Replacing a feeder you already had?</strong>
        The code works once, for 15 minutes. Don't share it: it includes your license.`;
    status.scrollIntoView({ block: 'nearest' });
}

async function unclaimMyFeeder(feederId, name) {
    if (!confirm(`Unlink ${name} from your account? The feeder keeps working; it just stops counting as yours here.`)) return;
    const { error } = await sbRpc('feeder_unclaim', { p_feeder_id: feederId }, true);
    if (error) { showToast(error.message || 'Could not unlink it.'); return; }
    loadMyFeeders();
}

document.getElementById('my-feeders-modal')?.addEventListener('click', e => {
    if (e.target.id === 'my-feeders-modal') closeMyFeeders();
});
document.getElementById('my-feeders-code')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') claimMyFeeder();
});
document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeMyFeeders();
});

// Keep the menu entry in step with sign-in, without touching community-auth.js:
// watch the Sign Out item's visibility, which updateCommunityUI drives.
(function () {
    const signOut = document.getElementById('navbar-community-logout');
    if (signOut) new MutationObserver(updateMyFeedersNavUI)
        .observe(signOut, { attributes: true, attributeFilter: ['style'] });
    updateMyFeedersNavUI();
    try {
        if (new URLSearchParams(location.search).get('myfeeders') === '1') {
            window.addEventListener('load', () => setTimeout(openMyFeeders, 1500));
        }
    } catch (_) { /* no */ }
    window.addEventListener('load', handlePlanReturn);
    window.addEventListener('load', handleClaimLink);
})();
