// BirdWatchAI Community Feed - Auth, moderation, community features, init
// ── Handle URL query params on load ──────────────────────
// ?feeder=Name  → pre-select that feeder in the dropdown
(function handleUrlParams() {
    const params = new URLSearchParams(location.search);
    // ?kind=birds|camera|heard|animals → the Type filter (same values as the server's History
    // page). Set before the first loadFeed() below, so the first fetch is already filtered.
    const kindSel = document.getElementById('kind-filter');
    if (kindSel && params.has('kind')) {
        kindSel.value = normalizeKind(params.get('kind'));
        syncKindFilterToUrl();   // rewrites an old ?kind=seen as ?kind=camera
    }

    // Remembered filters (saveFeedFilters in community-core.js), unless this link names its own:
    // a shared detection or a ?kind= / ?feeder= link should open exactly what was shared.
    const linked = params.has('kind') || params.has('feeder') || params.has('id');
    const saved = linked ? null : readSavedFeedFilters();
    if (saved) {
        if (typeof saved.period === 'string') {
            const btn = document.querySelector(`.filter-bar .period-btn[data-period="${CSS.escape(saved.period)}"]`);
            if (btn) {
                // A date box ignores a value that isn't a real date, so a damaged one just stays blank.
                if (saved.period === 'custom') {
                    document.getElementById('date-from').value = saved.from || '';
                    document.getElementById('date-to').value   = saved.to || '';
                }
                setPeriod(saved.period);
            }
        }
        if (setSelectIfOption('kind-filter', normalizeKind(saved.kind))) syncKindFilterToUrl();
        setSelectIfOption('rarity-filter', saved.rarity);
        setSelectIfOption('sort-filter', saved.sort);
    }

    const feeder = params.get('feeder') || saved?.feeder || '';
    if (feeder) {
        // Wait for feeder dropdown to be populated, then select
        // A remembered feeder may have gone (renamed, deleted, made private): stop looking
        // after ~10 s instead of polling forever.
        let tries = 0;
        const trySelect = () => {
            const sel = document.getElementById('feeder-filter');
            const opt = [...sel.options].find(o => o.value === feeder);
            if (opt) {
                sel.value = feeder;
                if (!params.get('feeder') && typeof syncFeederFilterToUrl === 'function') syncFeederFilterToUrl(feeder);
                renderFeed();
            }
            else if (++tries < 33 || params.get('feeder')) setTimeout(trySelect, 300);
        };
        setTimeout(trySelect, 600);
    }
})();

// The shared detection stays outlined for the rest of the visit. The feed
// redraws itself from scratch whenever like/comment counts or the 30s refresh
// arrive (often within a second of the jump), so renderFeed() calls this to
// put the highlight back; the flash animation only plays in the first moments.
let sharedHighlightId = null;
let sharedFlashUntil = 0;
let sharedFollowUntil = 0;
function reapplySharedHighlight() {
    if (!sharedHighlightId) return;
    const card = document.querySelector(`.card[data-id="${sharedHighlightId}"]`);
    if (!card) return;
    card.classList.add('shared-highlight');
    card.classList.toggle('shared-flash', Date.now() < sharedFlashUntil);
    if (Date.now() < sharedFollowUntil) card.scrollIntoView({ block: 'center' });
}

