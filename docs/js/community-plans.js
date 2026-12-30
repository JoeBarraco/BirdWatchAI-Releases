// BirdWatchAI Community — what a feeder's Community Plus / Pro plan unlocks on the site.
//
// supabase/setup-feeder-storage-features.sql has the table of features. This file is the
// site's half of it:
//   * feeder logo only for Plus / Pro            feederLogoAllowed()  (community-views.js)
//   * a PRO chip beside the feeder's name        feederPlanChip()
//   * "📷 Photo expired" where a hidden photo was  expiredMediaHtml()
//   * ⭐ Keep this photo, for the feeder's owner   keepButtonHtml() / toggleKeepMedia()
//   * this week's Featured feeder above the feed loadFeaturedFeeder()
//
// TWO SWITCHES
//   storageTiersEnforced  the database's storage_expiry_config.enforce_tiers. While it is off,
//                         every feeder counts as Pro for features (logo, live view, widget),
//                         exactly as live-token and the widget see it.
//   storagePlansVisible() community-my-feeders.js: STORAGE_PLANS_ON_SALE, or ?plans=1 to
//                         preview. Everything that SAYS "plan" (chip, keep, featured, the
//                         owner's upgrade note) stays hidden until then.
//
// Display-side only: a feeder without a feature loses nothing, it just isn't shown.

let storageTiersEnforced = false;
const STORAGE_LAPSE_GRACE_MS = 30 * 24 * 3600 * 1000; // storage_lapse_grace() in SQL
const KEEP_LIMITS = { free: 10, plus: 100, pro: 500 };  // storage_keep_limit() in SQL

// feeder_effective_storage_tier(), from the embedded feeder's two columns.
function feederPlanTier(f) {
    if (!f) return 'free';
    const tier = f.storage_tier || 'free';
    if (f.storage_renews_at && Date.now() > new Date(f.storage_renews_at).getTime() + STORAGE_LAPSE_GRACE_MS) return 'free';
    return tier;
}

// The plan features follow (storage_feeder_plan() in SQL).
function feederFeaturePlan(f) {
    return storageTiersEnforced ? feederPlanTier(f) : 'pro';
}

function feederLogoAllowed(f) {
    const p = feederFeaturePlan(f);
    return p === 'plus' || p === 'pro';
}

function plansShown() {
    return typeof storagePlansVisible === 'function' && storagePlansVisible();
}

function feederPlanChip(f) {
    if (!plansShown() || feederPlanTier(f) !== 'pro') return '';
    return '<span class="plan-chip" title="Community Pro feeder">PRO</span>';
}

// ── Feeders the signed-in user owns ─────────────────────────────────
// id → effective tier, from my_feeders(). Only loaded while plans are shown: it powers the
// keep button and the owner's note under an expired photo, both plan features.
let myOwnedFeeders = new Map();

async function loadOwnedFeeders() {
    if (!plansShown() || typeof hasAuthSession !== 'function' || !hasAuthSession()) {
        if (myOwnedFeeders.size) { myOwnedFeeders = new Map(); rerenderFeed(); }
        return;
    }
    const { data, error } = await sbRpc('my_feeders', {}, true);
    if (error || !Array.isArray(data)) return;
    myOwnedFeeders = new Map(data.map(f => [String(f.feeder_id), f.effective_tier || f.storage_tier || 'free']));
    rerenderFeed();
}

function rerenderFeed() {
    if (typeof renderFeed === 'function' && typeof allDetections !== 'undefined' && allDetections.length) renderFeed();
}

function ownsFeeder(feederId) {
    return !!feederId && myOwnedFeeders.has(String(feederId));
}

// ── Expired photo ───────────────────────────────────────────────────
// Everyone sees the same neutral placeholder. The owner alone also sees why and what to do;
// a visitor is never sold to.
function expiredMediaHtml(d) {
    if (!d || !d.media_hidden_at || d.image_url) return '';
    let note = '';
    if (plansShown() && ownsFeeder(d.feeder_id)) {
        const tier = myOwnedFeeders.get(String(d.feeder_id)) || 'free';
        const keep = { free: '30 days', plus: '1 year', pro: '2 years' }[tier] || '30 days';
        note = `<span class="photo-expired-note">Your plan keeps photos ${keep}. `
             + `<button type="button" class="photo-expired-link" onclick="toggleKeepMedia('${escJs(d.id)}', null, true)">⭐ Keep this one</button>`
             + (tier === 'pro' ? '' : ` or <button type="button" class="photo-expired-link" onclick="openMyFeeders()">upgrade</button>`)
             + `</span>`;
    }
    return `<div class="card-photo photo-expired" role="img" aria-label="Photo expired">`
         + `<span class="photo-expired-label">📷 Photo expired</span>${note}</div>`;
}

// ── ⭐ Keep ──────────────────────────────────────────────────────────
function keepButtonHtml(d) {
    if (!plansShown() || !d || !ownsFeeder(d.feeder_id) || d.media_deleted_at) return '';
    const hasMedia = d.image_url || d.video_url || d.audio_url || d.media_hidden_at;
    if (!hasMedia) return '';
    const kept = !!d.media_kept_at;
    return `<button type="button" class="card-keep-btn${kept ? ' kept' : ''}" onclick="toggleKeepMedia('${escJs(d.id)}', this)"
                title="${kept ? 'Kept forever. Click to stop keeping it.' : 'Keep this photo forever, past your plan\'s window'}">${kept ? '★ Kept' : '☆ Keep'}</button>`;
}

