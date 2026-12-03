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
}

async function loadMyFeeders() {
    const list = document.getElementById('my-feeders-list');
    list.innerHTML = '<li class="classroom-muted">Loading…</li>';
    const showPlans = storagePlansVisible();
    const [feedersRes, plansRes] = await Promise.all([
        sbRpc('my_feeders', {}, true),
        showPlans ? sbRpc('my_storage_plans', {}, true) : Promise.resolve({ data: [] }),
    ]);
    const { data, error } = feedersRes;
    if (error) { list.innerHTML = `<li class="classroom-muted">${esc(error.message || 'Could not load your feeders.')}</li>`; return; }
    const rows = Array.isArray(data) ? data : [];
    const plans = Array.isArray(plansRes.data) ? plansRes.data : [];
    renderMyPlans(showPlans ? plans : []);
    if (!rows.length) {
        list.innerHTML = '<li class="classroom-muted">No feeders linked yet.</li>';
        return;
    }
    const livePlan = plans.find(p => p.live) || null;
    const online = iso => iso && (Date.now() - new Date(iso).getTime()) < 10 * 60 * 1000;
    list.innerHTML = rows.map(f => `
        <li class="mf-row">
            <div class="mf-main">
                <span class="mf-name">
                    <span class="classroom-dot ${online(f.last_heartbeat_at) ? 'on' : 'off'}"></span>
                    ${esc(f.display_name || 'Feeder')}
                    <span class="classroom-muted">· ${f.is_public ? 'public' : 'private'}</span>
                </span>
                ${showPlans ? feederPlanLine(f) : ''}
            </div>
            <div class="mf-actions">
                ${showPlans ? feederPlanActions(f, livePlan) : ''}
                <button type="button" class="classroom-btn" onclick="unclaimMyFeeder('${escJs(f.feeder_id)}', '${escJs(f.display_name || 'this feeder')}')">Unlink</button>
            </div>
        </li>`).join('');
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
const STORAGE_PLANS_ON_SALE = false;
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
        return `<button type="button" class="classroom-btn" onclick="removeFeederFromPlan('${id}')">Remove from plan</button>`;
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

async function claimMyFeeder() {
    const input = document.getElementById('my-feeders-code');
    const status = document.getElementById('my-feeders-status');
    const code = (input.value || '').trim();
    if (!code) { status.textContent = 'Type the code shown in the BirdWatchAI app.'; return; }
    status.textContent = 'Linking…';
    const { data, error } = await sbRpc('feeder_claim', { p_code: code }, true);
    if (error) { status.textContent = error.message || 'That code did not work.'; return; }
    input.value = '';
    status.textContent = '';
    showToast(`Linked: ${(data && data.display_name) || 'your feeder'}`);
    loadMyFeeders();
    if (typeof loadAndRenderLifeList === 'function'
        && document.getElementById('life-list-modal').classList.contains('open')) {
        loadAndRenderLifeList(currentUser.id, true);
    }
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
})();