// Scroll to and highlight a shared detection on page load
async function handleSharedId() {
    const id = new URLSearchParams(location.search).get('id');
    if (!id) return;

    // A shared link jumps to its detection once. Drop ?id= from the address
    // bar now, so a later refresh loads the feed at the top instead of
    // jumping (and resetting the filters) to the same card again. Any other
    // params, such as ?feeder=, stay.
    try {
        const url = new URL(location.href);
        url.searchParams.delete('id');
        history.replaceState(history.state, '', url.toString());
    } catch (_) { /* leave the URL as it is */ }

    // Detection ids are UUIDs. A mistyped or cut-off link would otherwise
    // make the database answer 400 (and break the card selector below).
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        showToast('Detection not found');
        return;
    }

    function scrollToCard(card) {
        sharedHighlightId = id;
        sharedFlashUntil = Date.now() + 2000;
        sharedFollowUntil = Date.now() + 8000;
        // Stop following as soon as the visitor scrolls on their own.
        const stop = () => { sharedFollowUntil = 0; };
        ['wheel', 'touchstart', 'keydown', 'mousedown'].forEach((t) =>
            window.addEventListener(t, stop, { once: true, passive: true }));
        // Images above the card load after the jump and push it down; keep
        // it centred while they do.
        const feed = document.getElementById('feed-view');
        if (feed && typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver(() => {
                if (Date.now() > sharedFollowUntil) { ro.disconnect(); return; }
                const c = document.querySelector(`.card[data-id="${id}"]`);
                if (c) c.scrollIntoView({ block: 'center' });
            });
            ro.observe(feed);
            setTimeout(() => ro.disconnect(), 8500);
        }
        reapplySharedHighlight();
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    // Resets filter UI and re-renders WITHOUT re-fetching
    // (clearFilters() calls loadFeed() async which would clobber allDetections)
    function resetFiltersAndRender() {
        setPeriod('');
        selectedSpecies = '';
        document.getElementById('species-filter').value = '';
        document.getElementById('rarity-filter').value  = '';
        if (document.getElementById('kind-filter')) document.getElementById('kind-filter').value = ''; syncKindFilterToUrl();
        document.getElementById('feeder-filter').value  = '';
        document.getElementById('zip-filter').value     = '';
        favoritesOnly = false;
        document.getElementById('fav-toggle').classList.remove('active');
        renderFeed();
    }

    // 1. Already in the rendered DOM
    let card = document.querySelector(`.card[data-id="${id}"]`);
    if (card) { scrollToCard(card); return; }

    // 2. In allDetections but hidden by active filters — reset and re-render
    if (allDetections.find(x => String(x.id) === id)) {
        resetFiltersAndRender();
        card = document.querySelector(`.card[data-id="${id}"]`);
        if (card) { scrollToCard(card); return; }
    }

    // 3. Not in the current batch — fetch just this one record
    try {
        const res = await fetch(
            `${SUPABASE_URL}/rest/v1/community_detections?select=*,feeders(${feederEmbedCols()})&id=eq.${encodeURIComponent(id)}`,
            { headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` } }
        );
        const rows = await res.json();
        if (!Array.isArray(rows) || !rows.length) { showToast('Detection not found'); return; }
        allDetections = [...rows, ...allDetections];
        resetFiltersAndRender();
        card = document.querySelector(`.card[data-id="${id}"]`);
        if (card) scrollToCard(card);
    } catch (e) { showToast('fetch error: ' + e.message); }
}

// ── Dark mode ────────────────────────────────────────────
(function initTheme() {
    const saved = localStorage.getItem('bwai-theme');
    if (saved) document.documentElement.setAttribute('data-theme', saved);
})();

// The theme on screen: an explicit choice if there is one, else the OS setting.
// Reading only data-theme made the first click do nothing for a viewer whose
// OS is dark (no attribute yet → "switch to dark" → already dark).
function effectiveTheme() {
    const set = document.documentElement.getAttribute('data-theme');
    if (set === 'dark' || set === 'light') return set;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function updateThemeToggleLabel() {
    const btn = document.getElementById('theme-toggle');
    if (btn) btn.textContent = effectiveTheme() === 'dark' ? '☀️ Light mode' : '🌙 Dark mode';
}

function toggleTheme() {
    const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('bwai-theme', next); } catch (_) {}
    updateThemeToggleLabel();
}

window.addEventListener('DOMContentLoaded', updateThemeToggleLabel);
// A change made in another tab (the main site, say) follows here too.
window.addEventListener('storage', e => {
    if (e.key !== 'bwai-theme') return;
    if (e.newValue === 'dark' || e.newValue === 'light') document.documentElement.setAttribute('data-theme', e.newValue);
    else document.documentElement.removeAttribute('data-theme');
    updateThemeToggleLabel();
});

// ── Bird of the Day ──────────────────────────────────────
let botdDetectionId = null;

function openBotdDetail() {
    if (botdDetectionId != null) openDetailModal(botdDetectionId);
}

function renderBirdOfTheDay(detections) {
    // Pick today's rarest detection (Very Rare > Rare > most-detected species).
    // Match on the viewer's local day (helper from community-views.js) — comparing
    // UTC-sliced timestamps would miss morning detections in western timezones and
    // roll late-evening ones forward into "tomorrow" in eastern ones.
    const today = localDayKeyFromDate(new Date());
    const todays = detections.filter(d => localDayKey(d.detected_at) === today && !isPendingId(d));
    if (!todays.length) return;

    const byRarity = r => r === 'Very Rare' ? 3 : r === 'Rare' ? 2 : r === 'Uncommon' ? 1 : 0;
    const best = todays.slice().sort((a, b) => byRarity(b.rarity) - byRarity(a.rarity))[0];

    botdDetectionId = best.id;

    document.getElementById('botd-species').textContent = best.species || 'Unknown';
    document.getElementById('botd-meta').textContent =
        [best.rarity, best.feeders?.display_name, best.zip_code].filter(Boolean).join(' · ');

    const img = document.getElementById('botd-img');
    // A photo of the bird, not a heard bird's spectrogram.
    if (birdPhotoUrl(best)) { img.src = best.image_url; img.alt = best.species || ''; img.style.display = ''; }
    else                { img.style.display = 'none'; }

    document.getElementById('botd-banner').classList.add('visible');
}

// ── Sound on new detection ────────────────────────────────
let soundEnabled = false;
let audioCtx     = null;

function toggleSound() {
    soundEnabled = !soundEnabled;
    const btn = document.getElementById('sound-toggle');
    btn.textContent      = soundEnabled ? '🔊 Sound' : '🔇 Sound';
    btn.style.background = soundEnabled ? '#2d5a3d' : 'var(--color-gray-500)';
    if (soundEnabled && !audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
}

function playChime() {
    if (!soundEnabled || !audioCtx) return;
    // Simple two-tone pleasant chime using Web Audio API
    [880, 1108].forEach((freq, i) => {
        const osc  = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.connect(gain); gain.connect(audioCtx.destination);
        osc.type      = 'sine';
        osc.frequency.value = freq;
        const t = audioCtx.currentTime + i * 0.18;
        gain.gain.setValueAtTime(0, t);
        gain.gain.linearRampToValueAtTime(0.18, t + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
        osc.start(t); osc.stop(t + 0.65);
    });
}

// ── Keyboard shortcuts ────────────────────────────────────
let kbdHintVisible = false;

function toggleKbdHint() {
    kbdHintVisible = !kbdHintVisible;
    document.getElementById('kbd-hint').classList.toggle('visible', kbdHintVisible);
}

// Card focus tracking for j/k navigation
let focusedCardIdx = -1;
function getCards() { return [...document.querySelectorAll('#feed-view .card')]; }

function focusCard(idx) {
    const cards = getCards();
    if (!cards.length) return;
    focusedCardIdx = Math.max(0, Math.min(idx, cards.length - 1));
    cards.forEach((c, i) => c.style.outline = i === focusedCardIdx ? '2px solid var(--color-primary)' : '');
    cards[focusedCardIdx].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

document.addEventListener('keydown', e => {
    // Skip shortcuts when typing in an input
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;

    if (e.key === 'Escape') {
        // A sighting opened from the life list sits on top of it; Escape
        // should close just the sighting, then the list on a second press.
        const detailWasOpen = detailModal.classList.contains('open');
        closeLightbox();
        closeCarousel();
        closeSlideshow();
        if (typeof closeClipTheater === 'function') closeClipTheater();
        closeDetailModal();
        // The moderator dialogs (Moderate menu) close on Escape too.
        closeAdminPanel();
        closeFlagQueue();
        closeCommentsHistory();
        if (!detailWasOpen) closeLifeList();
        kbdHintVisible = false;
        document.getElementById('kbd-hint').classList.remove('visible');
        return;
    }
    if (e.key === 'j') { focusCard(focusedCardIdx + 1); return; }
    if (e.key === 'k') { focusCard(focusedCardIdx - 1); return; }
    if (e.key === '/') { e.preventDefault(); document.getElementById('search-input').focus(); return; }
    if (e.key === 'f') { toggleFavorites(); return; }
    if (e.key === 'r') { loadFeed(); return; }
    // Indices are positions in the tab bar, so they shift whenever a tab is added — keep this
    // list in the same order as the .view-tab buttons in community.html.
    if (e.key === '1') { switchView('feed',    document.querySelectorAll('.view-tab')[0]); return; }
    if (e.key === '2') { switchView('map',     document.querySelectorAll('.view-tab')[1]); return; }
    if (e.key === '3') { switchView('gallery', document.querySelectorAll('.view-tab')[2]); return; }
    if (e.key === '4') { switchView('clips',   document.querySelectorAll('.view-tab')[3]); return; }
    if (e.key === '5') { switchView('stats',   document.querySelectorAll('.view-tab')[4]); return; }
    if (e.key === '6') { switchView('feeders', document.querySelectorAll('.view-tab')[5]); return; }
});

// ── Arrow-key navigation for tab lists (ARIA tabs pattern) ──
document.querySelectorAll('[role="tablist"]').forEach(tablist => {
    tablist.addEventListener('keydown', e => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        const tabs = [...tablist.querySelectorAll('[role="tab"]')];
        const idx = tabs.indexOf(document.activeElement);
        if (idx < 0) return;
        e.preventDefault();
        let next;
        if (e.key === 'ArrowRight') next = tabs[(idx + 1) % tabs.length];
        else if (e.key === 'ArrowLeft') next = tabs[(idx - 1 + tabs.length) % tabs.length];
        else if (e.key === 'Home') next = tabs[0];
        else if (e.key === 'End') next = tabs[tabs.length - 1];
        if (next) { next.focus(); next.click(); }
    });
});

// ── Service Worker registration ───────────────────────────
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/docs/sw.js').catch(() => {});
    });
}

// ── Detection detail modal ────────────────────────────────
const detailModal = document.getElementById('detail-modal');

function closeDetailModal() {
    if (typeof stopBirdCall === 'function') stopBirdCall();
    detailModal.classList.remove('open');
    unlockScroll();
}

document.getElementById('detail-close').addEventListener('click', closeDetailModal);
detailModal.addEventListener('click', e => {
    if (e.target === detailModal) closeDetailModal();
});

/**
 * What food was out at the feeder, one line per tray, cage or dish. From
 * d.foods (supabase/setup-community-foods.sql), which only newer feeders send
 * and only when the owner filled in the Feeder food card. It is what was OUT,
 * not what this bird was eating, so say no more than that. The text is typed
 * by owners: escape it.
 */
function foodRows(d) {
    if (!Array.isArray(d.foods)) return [];
    return d.foods
        .filter(f => f && typeof f.food === 'string' && f.food && typeof f.spot === 'string')
        .map(f => `<span>🌻 ${esc(f.spot)}: ${esc(f.food)}</span>`);
}

function openDetailModal(id) {
    const d = allDetections.find(x => String(x.id) === String(id));
    if (!d) return;

    const img = document.getElementById('detail-img');
    if (d.image_url) { img.src = d.image_url; img.alt = d.species; img.style.display = ''; }
    else img.style.display = 'none';

    // A heard bird: its picture above is the spectrogram; this is the song.
    const audio = document.getElementById('detail-audio');
    if (audio) {
        if (isHeardDetection(d) && d.audio_url) { audio.src = d.audio_url; audio.style.display = ''; }
        else { audio.pause(); audio.removeAttribute('src'); audio.style.display = 'none'; }
    }

    const rarityClass = d.rarity ? 'rarity-' + d.rarity.toLowerCase().replace(/\s+/g, '-') : '';
    document.getElementById('detail-title').innerHTML =
        `${esc(d.species)}${d.rarity ? ` <span class="${rarityClass}" style="font-size:0.9rem;">· ${esc(d.rarity)}</span>` : ''}`;

    const time = new Date(d.detected_at).toLocaleString('en-US', {
        timeZone: 'America/New_York',
        month: 'long', day: 'numeric', year: 'numeric',
        hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
    });
    // Resolve a location: direct GPS wins, else fall back to the linked
    // feeder's GPS (via the shared helpers in community-views.js), else zip.
    const feederGpsIdx = (typeof buildFeederGpsIndex === 'function'
        && typeof allFeeders !== 'undefined')
        ? buildFeederGpsIndex(allFeeders) : null;
    const detailPt = (typeof detectionMapPoint === 'function')
        ? detectionMapPoint(d, feederGpsIdx)
        : (hasGps(d) ? { lat: +d.latitude, lng: +d.longitude, source: 'detection' } : null);
    const locHtml = detailPt
        ? (() => {
            const { lat, lng, source } = detailPt;
            const url = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}&zoom=13#map=13/${lat}/${lng}`;
            const tag = source === 'feeder' ? ' <span style="opacity:0.7;">(feeder)</span>' : '';
            return `<span>📍 <a href="${url}" target="_blank" rel="noopener" style="color:inherit;border-bottom:1px dotted currentColor;text-decoration:none;">${fmtLatLng(lat, lng, 4)}</a>${tag}</span>`;
        })()
        : (d.zip_code ? `<span>📍 ZIP ${esc(d.zip_code)}</span>` : '');
    const metaRows = [
        `<span>🕐 ${time}</span>`,
        d.feeders?.display_name ? `<span>${feederMark(d.feeders, 'inline')} ${esc(d.feeders.display_name)}</span>` : '',
        locHtml,
        d.temperature != null   ? `<span>🌡️ ${d.temperature}°F</span>` : '',
        ...foodRows(d),
    ].filter(Boolean).join('');
    document.getElementById('detail-meta').innerHTML = metaRows;

    const actions = document.getElementById('detail-actions');
    actions.innerHTML = '';
    if (d.video_url) {
        const a = document.createElement('a');
        a.href = d.video_url; a.target = '_blank'; a.rel = 'noopener';
        a.setAttribute('data-video-play', d.video_url);
        a.textContent = '🎬 Watch video'; actions.appendChild(a);
    }
    const audioBtn = document.createElement('button');
    audioBtn.textContent = '🔊 Play call';
    audioBtn.dataset.idleLabel = audioBtn.textContent;
    audioBtn.onclick = () => audioBtn.classList.contains('playing')
        ? stopBirdCall(audioBtn) : playBirdCall(d.species, audioBtn);
    actions.appendChild(audioBtn);
    if (!d._private) {
        const shareBtn = document.createElement('button');
        shareBtn.textContent = '🔗 Share';
        shareBtn.onclick = () => { closeDetailModal(); shareDetection(d.id, null); };
        actions.appendChild(shareBtn);
    }
    const webBtn = document.createElement('button');
    webBtn.textContent = '🌐 Web';
    webBtn.onclick = () => { closeDetailModal(); openAIResearch(d.species); };
    actions.appendChild(webBtn);

    // Footer: ❤️ like on the left, moderator tools on the right.
    actions.parentElement.querySelectorAll('.detail-footer').forEach(n => n.remove());
    const footer = document.createElement('div');
    footer.className = 'detail-footer';
    const rxDiv = document.createElement('div');
    rxDiv.className = 'card-reactions';
    const reactions = getReactions(d.id);
    const likeCount = reactions['❤️'] || 0;
    const likeReacted = isReacted(d.id, '❤️');
    const likeBtn = document.createElement('button');
    likeBtn.className = 'reaction-btn' + (likeReacted ? ' reacted' : '');
    likeBtn.dataset.reactionId = d.id;
    likeBtn.dataset.emoji = '❤️';
    likeBtn.dataset.label = 'like';
    likeBtn.textContent = likeBtnText(likeCount, likeReacted);
    likeBtn.onclick = () => toggleReaction(d.id, '❤️', likeBtn);
    rxDiv.appendChild(likeBtn);
    if (likeCount) {
        const likersBtn = document.createElement('button');
        likersBtn.className = 'likers-btn';
        likersBtn.textContent = 'Liked by…';
        likersBtn.onclick = () => showLikers(d.id, rxDiv);
        rxDiv.appendChild(likersBtn);
    }
    footer.appendChild(rxDiv);

    if (isModLoggedIn()) {
        const modDiv = document.createElement('div');
        modDiv.className = 'detail-mod';

        const editBtn = document.createElement('button');
        editBtn.className = 'detail-mod-edit';
        editBtn.textContent = '✏️ Edit';
        editBtn.onclick = () => { closeDetailModal(); openModEdit(d.id); };
        modDiv.appendChild(editBtn);

        const delBtn = document.createElement('button');
        delBtn.className = 'detail-mod-delete';
        delBtn.textContent = '🗑️ Delete';
        delBtn.onclick = () => { closeDetailModal(); confirmModDelete(d.id); };
        modDiv.appendChild(delBtn);

        footer.appendChild(modDiv);
    }
    actions.parentElement.appendChild(footer);

    lockScroll();
    detailModal.classList.add('open');
}


// ── Moderator system ───────────────────────────────────────
function isModLoggedIn() {
    return !!sessionStorage.getItem('bwai-mod-token');
}

function isAdmin() {
    return sessionStorage.getItem('bwai-mod-role') === 'admin';
}

// The moderator session token — the only credential the browser keeps.
//
// It used to keep the password instead, so a single XSS, a rogue extension, or
// anyone with the machine could lift a working, reusable admin password. Now
// the password is posted once to moderator_login and never written anywhere;
// what's here is a short-lived bearer token the server can revoke.
function getModToken() {
    return sessionStorage.getItem('bwai-mod-token');
}

// Forget the moderator session locally, including the bridged community user.
function clearModSession() {
    sessionStorage.removeItem('bwai-mod-token');
    sessionStorage.removeItem('bwai-mod-user');
    sessionStorage.removeItem('bwai-mod-role');
    sessionStorage.removeItem('bwai-mod-display-name');
    sessionStorage.removeItem('bwai-mod-via');
    // Older builds parked the plaintext password under this key. Clear it on
    // sight so a browser upgrading into this version stops carrying one.
    sessionStorage.removeItem('bwai-mod-pass');
    if (isModAsCommunityUser) {
        currentUser = null;
        currentProfile = null;
        userLifeList = [];
        userFollowedFeeders = [];
        isModAsCommunityUser = false;
        updateCommunityUI();
    }
}

// Tokens expire (8h idle, 24h hard cap), which the password-based scheme never
// did. Any privileged call can therefore come back with a dead session; when it
// does, drop the moderator back at the login modal rather than failing silently.
// Returns true if the error was a session expiry and has been handled.
//
// ⚠ "ADMIN ACCESS REQUIRED" IS USUALLY AN EXPIRED SESSION TOO.
// Every admin-only RPC checks `moderator_session_role(p_token) <> 'admin'`,
// and that role is null for a dead token as well as for a non-admin, so an
// admin whose session lapsed overnight was told "Admin access required", and
// filed it as "I thought I was the admin". This browser only
// shows admin tools when the server said "admin" at login, so if it still
// believes that and the server now disagrees, the session is the thing that
// changed. Treat it as expiry and renew. If the renewed session really isn't
// admin (demoted since), updateModUI() hides the admin button and nothing loops.
//
// Fixed here rather than in the SQL because there are sixteen admin RPCs in
// nine files, each of which would have to be re-applied by hand; every admin
// section already routes its errors through this one function.
let modAdminRenewal = null;   // one renewal for the panel's several parallel loads

function handleModSessionError(err) {
    const msg = String((err && (err.message || err.error || err.msg)) || err || '');
    const adminDenied = /admin access required/i.test(msg);
    if (adminDenied) {
        // The panel's sections load in parallel and all fail together. The
        // first one clears the session below, so the rest see isAdmin() false
        // here — they must still count as handled, or they would print the
        // misleading message under the renewal that is already under way.
        if (modAdminRenewal) return true;
        if (!isAdmin()) return false;
    } else if (!/expired moderator session/i.test(msg)) {
        return false;
    }
    const viaAuth = sessionStorage.getItem('bwai-mod-via') === 'auth';
    clearModSession();
    updateModUI();
    if (viaAuth && authAccessToken) {
        // Signed in normally: mint a fresh moderator session from that sign-in
        // instead of sending the moderator to a login box.
        const renewal = enterModFromAuth({ quiet: true });
        if (adminDenied) {
            modAdminRenewal = renewal;
            renewal.then(ok => {
                const panelOpen = document.getElementById('mod-admin-modal')?.classList.contains('open');
                if (ok && isAdmin() && panelOpen) {
                    // Reload every section of the open panel. Clicking the
                    // admin button runs openAdminPanel() plus each section's
                    // own self-wired listener, so this stays correct as
                    // sections are added in other files.
                    document.getElementById('navbar-admin-btn')?.click();
                    showToast('Moderator session renewed');
                } else if (!ok) {
                    showToast('Your moderator session has expired — please sign in again');
                    if (panelOpen) closeAdminPanel();
                }
            }).finally(() => { modAdminRenewal = null; });
            return true;
        }
        renewal.then(ok => showToast(ok
            ? 'Moderator session renewed — please try that again'
            : 'Your moderator session has expired'));
        return true;
    }
    if (adminDenied) {
        // Password login, or signed out: nothing to renew from, so close the
        // admin panel rather than leave it showing four error lines.
        const panelOpen = document.getElementById('mod-admin-modal')?.classList.contains('open');
        if (panelOpen) closeAdminPanel();
    }
    showToast('Your moderator session has expired — please sign in again');
    if (typeof renderFeed === 'function') renderFeed();
    return true;
}

// ── One sign-in for moderators ────────────────────────────
// Moderators sign in with the same magic link as everyone else. Once a
// Supabase Auth session exists, moderator_login_from_auth() (see
// supabase/setup-moderator-auth-link.sql) checks the account's confirmed email
// against the moderators table and, if it matches, returns the same kind of
// moderator session token the old password login did, so every moderator RPC
// and edge function works unchanged.
//
// localStorage keys:
//   bwai-mod-known    email last confirmed to be a moderator (shows "Enter
//                     moderator mode" even after they switched it off)
//   bwai-mod-checked  email last asked about, so a non-moderator's browser
//                     asks the server once, not on every page load
//   bwai-mod-mode     'off' when the moderator chose "Exit moderator mode";
//                     stops it switching itself back on at the next load
//
// Admins also need an authenticator code every 12 hours (js/admin-code.js). Without one the
// server answers { code_needed: true } and no token.
function authEmail() {
    return (currentUser && !isModAsCommunityUser && currentUser.email || '').toLowerCase();
}

function canEnterModFromAuth() {
    const em = authEmail();
    return !!(authAccessToken && em && localStorage.getItem('bwai-mod-known') === em);
}

async function enterModFromAuth(opts = {}) {
    if (!authAccessToken || !authEmail()) return false;
    const call = () => fetch(`${SUPABASE_URL}/rest/v1/rpc/moderator_login_from_auth`, {
        method: 'POST',
        headers: {
            apikey: ANON_KEY,
            Authorization: `Bearer ${authAccessToken}`,
            'Content-Type': 'application/json',
        },
        body: '{}',
    });
    try {
        let res = await call();
        if (res.status === 401 && await refreshAuthToken()) res = await call();
        if (!res.ok) return false;
        const data = await res.json();
        localStorage.setItem('bwai-mod-checked', authEmail());
        if (data && data.code_needed) {
            // An admin whose authenticator code is missing or over 12 hours old. The server sends
            // no token. Keep "Enter moderator mode" on show, and ask for the code unless this is
            // the automatic try at page load (opts.prompt === false), which must not interrupt.
            localStorage.setItem('bwai-mod-known', authEmail());
            updateModUI();
            if (opts.prompt === false || !await AdminCode.ask()) return false;
            authAccessToken = localStorage.getItem('bwai-auth-token');
            authRefreshToken = localStorage.getItem('bwai-auth-refresh');
            return enterModFromAuth({ ...opts, prompt: false });
        }
        if (!data || !data.token) {
            localStorage.removeItem('bwai-mod-known');
            updateModUI();
            return false;
        }
        sessionStorage.setItem('bwai-mod-token', data.token);
        sessionStorage.setItem('bwai-mod-user', data.email);
        sessionStorage.setItem('bwai-mod-role', data.role);
        sessionStorage.setItem('bwai-mod-display-name', data.display_name || '');
        sessionStorage.setItem('bwai-mod-via', 'auth');
        localStorage.setItem('bwai-mod-known', authEmail());
        localStorage.removeItem('bwai-mod-mode');
        updateModUI();
        if (!opts.quiet) showToast(data.role === 'admin' ? 'Moderator mode on (admin)' : 'Moderator mode on');
        if (opts.render !== false && typeof renderFeed === 'function') renderFeed();
        return true;
    } catch (_) {
        return false;
    }
}

// Called once after sign-in is restored on page load (and after a magic-link
// sign-in). Turns moderator mode on for moderators unless they switched it
// off; asks the server at most once per email for everyone else.
async function maybeAutoEnterMod() {
    const em = authEmail();
    if (!em || !authAccessToken || isModLoggedIn()) { updateModUI(); return; }
    const known = localStorage.getItem('bwai-mod-known') === em;
    // 'off' only counts for an account known to be a moderator, since that is what shows "Enter
    // moderator mode". Signing in as someone else clears bwai-mod-known, and honoring 'off' after
    // that left the admin with no automatic entry and no button either.
    if (known && localStorage.getItem('bwai-mod-mode') === 'off') { updateModUI(); return; }
    const checked = localStorage.getItem('bwai-mod-checked') === em;
    if (known || !checked) await enterModFromAuth({ quiet: known, render: false, prompt: false });
    updateModUI();
}

// The moderator password login was retired on 2026-12-05 (moderator_login is
// no longer callable). Moderators sign in with the same email link as everyone
// else; this name is kept so older callers land on that sign-in instead.
function openModPasswordLogin() {
    if (authAccessToken && authEmail()) { enterModFromAuth(); return; }
    openUserLogin();
}

// The remote-support Tunnel tool (tools/BirdWatch.Tunnel) has no password to
// sign in with any more. It takes this moderator session token instead: the
// same one this page uses, good for 8 hours. Admins only, since only admins can
// open remote-support sessions.
async function copyTunnelToken() {
    const token = getModToken();
    if (!token || !isAdmin()) { showToast('Enter moderator mode as an admin first'); return; }
    try {
        await navigator.clipboard.writeText(token);
        showToast('Tunnel sign-in token copied. It works for up to 8 hours; treat it like a password.');
    } catch (e) {
        window.prompt('Copy this Tunnel sign-in token (works for up to 8 hours; treat it like a password):', token);
    }
}

// Bridge moderator/admin session into a community user so they
// can use life lists, comments, follow feeders, etc. without
// needing a separate magic-link sign-in.
function bridgeModAsCommunityUser(email, role, modId, displayName) {
    const label = role === 'admin' ? 'Admin' : 'Moderator';
    const name = (displayName && displayName.trim()) || `${label}: ${email.split('@')[0]}`;
    currentUser = { id: modId, email: email, role: 'moderator' };
    currentProfile = { id: modId, display_name: name, bio: '' };
    isModAsCommunityUser = true;
    updateCommunityUI();
}

function updateModUI() {
    const loggedIn = isModLoggedIn();
    const admin = isAdmin();
    // Navbar auth buttons
    const viaAuth = sessionStorage.getItem('bwai-mod-via') === 'auth';
    // "Enter moderator mode" only for a signed-in account known to be a
    // moderator; everyone else never sees moderator controls at all.
    document.getElementById('navbar-login-btn').style.display = (!loggedIn && canEnterModFromAuth()) ? '' : 'none';
    document.getElementById('navbar-logout-btn').style.display = loggedIn ? '' : 'none';
    // Reused slot: now "Copy Tunnel sign-in token", for admins only.
    document.getElementById('navbar-changepw-btn').style.display = (loggedIn && admin) ? '' : 'none';
    document.getElementById('navbar-admin-btn').style.display = (loggedIn && admin) ? '' : 'none';
    document.getElementById('navbar-flags-btn').style.display = loggedIn ? '' : 'none';
    document.getElementById('navbar-comments-history-btn').style.display = loggedIn ? '' : 'none';
    // Show logged-in user
    const userEl = document.getElementById('navbar-user');
    if (loggedIn) {
        const email = sessionStorage.getItem('bwai-mod-user');
        const role = sessionStorage.getItem('bwai-mod-role');
        const label = role === 'admin' ? 'Admin' : 'Moderator';
        userEl.textContent = `${label}: ${email}`;
        userEl.style.display = '';
    } else {
        userEl.style.display = 'none';
        userEl.textContent = '';
    }
}

function toggleModLogin() {
    if (isModLoggedIn()) {
        // Delete the session server-side, not just locally, so a token already
        // copied off the machine stops working the moment the mod signs out.
        const token = getModToken();
        if (token) {
            fetch(`${SUPABASE_URL}/rest/v1/rpc/moderator_logout`, {
                method: 'POST',
                headers: {
                    apikey: ANON_KEY,
                    Authorization: `Bearer ${ANON_KEY}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ p_token: token }),
            }).catch(() => {});
        }
        // With no sign-in behind it (another tab signed out), this is signing out, not a choice to
        // stay out of moderator mode next time.
        if (sessionStorage.getItem('bwai-mod-via') === 'auth' && authAccessToken) {
            localStorage.setItem('bwai-mod-mode', 'off');
        }
        clearModSession();
        updateModUI();
        showToast('Moderator mode off');
        renderFeed();
        return;
    }
    if (canEnterModFromAuth()) { enterModFromAuth(); return; }
    openModPasswordLogin();
}

function closeModLogin() {
    document.getElementById('mod-login-modal').classList.remove('open');
    document.getElementById('mod-login-error').style.display = 'none';
    document.getElementById('mod-username').value = '';
    document.getElementById('mod-password').value = '';
}

async function doModLogin() {
    const email = document.getElementById('mod-username').value.trim();
    const password = document.getElementById('mod-password').value;
    if (!email || !password) return;

    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/moderator_login`, {
            method: 'POST',
            headers: {
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ p_email: email, p_password: password }),
        });
        const data = await res.json();
        if (!data || !data.id || !data.token) {
            document.getElementById('mod-login-error').style.display = 'block';
            return;
        }
        // `password` goes out of scope with this function and is never stored.
        // Only the server-minted session token is kept.
        sessionStorage.setItem('bwai-mod-token', data.token);
        sessionStorage.setItem('bwai-mod-user', email);
        sessionStorage.setItem('bwai-mod-role', data.role);
        sessionStorage.setItem('bwai-mod-display-name', data.display_name || '');
        // Bridge: give moderators community user access automatically
        bridgeModAsCommunityUser(email, data.role, data.id, data.display_name);
        updateModUI();
        closeModLogin();
        showToast(`Logged in as ${data.role}: ${email}`);
        renderFeed();

        // Force password change if using a temporary password. The temp
        // password is handed straight to the modal in memory — it is needed one
        // more time, to prove ownership on the change, and then discarded.
        if (data.must_change_password) {
            showMustChangePassword(password);
        }
    } catch (err) {
        document.getElementById('mod-login-error').textContent = 'Login failed: ' + err.message;
        document.getElementById('mod-login-error').style.display = 'block';
    }
}

// Allow Enter key in login modal
document.getElementById('mod-password').addEventListener('keydown', e => {
    if (e.key === 'Enter') doModLogin();
});

// Close login modal on backdrop click
document.getElementById('mod-login-modal').addEventListener('click', e => {
    if (e.target.id === 'mod-login-modal') closeModLogin();
});

// ── Admin: manage moderators ─────────────────────────────
async function openAdminPanel() {
    if (!isAdmin()) return;
    document.getElementById('mod-admin-modal').classList.add('open');
    // The community roster wires itself up from community-communities.js — see
    // the navbar-admin-btn listener there. Deliberately NOT called from here:
    // doing so made a feature in one file depend on this file being the same
    // deployed version, and a CDN serving one fresh and one stale left the
    // section stuck on its placeholder.
    await refreshModUserList();
}

function closeAdminPanel() {
    document.getElementById('mod-admin-modal').classList.remove('open');
}

document.getElementById('mod-admin-modal').addEventListener('click', e => {
    if (e.target.id === 'mod-admin-modal') closeAdminPanel();
});

async function refreshModUserList() {
    const token = getModToken();
    const selfEmail = sessionStorage.getItem('bwai-mod-user');
    const list = document.getElementById('mod-user-list');
    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/moderator_list_users`, {
            method: 'POST',
            headers: {
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ p_token: token }),
        });
        if (!res.ok) {
            const e = await res.json().catch(() => ({}));
            throw new Error(e.message || e.hint || 'Failed to load');
        }
        const users = await res.json();
        if (!users || !users.length) {
            list.innerHTML = '<tr><td colspan="4" class="aa-empty">No moderators found.</td></tr>';
            return;
        }
        // One row per moderator (Site admin is a full page with tables now).
        list.innerHTML = users.map(u => `
            <tr>
                <td data-v="${esc(String(u.email).toLowerCase())}"><span class="aa-cust">${esc(u.email)}</span></td>
                <td data-v="${u.role === 'admin' ? 0 : 1}">${u.email !== selfEmail
                    // Changeable in place since 2026-12-20 ("provide the ability to change their
                    // moderator status"). Not on your own row: moderator_set_role refuses it, since
                    // demoting yourself would lock you out of this panel mid-session.
                    ? `<select class="mod-role-select" aria-label="Role for ${esc(u.email)}"
                               onchange="doAdminSetRole('${u.id}', '${escJs(u.email)}', this)" data-was="${esc(u.role)}">
                           <option value="moderator"${u.role === 'moderator' ? ' selected' : ''}>moderator</option>
                           <option value="admin"${u.role === 'admin' ? ' selected' : ''}>admin</option>
                       </select>`
                    : `<span class="mod-role-tag ${esc(u.role)}">${esc(u.role)}</span>`}</td>
                <td data-v="${u.created_at ? new Date(u.created_at).getTime() : 0}">${u.created_at ? new Date(u.created_at).toLocaleDateString() : ''}</td>
                <td class="aa-actions">${u.email !== selfEmail
                    ? `<button class="aa-btn small danger" onclick="doAdminRemoveUser('${u.id}', '${escJs(u.email)}')">Remove</button>`
                    : '<span class="aa-dim">you</span>'}</td>
            </tr>
        `).join('');
    } catch (err) {
        if (handleModSessionError(err)) return;
        list.innerHTML = `<tr><td colspan="4" class="aa-empty aa-error">Error: ${esc(err.message)}</td></tr>`;
    }
}

async function doAdminAddUser() {
    const token = getModToken();
    const newEmail = document.getElementById('mod-add-email').value.trim();
    const newRole = document.getElementById('mod-add-role').value;
    const statusEl = document.getElementById('mod-add-status');

    if (!newEmail) { showToast('Email address is required'); return; }

    statusEl.textContent = 'Sending invite...';
    statusEl.style.color = 'var(--color-gray-500)';
    statusEl.style.display = 'block';

    try {
        const functionsUrl = SUPABASE_URL.replace('.supabase.co', '.supabase.co/functions/v1');
        const res = await fetch(`${functionsUrl}/send-temp-password`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
            },
            body: JSON.stringify({
                action: 'invite',
                token,
                new_email: newEmail,
                new_role: newRole,
            }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to add user');

        document.getElementById('mod-add-email').value = '';
        if (data.email_sent) {
            statusEl.textContent = `Invite sent to ${newEmail}`;
            statusEl.style.color = '#2eaa4f';
        } else {
            statusEl.textContent = `User created but email could not be sent. Share temp password manually.`;
            statusEl.style.color = '#e6a817';
        }
        showToast(`Invited ${newRole}: ${newEmail}`);
        await refreshModUserList();
    } catch (err) {
        statusEl.textContent = 'Error: ' + err.message;
        statusEl.style.color = '#e74c3c';
        if (!handleModSessionError(err)) showToast('Error: ' + err.message);
    }
}

async function doAdminSetRole(targetId, targetName, sel) {
    const role = sel.value;
    if (!confirm(`Make ${targetName} ${role === 'admin' ? 'an admin' : 'a moderator'}?`)) {
        sel.value = sel.dataset.was;
        return;
    }
    sel.disabled = true;
    const { error } = await sbRpc('moderator_set_role',
        { p_token: getModToken(), p_target_id: targetId, p_role: role }, false);
    sel.disabled = false;
    if (error) {
        sel.value = sel.dataset.was;
        if (!handleModSessionError(error)) showToast('Error: ' + (error.message || 'Could not change the role'));
        return;
    }
    sel.dataset.was = role;
    showToast(`${targetName} is now ${role === 'admin' ? 'an admin' : 'a moderator'}`);
}

async function doAdminRemoveUser(targetId, targetName) {
    if (!confirm(`Remove moderator "${targetName}"?`)) return;
    const token = getModToken();

    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/moderator_remove_user`, {
            method: 'POST',
            headers: {
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                p_token: token,
                p_target_id: targetId,
            }),
        });
        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.message || 'Failed to remove user');
        }
        showToast(`Removed: ${targetName}`);
        await refreshModUserList();
    } catch (err) {
        if (!handleModSessionError(err)) showToast('Error: ' + err.message);
    }
}