async function toggleKeepMedia(detectionId, btn, forceKeep) {
    const d = (allDetections || []).find(x => String(x.id) === String(detectionId));
    const keep = forceKeep === true ? true : !(d && d.media_kept_at);
    if (btn) btn.disabled = true;
    const { data, error } = await sbRpc('storage_keep_media', { p_detection_id: detectionId, p_keep: keep }, true);
    if (btn) btn.disabled = false;
    if (error) { showToast(error.message || 'Could not keep it.'); return; }
    if (d) {
        d.media_kept_at = keep ? new Date().toISOString() : null;
        // Keeping an expired photo brings it straight back: fetch the row again for its link.
        if (keep && d.media_hidden_at) await refreshDetectionMedia(d);
    }
    showToast(keep ? `Kept forever (${data.used} of ${data.limit} on this feeder)` : `No longer kept (${data.used} of ${data.limit} used)`);
    rerenderFeed();
}

async function refreshDetectionMedia(d) {
    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/community_detections?id=eq.${encodeURIComponent(d.id)}`
            + '&select=image_url,video_url,audio_url,media_hidden_at,media_kept_at', { headers: sbHeaders(true) });
        const rows = res.ok ? await res.json() : [];
        if (rows[0]) Object.assign(d, rows[0]);
    } catch (_) { /* the next feed refresh will have it */ }
}

// ── Featured feeder ─────────────────────────────────────────────────
// community_featured_feeder(): the feeder an admin pinned, else last week's award winner while the
// weekly awards are on, else a public Pro feeder with recent sightings, rotating weekly. A strip above the feed; clicking it filters the feed to that feeder.
async function loadFeaturedFeeder() {
    const box = document.getElementById('featured-feeder');
    if (!box) return;
    if (!plansShown()) { box.hidden = true; return; }
    const [{ data, error }, awards] = await Promise.all([
        sbRpc('community_featured_feeder', {}, false),
        typeof fetchWeeklyAwards === 'function' ? fetchWeeklyAwards() : null,
    ]);
    if (typeof showAwardsTrophy === 'function') showAwardsTrophy(awards);
    if (error || !data || !data.feeder_id) { box.hidden = true; return; }
    const f = data;
    const logo = f.logo_url ? `<img class="featured-logo" src="${esc(f.logo_url)}" alt="" loading="lazy" onerror="this.remove()">` : '';
    const photo = f.photo && f.photo.image_url
        ? `<img class="featured-photo" src="${esc(f.photo.image_url)}" alt="${esc(f.photo.species || '')}" loading="lazy">` : '';
    // Last week's winner says what it won; any other featured feeder shows its week so far.
    const won = f.award && typeof AWARDS !== 'undefined' ? AWARDS[f.award] : null;
    const stats = won ? `${won.icon} ${won.name}: ${won.text(f.award_value, f.award_species)}` : [
        f.sightings_7d ? `${f.sightings_7d} sighting${f.sightings_7d === 1 ? '' : 's'} this week` : '',
        f.species_7d ? `${f.species_7d} species` : '',
    ].filter(Boolean).join(' · ');
    box.innerHTML = `
        <button type="button" class="featured-inner" onclick="showFeaturedFeeder('${escJs(f.display_name || '')}')"
                title="Show only this feeder's sightings">
            ${photo}
            <span class="featured-text">
                <span class="featured-kicker">${won ? "🏆 Featured feeder · last week's winner" : '🌟 Featured feeder'}</span>
                <span class="featured-name">${logo}${esc(f.display_name || 'Feeder')}${f.pro === false ? '' : ' <span class="plan-chip">PRO</span>'}</span>
                ${stats ? `<span class="featured-stats">${esc(stats)}</span>` : ''}
            </span>
        </button>`;
    box.hidden = false;
}

function showFeaturedFeeder(name) {
    const sel = document.getElementById('feeder-filter');
    if (!sel || !name) return;
    if (![...sel.options].some(o => o.value === name)) {
        const o = document.createElement('option');
        o.value = name; o.textContent = name;
        sel.appendChild(o);
    }
    sel.value = name;
    sel.dispatchEvent(new Event('change'));
    document.getElementById('feed-view')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ── Start-up ────────────────────────────────────────────────────────
(async function initPlans() {
    try {
        const { data } = await sbRpc('storage_tiers_enforced', {}, false);
        storageTiersEnforced = data === true;
        if (storageTiersEnforced) rerenderFeed();
    } catch (_) { /* stays off: every feeder keeps every feature */ }
    loadFeaturedFeeder();
    // Sign-in is restored asynchronously; wait for it briefly, then learn which feeders are ours.
    if (!plansShown()) return;
    let tries = 0;
    const timer = setInterval(() => {
        if ((typeof hasAuthSession === 'function' && hasAuthSession()) || ++tries > 20) {
            clearInterval(timer);
            loadOwnedFeeders();
        }
    }, 500);
})();