// Pending media deletions for the currently open mod edit modal
let modEditDeletePhoto = false;
let modEditDeleteVideo = false;

// ── Caption re-burn state for the open mod edit modal ─────
//
// The photo carries its caption as burned-in pixels, so correcting the species
// in the database alone leaves the image contradicting the card it sits on. The
// source bitmap is loaded once when the modal opens and re-composed on every
// field change, which is why it's held here rather than re-fetched per redraw.
let modEditReburnSource = null;   // ImageBitmap / HTMLImageElement, or null
let modEditReburnRow    = null;   // the detection row the modal is editing
let modEditReburnBusy   = false;  // a load is in flight
let modEditReburnToken  = 0;      // guards against a slow load landing late

function modReburnEls() {
    return {
        wrap:    document.getElementById('mod-edit-reburn'),
        check:   document.getElementById('mod-edit-reburn-check'),
        preview: document.getElementById('mod-edit-reburn-preview'),
        canvas:  document.getElementById('mod-edit-reburn-canvas'),
        note:    document.getElementById('mod-edit-reburn-note'),
    };
}

function setModReburnNote(text, isError) {
    const { note } = modReburnEls();
    if (!note) return;
    note.textContent = text || '';
    note.classList.toggle('is-error', !!isError);
    note.style.display = text ? '' : 'none';
}

// Whether a re-burn should actually be attempted on save: the box is ticked,
// the source loaded, the photo isn't being deleted, and something in the
// caption actually changed.
function modReburnWanted() {
    const { check } = modReburnEls();
    if (!check || !check.checked) return false;
    if (modEditDeletePhoto || !modEditReburnSource || !modEditReburnRow) return false;
    const next = modReburnDraft();
    return next.species !== (modEditReburnRow.species || '')
        || next.rarity  !== (modEditReburnRow.rarity  || '');
}

// The row as the strip should read it after the edit — the pending form values
// folded onto the fields the strip also draws (time, confidence, temperature),
// which the edit never touches.
function modReburnDraft() {
    const selVal = document.getElementById('mod-edit-species-select').value;
    const species = (selVal === '__custom__'
        ? document.getElementById('mod-edit-species-custom').value
        : selVal).trim();
    return Object.assign({}, modEditReburnRow, {
        species: species,
        rarity:  document.getElementById('mod-edit-rarity').value,
    });
}

function refreshModReburnPreview() {
    const { check, preview, canvas } = modReburnEls();
    if (!check || !preview || !canvas) return;

    const show = check.checked && !modEditDeletePhoto && !!modEditReburnSource;
    preview.style.display = show ? '' : 'none';
    if (!show) return;

    try {
        window.bwOverlay.compose(modEditReburnSource, modReburnDraft(), canvas);
    } catch (err) {
        preview.style.display = 'none';
        setModReburnNote('Preview unavailable: ' + err.message, true);
    }
}

function onModReburnToggle() {
    refreshModReburnPreview();
    const { check } = modReburnEls();
    if (check && check.checked && !modEditReburnSource && !modEditReburnBusy) {
        // The box was re-ticked after a failed load — try once more.
        startModReburnLoad(modEditReburnRow);
    }
}

async function startModReburnLoad(d) {
    const { wrap, check } = modReburnEls();
    if (!wrap || !d || !d.image_url) return;

    // A stale cached copy of community.html can leave the overlay script out of
    // the page entirely; degrade to the plain species/rarity edit rather than
    // throwing on save.
    if (!window.bwOverlay) {
        wrap.style.display = 'none';
        return;
    }

    wrap.style.display = '';
    modEditReburnBusy = true;
    const token = ++modEditReburnToken;
    setModReburnNote('Loading photo…', false);

    try {
        const source = await window.bwOverlay.loadSource(d.image_url);
        if (token !== modEditReburnToken) return;   // modal moved on
        modEditReburnSource = source;
        setModReburnNote('', false);
        refreshModReburnPreview();
    } catch (err) {
        if (token !== modEditReburnToken) return;
        modEditReburnSource = null;
        if (check) check.checked = false;
        refreshModReburnPreview();
        setModReburnNote('Could not read the photo, so its caption can\'t be updated. '
            + 'The species and rarity edit will still save.', true);
    } finally {
        if (token === modEditReburnToken) modEditReburnBusy = false;
    }
}

// ── Species roster for the edit dialog ──────────────────────
//
// The dialog used to offer only the species in allDetections. That array is
// whatever the feed has loaded, and when the feed is filtered to one species
// it holds nothing else, which is exactly when a moderator is correcting a
// misidentification and needs the other choices. The fix offers what is to
// hand at once, then fills in every species ever recorded.
//
// The all-time list is a promise, not an array, so two dialogs opened before
// the first fetch lands share one request instead of starting a second one.
// It is never period-bound, unlike the feed's own roster: the right species
// for a detection does not depend on which week the feed happens to show.
let modEditAllSpeciesPromise = null;

// Called beside invalidateDropdownCache() after a moderator edit or delete.
// An edit can introduce a species or remove the last detection of one, so a
// cached list would be wrong in both directions.
function invalidateModEditSpeciesCache() {
    modEditAllSpeciesPromise = null;
}

function fetchModEditAllSpecies() {
    if (!modEditAllSpeciesPromise) {
        modEditAllSpeciesPromise = fetchAllRows(
            `${SUPABASE_URL}/rest/v1/community_detections?select=species&order=species`,
            sbAuthed())
            .then(rows => {
                if (!rows) throw new Error('species list unavailable');
                return [...new Set(rows.map(r => r.species).filter(Boolean))];
            })
            .catch(err => {
                // Don't cache a failure: the next dialog should try again rather
                // than be stuck with the short list for the rest of the visit.
                modEditAllSpeciesPromise = null;
                throw err;
            });
    }
    return modEditAllSpeciesPromise;
}

// What can be offered without waiting: the species loaded into the feed, plus
// the feed filter's roster, which loadAllDropdownOptions builds from every
// detection in the period and so is not narrowed by the species filter itself.
function modEditImmediateSpecies() {
    const out = allDetections.map(x => x.species);
    const filterSel = document.getElementById('species-filter');
    if (filterSel) {
        for (const opt of filterSel.options) out.push(opt.value);  // "" = All species
    }
    return out;
}

// (Re)builds the select's options. On a refill the moderator may already have
// picked something, so the current pick wins over the detection's species:
// a list that grows under their cursor must not undo the choice they made.
function fillModEditSpecies(sources, ownSpecies, isRefill) {
    const sel = document.getElementById('mod-edit-species-select');
    const customInput = document.getElementById('mod-edit-species-custom');
    // The detection's own species is always offered, so a record whose species
    // nothing else shares opens on its name rather than on "Other".
    const list = [...new Set([...sources, ownSpecies].filter(Boolean))].sort();
    const keep = isRefill ? sel.value : null;
    sel.innerHTML = list.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('') +
        '<option value="__custom__">Other (type manually)…</option>';
    if (isRefill) {
        // Every value the select held is in the new list or is __custom__, and
        // the custom input is left exactly as it was, typed text included.
        sel.value = keep;
        return;
    }
    if (ownSpecies) {
        sel.value = ownSpecies;
        customInput.style.display = 'none';
        customInput.value = '';
    } else {
        sel.value = '__custom__';
        customInput.style.display = '';
        customInput.value = '';
    }
}

function openModEdit(detectionId) {
    const d = allDetections.find(x => String(x.id) === String(detectionId));
    if (!d) return;
    fillModEditSpecies(modEditImmediateSpecies(), d.species, false);
    // Fire-and-forget: the dialog is usable on the short list straight away.
    // The full list is applied only if this same detection's dialog is still
    // open when it lands; otherwise the next openModEdit picks it up from the
    // cache anyway.
    fetchModEditAllSpecies().then(all => {
        const modal = document.getElementById('mod-edit-modal');
        if (!modal.classList.contains('open')) return;
        if (document.getElementById('mod-edit-id').value !== String(d.id)) return;
        fillModEditSpecies([...modEditImmediateSpecies(), ...all], d.species, true);
    }).catch(() => { /* the immediate list stays; Other still covers the rest */ });
    document.getElementById('mod-edit-id').value = d.id;
    document.getElementById('mod-edit-rarity').value = d.rarity || 'Common';

    // Reset pending media deletions
    modEditDeletePhoto = false;
    modEditDeleteVideo = false;

    // Reset caption re-burn state. Bumping the token first means a load still
    // in flight from a previously opened detection can't paint over this one.
    modEditReburnToken++;
    modEditReburnSource = null;
    modEditReburnBusy   = false;
    modEditReburnRow    = d;
    const reburnEls = modReburnEls();
    if (reburnEls.wrap) reburnEls.wrap.style.display = 'none';
    if (reburnEls.check) reburnEls.check.checked = true;
    if (reburnEls.preview) reburnEls.preview.style.display = 'none';
    setModReburnNote('', false);

    // Photo section
    const photoRow    = document.getElementById('mod-edit-photo-row');
    const photoThumb  = document.getElementById('mod-edit-photo-thumb');
    const photoDel    = document.getElementById('mod-edit-photo-del');
    const photoMarked = document.getElementById('mod-edit-photo-marked');
    if (d.image_url) {
        photoRow.style.display = '';
        photoThumb.src = d.image_url;
        photoDel.parentElement.style.display = '';
        photoMarked.style.display = 'none';
        // Fire-and-forget: the modal opens immediately and the preview fills in.
        startModReburnLoad(d);
    } else {
        photoRow.style.display = 'none';
    }

    // Video section
    const videoRow    = document.getElementById('mod-edit-video-row');
    const videoLink   = document.getElementById('mod-edit-video-link');
    const videoDel    = document.getElementById('mod-edit-video-del');
    const videoMarked = document.getElementById('mod-edit-video-marked');
    if (d.video_url) {
        videoRow.style.display = '';
        videoLink.href = d.video_url;
        videoLink.setAttribute('data-video-play', d.video_url);
        videoDel.parentElement.style.display = '';
        videoMarked.style.display = 'none';
    } else {
        videoRow.style.display = 'none';
    }

    document.getElementById('mod-edit-modal').classList.add('open');
}

function toggleModDeleteMedia(kind) {
    if (kind === 'photo') {
        modEditDeletePhoto = !modEditDeletePhoto;
        const preview = document.getElementById('mod-edit-photo-del').parentElement;
        const marked  = document.getElementById('mod-edit-photo-marked');
        preview.style.display = modEditDeletePhoto ? 'none' : '';
        marked.style.display  = modEditDeletePhoto ? '' : 'none';
        // No point re-burning a caption onto a photo that's about to be deleted.
        const reburn = modReburnEls();
        if (reburn.wrap) {
            reburn.wrap.style.display =
                (modEditDeletePhoto || !modEditReburnRow || !modEditReburnRow.image_url) ? 'none' : '';
        }
        refreshModReburnPreview();
    } else if (kind === 'video') {
        modEditDeleteVideo = !modEditDeleteVideo;
        const preview = document.getElementById('mod-edit-video-del').parentElement;
        const marked  = document.getElementById('mod-edit-video-marked');
        preview.style.display = modEditDeleteVideo ? 'none' : '';
        marked.style.display  = modEditDeleteVideo ? '' : 'none';
    }
}

document.getElementById('mod-edit-species-select').addEventListener('change', function() {
    const customInput = document.getElementById('mod-edit-species-custom');
    if (this.value === '__custom__') {
        customInput.style.display = '';
        customInput.focus();
    } else {
        customInput.style.display = 'none';
        customInput.value = '';
    }
    refreshModReburnPreview();
});

// Keep the caption preview in step with the form. 'input' on the custom field so
// the strip tracks typing rather than waiting for a blur.
document.getElementById('mod-edit-species-custom').addEventListener('input', refreshModReburnPreview);
document.getElementById('mod-edit-rarity').addEventListener('change', refreshModReburnPreview);

function closeModEdit() {
    document.getElementById('mod-edit-modal').classList.remove('open');
    // A full-resolution ImageBitmap is real memory; a moderator working through
    // a dozen corrections shouldn't accumulate them.
    modEditReburnToken++;
    if (modEditReburnSource && typeof modEditReburnSource.close === 'function') {
        modEditReburnSource.close();
    }
    modEditReburnSource = null;
    modEditReburnRow    = null;
}

document.getElementById('mod-edit-modal').addEventListener('click', e => {
    if (e.target.id === 'mod-edit-modal') closeModEdit();
});

async function doModSave() {
    const token = getModToken();
    const detectionId = document.getElementById('mod-edit-id').value;
    const selVal = document.getElementById('mod-edit-species-select').value;
    const species = (selVal === '__custom__'
        ? document.getElementById('mod-edit-species-custom').value
        : selVal).trim();
    const rarity = document.getElementById('mod-edit-rarity').value;

    if (!species) { showToast('Species name is required'); return; }

    // When media is being deleted we go through the edge function so that
    // the files are also removed from Supabase Storage. Otherwise we call
    // the RPC directly (cheaper, no edge-function round trip).
    const deletingMedia = modEditDeletePhoto || modEditDeleteVideo;

    // A caption re-burn also has to go through the edge function: storage RLS is
    // insert-only for the anon key and community_detections.image_url isn't
    // writable by it either, so only the service role can land the new object
    // and repoint the row at it.
    let reburn = null;
    if (modReburnWanted()) {
        try {
            const canvas = window.bwOverlay.compose(modEditReburnSource, modReburnDraft());
            const encoded = await window.bwOverlay.encodeBase64(canvas);
            // Edge functions accept a few MB of body; a snapshot that re-encodes
            // past this is not a snapshot, and silently truncating would be worse
            // than saving the text edit alone.
            if (encoded.byteLength > 6 * 1024 * 1024) {
                showToast('Photo too large to re-caption — saving the species change only');
            } else {
                reburn = encoded;
            }
        } catch (err) {
            showToast('Could not re-caption the photo — saving the species change only');
        }
    }

    try {
        let res;
        if (deletingMedia || reburn) {
            const functionsUrl = SUPABASE_URL.replace('.supabase.co', '.supabase.co/functions/v1');
            res = await fetch(`${functionsUrl}/moderator-delete-media`, {
                method: 'POST',
                headers: {
                    apikey: ANON_KEY,
                    Authorization: `Bearer ${ANON_KEY}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    action: 'update',
                    token,
                    detection_id: detectionId,
                    species,
                    rarity,
                    delete_image: modEditDeletePhoto,
                    delete_video: modEditDeleteVideo,
                    image_b64: reburn ? reburn.base64 : undefined,
                }),
            });
        } else {
            res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/moderator_update_detection`, {
                method: 'POST',
                headers: {
                    apikey: ANON_KEY,
                    Authorization: `Bearer ${ANON_KEY}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    p_token: token,
                    p_detection_id: detectionId,
                    p_species: species,
                    p_rarity: rarity,
                }),
            });
        }
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || err.message || 'Update failed');
        }
        // The RPC path answers with a bare `true` (or nothing at all); only the
        // edge function returns an object, so normalise before reading fields.
        const parsed = await res.json().catch(() => null);
        const result = (parsed && typeof parsed === 'object') ? parsed : {};
        // Update local data
        const d = allDetections.find(x => String(x.id) === String(detectionId));
        const oldSpecies = d?.species;
        if (d) {
            if (d.species !== species) {
                // As detection_id_guard does it: a moderator's name is settled.
                d.ai_confidence = d.ai_species ? d.ai_confidence : d.confidence;
                d.ai_species = d.ai_species || d.species;
                d.corrected_by = 'moderator';
                if (d.ai_species === species) d.ai_species = d.corrected_by = null;
                d.id_pending = false;
            }
            d.species = species;
            d.rarity = rarity;
            if (modEditDeletePhoto) d.image_url = null;
            if (modEditDeleteVideo) d.video_url = null;
            // Deliberately NOT pointing the row at the bytes we just uploaded.
            // Showing the corrected pixels from memory made a failed persist look
            // like a success: the thumbnail rendered from the in-memory blob while
            // the detail modal read the refreshed row and showed the old caption.
            // What's on screen should be what's stored, even if that costs a
            // moment of the old caption until loadFeed() lands.
        }

        // A re-burn was asked for but didn't stick. Report the reason in the
        // modal rather than a toast that vanishes, and leave the modal open so
        // it can actually be read and acted on.
        let reburnFailed = false;
        if (reburn) {
            if (result.image_updated) {
                setModReburnNote('', false);
            } else if (!('image_updated' in result)) {
                reburnFailed = true;
                setModReburnNote('Species and rarity were saved, but this site\'s backend '
                    + 'doesn\'t support caption updates yet — the moderator-delete-media '
                    + 'function needs to be redeployed.', true);
            } else {
                reburnFailed = true;
                setModReburnNote('Species and rarity were saved, but the photo caption was not '
                    + 'updated: ' + (result.image_error || 'reason unknown') + '.', true);
            }
        }

        if (!reburnFailed) closeModEdit();
        // If the species filter was pinned to the old (wrong) species, the
        // correction would leave zero matches and strand the feed in a "No
        // detections match your filters" state. Clear the filter so the mod
        // sees their correction immediately.
        if (oldSpecies && selectedSpecies === oldSpecies && oldSpecies !== species) {
            selectedSpecies = '';
            const specSel = document.getElementById('species-filter');
            if (specSel) specSel.value = '';
        }
        renderFeed();
        showToast(deletingMedia ? 'Detection updated (media removed)'
            : reburnFailed     ? 'Detection updated — but see the note about the photo'
            : (reburn && result.image_updated) ? 'Detection updated (photo re-captioned)'
                                              : 'Detection updated');
        // Refresh from server so dropdowns and counts reconcile with the edit.
        // The edit can rename a species, so the cached roster has to go too.
        if (typeof invalidateDropdownCache === 'function') invalidateDropdownCache();
        invalidateModEditSpeciesCache();
        loadFeed();
    } catch (err) {
        if (!handleModSessionError(err)) showToast('Error: ' + err.message);
    }
}

// ── Moderator multi-select delete ─────────────────────────
// "☑ Select" on a card's moderator actions turns on select mode: every card gets a checkbox and a
// bar pinned to the bottom of the screen deletes the selection in one go, through the same
// moderator-delete-media edge function as a single delete (so photos, videos and songs leave
// storage with their rows). Three at a time; whatever fails stays selected for another try.
let modSelecting = false;
const modSelected = new Set();

function startModSelect(firstId) {
    modSelecting = true;
    modSelected.clear();
    if (firstId) modSelected.add(String(firstId));
    renderFeed();
    renderModSelectBar();
}
function stopModSelect() {
    modSelecting = false;
    modSelected.clear();
    renderFeed();
    renderModSelectBar();
}
function toggleModSelect(id, on) {
    id = String(id);
    if (on) modSelected.add(id); else modSelected.delete(id);
    document.querySelector(`.card[data-id="${CSS.escape(id)}"]`)?.classList.toggle('card-mod-selected', on);
    renderModSelectBar();
}
function modSelectAllShown() {
    document.querySelectorAll('#feed-view .card[data-id]').forEach(c => modSelected.add(c.dataset.id));
    renderFeed();
    renderModSelectBar();
}
function modSelectHtml(d) {
    if (!modSelecting || !isModLoggedIn()) return '';
    const on = modSelected.has(String(d.id));
    return `<label class="mod-select" title="Select for delete"><input type="checkbox"${on ? ' checked' : ''} `
         + `onchange="toggleModSelect('${escJs(String(d.id))}', this.checked)" aria-label="Select ${esc(d.species)}"></label>`;
}
function renderModSelectBar() {
    let bar = document.getElementById('mod-select-bar');
    if (!modSelecting) { if (bar) bar.remove(); return; }
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'mod-select-bar';
        bar.setAttribute('role', 'toolbar');
        document.body.appendChild(bar);
    }
    const n = modSelected.size;
    bar.innerHTML = `<span class="mod-select-count">${n} selected</span>`
        + `<button onclick="modSelectAllShown()">Select all shown</button>`
        + `<button onclick="modSelected.clear(); renderFeed(); renderModSelectBar();"${n ? '' : ' disabled'}>Clear</button>`
        + `<button class="mod-delete-btn" onclick="deleteModSelected()"${n ? '' : ' disabled'}>🗑️ Delete ${n} selected</button>`
        + `<button onclick="stopModSelect()">Done</button>`;
}

// One detection through the edge function. Throws on failure.
async function modDeleteOne(detectionId, token) {
    const functionsUrl = SUPABASE_URL.replace('.supabase.co', '.supabase.co/functions/v1');
    const res = await fetch(`${functionsUrl}/moderator-delete-media`, {
        method: 'POST',
        headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', token, detection_id: detectionId }),
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || 'Delete failed');
    }
}

async function deleteModSelected() {
    const ids = [...modSelected];
    if (!ids.length) return;
    if (!confirm(`Delete ${ids.length} detection${ids.length === 1 ? '' : 's'}?\nTheir photos, videos and recordings are removed too. This cannot be undone.`)) return;
    const token = getModToken();
    const bar = document.getElementById('mod-select-bar');
    let done = 0, failed = 0, lastErr = null;
    const queue = ids.slice();
    async function worker() {
        while (queue.length) {
            const id = queue.shift();
            try {
                await modDeleteOne(id, token);
                done++;
                modSelected.delete(id);
                allDetections = allDetections.filter(x => String(x.id) !== String(id));
                if (typeof serverTotal === 'number' && serverTotal > 0) serverTotal--;
            } catch (err) {
                failed++; lastErr = err;
            }
            if (bar) bar.querySelector('.mod-select-count').textContent = `Deleting… ${done + failed} of ${ids.length}`;
        }
    }
    await Promise.all([worker(), worker(), worker()]);
    if (typeof invalidateDropdownCache === 'function') invalidateDropdownCache();
    invalidateModEditSpeciesCache();
    if (failed && lastErr && handleModSessionError(lastErr)) return;
    if (!failed) modSelecting = false;
    renderFeed();
    renderModSelectBar();
    showToast(failed ? `Deleted ${done}; ${failed} failed (still selected): ${lastErr?.message || ''}` : `Deleted ${done} detection${done === 1 ? '' : 's'}`);
}

async function confirmModDelete(detectionId) {
    const d = allDetections.find(x => String(x.id) === String(detectionId));
    if (!d) return;
    if (!confirm(`Delete detection of "${d.species}"?\nThis cannot be undone.`)) return;

    const token = getModToken();
    try {
        // Always route through the edge function so any attached photo /
        // video files are also removed from Supabase Storage, not just
        // the DB row.
        const functionsUrl = SUPABASE_URL.replace('.supabase.co', '.supabase.co/functions/v1');
        const res = await fetch(`${functionsUrl}/moderator-delete-media`, {
            method: 'POST',
            headers: {
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                action: 'delete',
                token,
                detection_id: detectionId,
            }),
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || err.message || 'Delete failed');
        }
        // Remove from local data. Keep serverTotal in step so the next
        // incremental poll doesn't read the missing row as "something changed
        // underneath us" and fall back to a full reload.
        allDetections = allDetections.filter(x => String(x.id) !== String(detectionId));
        if (typeof serverTotal === 'number' && serverTotal > 0) serverTotal--;
        if (typeof invalidateDropdownCache === 'function') invalidateDropdownCache();
        invalidateModEditSpeciesCache();
        renderFeed();
        showToast('Detection deleted');
    } catch (err) {
        if (!handleModSessionError(err)) showToast('Error: ' + err.message);
    }
}

// Moderator-only: delete a community feeder row and every community_detection that
// referenced it (including the photos/videos in storage). Used to clean up the
// duplicate feeders that accumulated before the activation-key feeder identity
// (a config reset used to spawn a fresh device key, and the old feeder row
// stayed in the table with its display_name).
//
// Routes through the same moderator-delete-media edge function as the
// per-detection delete: the function validates moderator credentials, fetches
// the feeder's detections so it can remove the storage files, then calls the
// `moderator_delete_feeder` RPC to remove the rows in a single transaction.
async function confirmModDeleteFeeder(btn) {
    const feederId   = btn && btn.dataset ? btn.dataset.feederId   : '';
    const displayName = btn && btn.dataset ? btn.dataset.feederName : 'Unnamed feeder';
    if (!feederId) return;
    if (!confirm(`Delete the feeder "${displayName}"?\n\nThis also removes every community detection (and its photo / video) that was shared by this feeder. It cannot be undone.`)) return;

    const token = getModToken();
    try {
        const functionsUrl = SUPABASE_URL.replace('.supabase.co', '.supabase.co/functions/v1');
        const res = await fetch(`${functionsUrl}/moderator-delete-media`, {
            method: 'POST',
            headers: {
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                action:    'delete_feeder',
                token,
                feeder_id: feederId,
            }),
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || err.message || 'Delete failed');
        }
        const result = await res.json().catch(() => ({}));
        // Reflect the deletion locally so the card disappears immediately. Both id
        // shapes can appear depending on how the feeder_status view is built.
        if (typeof allFeeders !== 'undefined') {
            allFeeders = allFeeders.filter(x => String(x.id || x.feeder_id) !== String(feederId));
        }
        // Also drop any cached detections that referenced this feeder so the Feed
        // tab doesn't keep showing them until the next refresh.
        if (typeof allDetections !== 'undefined') {
            allDetections = allDetections.filter(x => String(x.feeder_id) !== String(feederId));
        }
        if (typeof renderFeeders === 'function') renderFeeders();
        if (typeof renderFeed === 'function') renderFeed();
        const detCount = result && typeof result.detections_deleted === 'number'
            ? `, ${result.detections_deleted} detection${result.detections_deleted === 1 ? '' : 's'} removed`
            : '';
        showToast(`Feeder "${displayName}" deleted${detCount}.`);
    } catch (err) {
        if (!handleModSessionError(err)) showToast('Error: ' + err.message);
    }
}

// Moderator-only: consolidate two duplicate feeder rows into one. The user
// picked a source row from a feeder card; this opens a modal to choose the
// target (any other feeder), then routes through the same
// moderator-delete-media edge function (action="merge_feeder") which calls
// the `moderator_merge_feeder` RPC. The RPC reassigns every detection's
// feeder_id from source → target and deletes the now-empty source row.
// Storage objects are not touched — every detection's image/video URL still
// points at the right blob after the foreign-key swap.

// Cache of feeder_id → detection-count, populated lazily the first time a
// merge modal is opened (and refreshed whenever a merge succeeds so the
// next open shows updated numbers). Counted client-side rather than via a
// SQL view because feeder_status is deployed manually in Supabase and we
// don't want a separate deploy step just to add this.
let _feederDetectionCounts = null;

async function loadFeederDetectionCounts(force) {
    if (_feederDetectionCounts && !force) return _feederDetectionCounts;
    try {
        // `limit=50000` was a no-op against the 1000-row response cap, so these
        // per-feeder totals only ever counted the first 1000 detections — they
        // summed to 1000 against a table of 9,376.
        const rows = await fetchAllRows(
            `${SUPABASE_URL}/rest/v1/community_detections?select=feeder_id&order=id`, false);
        if (!rows) return new Map();
        const counts = new Map();
        rows.forEach(r => {
            if (!r.feeder_id) return;
            counts.set(r.feeder_id, (counts.get(r.feeder_id) || 0) + 1);
        });
        _feederDetectionCounts = counts;
        return counts;
    } catch {
        return new Map();
    }
}

// Format the metadata strip for the source / target preview cards. Pulls
// state, heartbeat age, and detection count via the same helpers the
// Feeders tab uses, plus the last 6 hex chars of the UUID so that two
// rows sharing a display_name are still visually distinguishable.
function formatMergeFeederPreviewHtml(f, count) {
    const id = String(f.id || f.feeder_id || '');
    const tail = id.replace(/-/g, '').slice(-6);
    const state = (typeof feederState === 'function') ? feederState(f) : 'offline';
    const stateLabel = state === 'monitoring' ? 'Monitoring'
                     : state === 'idle'       ? 'Idle'
                                              : 'Offline';
    const heartbeat = (typeof fmtFeederHeartbeat === 'function')
        ? fmtFeederHeartbeat(f)
        : 'Unknown';
    const countTxt = (typeof count === 'number')
        ? `<span class="mmf-count">${count} detection${count === 1 ? '' : 's'}</span>`
        : `<span class="mmf-count">counting…</span>`;
    const version = f.app_version ? `<span>v${esc(f.app_version)}</span>` : '';
    return `
        <div class="mmf-name">${esc(f.display_name || 'Unnamed feeder')}</div>
        <div class="mmf-meta">
            <span class="feeder-state-pill ${state}">${stateLabel}</span>
            <span>${esc(heartbeat)}</span>
            ${countTxt}
            ${version}
            ${tail ? `<span class="mmf-id" title="${esc(id)}">id …${esc(tail)}</span>` : ''}
        </div>`;
}

// Build a one-line text label for a <select> <option>. Plain text only —
// HTML inside <option> isn't rendered cross-browser — so we use a · bullet
// to separate fields.
function formatMergeFeederOptionText(f, count) {
    const id = String(f.id || f.feeder_id || '');
    const tail = id.replace(/-/g, '').slice(-6);
    const state = (typeof feederState === 'function') ? feederState(f) : 'offline';
    const stateLabel = state === 'monitoring' ? 'Online'
                     : state === 'idle'       ? 'Idle'
                                              : 'Offline';
    const heartbeat = (typeof fmtFeederHeartbeat === 'function')
        ? fmtFeederHeartbeat(f)
        : '';
    const countTxt = (typeof count === 'number')
        ? `${count} detection${count === 1 ? '' : 's'}`
        : 'counting…';
    const parts = [
        f.display_name || 'Unnamed feeder',
        `${stateLabel}${heartbeat ? ' (' + heartbeat + ')' : ''}`,
        countTxt,
    ];
    if (tail) parts.push(`id …${tail}`);
    return parts.filter(Boolean).join(' · ');
}

function openModMergeFeeder(btn) {
    const sourceId   = btn && btn.dataset ? btn.dataset.feederId   : '';
    const sourceName = btn && btn.dataset ? btn.dataset.feederName : 'Unnamed feeder';
    if (!sourceId) return;

    const modal      = document.getElementById('mod-merge-feeder-modal');
    const sourceEl   = document.getElementById('mod-merge-feeder-source');
    const targetSel  = document.getElementById('mod-merge-feeder-target');
    const targetPrev = document.getElementById('mod-merge-feeder-target-preview');
    const errorEl    = document.getElementById('mod-merge-feeder-error');

    errorEl.style.display = 'none';
    targetPrev.style.display = 'none';
    targetPrev.innerHTML = '';

    // Look up the source feeder row so we can render its full metadata
    // strip. If allFeeders is somehow empty (e.g. cache cleared between
    // card click and modal open), synthesize a minimal record from the
    // button's data attributes so the modal at least shows a name.
    const all = (typeof allFeeders !== 'undefined') ? allFeeders : [];
    const sourceFeeder = all.find(f => String(f.id || f.feeder_id) === String(sourceId))
        || { id: sourceId, display_name: sourceName };
    sourceEl.dataset.feederId   = sourceId;
    sourceEl.dataset.feederName = sourceFeeder.display_name || sourceName;
    sourceEl.innerHTML = formatMergeFeederPreviewHtml(sourceFeeder, undefined);

    // Populate target dropdown with every other feeder, alphabetized then
    // (within the same name) by recency so the live row floats above the
    // stale one. Counts are filled in once the count fetch resolves.
    const others = all
        .filter(f => String(f.id || f.feeder_id) !== String(sourceId))
        .sort((a, b) => {
            const cmp = (a.display_name || '').localeCompare(b.display_name || '');
            if (cmp !== 0) return cmp;
            return (typeof feederAgeMs === 'function')
                ? feederAgeMs(a) - feederAgeMs(b)
                : 0;
        });

    if (!others.length) {
        targetSel.innerHTML = '<option value="">No other feeders available</option>';
        targetSel.disabled = true;
    } else {
        targetSel.innerHTML = '<option value="">Choose a target feeder…</option>' +
            others.map(f => {
                const id   = f.id || f.feeder_id;
                return `<option value="${esc(id)}">${esc(formatMergeFeederOptionText(f, undefined))}</option>`;
            }).join('');
        targetSel.disabled = false;
        targetSel.value = '';
    }

    modal.style.display = 'flex';

    // Async: fetch detection counts, then enrich both the source card and
    // every dropdown option. Done after the modal is visible so it opens
    // instantly even on a slow connection — the counts just fade in.
    loadFeederDetectionCounts().then(counts => {
        const stillOpen = document.getElementById('mod-merge-feeder-modal').style.display !== 'none';
        const stillSameSource = sourceEl.dataset.feederId === sourceId;
        if (!stillOpen || !stillSameSource) return;

        const srcCount = counts.get(sourceId) || 0;
        sourceEl.innerHTML = formatMergeFeederPreviewHtml(sourceFeeder, srcCount);

        if (!others.length) return;
        const prevValue = targetSel.value;
        targetSel.innerHTML = '<option value="">Choose a target feeder…</option>' +
            others.map(f => {
                const id    = f.id || f.feeder_id;
                const count = counts.get(String(id)) || 0;
                return `<option value="${esc(id)}">${esc(formatMergeFeederOptionText(f, count))}</option>`;
            }).join('');
        targetSel.value = prevValue;
        // If a target was already picked, refresh its preview card too.
        if (prevValue) renderModMergeTargetPreview();
    });
}

// Re-render the target preview card whenever the dropdown selection changes
// so the moderator can compare source vs. target side-by-side before
// hitting Merge. Wired up via the <select onchange> below.
function renderModMergeTargetPreview() {
    const targetSel  = document.getElementById('mod-merge-feeder-target');
    const targetPrev = document.getElementById('mod-merge-feeder-target-preview');
    const targetId = targetSel.value || '';
    if (!targetId) {
        targetPrev.style.display = 'none';
        targetPrev.innerHTML = '';
        return;
    }
    const all = (typeof allFeeders !== 'undefined') ? allFeeders : [];
    const f = all.find(x => String(x.id || x.feeder_id) === String(targetId));
    if (!f) {
        targetPrev.style.display = 'none';
        return;
    }
    const counts = _feederDetectionCounts;
    const count = counts ? (counts.get(String(targetId)) || 0) : undefined;
    targetPrev.innerHTML = formatMergeFeederPreviewHtml(f, count);
    targetPrev.style.display = '';
}

function closeModMergeFeeder() {
    const modal = document.getElementById('mod-merge-feeder-modal');
    if (modal) modal.style.display = 'none';
}

// Click-outside-to-close on the merge modal backdrop. The inner box stops
// propagation by virtue of being a child — clicks on it bubble up with the
// box's id, not the modal's, so the equality check below only fires on the
// dim overlay.
document.getElementById('mod-merge-feeder-modal').addEventListener('click', e => {
    if (e.target.id === 'mod-merge-feeder-modal') closeModMergeFeeder();
});

// Render the target preview whenever the dropdown changes.
document.getElementById('mod-merge-feeder-target').addEventListener('change', renderModMergeTargetPreview);

async function doModMergeFeeder() {
    const sourceEl  = document.getElementById('mod-merge-feeder-source');
    const targetSel = document.getElementById('mod-merge-feeder-target');
    const errorEl   = document.getElementById('mod-merge-feeder-error');

    const sourceId   = sourceEl.dataset.feederId   || '';
    const sourceName = sourceEl.dataset.feederName || 'source feeder';
    const targetId   = targetSel.value || '';
    const targetName = targetSel.selectedIndex > 0
        ? targetSel.options[targetSel.selectedIndex].textContent
        : '';

    errorEl.style.display = 'none';

    if (!sourceId || !targetId) {
        errorEl.textContent = 'Pick a target feeder to merge into.';
        errorEl.style.display = 'block';
        return;
    }
    if (sourceId === targetId) {
        errorEl.textContent = "Source and target can't be the same feeder.";
        errorEl.style.display = 'block';
        return;
    }

    if (!confirm(`Move every detection from "${sourceName}" into "${targetName}", then delete "${sourceName}"?\n\nThis cannot be undone.`)) {
        return;
    }

    const token = getModToken();
    try {
        const functionsUrl = SUPABASE_URL.replace('.supabase.co', '.supabase.co/functions/v1');
        const res = await fetch(`${functionsUrl}/moderator-delete-media`, {
            method: 'POST',
            headers: {
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                action:            'merge_feeder',
                token,
                source_feeder_id:  sourceId,
                target_feeder_id:  targetId,
            }),
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || err.message || 'Merge failed');
        }
        const result = await res.json().catch(() => ({}));

        // Reflect the merge locally so the Feeders grid and the cached
        // Feed update immediately — no need to wait for the next refresh.
        // Drop the source row, then rewrite every cached detection that
        // pointed at it so the feed/feeder dropdowns stop showing the
        // ghost name. Both id shapes can appear on the feeder_status view.
        if (typeof allFeeders !== 'undefined') {
            allFeeders = allFeeders.filter(x => String(x.id || x.feeder_id) !== String(sourceId));
        }
        if (typeof allDetections !== 'undefined') {
            allDetections.forEach(x => {
                if (String(x.feeder_id) === String(sourceId)) {
                    x.feeder_id = targetId;
                    if (x.feeders) x.feeders.display_name = targetName;
                }
            });
        }
        if (typeof renderFeeders === 'function') renderFeeders();
        if (typeof renderFeed     === 'function') renderFeed();

        // Invalidate the cached counts so the next merge modal open reflects
        // the post-merge totals instead of stale per-feeder numbers.
        _feederDetectionCounts = null;

        const moved = result && typeof result.detections_moved === 'number'
            ? result.detections_moved
            : 0;
        const movedLabel = moved
            ? `, ${moved} detection${moved === 1 ? '' : 's'} moved`
            : '';
        showToast(`Merged "${sourceName}" into "${targetName}"${movedLabel}.`);
        closeModMergeFeeder();
    } catch (err) {
        if (handleModSessionError(err)) { closeModMergeFeeder(); return; }
        errorEl.textContent = 'Error: ' + err.message;
        errorEl.style.display = 'block';
    }
}

// ── Forgot password ────────────────────────────────────────
function showForgotPassword() {
    closeModLogin();
    document.getElementById('mod-forgot-modal').style.display = 'flex';
    document.getElementById('mod-forgot-email').focus();
}

function closeForgotPassword() {
    document.getElementById('mod-forgot-modal').style.display = 'none';
    document.getElementById('mod-forgot-error').style.display = 'none';
    document.getElementById('mod-forgot-success').style.display = 'none';
    document.getElementById('mod-forgot-email').value = '';
}

document.getElementById('mod-forgot-modal').addEventListener('click', e => {
    if (e.target.id === 'mod-forgot-modal') closeForgotPassword();
});

document.getElementById('mod-forgot-email').addEventListener('keydown', e => {
    if (e.key === 'Enter') doForgotPassword();
});

async function doForgotPassword() {
    const emailInput = document.getElementById('mod-forgot-email');
    const errorEl = document.getElementById('mod-forgot-error');
    const successEl = document.getElementById('mod-forgot-success');
    const emailVal = emailInput.value.trim();

    if (!emailVal) return;

    errorEl.style.display = 'none';
    successEl.style.display = 'none';

    try {
        const functionsUrl = SUPABASE_URL.replace('.supabase.co', '.supabase.co/functions/v1');
        const res = await fetch(`${functionsUrl}/send-temp-password`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
            },
            body: JSON.stringify({ action: 'reset', email: emailVal }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Request failed');

        successEl.textContent = 'If that email is registered, a temporary password has been sent. Check your inbox.';
        successEl.style.display = 'block';
        emailInput.value = '';
    } catch (err) {
        errorEl.textContent = 'Error: ' + err.message;
        errorEl.style.display = 'block';
    }
}

// ── Change password ──────────────────────────────────────────
function showChangePassword() {
    const modal = document.getElementById('mod-changepw-modal');
    document.getElementById('mod-changepw-username').value = sessionStorage.getItem('bwai-mod-user') || '';
    document.getElementById('mod-changepw-title').textContent = 'Change Password';
    document.getElementById('mod-changepw-msg').textContent = 'Enter your current password and choose a new one.';
    document.getElementById('mod-changepw-cancel').style.display = '';
    modal.style.display = 'flex';
    document.getElementById('mod-changepw-current').focus();
}

function showMustChangePassword(tempPassword) {
    const modal = document.getElementById('mod-changepw-modal');
    document.getElementById('mod-changepw-username').value = sessionStorage.getItem('bwai-mod-user') || '';
    document.getElementById('mod-changepw-title').textContent = 'Set Your Password';
    document.getElementById('mod-changepw-msg').textContent = 'You are using a temporary password. Please set a new password to continue.';
    document.getElementById('mod-changepw-cancel').style.display = 'none';
    modal.style.display = 'flex';
    // Prefilled from the value just typed at login, not from storage.
    document.getElementById('mod-changepw-current').value = tempPassword || '';
    document.getElementById('mod-changepw-new').focus();
}

function closeChangePassword() {
    document.getElementById('mod-changepw-modal').style.display = 'none';
    document.getElementById('mod-changepw-error').style.display = 'none';
    document.getElementById('mod-changepw-current').value = '';
    document.getElementById('mod-changepw-new').value = '';
    document.getElementById('mod-changepw-confirm').value = '';
}

document.getElementById('mod-changepw-modal').addEventListener('click', e => {
    if (e.target.id === 'mod-changepw-modal') {
        // Only allow closing via backdrop if cancel button is visible
        if (document.getElementById('mod-changepw-cancel').style.display !== 'none') {
            closeChangePassword();
        }
    }
});

document.getElementById('mod-changepw-confirm').addEventListener('keydown', e => {
    if (e.key === 'Enter') doChangePassword();
});

async function doChangePassword() {
    const token = getModToken();
    const currentPw = document.getElementById('mod-changepw-current').value;
    const newPw = document.getElementById('mod-changepw-new').value;
    const confirmPw = document.getElementById('mod-changepw-confirm').value;
    const errorEl = document.getElementById('mod-changepw-error');

    errorEl.style.display = 'none';

    if (!currentPw || !newPw || !confirmPw) {
        errorEl.textContent = 'All fields are required.';
        errorEl.style.display = 'block';
        return;
    }
    if (newPw.length < 8) {
        errorEl.textContent = 'Password must be at least 8 characters.';
        errorEl.style.display = 'block';
        return;
    }
    if (newPw !== confirmPw) {
        errorEl.textContent = 'Passwords do not match.';
        errorEl.style.display = 'block';
        return;
    }

    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/moderator_change_password`, {
            method: 'POST',
            headers: {
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                p_token: token,
                p_current_password: currentPw,
                p_new_password: newPw,
            }),
        });
        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.message || 'Failed to change password');
        }
        // Nothing to update in storage: the session token is unaffected by a
        // password change, and the new password is not kept either.
        closeChangePassword();
        showToast('Password changed successfully');
    } catch (err) {
        if (handleModSessionError(err)) { closeChangePassword(); return; }
        errorEl.textContent = err.message;
        errorEl.style.display = 'block';
    }
}

// ── Community User Auth (Supabase Auth magic link) ─────────
function updateCommunityUI() {
    const loggedIn = !!currentUser;
    document.getElementById('navbar-community-login').style.display = loggedIn ? 'none' : '';
    document.getElementById('navbar-community-logout').style.display = loggedIn ? '' : 'none';
    document.getElementById('navbar-community-profile').style.display = loggedIn ? '' : 'none';
    document.getElementById('navbar-life-list').style.display = loggedIn ? '' : 'none';
    const userSpan = document.getElementById('navbar-community-user');
    const name = (loggedIn && currentProfile)
        ? (currentProfile.display_name || currentUser.email) : '';
    if (name) {
        userSpan.textContent = name;
        userSpan.style.display = '';
    } else {
        userSpan.style.display = 'none';
    }

    // The classroom panel fills the window and covers this navbar, so it
    // carries its own Theme / name / Profile. They are filled here, from the
    // same two values, so the two bars cannot disagree about who is signed
    // in — including when a profile is renamed while the panel is open.
    // Optional chaining, not a guard clause: this runs before the rest of the
    // page on a cold load, and the navbar above must still be updated on a
    // page that has no classroom panel in it at all.
    const classHeadProfile = document.getElementById('classroom-head-profile');
    if (classHeadProfile) classHeadProfile.style.display = loggedIn ? '' : 'none';
    const classHeadUser = document.getElementById('classroom-head-user');
    if (classHeadUser) {
        classHeadUser.textContent = name;
        // '' rather than 'inline': the width media query hides it on a phone,
        // and an inline display here would outrank it.
        classHeadUser.style.display = name ? '' : 'none';
    }
}

const BANNED_MESSAGE = "This account can't be used to sign in to BirdWatchAI.";

async function initCommunityAuth() {
    // Check for magic-link token fragments in the URL (Supabase Auth callback)
    try {
        const hash = window.location.hash;
        if (hash && hash.includes('access_token=')) {
            const params = new URLSearchParams(hash.substring(1));
            authAccessToken = params.get('access_token');
            authRefreshToken = params.get('refresh_token');
            if (authAccessToken) {
                localStorage.setItem('bwai-auth-token', authAccessToken);
                if (authRefreshToken) localStorage.setItem('bwai-auth-refresh', authRefreshToken);
                // Fetch user info
                const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
                    headers: { apikey: ANON_KEY, Authorization: `Bearer ${authAccessToken}` }
                });
                if (res.ok) {
                    const user = await res.json();
                    currentUser = user;
                    isModAsCommunityUser = false;
                    await loadUserProfile();
                    await loadUserLifeList();
                    await loadUserFollowedFeeders();
                    updateCommunityUI();
                    showToast('Signed in as ' + (currentProfile?.display_name || user.email));
                }
                // Clean up URL hash
                history.replaceState(null, '', window.location.pathname + window.location.search);
            }
        } else if (hash && hash.includes('error_code=')) {
            // A link that didn't work comes back with the reason here. It used to be ignored, so a
            // banned person (or anyone with an old link) just landed on the page still signed out.
            const code = new URLSearchParams(hash.substring(1)).get('error_code');
            history.replaceState(null, '', window.location.pathname + window.location.search);
            // In the sign-in box rather than a toast: it stays until read, and for an expired link
            // the next step, asking for another, is right there.
            openUserLogin();
            userLoginSay(code === 'user_banned' ? BANNED_MESSAGE
                : code === 'otp_expired' ? 'That sign-in link has expired or was already used. Enter your email for a new one.'
                : 'That sign-in link did not work. Enter your email for a new one.', 'error');
        }
    } catch (e) { console.warn('Magic link callback failed:', e); }

    // The link in our sign-in emails: see "Signing in from the email" below.
    const query = new URLSearchParams(window.location.search);
    const emailed = query.get('token_hash');
    if (emailed) {
        query.delete('token_hash');
        query.delete('type');
        const rest = query.toString();
        history.replaceState(null, '', window.location.pathname + (rest ? '?' + rest : '') + window.location.hash);
        openUserLogin(emailed);
    }

    // Restore saved auth token (always check — overrides mod bridge if present)
    const savedToken = localStorage.getItem('bwai-auth-token');
    if (savedToken && !authAccessToken) {
        try {
            const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
                headers: { apikey: ANON_KEY, Authorization: `Bearer ${savedToken}` }
            });
            if (res.ok) {
                authAccessToken = savedToken;
                authRefreshToken = localStorage.getItem('bwai-auth-refresh');
                currentUser = await res.json();
                isModAsCommunityUser = false;
                await loadUserProfile();
                await loadUserLifeList();
                await loadUserFollowedFeeders();
            } else {
                // Token expired — try refresh
                const refreshed = await refreshAuthToken();
                if (refreshed) {
                    await loadUserProfile();
                    await loadUserLifeList();
                    await loadUserFollowedFeeders();
                } else {
                    localStorage.removeItem('bwai-auth-token');
                    localStorage.removeItem('bwai-auth-refresh');
                    if (authBanned) showToast(BANNED_MESSAGE);
                }
            }
        } catch (_) {}
    }
    updateCommunityUI();
}

async function refreshAuthToken() {
    const refreshToken = localStorage.getItem('bwai-auth-refresh');
    if (!refreshToken) return false;
    try {
        const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
            method: 'POST',
            headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ refresh_token: refreshToken }),
        });
        // 400/401 = the refresh token itself is no longer valid (revoked, or
        // already used); anything else (5xx, offline) is worth retrying later.
        // A ban is final too, whichever status it comes with: without this the
        // page would keep retrying a refresh that can never work.
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            authBanned = err.error_code === 'user_banned' || /banned/i.test(err.msg || err.error_description || '');
            authRefreshRejected = authBanned || res.status === 400 || res.status === 401;
            return false;
        }
        authRefreshRejected = authBanned = false;
        const data = await res.json();
        authAccessToken = data.access_token;
        authRefreshToken = data.refresh_token;
        localStorage.setItem('bwai-auth-token', authAccessToken);
        localStorage.setItem('bwai-auth-refresh', authRefreshToken);
        // Fetch user
        const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
            headers: { apikey: ANON_KEY, Authorization: `Bearer ${authAccessToken}` }
        });
        if (userRes.ok) {
            currentUser = await userRes.json();
            isModAsCommunityUser = false;
            return true;
        }
    } catch (_) {}
    return false;
}

// ── Keep the sign-in fresh ───────────────────────────────
// Supabase access tokens last an hour, and the page used to refresh them only
// on load, so a tab left open longer started failing every signed-in request
// with 401 "JWT expired" (e.g. "Error loading feeders"). Three parts:
//   1. refresh a few minutes before expiry (checked every minute and whenever
//      the tab comes back into view, since timers stall while a laptop sleeps);
//   2. if a request still hits "JWT expired" (woke up before the check ran),
//      refresh and retry it once, transparently;
//   3. if the refresh token itself is rejected, drop to signed-out so the page
//      keeps working, and say so.
let authRefreshRejected = false;
let authBanned = false;
let authRefreshInFlight = null;

function jwtExpiryMs(token) {
    try {
        const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        return JSON.parse(atob(b64)).exp * 1000;
    } catch (_) { return 0; }
}

// One refresh at a time. Refresh tokens are single-use, so if another tab has
// already refreshed, adopt its fresh pair from localStorage instead of
// spending ours (which that tab has just used up).
function refreshAuthTokenOnce() {
    const stored = localStorage.getItem('bwai-auth-token');
    if (stored && stored !== authAccessToken && jwtExpiryMs(stored) - Date.now() > 60 * 1000) {
        authAccessToken = stored;
        authRefreshToken = localStorage.getItem('bwai-auth-refresh');
        return Promise.resolve(true);
    }
    if (!authRefreshInFlight) {
        authRefreshInFlight = refreshAuthToken().then((ok) => {
            if (!ok && authRefreshRejected && authAccessToken) dropExpiredSignIn();
            return ok;
        }).finally(() => { authRefreshInFlight = null; });
    }
    return authRefreshInFlight;
}

function dropExpiredSignIn() {
    authAccessToken = null;
    authRefreshToken = null;
    localStorage.removeItem('bwai-auth-token');
    localStorage.removeItem('bwai-auth-refresh');
    currentUser = null;
    currentProfile = null;
    updateCommunityUI();
    showToast(authBanned ? BANNED_MESSAGE : 'Your sign-in expired. Sign in again to like, comment or manage feeders.');
}

function keepAuthFresh() {
    if (!authAccessToken) return;
    if (jwtExpiryMs(authAccessToken) - Date.now() > 5 * 60 * 1000) return;
    refreshAuthTokenOnce();
}
setInterval(keepAuthFresh, 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAuthFresh(); });
window.addEventListener('focus', keepAuthFresh);
window.addEventListener('online', keepAuthFresh);

(function retryExpiredSupabaseRequests() {
    const nativeFetch = window.fetch.bind(window);
    const authOf = (h) => !h ? '' : (typeof h.get === 'function' ? h.get('Authorization') : (h.Authorization || h.authorization)) || '';
    window.fetch = async function (input, init) {
        const res = await nativeFetch(input, init);
        if (res.status !== 401) return res;
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const auth = authOf(init && init.headers);
        if (!url.startsWith(SUPABASE_URL) || url.includes('/auth/v1/')) return res;
        if (!auth || auth === `Bearer ${ANON_KEY}`) return res;          // anonymous call
        if (init.body != null && typeof init.body !== 'string') return res; // can't safely resend a stream
        const text = await res.clone().text().catch(() => '');
        if (!/JWT expired|PGRST303/.test(text)) return res;
        const ok = await refreshAuthTokenOnce();
        // Refreshed: resend as the user. Signed out by the refresh failing:
        // resend anonymously so public data (feeders, feed) still loads.
        const bearer = ok && authAccessToken ? authAccessToken : (authAccessToken ? null : ANON_KEY);
        if (!bearer) return res;
        const h = init.headers;
        const headers = typeof h.get === 'function' ? new Headers(h) : { ...h };
        if (typeof headers.set === 'function') headers.set('Authorization', `Bearer ${bearer}`);
        else { delete headers.authorization; headers.Authorization = `Bearer ${bearer}`; }
        return nativeFetch(input, { ...init, headers });
    };
})();

async function loadUserProfile() {
    if (!currentUser) return;
    if (isModAsCommunityUser) return; // mod bridge sets profile directly
    try {
        const res = await fetch(
            `${SUPABASE_URL}/rest/v1/user_profiles?id=eq.${currentUser.id}&select=*`,
            { headers: sbHeaders(true) }
        );
        if (res.ok) {
            const rows = await res.json();
            currentProfile = rows[0] || null;
            // Auto-create profile if it doesn't exist yet
            if (!currentProfile && currentUser.email) {
                const displayName = currentUser.email.split('@')[0] || 'Birder';
                const createRes = await fetch(`${SUPABASE_URL}/rest/v1/user_profiles`, {
                    method: 'POST',
                    headers: { ...sbHeaders(true), Prefer: 'return=representation' },
                    body: JSON.stringify({ id: currentUser.id, display_name: displayName, bio: '' }),
                });
                if (createRes.ok) {
                    const created = await createRes.json();
                    currentProfile = created[0] || { id: currentUser.id, display_name: displayName, bio: '' };
                }
            }
        }
    } catch (_) {}

    // Claim any community invites waiting on this address, then load the
    // communities this user belongs to. Invites are keyed by email precisely
    // because the invitee usually has no account when they're invited, so this
    // is the moment the membership actually comes into being.
    if (typeof redeemCommunityInvites === 'function') {
        try { await redeemCommunityInvites(); } catch (_) {}
    }
}

// ── Signing in from the email ────────────────────────────
// The email's link and its code are the SAME one-time token, so whichever is used first spends both.
// Mail scanners (Microsoft 365's among them) open links to check them, and Supabase's standard link
// signs in just by being opened: the scanner used it up and the person got a dead link and a dead
// code. So our emails link here instead, with the token unspent, and only a button press or a typed
// code redeems it. The email templates are in the server-side repo, supabase/email-templates.
//
// The sign-in box has three steps: 'send' (ask for an email), 'code' (one is on its way) and
// 'finish' (they arrived by the link).
let userLoginStep = 'send';
let userLoginTokenHash = null;
let userLoginSentTo = '';

function userLoginSay(text, kind) {
    const status = document.getElementById('user-login-status');
    status.textContent = text;
    status.className = 'user-login-status' + (kind ? ' ' + kind : '');
    status.style.display = text ? '' : 'none';
}

function showUserLoginStep(step) {
    userLoginStep = step;
    const el = id => document.getElementById(id);
    el('user-login-title').textContent = userLoginReason || SIGNIN_TITLE;
    el('user-login-intro').textContent = {
        send:   userLoginReason
            ? "It's free. Enter your email and we'll send you a sign-in link, no password needed. We'll bring you right back to this."
            : "Enter your email and we'll send you a magic link — no password needed.",
        code:   `We've emailed ${userLoginSentTo}. Open the link in that email, or type the code from it here.`,
        finish: 'One more click and you are in.',
    }[step];
    el('user-login-email').style.display = step === 'send' ? '' : 'none';
    el('user-login-code-row').style.display = step === 'code' ? '' : 'none';
    el('user-login-go').textContent = { send: 'Send Magic Link', code: 'Sign In', finish: 'Finish Signing In' }[step];
    el('user-login-code').value = '';
    offerGoogleSignIn();
}

// ── Asking for a sign-in at the moment it matters ────────
// Browsing never needs an account. When a visitor taps something that does, the box says what it
// is for, and the tap is remembered: signing in reloads the page (and may happen in the new tab the
// email link opens), so resumeSignInAction finishes the job on the far side instead of leaving
// them to find the same bird again.
const SIGNIN_ACTION_KEY = 'bwai-signin-action';
const SIGNIN_ACTION_TTL = 60 * 60 * 1000;   // an email link's lifetime, roughly
const SIGNIN_TITLE = 'Sign In to BirdWatchAI';
const SIGNIN_REASONS = {
    like:     'Sign in to like this bird',
    likes:    'Sign in to see your likes',
    comment:  'Sign in to join the conversation',
    life:     'Sign in to start your life list',
    follow:   'Sign in to follow this feeder',
    suggest:  'Sign in to suggest a different bird',
    confirm:  'Sign in to confirm this bird',
    flag:     'Sign in to report a detection',
};
let userLoginReason = null;

function askToSignIn(action) {
    try { localStorage.setItem(SIGNIN_ACTION_KEY, JSON.stringify({ ...action, at: Date.now() })); } catch (_) {}
    openUserLogin(null, action.type);
}

function forgetSignInAction() {
    try { localStorage.removeItem(SIGNIN_ACTION_KEY); } catch (_) {}
}

// Runs once the feed is up. Only ever switches things ON: the taps behind these are toggles, and
// somebody who had already liked the bird from another device must not have that undone.
async function resumeSignInAction() {
    if (!currentUser) return;   // not signed in yet: keep it for when they are
    let a = null;
    try { a = JSON.parse(localStorage.getItem(SIGNIN_ACTION_KEY)); } catch (_) {}
    forgetSignInAction();
    if (!a || !(Date.now() - a.at < SIGNIN_ACTION_TTL) || isModAsCommunityUser) return;

    const card = a.id ? document.querySelector(`.card[data-id="${CSS.escape(String(a.id))}"]`) : null;
    if (card) card.scrollIntoView({ block: 'center' });

    if (a.type === 'like') {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/detection_reactions?detection_id=eq.${encodeURIComponent(a.id)}`
            + `&user_id=eq.${currentUser.id}&emoji=eq.liked&select=user_id`, { headers: sbHeaders(true) });
        if (!res.ok || (await res.json()).length) return;
        // The bird may have scrolled off the first page of the feed; the like still counts.
        const btn = (card && card.querySelector('.reaction-btn')) || document.createElement('button');
        btn.classList.remove('reacted');
        await toggleReaction(a.id, '❤️', btn);
        if (isReacted(a.id, '❤️')) showToast("You're signed in, and your like is saved.");
    } else if (a.type === 'likes') {
        if (!favoritesOnly) toggleFavorites();
    } else if (a.type === 'comment') {
        openComments(a.id);
    } else if (a.type === 'life') {
        if (userLifeList.includes(a.species)) return;
        await toggleLifeListSpecies(a.species, a.id, null);
        renderFeed();
    } else if (a.type === 'follow') {
        if (userFollowedFeeders.includes(a.feeder)) return;
        await toggleFollowFeeder(a.feeder, null);
        renderFeed();
    } else if (a.type === 'suggest') {
        openSuggestSpecies(a.id);
    } else if (a.type === 'confirm') {
        // They agreed with one particular name; if it has changed since, that is no longer their vote.
        const d = allDetections.find(x => String(x.id) === String(a.id));
        if (d && d.species === a.species) await confirmSpeciesId(a.id, null);
    } else if (a.type === 'flag') {
        openFlag(a.id);
    }
}

// ── One gentle invitation ────────────────────────────────
// After a couple of minutes of actually looking around, once per browser, ever. Nothing is blocked
// and it never lands on top of an open dialog, the slideshow or the classroom.
const SIGNIN_INVITE_KEY = 'bwai-signin-invited';
const SIGNIN_INVITE_AFTER = 2 * 60;   // seconds with the tab in view

(function signInInvite() {
    let done = true;
    try { done = !!localStorage.getItem(SIGNIN_INVITE_KEY); } catch (_) {}   // no storage: never, not every time
    if (done) return;
    let seen = 0;
    const timer = setInterval(() => {
        if (document.hidden) return;
        seen += 5;
        if (seen < SIGNIN_INVITE_AFTER) return;
        // Signed in, or a saved sign-in still being restored.
        if (currentUser || localStorage.getItem('bwai-auth-token')) { clearInterval(timer); return; }
        const busy = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], #slideshow-modal')]
            .some(el => {   // on screen, not merely in the page: the species panel waits off to one side
                const r = el.getBoundingClientRect();
                return r.width && r.height && r.left < innerWidth && r.right > 0 && r.top < innerHeight && r.bottom > 0;
            });
        if (busy || document.fullscreenElement) return;   // wait for them to finish
        clearInterval(timer);
        try {
            if (localStorage.getItem(SIGNIN_INVITE_KEY)) return;   // another tab got there first
            localStorage.setItem(SIGNIN_INVITE_KEY, '1');
        } catch (_) { return; }
        const box = document.createElement('div');
        box.id = 'signin-invite';
        box.setAttribute('role', 'region');
        box.setAttribute('aria-label', 'Sign-in invitation');
        box.innerHTML = `
            <div class="signin-invite-text"><strong>Enjoying the birds?</strong>
                Sign in free to like, comment and build your life list. No password needed.</div>
            <div class="signin-invite-actions">
                <button type="button" class="signin-invite-go">Sign in free</button>
                <button type="button" class="signin-invite-no">No thanks</button>
            </div>`;
        box.querySelector('.signin-invite-go').onclick = () => { box.remove(); openUserLogin(); };
        box.querySelector('.signin-invite-no').onclick = () => box.remove();
        document.body.appendChild(box);
    }, 5000);
})();

// ── Continue with Google ─────────────────────────────────
// Offered only when Supabase says the provider is on, so the switch in the Supabase dashboard is
// the only switch there is and the button can never lead to an error page. Google comes back to
// this page with the session in the #fragment, which initCommunityAuth already reads.
let googleSignInOn = null;   // null = not asked yet

async function offerGoogleSignIn() {
    if (googleSignInOn === null) {
        try {
            const res = await fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: ANON_KEY } });
            if (res.ok) googleSignInOn = !!(await res.json()).external?.google;
        } catch (_) { /* the email link still works */ }
    }
    document.getElementById('user-login-google').style.display =
        googleSignInOn && userLoginStep === 'send' ? '' : 'none';
}

function signInWithGoogle() {
    // A fresh sign-in starts over: ask again whether this account is a moderator (as redeemSignIn does).
    localStorage.removeItem('bwai-mod-mode');
    localStorage.removeItem('bwai-mod-checked');
    const back = window.location.origin + window.location.pathname;
    window.location.href = `${SUPABASE_URL}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(back)}`;
}

function openUserLogin(tokenHash, reason) {
    userLoginReason = SIGNIN_REASONS[reason] || null;
    const invite = document.getElementById('signin-invite');
    if (invite) invite.remove();
    // Also used directly as a click handler, which passes an event.
    userLoginTokenHash = typeof tokenHash === 'string' ? tokenHash : null;
    document.getElementById('user-login-modal').classList.add('open');
    userLoginSay('');
    showUserLoginStep(userLoginTokenHash ? 'finish' : 'send');
    document.getElementById(userLoginTokenHash ? 'user-login-go' : 'user-login-email').focus();
}

function userLoginGo() {
    if (userLoginStep === 'finish') return redeemSignIn({ type: 'email', token_hash: userLoginTokenHash });
    if (userLoginStep === 'code') {
        const code = document.getElementById('user-login-code').value.replace(/[\s-]/g, '');
        if (!/^\d{6,10}$/.test(code)) { userLoginSay('Type the code from the email. It is all numbers.', 'error'); return; }
        return redeemSignIn({ type: 'email', email: userLoginSentTo, token: code });
    }
    return doUserLogin();
}

async function redeemSignIn(body) {
    const go = document.getElementById('user-login-go');
    if (go.disabled) return;   // a second press would find the token already spent
    go.disabled = true;
    userLoginSay('Signing in...');
    try {
        const res = await fetch(`${SUPABASE_URL}/auth/v1/verify`, {
            method: 'POST',
            headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.access_token) {
            localStorage.setItem('bwai-auth-token', data.access_token);
            if (data.refresh_token) localStorage.setItem('bwai-auth-refresh', data.refresh_token);
            // A fresh sign-in starts over: ask again whether this account is a moderator.
            localStorage.removeItem('bwai-mod-mode');
            localStorage.removeItem('bwai-mod-checked');
            // Reload rather than patch the page up: private feeds, moderator mode and the navbar all
            // follow from the saved sign-in at load, exactly as they do on any later visit.
            window.location.reload();
            return;
        }
        if (data.error_code === 'user_banned') {
            showUserLoginStep('send');
            userLoginSay(BANNED_MESSAGE, 'error');
        } else if (body.token && res.status < 500) {
            // Supabase says the same for a mistyped code and an old one, so cover both.
            userLoginSay('That code was not accepted. Check it against the newest email, or close this and ask for another.', 'error');
        } else if (res.status < 500 && res.status !== 429) {
            showUserLoginStep('send');
            userLoginSay('That sign-in link has expired or was already used. Enter your email for a new one.', 'error');
        } else {
            userLoginSay('Could not sign you in just now. Please try again in a minute.', 'error');
        }
    } catch (e) {
        userLoginSay('Network error: ' + e.message, 'error');
    } finally {
        go.disabled = false;
    }
}

function closeUserLogin() {
    // Backing out means never mind, unless the email is already on its way: then closing the box is
    // just tidying up before opening the link.
    if (userLoginStep === 'send') forgetSignInAction();
    document.getElementById('user-login-modal').classList.remove('open');
    document.getElementById('user-login-email').value = '';
}

document.getElementById('user-login-modal').addEventListener('click', e => {
    if (e.target.id === 'user-login-modal') closeUserLogin();
});

document.getElementById('user-login-email').addEventListener('keydown', e => {
    if (e.key === 'Enter') userLoginGo();
});

document.getElementById('user-login-code').addEventListener('keydown', e => {
    if (e.key === 'Enter') userLoginGo();
});

async function doUserLogin() {
    const email = document.getElementById('user-login-email').value.trim();
    const status = document.getElementById('user-login-status');
    if (!email) { status.textContent = 'Please enter an email.'; status.className = 'user-login-status error'; status.style.display = ''; return; }

    status.textContent = 'Sending magic link...';
    status.className = 'user-login-status';
    status.style.display = '';

    try {
        const res = await fetch(`${SUPABASE_URL}/auth/v1/magiclink`, {
            method: 'POST',
            headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, options: { emailRedirectTo: window.location.href.split('#')[0].split('?')[0] } }),
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            status.textContent = err.msg || err.error_description || 'Failed to send magic link.';
            status.className = 'user-login-status error';
        } else {
            userLoginSentTo = email;
            userLoginSay('');
            showUserLoginStep('code');
            document.getElementById('user-login-code').focus();
        }
    } catch (e) {
        status.textContent = 'Network error: ' + e.message;
        status.className = 'user-login-status error';
    }
}

async function doUserLogout() {
    // One sign-in, one sign-out: end any moderator session with it. This is
    // not "switching moderator mode off", so bwai-mod-mode is left alone.
    if (isModLoggedIn()) {
        const token = getModToken();
        fetch(`${SUPABASE_URL}/rest/v1/rpc/moderator_logout`, {
            method: 'POST',
            headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p_token: token }),
        }).catch(() => {});
        clearModSession();
        updateModUI();
    }
    if (authAccessToken) {
        try {
            await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
                method: 'POST',
                headers: { apikey: ANON_KEY, Authorization: `Bearer ${authAccessToken}` },
            });
        } catch (_) {}
    }
    authAccessToken = null;
    authRefreshToken = null;
    localStorage.removeItem('bwai-auth-token');
    localStorage.removeItem('bwai-auth-refresh');
    currentUser = null;
    currentProfile = null;
    userLifeList = [];
    userFollowedFeeders = [];
    isModAsCommunityUser = false;
    updateCommunityUI();
    updateModUI();   // hides "Enter moderator mode" now there is no sign-in
    // Drop cached community state and REFETCH rather than re-render: the rows
    // already in allDetections include any private community this user could
    // see, and renderFeed() alone would happily redraw them for whoever is at
    // the machine next. See clearCommunityState in community-communities.js.
    if (typeof clearCommunityState === 'function') clearCommunityState();
    loadFeed();
    showToast('Signed out');
}

// ── User profile editing ─────────────────────────────────
function openUserProfile() {
    if (!currentUser) return;
    document.getElementById('user-profile-name').value = currentProfile?.display_name || '';
    document.getElementById('user-profile-bio').value = currentProfile?.bio || '';
    document.getElementById('user-profile-status').style.display = 'none';
    document.getElementById('user-profile-modal').classList.add('open');
}

function closeUserProfile() {
    document.getElementById('user-profile-modal').classList.remove('open');
}

document.getElementById('user-profile-modal').addEventListener('click', e => {
    if (e.target.id === 'user-profile-modal') closeUserProfile();
});

async function saveUserProfile() {
    const name = document.getElementById('user-profile-name').value.trim();
    const bio = document.getElementById('user-profile-bio').value.trim();
    const status = document.getElementById('user-profile-status');

    if (!name) { status.textContent = 'Display name is required.'; status.className = 'user-login-status error'; status.style.display = ''; return; }

    try {
        // Moderators save their display name via a dedicated RPC, because
        // user_profiles.id has a foreign key to auth.users and mods don't
        // necessarily have a Supabase Auth session. This path is used
        // whenever a mod is logged in, regardless of whether an additional
        // community account is also signed in.
        if (isModLoggedIn()) {
            const token = getModToken();
            const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/moderator_update_display_name`, {
                method: 'POST',
                headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ p_token: token, p_display_name: name }),
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.message || err.hint || 'Failed to save');
            }
            sessionStorage.setItem('bwai-mod-display-name', name);
            currentProfile = { ...currentProfile, display_name: name, bio };
            updateCommunityUI();
            closeUserProfile();
            showToast('Profile saved');
            return;
        }

        if (!authAccessToken) { status.textContent = 'Sign in required.'; status.className = 'user-login-status error'; status.style.display = ''; return; }

        const res = await fetch(`${SUPABASE_URL}/rest/v1/user_profiles?id=eq.${currentUser.id}`, {
            method: 'PATCH',
            headers: sbHeaders(true),
            body: JSON.stringify({ display_name: name, bio }),
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.message || 'Failed to save');
        }
        currentProfile = { ...currentProfile, display_name: name, bio };
        updateCommunityUI();
        closeUserProfile();
        showToast('Profile saved');
    } catch (e) {
        status.textContent = e.message;
        status.className = 'user-login-status error';
        status.style.display = '';
    }
}

// ── Life list ────────────────────────────────────────────
async function loadUserLifeList() {
    if (!currentUser) { userLifeList = []; return; }
    if (isModAsCommunityUser) { userLifeList = []; return; }
    const { data } = await sbRpc('get_life_list', { p_user_id: currentUser.id }, true);
    if (Array.isArray(data)) {
        userLifeList = data.map(item => item.species);
    }
}

async function toggleLifeListSpecies(species, detectionId, btn) {
    if (!currentUser) { askToSignIn({ type: 'life', id: detectionId, species }); return; }

    const isOnList = userLifeList.includes(species);
    if (isOnList) {
        if (isModAsCommunityUser) {
            const token = getModToken();
            await sbRpc('mod_remove_from_life_list', { p_token: token, p_species: species }, false);
        } else {
            await sbRpc('remove_from_life_list', { p_species: species }, true);
        }
        userLifeList = userLifeList.filter(s => s !== species);
        if (btn) { btn.classList.remove('on-list'); btn.textContent = '+ Life list'; btn.title = 'Add to life list'; }
        showToast(`${species} removed from life list`);
    } else {
        if (isModAsCommunityUser) {
            const token = getModToken();
            await sbRpc('mod_add_to_life_list', { p_token: token, p_species: species, p_detection_id: detectionId || null, p_notes: '' }, false);
        } else {
            await sbRpc('add_to_life_list', { p_species: species, p_detection_id: detectionId || null, p_notes: '' }, true);
        }
        userLifeList.push(species);
        if (btn) { btn.classList.add('on-list'); btn.textContent = '✓ On life list'; btn.title = 'Remove from life list'; }
        showToast(`${species} added to life list!`);
    }
}

function openLifeList(userId) {
    const targetId = userId || currentUser?.id;
    if (!targetId) { openUserLogin(); return; }
    const isOwn = targetId === currentUser?.id;
    document.getElementById('life-list-title').textContent = isOwn ? 'My Life List' : 'Life List';
    document.getElementById('life-list-share-btn').style.display = isOwn ? '' : 'none';
    document.getElementById('life-list-modal').classList.add('open');
    loadAndRenderLifeList(targetId, isOwn);
}

function closeLifeList() {
    document.getElementById('life-list-modal').classList.remove('open');
}

document.getElementById('life-list-modal').addEventListener('click', e => {
    if (e.target.id === 'life-list-modal') closeLifeList();
});

// Life list (Nov 2026 rework: "it's kind of boring").
//
// Each entry remembers the detection it was added from (detection_id), so
// the card shows that bird's photo and the date it was SEEN, and clicking
// opens the same detail view as the feed.
//
// The photos are fetched through the normal feed query, so row-level
// security decides what this viewer may see. Life lists are public; a
// species added from a private community's feeder must not show that
// community's photo to a stranger viewing the list. Those cards simply
// show no photo.
//
// `at_my_feeder` comes from get_life_list (supabase/setup-feeder-owners.sql):
// true when the species has been detected at a feeder the list's owner has
// claimed. The labels and the filter only appear once at least one species
// is marked, so someone with no claimed feeder doesn't see "Spotted in the
// feed" stamped on every card.
let lifeListDetections = {};
let lifeListItems = [];
let lifeListFilter = 'all';
let lifeListIsOwn = false;

async function loadAndRenderLifeList(userId, isOwn) {
    const content = document.getElementById('life-list-content');
    content.innerHTML = '<div class="life-list-empty">Loading...</div>';
    lifeListFilter = 'all';
    lifeListIsOwn = isOwn;

    const { data } = await sbRpc('get_life_list', { p_user_id: userId }, false);
    const list = data || [];
    lifeListItems = list;

    if (!list.length) {
        document.getElementById('life-list-count').textContent = '0 species';
        content.innerHTML = `<div class="life-list-empty">${isOwn ? 'Your life list is empty. Add species with "+ Life list" on any detection card!' : 'This birder hasn\'t added any species yet.'}</div>`;
        return;
    }

    const ids = [...new Set(list.map(i => i.detection_id).filter(Boolean))];
    lifeListDetections = {};
    if (ids.length) {
        try {
            const res = await fetch(
                `${SUPABASE_URL}/rest/v1/community_detections?id=in.(${ids.join(',')})&${detectionSelect(false)}`,
                { headers: sbHeaders(true) });
            if (res.ok) (await res.json()).forEach(d => { lifeListDetections[d.id] = d; });
        } catch (_) { /* no photos is fine; the list still renders */ }
    }
    renderLifeList();
}

function setLifeListFilter(f) {
    lifeListFilter = f;
    renderLifeList();
}

function renderLifeList() {
    const content = document.getElementById('life-list-content');
    const list = lifeListItems;
    const whose = lifeListIsOwn ? 'my' : 'their';
    const mineCount = list.filter(i => i.at_my_feeder).length;
    const showWhere = mineCount > 0;

    document.getElementById('life-list-count').textContent =
        `${list.length} species` + (showWhere ? ` · ${mineCount} at ${whose} feeder` : '');

    const shown = list.filter(i => lifeListFilter === 'all'
        || (lifeListFilter === 'mine' ? i.at_my_feeder : !i.at_my_feeder));

    const chip = (key, label) =>
        `<button type="button" class="ll-chip${lifeListFilter === key ? ' on' : ''}" onclick="setLifeListFilter('${key}')">${label}</button>`;
    const filters = showWhere ? `<div class="ll-filters">
            ${chip('all', `All ${list.length}`)}
            ${chip('mine', `🏠 At ${whose} feeder ${mineCount}`)}
            ${chip('feed', `🔭 Spotted in the feed ${list.length - mineCount}`)}
        </div>` : '';

    const fmt = iso => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

    const cards = shown.map(item => {
        const d = item.detection_id ? lifeListDetections[item.detection_id] : null;
        const photo = d && d.image_url
            ? `<img src="${esc(d.image_url)}" alt="${esc(item.species)}" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'ll-noimg',textContent:'🐦'}))">`
            : '<span class="ll-noimg">🐦</span>';
        const when = d && d.detected_at
            ? `Seen ${fmt(d.detected_at)}`
            : `Added ${fmt(item.first_seen)}`;
        const where = showWhere
            ? `<span class="ll-where ${item.at_my_feeder ? 'mine' : ''}">${item.at_my_feeder ? `🏠 At ${whose} feeder` : '🔭 Spotted in the feed'}</span>`
            : '';
        const open = d ? ` onclick="openLifeListDetection('${escJs(String(d.id))}')" role="button" tabindex="0" title="See this sighting"` : '';
        return `
        <div class="life-list-item${d ? ' clickable' : ''}"${open}>
            <div class="ll-photo">${photo}</div>
            <div class="ll-body">
                <span class="species-name">${esc(item.species)}</span>
                ${where}
                <span class="first-seen">${when}</span>
            </div>
            ${lifeListIsOwn ? `<button class="life-list-remove" onclick="event.stopPropagation();removeFromLifeListModal('${escJs(item.species)}', this)" title="Remove from life list">✕</button>` : ''}
        </div>`;
    }).join('');

    content.innerHTML = filters + (shown.length
        ? `<div class="life-list-grid">${cards}</div>`
        : '<div class="life-list-empty">Nothing here yet.</div>');
}

// Open the sighting a life-list species was added from in the feed's own
// detail view. The detection may not be in the loaded feed (older, or
// filtered out), so add the row fetched above before opening it.
function openLifeListDetection(id) {
    const d = lifeListDetections[id];
    if (!d) return;
    const added = !allDetections.some(x => String(x.id) === String(id));
    if (added) allDetections.push(d);
    openDetailModal(id);
    // Take it back out once the modal has its content, so an old sighting
    // doesn't turn up in the feed the next time it renders.
    if (added) {
        const i = allDetections.findIndex(x => x === d);
        if (i >= 0) allDetections.splice(i, 1);
    }
}

async function removeFromLifeListModal(species, btn) {
    if (isModAsCommunityUser) {
        const token = getModToken();
        await sbRpc('mod_remove_from_life_list', { p_token: token, p_species: species }, false);
    } else {
        await sbRpc('remove_from_life_list', { p_species: species }, true);
    }
    userLifeList = userLifeList.filter(s => s !== species);
    lifeListItems = lifeListItems.filter(i => i.species !== species);
    renderLifeList();
    showToast(`${species} removed`);
}

function shareLifeList() {
    if (!currentUser) return;
    const url = `${window.location.href.split('?')[0]}?lifelist=${currentUser.id}`;
    navigator.clipboard.writeText(url).then(() => showToast('Life list link copied!')).catch(() => {});
}

// Handle ?lifelist=UUID in URL
function handleLifeListLink() {
    const params = new URLSearchParams(window.location.search);
    const lifeListId = params.get('lifelist');
    if (lifeListId) openLifeList(lifeListId);
}

// ── Follow a Feeder ──────────────────────────────────────
async function loadUserFollowedFeeders() {
    if (!currentUser) { userFollowedFeeders = []; return; }
    if (isModAsCommunityUser) { userFollowedFeeders = []; return; }
    const { data } = await sbRpc('get_followed_feeders', {}, true);
    if (Array.isArray(data)) {
        userFollowedFeeders = data.map(f => f.feeder_id);
    }
}

async function toggleFollowFeeder(feederId, btn) {
    if (!currentUser) {
        askToSignIn({ type: 'follow', feeder: feederId, id: btn?.closest('.card')?.dataset.id });
        return;
    }

    let data;
    if (isModAsCommunityUser) {
        const token = getModToken();
        ({ data } = await sbRpc('mod_toggle_feeder_follow', { p_token: token, p_feeder_id: feederId }, false));
    } else {
        ({ data } = await sbRpc('toggle_feeder_follow', { p_feeder_id: feederId }, true));
    }
    if (data?.following) {
        userFollowedFeeders.push(feederId);
        if (btn) { btn.classList.add('following'); btn.textContent = '★ Following'; }
        showToast('Now following this feeder!');
    } else {
        userFollowedFeeders = userFollowedFeeders.filter(id => id !== feederId);
        if (btn) { btn.classList.remove('following'); btn.textContent = '☆ Follow feeder'; }
        showToast('Unfollowed feeder');
    }
}

// ── Comments ─────────────────────────────────────────────
let activeCommentDetectionId = null;

async function loadCommentCounts(detectionIds) {
    if (!detectionIds.length) return;
    try {
        const { data } = await sbRpc('get_comment_counts', { p_detection_ids: detectionIds }, false);
        if (data && typeof data === 'object') {
            Object.assign(commentCounts, data);
        }
    } catch (_) { /* non-critical */ }
}

function openComments(detectionId) {
    activeCommentDetectionId = detectionId;
    document.getElementById('comments-modal').classList.add('open');
    loadAndRenderComments(detectionId);
}

function closeComments() {
    document.getElementById('comments-modal').classList.remove('open');
    activeCommentDetectionId = null;
}

document.getElementById('comments-modal').addEventListener('click', e => {
    if (e.target.id === 'comments-modal') closeComments();
});

async function loadAndRenderComments(detectionId) {
    const list = document.getElementById('comments-list');
    const compose = document.getElementById('comment-compose-area');
    list.innerHTML = '<div style="text-align:center;color:var(--color-gray-500);padding:1rem;">Loading...</div>';

    const { data } = await sbRpc('get_comments', { p_detection_id: detectionId }, false);
    const comments = data || [];

    if (!comments.length) {
        list.innerHTML = '<div style="text-align:center;color:var(--color-gray-500);padding:1rem;">No comments yet. Be the first!</div>';
    } else {
        // Build threaded comments: top-level first, then replies
        const topLevel = comments.filter(c => !c.parent_id);
        const replies = comments.filter(c => c.parent_id);
        const replyMap = {};
        replies.forEach(r => {
            if (!replyMap[r.parent_id]) replyMap[r.parent_id] = [];
            replyMap[r.parent_id].push(r);
        });

        list.innerHTML = topLevel.map(c => renderCommentItem(c, replyMap, detectionId)).join('');
    }

    // Compose area
    if (currentUser) {
        compose.innerHTML = `
            <div class="comment-compose">
                <textarea id="comment-input" placeholder="Add a comment..." maxlength="2000"></textarea>
                <button onclick="submitComment('${detectionId}')">Post</button>
            </div>`;
    } else {
        compose.innerHTML = `<div class="comment-login-prompt"><a onclick="closeComments();askToSignIn({ type: 'comment', id: '${detectionId}' });">Sign in free</a> to post a comment.</div>`;
    }
}

function renderCommentItem(comment, replyMap, detectionId) {
    const isOwn = currentUser && comment.user_id === currentUser.id;
    const childReplies = replyMap[comment.id] || [];
    const ago = timeAgo(comment.created_at);

    return `
        <div class="comment-item" data-comment-id="${comment.id}">
            <span class="comment-author">${esc(comment.display_name || 'Birder')}</span>
            <span class="comment-time">${ago}</span>
            <div class="comment-body">${esc(comment.body)}</div>
            <div class="comment-actions">
                ${currentUser ? `<button onclick="startReply('${comment.id}', '${escJs(comment.display_name)}')">Reply</button>` : ''}
                ${isOwn ? `<button onclick="deleteComment('${comment.id}', '${detectionId}')">Delete</button>` : ''}
            </div>
            ${childReplies.map(r => `<div class="comment-reply">${renderCommentItem(r, replyMap, detectionId)}</div>`).join('')}
        </div>`;
}

function timeAgo(dateStr) {
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 30) return `${days}d ago`;
    return new Date(dateStr).toLocaleDateString();
}

function startReply(parentId, authorName) {
    const input = document.getElementById('comment-input');
    if (input) {
        input.dataset.parentId = parentId;
        input.placeholder = `Replying to ${authorName}...`;
        input.focus();
    }
}

async function submitComment(detectionId) {
    const input = document.getElementById('comment-input');
    if (!input || !currentUser) return;
    const body = input.value.trim();
    if (!body) return;

    const parentId = input.dataset.parentId || null;
    const btn = input.nextElementSibling;
    btn.disabled = true;

    let data, error;
    if (isModAsCommunityUser) {
        const token = getModToken();
        ({ data, error } = await sbRpc('mod_post_comment', { p_token: token, p_detection_id: detectionId, p_body: body, p_parent_id: parentId }, false));
    } else {
        ({ data, error } = await sbRpc('post_comment', { p_detection_id: detectionId, p_body: body, p_parent_id: parentId }, true));
    }

    btn.disabled = false;

    if (error) {
        showToast('Failed to post comment: ' + (error.message || JSON.stringify(error)));
    } else {
        input.value = '';
        input.dataset.parentId = '';
        input.placeholder = 'Add a comment...';
        commentCounts[detectionId] = (commentCounts[detectionId] || 0) + 1;
        loadAndRenderComments(detectionId);
        // Update card button
        document.querySelectorAll(`.card[data-id="${detectionId}"] .card-comment-btn`).forEach(btn => {
            btn.textContent = commentBtnLabel(commentCounts[detectionId]);
        });
    }
}

async function deleteComment(commentId, detectionId) {
    if (isModAsCommunityUser) {
        const token = getModToken();
        await sbRpc('mod_delete_comment', { p_token: token, p_comment_id: commentId }, false);
    } else {
        await sbRpc('delete_comment', { p_comment_id: commentId }, true);
    }
    commentCounts[detectionId] = Math.max(0, (commentCounts[detectionId] || 1) - 1);
    loadAndRenderComments(detectionId);
}

// ── Flagging / reporting ─────────────────────────────────
function openFlag(detectionId) {
    if (!currentUser) { askToSignIn({ type: 'flag', id: detectionId }); return; }
    document.getElementById('flag-detection-id').value = detectionId;
    document.getElementById('flag-reason').value = 'wrong_species';
    document.getElementById('flag-details').value = '';
    document.getElementById('flag-status').style.display = 'none';
    document.getElementById('flag-modal').classList.add('open');
}

function closeFlag() {
    document.getElementById('flag-modal').classList.remove('open');
}

document.getElementById('flag-modal').addEventListener('click', e => {
    if (e.target.id === 'flag-modal') closeFlag();
});

async function submitFlag() {
    const detectionId = document.getElementById('flag-detection-id').value;
    const reason = document.getElementById('flag-reason').value;
    const details = document.getElementById('flag-details').value.trim();
    const status = document.getElementById('flag-status');

    if (isModAsCommunityUser) {
        // Moderators can already edit/delete detections directly
        showToast('As a moderator you can edit or delete detections directly.');
        closeFlag();
        return;
    }

    const { data, error } = await sbRpc('flag_detection', {
        p_detection_id: detectionId,
        p_reason: reason,
        p_details: details
    }, true);

    if (error) {
        status.textContent = error.message || JSON.stringify(error);
        status.className = 'user-login-status error';
        status.style.display = '';
    } else {
        showToast('Report submitted. Thank you!');
        closeFlag();
    }
}

// ── Suggest a different bird ─────────────────────────────
//
// "The ability for logged in users to suggest a different finding for
// detections that are not their own" (suggestion box, 2026-12-22). Report →
// Wrong Species only reached moderators and had nowhere to name the bird;
// this goes to the owner, who decides. Server side: suggest_species in
// setup-species-suggestions.sql. It never changes the detection.
//
// A text box with suggestions rather than the moderators' select: the right
// answer is often a bird this community has never recorded, so typing one has
// to be the normal path and not an "Other…" at the end of a list.
function openSuggestSpecies(detectionId) {
    if (!currentUser) { askToSignIn({ type: 'suggest', id: detectionId }); return; }
    if (isModAsCommunityUser) {
        showToast('As a moderator you can correct the species with Edit.');
        return;
    }
    const d = allDetections.find(x => String(x.id) === String(detectionId));
    if (!d) return;
    document.getElementById('suggest-detection-id').value = d.id;
    document.getElementById('suggest-current').textContent =
        `Identified as ${d.species}. The feeder's owner will see your suggestion and decide whether to change it.`;
    document.getElementById('suggest-species').value = '';
    document.getElementById('suggest-note').value = '';
    document.getElementById('suggest-status').style.display = 'none';
    document.getElementById('suggest-send').disabled = false;
    // Only what the page already holds. The moderators' full list reads every
    // detection, which is too much to spend on each visitor's click.
    const names = [...new Set(modEditImmediateSpecies().filter(s => s && s !== d.species))].sort();
    document.getElementById('suggest-species-list').innerHTML =
        names.map(s => `<option value="${esc(s)}"></option>`).join('');
    document.getElementById('suggest-modal').classList.add('open');
    document.getElementById('suggest-species').focus();
}

function closeSuggestSpecies() {
    document.getElementById('suggest-modal').classList.remove('open');
}

document.getElementById('suggest-modal').addEventListener('click', e => {
    if (e.target.id === 'suggest-modal') closeSuggestSpecies();
});
document.getElementById('suggest-species').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); submitSuggestSpecies(); }
});

async function submitSuggestSpecies() {
    const send    = document.getElementById('suggest-send');
    const status  = document.getElementById('suggest-status');
    const species = document.getElementById('suggest-species').value.trim();
    const fail = msg => {
        status.textContent = msg;
        status.className = 'user-login-status error';
        status.style.display = '';
    };
    if (send.disabled) return;
    if (!species) {
        fail('Say which bird you think it is.');
        document.getElementById('suggest-species').focus();
        return;
    }
    status.style.display = 'none';
    send.disabled = true;
    try {
        const { error } = await sbRpc('suggest_species', {
            p_detection_id: document.getElementById('suggest-detection-id').value,
            p_species: species,
            p_note: document.getElementById('suggest-note').value.trim() || null,
        }, true);
        if (error) { fail(error.message || 'Could not send that. Please try again.'); return; }
        closeSuggestSpecies();
        showToast('Sent. The owner will see your suggestion.');
    } catch {
        fail('Could not send that. Please check your connection and try again.');
    } finally {
        send.disabled = false;
    }
}

// ── Agree with a correction ──────────────────────────────
// confirm_species_id / moderator_confirm_species, setup-id-corrections.sql. The name on the card is
// sent along, so agreeing with a bird that has been renamed since is refused rather than counted.
async function confirmSpeciesId(detectionId, btn) {
    if (!currentUser) {
        const seen = allDetections.find(x => String(x.id) === String(detectionId));
        askToSignIn({ type: 'confirm', id: detectionId, species: seen?.species });
        return;
    }
    if (isModAsCommunityUser) { showToast('As a moderator, use Confirm ID.'); return; }
    const d = allDetections.find(x => String(x.id) === String(detectionId));
    if (!d) return;
    if (btn) btn.disabled = true;
    try {
        const { data, error } = await sbRpc('confirm_species_id', { p_detection_id: d.id, p_species: d.species }, true);
        if (error) { showToast(error.message || 'Could not save that. Please try again.'); return; }
        if (data && data.confirmed) {
            markIdConfirmed(d);
            showToast(`Thanks! This ${d.species} is confirmed.`);
        } else {
            showToast('Thanks! A very rare bird needs one more person to agree.');
        }
    } catch {
        showToast('Could not save that. Please check your connection and try again.');
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function modConfirmSpeciesId(detectionId, btn) {
    const d = allDetections.find(x => String(x.id) === String(detectionId));
    if (!d) return;
    if (btn) btn.disabled = true;
    try {
        const { error } = await sbRpc('moderator_confirm_species', { p_token: getModToken(), p_detection_id: d.id });
        if (error) {
            if (!handleModSessionError(error)) showToast('Error: ' + (error.message || 'Could not confirm'));
            return;
        }
        markIdConfirmed(d);
        showToast(`${d.species} confirmed.`);
    } catch {
        showToast('Could not save that. Please check your connection and try again.');
    } finally {
        if (btn) btn.disabled = false;
    }
}

function markIdConfirmed(d) {
    d.id_pending = false;
    d.id_confirmed_at = new Date().toISOString();
    renderFeed();
}

// ── Mod: flag queue ──────────────────────────────────────
function openFlagQueue() {
    if (!isModLoggedIn()) return;
    document.getElementById('flag-queue-modal').classList.add('open');
    loadFlagQueue();
}

function closeFlagQueue() {
    document.getElementById('flag-queue-modal').classList.remove('open');
}

document.getElementById('flag-queue-modal').addEventListener('click', e => {
    if (e.target.id === 'flag-queue-modal') closeFlagQueue();
});

async function loadFlagQueue() {
    const list = document.getElementById('flag-queue-list');
    list.innerHTML = '<div style="text-align:center;color:var(--color-gray-500);padding:1rem;">Loading...</div>';

    const token = getModToken();
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_flag_queue`, {
        method: 'POST',
        headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_token: token }),
    });
    const flags = await res.json();
    if (!res.ok && handleModSessionError(flags)) return;

    if (!Array.isArray(flags) || !flags.length) {
        list.innerHTML = '<div style="text-align:center;color:var(--color-gray-500);padding:1rem;">No pending flags. All clear!</div>';
        return;
    }

    const reasonLabels = { wrong_species: 'Wrong Species', inappropriate: 'Inappropriate', duplicate: 'Duplicate', spam: 'Spam', other: 'Other' };
    list.innerHTML = flags.map(f => `
        <div class="flag-queue-item" data-flag-id="${f.flag_id}">
            ${f.image_url ? `<img src="${escUrl(f.image_url)}" alt="">` : '<div style="width:60px;height:60px;background:var(--bg-input);border-radius:6px;"></div>'}
            <div class="flag-queue-info">
                <div class="species">${esc(f.species || 'Unknown')}</div>
                <div class="reason">${reasonLabels[f.reason] || f.reason}${f.flag_count > 1 ? ` (${f.flag_count} reports)` : ''}</div>
                ${f.suggested_species ? `<div class="details">🐦 Suggests <strong>${esc(f.suggested_species)}</strong>${f.suggested_note ? `: ${esc(f.suggested_note)}` : ''}</div>` : ''}
                ${f.details ? `<div class="details">${esc(f.details)}</div>` : ''}
                <div class="reporter">Reported by ${esc(f.reporter_name || 'user')} · ${timeAgo(f.created_at)}</div>
            </div>
            <div class="flag-queue-actions">
                <button class="btn-resolve" onclick="resolveFlag('${f.flag_id}', 'reviewed')">✓ Reviewed</button>
                <button class="btn-dismiss" onclick="resolveFlag('${f.flag_id}', 'dismissed')">✕ Dismiss</button>
            </div>
        </div>
    `).join('');
}

async function resolveFlag(flagId, action) {
    const token = getModToken();
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/resolve_flag`, {
        method: 'POST',
        headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_token: token, p_flag_id: flagId, p_action: action }),
    });
    if (!res.ok && handleModSessionError(await res.json().catch(() => ({})))) return;
    const item = document.querySelector(`.flag-queue-item[data-flag-id="${flagId}"]`);
    if (item) item.remove();
    showToast(action === 'reviewed' ? 'Flag reviewed' : 'Flag dismissed');
    // If empty, show message
    if (!document.querySelectorAll('.flag-queue-item').length) {
        document.getElementById('flag-queue-list').innerHTML = '<div style="text-align:center;color:var(--color-gray-500);padding:1rem;">No pending flags. All clear!</div>';
    }
}

// ── Mod: comments history ────────────────────────────────
function openCommentsHistory() {
    if (!isModLoggedIn()) return;
    document.getElementById('comments-history-modal').classList.add('open');
    loadCommentsHistory();
}

function closeCommentsHistory() {
    document.getElementById('comments-history-modal').classList.remove('open');
}

document.getElementById('comments-history-modal').addEventListener('click', e => {
    if (e.target.id === 'comments-history-modal') closeCommentsHistory();
});

async function loadCommentsHistory() {
    const list = document.getElementById('comments-history-list');
    list.innerHTML = '<div style="text-align:center;color:var(--color-gray-500);padding:1rem;">Loading...</div>';

    const token = getModToken();
    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/mod_get_comment_history`, {
            method: 'POST',
            headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p_token: token, p_limit: 500, p_offset: 0 }),
        });
        const comments = await res.json();
        if (!res.ok && handleModSessionError(comments)) return;

        if (!Array.isArray(comments) || !comments.length) {
            list.innerHTML = '<div style="text-align:center;color:var(--color-gray-500);padding:1rem;">No comments yet.</div>';
            return;
        }

        list.innerHTML = comments.map(c => {
            const when = timeAgo(c.created_at);
            const img = c.image_url
                ? `<img src="${esc(c.image_url)}" alt="">`
                : '<div style="width:54px;height:54px;background:var(--bg-input);border-radius:6px;flex-shrink:0;"></div>';
            return `
                <div class="comment-history-item" data-comment-id="${c.comment_id}">
                    ${img}
                    <div class="comment-history-info">
                        <div class="comment-history-header">
                            <span class="comment-history-author">${esc(c.display_name || 'user')}</span>
                            <span>${when}</span>
                        </div>
                        <div class="comment-history-species">on ${esc(c.species || 'Unknown')}${c.parent_id ? ' · reply' : ''}</div>
                        <div class="comment-history-body">${esc(c.body || '')}</div>
                    </div>
                    <div class="comment-history-actions">
                        <button class="btn-view" onclick="viewDetectionFromHistory('${c.detection_id}')">View</button>
                        <button class="btn-delete" onclick="deleteCommentFromHistory('${c.comment_id}')">Delete</button>
                    </div>
                </div>
            `;
        }).join('');
    } catch (e) {
        list.innerHTML = `<div style="text-align:center;color:#e74c3c;padding:1rem;">Error loading comments: ${esc(e.message)}</div>`;
    }
}

function viewDetectionFromHistory(detectionId) {
    if (!detectionId) return;
    closeCommentsHistory();
    // If the detection is already loaded in memory, open the modal directly.
    if (allDetections.find(x => String(x.id) === String(detectionId))) {
        openDetailModal(detectionId);
        return;
    }
    // Otherwise fetch just that row, add it to allDetections, then open.
    fetch(
        `${SUPABASE_URL}/rest/v1/community_detections?select=*,feeders(${feederEmbedCols()})&id=eq.${encodeURIComponent(detectionId)}`,
        { headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` } }
    )
        .then(r => r.json())
        .then(rows => {
            if (!Array.isArray(rows) || !rows.length) { showToast('Detection not found'); return; }
            allDetections = [rows[0], ...allDetections];
            openDetailModal(detectionId);
        })
        .catch(e => showToast('Error: ' + e.message));
}

async function deleteCommentFromHistory(commentId) {
    if (!confirm('Delete this comment? This cannot be undone.')) return;
    const token = getModToken();
    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/mod_delete_comment`, {
            method: 'POST',
            headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p_token: token, p_comment_id: commentId }),
        });
        const ok = await res.json();
        if (ok === true) {
            const item = document.querySelector(`.comment-history-item[data-comment-id="${commentId}"]`);
            if (item) item.remove();
            showToast('Comment deleted');
            if (!document.querySelectorAll('.comment-history-item').length) {
                document.getElementById('comments-history-list').innerHTML =
                    '<div style="text-align:center;color:var(--color-gray-500);padding:1rem;">No comments yet.</div>';
            }
        } else {
            showToast('Could not delete comment');
        }
    } catch (e) {
        showToast('Error: ' + e.message);
    }
}

// Restore moderator UI state on page load
updateModUI();
// If a password-based mod session exists, bridge them as a community user too.
// A session that came from the normal sign-in needs no bridge: that real
// account is restored by initCommunityAuth below.
if (isModLoggedIn() && sessionStorage.getItem('bwai-mod-via') !== 'auth') {
    const email = sessionStorage.getItem('bwai-mod-user');
    const role = sessionStorage.getItem('bwai-mod-role');
    const name = sessionStorage.getItem('bwai-mod-display-name');
    // Use the anonymous user ID as a stable ID for the bridged mod
    bridgeModAsCommunityUser(email, role, getReactionUserId(), name);
}

// ── Init ─────────────────────────────────────────────────
//
// ⚠ ORDER MATTERS. The first feed load must wait for the session to be
// restored. RLS decides what a caller can see, so a feed fetched before
// authAccessToken is set goes out with the bare anon key and comes back with
// public rows only — a member of a private community would silently never
// receive their own community's detections, and picking that community in the
// scope filter would show "No detections match your filters" even though the
// filter, the RLS policies and the membership are all correct.
//
// These used to run concurrently, which meant the race was nearly always lost.
//
// Auth failures are swallowed so an expired or broken session can never stop
// the public feed from rendering.
initCommunityAuth()
    .catch(() => {})
    .then(() => {
        // If Supabase Auth returned a real user, prefer that over the mod bridge
        if (currentUser && !isModAsCommunityUser) updateCommunityUI();
        handleLifeListLink();
    })
    // Before the feed loads, so moderator controls render on the first paint.
    .then(() => maybeAutoEnterMod().catch(() => {}))
    .then(() => loadFeed())
    .then(handleSharedId)
    .catch(() => {})
    .then(resumeSignInAction)
    .catch(() => {});

loadSeasonEarliest();

// Eagerly initialize the map off-screen so it's ready when the tab is clicked.
// We temporarily make it visible (but off-screen) so Leaflet can measure it.
window.addEventListener('load', () => {
    const mv = document.getElementById('map-view');
    mv.style.cssText = 'position:absolute;visibility:hidden;top:-9999px';
    initMap();
    mv.style.cssText = '';
    mv.style.display = 'none';
});
