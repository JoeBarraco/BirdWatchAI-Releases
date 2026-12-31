// BirdWatchAI Community Feed - Social (reactions, gallery, slideshow, UI helpers)
// ── Filter event wiring ──────────────────────────────────
// Only the filter bar's buttons. The map's Pins / Heatmap buttons share the class, and wiring
// them here too meant choosing a map layer quietly reset the period to All.
document.querySelectorAll('.filter-bar .period-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        setPeriod(btn.dataset.period);
        saveFeedFilters();
        updateFilterSummary();
        loadFeed();
    });
});
['date-from', 'date-to'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', () => {
        saveFeedFilters();
        refilter();
    });
});

document.getElementById('rarity-filter').addEventListener('change', () => { saveFeedFilters(); refilter(); });
document.getElementById('kind-filter')?.addEventListener('change', () => {
    syncKindFilterToUrl();
    saveFeedFilters();
    refilter();
});
document.getElementById('sort-filter')?.addEventListener('change', () => saveFeedFilters());
document.getElementById('feeder-filter').addEventListener('change', () => {
    // Mirror the choice into the URL so the address bar stays a copy-pasteable
    // deep-link to "this feeder". history.replaceState avoids piling up history
    // entries the user would have to back out of.
    if (typeof syncFeederFilterToUrl === 'function') {
        syncFeederFilterToUrl(document.getElementById('feeder-filter').value);
    }
    saveFeedFilters();
    refilter();
});

let zipDebounce;
document.getElementById('zip-filter').addEventListener('input', () => {
    clearTimeout(zipDebounce);
    zipDebounce = setTimeout(() => refilter(), 400);
});

let searchDebounce;
document.getElementById('search-input').addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => refilter(), 300);
});

function clearFilters() {
    clearStatsContext();
    setPeriod('');
    ['date-from', 'date-to'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    selectedSpecies = '';
    document.getElementById('species-filter').value = '';
    document.getElementById('rarity-filter').value  = '';
    if (document.getElementById('kind-filter')) document.getElementById('kind-filter').value = ''; syncKindFilterToUrl();
    document.getElementById('feeder-filter').value  = '';
    document.getElementById('zip-filter').value     = '';
    document.getElementById('search-input').value   = '';
    document.getElementById('sort-filter').value   = 'recent';
    favoritesOnly = false;
    document.getElementById('fav-toggle').classList.remove('active');
    saveFeedFilters();   // Clear also forgets the remembered filters
    loadFeed();
}

// ── Pinned header: filter summary ────────────────────────
// The tabs and status row stay pinned under the top bar (.feed-header in
// community.css); the filter bar does not, because it is too tall to pin. Once
// it has scrolled away, a one-line summary in the pinned header says what the
// feed is filtered to, so someone deep in the feed can still tell why they are
// seeing what they are seeing, and can click to go back up and change it.

// Visible text of a <select>'s chosen option, or '' when it is on its
// "everything" default (an empty value).
function selectedOptionText(id) {
    const el = document.getElementById(id);
    if (!el || !el.value) return '';
    return el.options[el.selectedIndex]?.textContent.trim() || '';
}

function updateFilterSummary() {
    const out = document.getElementById('filter-summary-text');
    if (!out) return;
    const f = getFilters();
    const parts = [];
    // Community first, matching the filter bar: it is the scope the rest
    // narrows within. Only counted while its picker is shown at all.
    const communityGroup = document.getElementById('community-filter-group');
    if (communityGroup && communityGroup.style.display !== 'none') {
        const c = selectedOptionText('community-filter');
        if (c) parts.push(c);
    }
    if (f.search) parts.push('“' + document.getElementById('search-input').value.trim() + '”');
    if (f.period === 'custom') {
        const { from, to } = customDates();
        const day = ymd => localDayStart(ymd).toLocaleDateString();
        if (from && to)  parts.push(from === to ? day(from) : `${day(from)} – ${day(to)}`);
        else if (from)   parts.push('From ' + day(from));
        else if (to)     parts.push('Up to ' + day(to));
    } else if (f.period) {
        parts.push(document.querySelector('.filter-bar .period-btn.active')?.textContent.trim() || f.period);
    }
    if (f.species) parts.push(f.species);
    if (f.rarity) parts.push(f.rarity);
    if (f.kind) parts.push(selectedOptionText('kind-filter'));
    const feeder = selectedOptionText('feeder-filter');
    if (feeder) parts.push(feeder);
    const loc = document.getElementById('zip-filter').value.trim();
    if (loc) parts.push('Near ' + loc);
    if (f.favoritesOnly) parts.push('My likes');
    const sort = document.getElementById('sort-filter');
    if (sort && sort.value !== 'recent') parts.push(selectedOptionText('sort-filter'));
    out.textContent = parts.length ? 'Showing: ' + parts.join(' · ') : 'Showing all detections';
}

function scrollToFilters() {
    document.querySelector('.filter-bar')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Pinned is decided from where the filter bar's bottom edge sits against the
// header's own sticky offset, read live, so it stays right when the moderator
// banner pushes the header down from 48px to 74px. A scroll listener rather
// than an IntersectionObserver for that reason: an observer's rootMargin is
// fixed when it is created. Throttled to one check per frame.
(function initPinnedFeedHeader() {
    const header = document.getElementById('feed-header');
    const bar    = document.querySelector('.filter-bar');
    const summary = document.getElementById('filter-summary');
    if (!header || !bar || !summary) return;
    let queued = false;
    let pinned = null;
    function check() {
        queued = false;
        const stickTop = parseFloat(getComputedStyle(header).top) || 48;
        const now = bar.getBoundingClientRect().bottom <= stickTop;
        if (now === pinned) return;
        pinned = now;
        header.classList.toggle('is-pinned', now);
        // The summary is invisible when not pinned, so keep it out of the
        // accessibility tree and the Tab order then too.
        summary.setAttribute('aria-hidden', now ? 'false' : 'true');
        summary.tabIndex = now ? 0 : -1;
        if (now) updateFilterSummary();
    }
    function queue() { if (!queued) { queued = true; requestAnimationFrame(check); } }
    window.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', queue);
    // Filter changes made through the bar itself. Delegated, and these run
    // after each control's own handler (target first, then bubbling), so
    // clearFilters() and the period buttons have already updated the values.
    ['change', 'input', 'click'].forEach(ev => bar.addEventListener(ev, () => updateFilterSummary()));
    check();
})();

// ── Auto-refresh ─────────────────────────────────────────
function fmtCountdown(secs) {
    if (secs >= 60) {
        const m = Math.floor(secs / 60);
        const s = secs % 60;
        return s > 0 ? `${m}m ${s}s` : `${m}m`;
    }
    return `${secs}s`;
}

function changeRefreshInterval(val) {
    REFRESH_SECS = parseInt(val, 10);
    localStorage.setItem('bwai-refresh-interval', REFRESH_SECS);
    if (REFRESH_SECS > 0) {
        countdown = REFRESH_SECS;
        document.getElementById('countdown').textContent = `Refreshing in ${fmtCountdown(countdown)}`;
    } else {
        document.getElementById('countdown').textContent = 'Auto-refresh off';
    }
}

// Restore saved interval on load
(function initRefreshSelect() {
    const sel = document.getElementById('refresh-interval');
    if (sel) {
        const saved = String(REFRESH_SECS);
        const opt = sel.querySelector(`option[value="${saved}"]`);
        if (opt) { sel.value = saved; }
    }
    const cdEl = document.getElementById('countdown');
    if (REFRESH_SECS === 0) {
        cdEl.textContent = 'Auto-refresh off';
    } else {
        cdEl.textContent = `Refreshing in ${countdown}s`;
    }
})();

setInterval(() => {
    if (REFRESH_SECS === 0) return;  // auto-refresh disabled
    if (document.hidden) return;     // don't tick while tab is hidden
    // A load already running owns the countdown; ticking it down underneath
    // would fire another one every second until that load finished.
    if (feedLoading || refiltering) return;
    countdown--;
    if (countdown <= 0) {
        refreshFeed();
    } else {
        document.getElementById('countdown').textContent = `Refreshing in ${fmtCountdown(countdown)}`;
    }
}, 1000);

// When user returns to tab, refresh immediately if overdue
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && tabHiddenAt !== null) {
        const secondsAway = (Date.now() - tabHiddenAt) / 1000;
        tabHiddenAt = null;
        if (REFRESH_SECS > 0 && secondsAway >= REFRESH_SECS) refreshFeed();
    } else if (document.hidden) {
        tabHiddenAt = Date.now();
    }
});

// ── Scroll lock helpers (shared by all modals) ─────────
function lockScroll() {
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
}
function unlockScroll() {
    document.body.style.overflow = '';
    document.documentElement.style.overflow = '';
}

// ── Lightbox ─────────────────────────────────────────────
const lightbox     = document.getElementById('lightbox');
const lightboxImg  = document.getElementById('lightbox-img');

function openLightbox(src, alt) {
    lightboxImg.src = src;
    lightboxImg.alt = alt || '';
    lightbox.classList.add('open');
    lockScroll();
}
function closeLightbox() {
    lightbox.classList.remove('open');
    unlockScroll();
}

lightbox.addEventListener('click', closeLightbox);
lightboxImg.addEventListener('click', e => e.stopPropagation());
document.getElementById('lightbox-close').addEventListener('click', closeLightbox);

// ── Inline video player ─────────────────────────────────
// Plays detection videos in a modal rather than navigating away,
// so the moderator (sessionStorage-backed) session isn't disrupted
// on platforms that hand direct media URLs off to the OS player.
const videoModal  = document.getElementById('video-modal');
const videoPlayer = document.getElementById('video-modal-player');

function openVideoPlayer(src) {
    if (!src) return;
    videoPlayer.src = src;
    videoModal.classList.add('open');
    lockScroll();
    // Best-effort autoplay; ignore rejection (e.g. mobile gesture policy)
    const p = videoPlayer.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
}
function closeVideoPlayer() {
    videoPlayer.pause();
    videoPlayer.removeAttribute('src');
    videoPlayer.load();
    videoModal.classList.remove('open');
    unlockScroll();
}
videoModal.addEventListener('click', e => {
    if (e.target === videoModal) closeVideoPlayer();
});
videoPlayer.addEventListener('click', e => e.stopPropagation());
document.getElementById('video-modal-close').addEventListener('click', closeVideoPlayer);
// Clicking the browser's own time bar or pause button leaves it focused, and Chrome then keeps the
// keyboard to itself: on the bar the arrows jump 1% of the clip (about three frames), and the handler
// below never hears them. So once the bar is let go, or the clip pauses, move the focus to the video.
// (Losing the pointer capture is the only sign of letting go that the controls pass on to the page.)
['lostpointercapture', 'pause'].forEach(type => videoPlayer.addEventListener(type, () => {
    if (!videoModal.classList.contains('open') || document.activeElement !== videoPlayer) return;
    videoPlayer.blur();
    videoPlayer.focus({ preventScroll: true });
}));
// Paused, the arrow keys step a frame at a time; comma and period do it any time. Capture phase, so
// neither the player's own arrow keys (skip 5 s) nor the page's shortcuts act on the same press.
document.addEventListener('keydown', e => {
    if (!videoModal.classList.contains('open') || e.ctrlKey || e.metaKey || e.altKey) return;
    const step = { ArrowLeft: -1, ArrowRight: 1, ',': -1, '.': 1 }[e.key];
    const arrow = e.key.startsWith('Arrow');
    if (step && (!arrow || videoPlayer.paused)) window.bwFrames?.step(videoPlayer, step);
    else if (e.key === ' ' && e.target.tagName !== 'BUTTON') {
        if (videoPlayer.paused) videoPlayer.play().catch(() => {}); else videoPlayer.pause();
    }
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
}, true);
// Intercept any element marked as a video play link
document.addEventListener('click', e => {
    const trigger = e.target.closest('[data-video-play]');
    if (trigger) {
        e.preventDefault();
        openVideoPlayer(trigger.getAttribute('data-video-play'));
    }
});

// Delegate clicks on feed cards
document.getElementById('feed-view').addEventListener('click', e => {
    // Image → lightbox
    if (e.target.tagName === 'IMG' && e.target.closest('.card')) {
        openLightbox(e.target.src, e.target.alt);
        return;
    }
    // AI Research button
    const aiBtn = e.target.closest('.card-ai');
    if (aiBtn) { openAIResearch(aiBtn.dataset.aiSpecies); return; }
    // Share button
    const shareBtn = e.target.closest('[data-share-id]');
    if (shareBtn) { shareDetection(shareBtn.dataset.shareId, shareBtn.closest('.card')); return; }
    // Audio button
    const audioBtn = e.target.closest('[data-audio-species]');
    if (audioBtn) {
        if (audioBtn.classList.contains('playing')) {
            stopBirdCall(audioBtn);
        } else {
            playBirdCall(audioBtn.dataset.audioSpecies, audioBtn);
        }
        return;
    }
    // Reaction button
    const rxBtn = e.target.closest('[data-reaction-id]');
    if (rxBtn) { toggleReaction(rxBtn.dataset.reactionId, rxBtn.dataset.emoji, rxBtn); return; }
    // Species name → photo carousel
    const speciesLink = e.target.closest('.species-link');
    if (speciesLink) { openCarousel(speciesLink.dataset.species); return; }
    // Card body (not a control) → detail modal. Controls include the heard-bird song player and
    // the moderator select checkbox: pressing play or ticking a box must not open the detail view.
    const card = e.target.closest('.card');
    if (card && !e.target.closest('button, a, input, label, select, audio, video')) {
        openDetailModal(card.dataset.id);
        return;
    }
});

// ── Bird call audio ──────────────────────────────────────
//
// This used to ask xeno-canto's API v2, which has been retired (it answers
// 404), so "Play call" spun and then failed for every bird. v3 needs a
// personal API key, and this repository is public. Same answer as
// tools/fetch-bird-sounds.js: the curated recordings shipped with the site
// first (community-bird-sounds.js), then a live Wikimedia Commons lookup
// with the same licence rules — no key, CORS-enabled with origin=*.
//
// CC BY / BY-SA require the author and licence to be shown where the
// recording plays, so the credit is put under the button while it plays.

const CALL_OK_LICENCE  = /^(cc0|cc[- ]by(?:[- ]sa)?([- ]\d(\.\d)?)?|public domain|pd-|no restrictions)/i;
const CALL_BAD_LICENCE = /\b(nc|nd|noncommercial|noderiv)\b/i;
const CALL_MAX_BYTES   = 3 * 1024 * 1024;
const audioCache = {};          // species → { url, artist, licence, licenceUrl, source } | null
let currentAudio = null;
let currentAudioBtn = null;

// iOS reports "maybe" for ogg and then refuses to play it (see
// cmPlayableSound in community-classroom.js), so ogg is never offered there.
function callAppleWebKit() {
    const ua = navigator.userAgent || '';
    if (/iPhone|iPad|iPod/.test(ua)) return true;
    if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return true;
    return /Safari/.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS/.test(ua);
}

function callPlain(html) {
    const div = document.createElement('div');
    div.innerHTML = String(html || '');
    return (div.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

async function commonsBirdCall(species) {
    const api = 'https://commons.wikimedia.org/w/api.php?format=json&origin=*&action=query';
    // Commons' xeno-canto mirrors are titled "Latin name - English Name XC123.mp3",
    // so the quoted English name finds the bird rather than a documentary about it.
    const q = `"${species}" filetype:audio`;
    const sres = await fetch(`${api}&list=search&srnamespace=6&srlimit=15&srsearch=${encodeURIComponent(q)}`);
    if (!sres.ok) throw new Error('HTTP ' + sres.status);
    const sj = await sres.json();
    const want = species.toLowerCase();
    const noOgg = callAppleWebKit();
    let titles = ((sj.query && sj.query.search) || [])
        .map(x => x.title)
        .filter(t => t.toLowerCase().replace(/_/g, ' ').includes(want));
    const mp3 = titles.filter(t => /\.mp3$/i.test(t));
    const ogg = noOgg ? [] : titles.filter(t => /\.og[ga]$/i.test(t));
    titles = mp3.concat(ogg).slice(0, 8);
    if (!titles.length) return null;

    const ires = await fetch(`${api}&prop=imageinfo&iiprop=url|extmetadata|mime|size&titles=${encodeURIComponent(titles.join('|'))}`);
    if (!ires.ok) throw new Error('HTTP ' + ires.status);
    const ij = await ires.json();
    const byTitle = {};
    Object.values((ij.query && ij.query.pages) || {}).forEach(p => { byTitle[p.title] = p; });
    // The search returns titles in its own spelling; normalise to match.
    const norm = t => t.replace(/_/g, ' ');
    for (const t of titles) {
        const page = byTitle[norm(t)] || byTitle[t];
        const info = page && page.imageinfo && page.imageinfo[0];
        if (!info) continue;
        if (!/^audio\/|^application\/ogg$/.test(info.mime || '')) continue;
        if ((info.size || 0) > CALL_MAX_BYTES) continue;
        const meta = info.extmetadata || {};
        const get = k => (meta[k] && meta[k].value) || '';
        const licence = callPlain(get('LicenseShortName'));
        if (!licence || CALL_BAD_LICENCE.test(licence) || !CALL_OK_LICENCE.test(licence)) continue;
        return {
            url: String(info.url).split('?')[0],
            artist: callPlain(get('Artist')) || callPlain(get('Credit')) || 'Unknown',
            licence,
            licenceUrl: callPlain(get('LicenseUrl')),
            source: info.descriptionurl || '',
        };
    }
    return null;
}

async function findBirdCall(species) {
    if (species in audioCache) return audioCache[species];
    const local = (typeof birdSound === 'function') ? birdSound(species) : null;
    let rec = null;
    if (local && local.file && !(/\.og[ga]$/i.test(local.file) && callAppleWebKit())) {
        rec = { url: local.file, artist: local.artist, licence: local.licence,
                licenceUrl: local.licenceUrl, source: local.source };
    } else {
        rec = await commonsBirdCall(species);
    }
    audioCache[species] = rec;      // null is cached too: no second lookup for a bird with nothing
    return rec;
}

function callIdleLabel(btn) {
    return (btn && btn.dataset.idleLabel) || '🔊 Call';
}

function showCallCredit(btn, rec) {
    clearCallCredit();
    const host = btn && btn.closest('#detail-actions');
    if (!host || !rec) return;
    const el = document.createElement('div');
    el.className = 'call-credit';
    const lic = rec.licenceUrl
        ? `<a href="${esc(rec.licenceUrl)}" target="_blank" rel="noopener">${esc(rec.licence)}</a>`
        : esc(rec.licence);
    const src = rec.source
        ? ` · <a href="${esc(rec.source)}" target="_blank" rel="noopener">source</a>` : '';
    el.innerHTML = `🎵 Recording: ${esc(rec.artist)} · ${lic}${src}`;
    host.insertAdjacentElement('afterend', el);
}

function clearCallCredit() {
    document.querySelectorAll('.call-credit').forEach(n => n.remove());
}

async function playBirdCall(species, btn) {
    if (!species || !btn) return;
    stopBirdCall();
    btn.classList.add('loading');
    let rec;
    try {
        rec = await findBirdCall(species);
    } catch (_) {
        btn.classList.remove('loading');
        showToast('Could not load bird call audio');
        return;
    }
    btn.classList.remove('loading');
    if (!rec) { showToast(`No recording available for ${species}`); return; }

    const audio = new Audio(rec.url);
    currentAudio = audio;
    currentAudioBtn = btn;
    btn.classList.add('playing');
    btn.textContent = '⏹ Stop';
    showCallCredit(btn, rec);
    const reset = () => {
        if (currentAudio !== audio) return;
        btn.classList.remove('playing', 'loading');
        btn.textContent = callIdleLabel(btn);
        currentAudio = null; currentAudioBtn = null;
    };
    audio.addEventListener('ended', reset);
    audio.addEventListener('error', () => { reset(); clearCallCredit(); showToast('Could not play this recording'); });
    try { await audio.play(); }
    catch (_) { reset(); clearCallCredit(); showToast('Could not play this recording'); }
}

function stopBirdCall(btn) {
    if (currentAudio) { currentAudio.pause(); currentAudio.currentTime = 0; currentAudio = null; }
    const b = btn || currentAudioBtn;
    if (b) { b.classList.remove('playing', 'loading'); b.textContent = callIdleLabel(b); }
    currentAudioBtn = null;
    clearCallCredit();
}

// ── Emoji reactions (Supabase-backed, shared across users) ──
const EMOJI_MAP = { '❤️': 'liked' };
const EMOJI_REVERSE = { 'liked': '❤️' };
const EMOJI_LIST = ['❤️'];

// Returns the user ID to use for reactions — real auth ID if signed in, else anon
function getReactionUserId() {
    if (currentUser && currentUser.id) return currentUser.id;
    let id = localStorage.getItem('bwai-user-id');
    if (!id) {
        id = crypto.randomUUID();
        localStorage.setItem('bwai-user-id', id);
    }
    return id;
}

// In-memory cache of reaction data: { detectionId: { emojiKey: { count, reacted } } }
let reactionCache = {};
// Totals cache for sorting: { detectionId: totalCount }
let reactionTotals = {};

function getReactions(detectionId) {
    // Returns { emoji: count } for display, where emoji is the actual emoji character
    const data = reactionCache[detectionId] || {};
    const result = {};
    for (const [key, info] of Object.entries(data)) {
        const emoji = EMOJI_REVERSE[key];
        if (emoji) result[emoji] = info.count;
    }
    return result;
}

function isReacted(detectionId, emoji) {
    const key = EMOJI_MAP[emoji];
    return reactionCache[detectionId]?.[key]?.reacted || false;
}

function hasUserReaction(detectionId) {
    const data = reactionCache[detectionId];
    if (!data) return false;
    return Object.values(data).some(info => info.reacted);
}

function getReactionTotal(detectionId) {
    return reactionTotals[detectionId] || 0;
}

async function loadReactionCounts(detectionIds) {
    if (!detectionIds.length) return;
    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_reaction_counts`, {
            method: 'POST',
            headers: {
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ p_detection_ids: detectionIds, p_user_id: getReactionUserId() }),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data && typeof data === 'object') {
            Object.assign(reactionCache, data);
            // Update totals
            for (const [did, emojis] of Object.entries(data)) {
                let total = 0;
                for (const info of Object.values(emojis)) total += info.count;
                reactionTotals[did] = total;
            }
        }
    } catch (_) { /* silently fail — reactions are non-critical */ }
}

async function loadReactionTotals() {
    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_reaction_totals`, {
            method: 'POST',
            headers: {
                apikey: ANON_KEY,
                Authorization: `Bearer ${ANON_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({}),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data && typeof data === 'object') {
            reactionTotals = {};
            for (const [did, total] of Object.entries(data)) {
                reactionTotals[did] = total;
            }
        }
    } catch (_) { /* silently fail */ }
}

async function toggleReaction(detectionId, emoji, btn) {
    const emojiKey = EMOJI_MAP[emoji];
    if (!emojiKey) return;

    // Require signed-in user
    if (!currentUser) {
        askToSignIn({ type: 'like', id: detectionId });
        return;
    }

    // Optimistic UI update
    const wasReacted = btn.classList.contains('reacted');
    const cached = reactionCache[detectionId]?.[emojiKey];
    const oldCount = cached?.count || 0;
    const newCount = wasReacted ? Math.max(0, oldCount - 1) : oldCount + 1;

    if (!reactionCache[detectionId]) reactionCache[detectionId] = {};
    reactionCache[detectionId][emojiKey] = { count: newCount, reacted: !wasReacted };

    // Update totals
    const oldTotal = reactionTotals[detectionId] || 0;
    reactionTotals[detectionId] = wasReacted ? Math.max(0, oldTotal - 1) : oldTotal + 1;

    btn.classList.toggle('reacted', !wasReacted);
    btn.textContent = reactionBtnText(btn, emoji, newCount, !wasReacted);

    // Server call
    try {
        // The member's own token, not the bare anon key: toggle_reaction takes the account from
        // auth.uid(), and refuses ("Sign in to react as this account") when an anon-key caller
        // sends a real account's id. With the anon key every signed-in like was being rejected
        // while the button showed it as liked.
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/toggle_reaction`, {
            method: 'POST',
            headers: sbHeaders(true),
            body: JSON.stringify({ p_detection_id: detectionId, p_user_id: getReactionUserId(), p_emoji: emojiKey }),
        });
        if (!res.ok) {
            // Put the button back rather than leave a like on screen that the server refused.
            reactionCache[detectionId][emojiKey] = { count: oldCount, reacted: wasReacted };
            reactionTotals[detectionId] = oldTotal;
            updateCardReactions(detectionId);
            showToast('Could not save your like. Try signing in again.');
            return;
        }
        {
            const serverData = await res.json();
            if (serverData && typeof serverData === 'object') {
                reactionCache[detectionId] = serverData;
                // Recalculate total
                let total = 0;
                for (const info of Object.values(serverData)) total += info.count;
                reactionTotals[detectionId] = total;
                // Re-render this card's reaction buttons from server truth
                updateCardReactions(detectionId);
            }
        }
    } catch (_) { /* keep optimistic state */ }
}

function updateCardReactions(detectionId) {
    document.querySelectorAll(`[data-reaction-id="${detectionId}"]`).forEach(btn => {
        const emoji = btn.dataset.emoji;
        const emojiKey = EMOJI_MAP[emoji];
        const info = reactionCache[detectionId]?.[emojiKey];
        const count = info?.count || 0;
        const reacted = info?.reacted || false;
        btn.classList.toggle('reacted', reacted);
        btn.textContent = reactionBtnText(btn, emoji, count, reacted);
    });
}

// Button text for a reaction. Buttons marked data-label="like" (the feed card
// and the detail modal) read "❤️ Like" / "❤️ Liked · 3"; the compact count
// cells elsewhere stay as just the emoji and number.
function reactionBtnText(btn, emoji, count, reacted) {
    if (btn && btn.dataset && btn.dataset.label === 'like') {
        return likeBtnText(count, reacted);
    }
    return emoji + (count ? ' ' + count : '');
}

function likeBtnText(count, reacted) {
    return `❤️ ${reacted ? 'Liked' : 'Like'}${count ? ' · ' + count : ''}`;
}

// ── "Liked by" popover ──────────────────────────────────────
let likersCache = {};

async function showLikers(detectionId, anchor) {
    // Close any existing popover
    const existing = document.getElementById('likers-popover');
    if (existing) { existing.remove(); return; }

    const popover = document.createElement('div');
    popover.id = 'likers-popover';
    popover.className = 'likers-popover';
    popover.innerHTML = '<div class="likers-loading">Loading…</div>';
    anchor.style.position = 'relative';
    anchor.appendChild(popover);

    // Close on outside click
    const closeHandler = e => {
        if (!popover.contains(e.target) && e.target !== anchor) {
            popover.remove();
            document.removeEventListener('click', closeHandler, true);
        }
    };
    setTimeout(() => document.addEventListener('click', closeHandler, true), 0);

    try {
        // Fetch reaction records for this detection
        const rxRes = await fetch(
            `${SUPABASE_URL}/rest/v1/detection_reactions?detection_id=eq.${detectionId}&emoji=eq.liked&select=user_id,created_at&order=created_at.desc`,
            { headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` } }
        );
        if (!rxRes.ok) throw new Error('fetch failed');
        const reactions = await rxRes.json();

        if (!reactions.length) {
            popover.innerHTML = '<div class="likers-empty">No likes yet</div>';
            return;
        }

        // Fetch user profiles for the user IDs
        const userIds = [...new Set(reactions.map(r => r.user_id))];
        const profileRes = await fetch(
            `${SUPABASE_URL}/rest/v1/user_profiles?id=in.(${userIds.map(id => `"${id}"`).join(',')})&select=id,display_name`,
            { headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` } }
        );
        const profiles = profileRes.ok ? await profileRes.json() : [];
        const nameMap = {};
        profiles.forEach(p => { nameMap[p.id] = p.display_name; });

        // Build list
        const names = reactions.map(r => nameMap[r.user_id] || null).filter(Boolean);
        const anonCount = reactions.length - names.length;

        let html = '<div class="likers-list">';
        if (names.length) {
            html += names.map(n => `<div class="liker-name">❤️ ${n}</div>`).join('');
        }
        if (anonCount > 0) {
            html += `<div class="liker-anon">${anonCount} anonymous like${anonCount > 1 ? 's' : ''}</div>`;
        }
        html += '</div>';
        popover.innerHTML = html;
    } catch {
        popover.innerHTML = '<div class="likers-empty">Could not load likes</div>';
    }
}

// ── Gallery view ────────────────────────────────────────────
async function loadAllThenRenderGallery() {
    if (!feedExhausted) {
        document.getElementById('gallery-grid').innerHTML =
            '<div class="feed-loading" style="grid-column:1/-1;">Loading all detections…</div>';
        await loadAllDetections();
    }
    renderGallery();
}

function buildGalleryData() {
    const visible = applyClientFilters(allDetections);
    const speciesMap = {};
    for (const d of visible) {
        if (!d.species) continue;
        if (!speciesMap[d.species]) {
            speciesMap[d.species] = { species: d.species, photos: [], lastSeen: d.detected_at, rarity: d.rarity };
        }
        const entry = speciesMap[d.species];
        if (birdPhotoUrl(d)) entry.photos.push({ id: d.id, url: d.image_url, date: d.detected_at, species: d.species });
        if (d.detected_at > entry.lastSeen) entry.lastSeen = d.detected_at;
        // Keep highest rarity
        if (!entry.rarity && d.rarity) entry.rarity = d.rarity;
        if (d.rarity === 'Very Rare') entry.rarity = 'Very Rare';
        else if (d.rarity === 'Rare' && entry.rarity !== 'Very Rare') entry.rarity = 'Rare';
    }
    return Object.values(speciesMap).filter(s => s.photos.length > 0);
}

// Fisher–Yates, mutates + returns the input array.
function shuffleArray(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// Sum reaction totals across all photos of a species.
function speciesLikeTotal(s) {
    let total = 0;
    for (const p of s.photos) total += getReactionTotal(p.id) || 0;
    return total;
}

async function onGallerySortChange() {
    const sort = document.getElementById('gallery-sort').value;
    // Ensure reaction totals are available before sorting by likes.
    if (sort === 'liked') await loadReactionTotals();
    renderGallery();
}

function renderGallery() {
    const species = buildGalleryData();
    const sort = document.getElementById('gallery-sort').value;
    if (sort === 'count')  species.sort((a, b) => b.photos.length - a.photos.length);
    if (sort === 'alpha')  species.sort((a, b) => a.species.localeCompare(b.species));
    if (sort === 'recent') species.sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));
    if (sort === 'liked')  species.sort((a, b) => speciesLikeTotal(b) - speciesLikeTotal(a));
    if (sort === 'random') shuffleArray(species);

    const grid = document.getElementById('gallery-grid');
    if (!species.length) {
        grid.innerHTML = '<div class="feed-empty" style="grid-column:1/-1;">No photos match your filters.</div>';
        return;
    }
    grid.innerHTML = species.map(s => {
        const rarityClass = s.rarity ? 'rarity-' + s.rarity.toLowerCase().replace(/\s+/g, '-') : '';
        return `
        <div class="gallery-card" data-gallery-species="${esc(s.species)}">
            <img src="${s.photos[0].url}" alt="${esc(s.species)}" loading="lazy">
            <span class="gallery-card-badge">${s.photos.length} photo${s.photos.length !== 1 ? 's' : ''}</span>
            <div class="gallery-card-info">
                <div class="gallery-card-species">${esc(s.species)}</div>
                <div class="gallery-card-meta">
                    Last seen ${fmtDetectedAt(s.lastSeen)}${s.rarity ? ` · <span class="${rarityClass}">${esc(s.rarity)}</span>` : ''}
                </div>
            </div>
        </div>`;
    }).join('');

    grid.querySelectorAll('.gallery-card').forEach(card => {
        card.addEventListener('click', () => {
            const sp = card.dataset.gallerySpecies;
            const data = buildGalleryData().find(s => s.species === sp);
            if (data) openSlideshowForSpecies(data);
        });
    });
}

// ── Slideshow ────────────────────────────────────────────
const slideshowModal = document.getElementById('slideshow-modal');
const slideshowImgA  = document.getElementById('slideshow-img-a');
const slideshowImgB  = document.getElementById('slideshow-img-b');
let slideshowPhotos = [];
let slideshowIdx = 0;
let slideshowTimer = null;
let slideshowPaused = false;
const SLIDESHOW_INTERVAL = 4000; // ms per photo
let slideshowProgressRAF = null;
let slideshowSlideStart = 0;
let slideshowActiveSlot = 0; // 0 = A, 1 = B
let slideshowIdleTimer = null;
let slideshowSlideToken = 0; // increments on each showSlideshowSlide call
let slideshowSortMode = 'count';     // gallery-wide sort used to start the slideshow
let slideshowFilterSpecies = null;   // non-null when viewing a single species

const SLIDESHOW_TRANSITIONS = [
    { id: 'fade',     label: '✦ Fade'      },
    { id: 'slide',    label: '▸ Slide'     },
    { id: 'kenburns', label: '⊙ Ken Burns' },
    { id: 'blur',     label: '◌ Blur'      },
    { id: 'random',   label: '⟲ Random'    }
];
let slideshowTransitionIdx = 0;

function openSlideshowForSpecies(speciesData) {
    slideshowSortMode = null;
    slideshowFilterSpecies = speciesData.species;
    slideshowPhotos = speciesData.photos;
    startSlideshowPlayback();
}

async function startSlideshow() {
    const sort = document.getElementById('gallery-sort').value;
    slideshowSortMode = sort;
    slideshowFilterSpecies = null;
    // Ensure reaction totals are loaded when the user picked "Liked".
    if (sort === 'liked') await loadReactionTotals();

    const species = buildGalleryData();
    if (sort === 'count')  species.sort((a, b) => b.photos.length - a.photos.length);
    if (sort === 'alpha')  species.sort((a, b) => a.species.localeCompare(b.species));
    if (sort === 'recent') species.sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));
    if (sort === 'liked')  species.sort((a, b) => speciesLikeTotal(b) - speciesLikeTotal(a));

    const all = [];
    for (const s of species) {
        for (const p of s.photos) all.push(p);
    }

    // Liked: drop photos with zero total reactions, order the rest by likes desc.
    if (sort === 'liked') {
        const withLikes = all.filter(p => (getReactionTotal(p.id) || 0) > 0);
        withLikes.sort((a, b) => getReactionTotal(b.id) - getReactionTotal(a.id));
        if (!withLikes.length) { showToast('No liked photos yet'); return; }
        slideshowPhotos = withLikes;
        startSlideshowPlayback();
        return;
    }

    // Random: shuffle the flat photo list for a true mix across species.
    if (sort === 'random') shuffleArray(all);

    if (!all.length) { showToast('No photos to show'); return; }
    slideshowPhotos = all;
    startSlideshowPlayback();
}

function startSlideshowPlayback() {
    slideshowIdx = 0;
    slideshowPaused = false;
    slideshowActiveSlot = 0;
    // Reset slide slots to a known clean state
    [slideshowImgA, slideshowImgB].forEach(el => {
        el.className = 'slideshow-slide';
        el.removeAttribute('src');
    });
    document.getElementById('slideshow-playpause').textContent = '⏸';
    slideshowModal.classList.add('open');
    lockScroll();
    showSlideshowSlide(0);
    startSlideshowTimer();
    requestSlideshowFullscreen();
    bumpSlideshowIdle();
}

function showSlideshowSlide(direction) {
    const photo = slideshowPhotos[slideshowIdx];
    if (!photo) return;

    const myToken = ++slideshowSlideToken;

    // If the user picked "random", roll a fresh transition for this slide.
    if (SLIDESHOW_TRANSITIONS[slideshowTransitionIdx].id === 'random') {
        const pool = SLIDESHOW_TRANSITIONS.filter(t => t.id !== 'random');
        slideshowModal.dataset.transition = pool[Math.floor(Math.random() * pool.length)].id;
    }

    document.getElementById('slideshow-caption').textContent = photo.species || '';
    document.getElementById('slideshow-counter').textContent =
        `${slideshowIdx + 1} / ${slideshowPhotos.length}`;

    const transition = slideshowModal.dataset.transition || 'fade';
    const slots = [slideshowImgA, slideshowImgB];
    const currentImg = slots[slideshowActiveSlot];
    const nextImg    = slots[1 - slideshowActiveSlot];

    const commit = () => {
        if (myToken !== slideshowSlideToken) return; // superseded by a newer call
        // Reset any leftover transition classes on the incoming slide
        nextImg.className = 'slideshow-slide';
        nextImg.alt = photo.species || '';

        if (transition === 'slide' && direction) {
            // Position the incoming slide off-screen, then animate it in.
            nextImg.classList.add(direction > 0 ? 'from-right' : 'from-left');
            // Force layout so the starting transform is applied
            void nextImg.offsetWidth;
            nextImg.classList.remove('from-right', 'from-left');
            nextImg.classList.add('active');
            currentImg.classList.remove('active');
            currentImg.classList.add(direction > 0 ? 'exit-left' : 'exit-right');
        } else {
            // Crossfade (fade / kenburns / blur)
            nextImg.classList.add('active');
            currentImg.classList.remove('active');
        }

        slideshowActiveSlot = 1 - slideshowActiveSlot;
    };

    // Preload before swapping so the crossfade reveals a fully-loaded image.
    const pre = new Image();
    let done = false;
    const finish = () => {
        if (done) return;
        done = true;
        if (myToken !== slideshowSlideToken) return; // stale
        nextImg.src = photo.url;
        requestAnimationFrame(commit);
    };
    pre.onload = finish;
    pre.onerror = finish;
    pre.src = photo.url;
    // Safety net in case the browser never fires load/error
    setTimeout(finish, 1200);
}

function startSlideshowTimer() {
    clearTimeout(slideshowTimer);
    cancelAnimationFrame(slideshowProgressRAF);
    if (slideshowPaused) {
        document.getElementById('slideshow-progress-fill').style.width = '0%';
        return;
    }
    slideshowSlideStart = performance.now();
    function tick() {
        const elapsed = performance.now() - slideshowSlideStart;
        const pct = Math.min(100, (elapsed / SLIDESHOW_INTERVAL) * 100);
        document.getElementById('slideshow-progress-fill').style.width = pct + '%';
        if (pct < 100) slideshowProgressRAF = requestAnimationFrame(tick);
    }
    tick();
    slideshowTimer = setTimeout(() => {
        slideshowIdx = (slideshowIdx + 1) % slideshowPhotos.length;
        showSlideshowSlide(1);
        startSlideshowTimer();
    }, SLIDESHOW_INTERVAL);
}

function toggleSlideshowPause() {
    slideshowPaused = !slideshowPaused;
    document.getElementById('slideshow-playpause').textContent = slideshowPaused ? '▶' : '⏸';
    if (!slideshowPaused) startSlideshowTimer();
    else {
        clearTimeout(slideshowTimer);
        cancelAnimationFrame(slideshowProgressRAF);
        document.getElementById('slideshow-progress-fill').style.width = '0%';
    }
    bumpSlideshowIdle();
}

function slideshowNav(dir) {
    slideshowIdx = (slideshowIdx + dir + slideshowPhotos.length) % slideshowPhotos.length;
    showSlideshowSlide(dir);
    if (!slideshowPaused) startSlideshowTimer();
    bumpSlideshowIdle();
}

function cycleSlideshowTransition() {
    slideshowTransitionIdx = (slideshowTransitionIdx + 1) % SLIDESHOW_TRANSITIONS.length;
    const mode = SLIDESHOW_TRANSITIONS[slideshowTransitionIdx];
    // For 'random', leave a harmless default in place; showSlideshowSlide
    // will roll a fresh pick on the next slide change.
    if (mode.id !== 'random') slideshowModal.dataset.transition = mode.id;
    const btn = document.getElementById('slideshow-transition-btn');
    if (btn) btn.textContent = mode.label;
    bumpSlideshowIdle();
}

// Fullscreen helpers (with webkit prefix for Safari)
function isSlideshowFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
}
function requestSlideshowFullscreen() {
    const el = slideshowModal;
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (req && !isSlideshowFullscreen()) {
        try { req.call(el).catch(() => {}); } catch (_) { /* user-gesture required; ignore */ }
    }
}
function exitSlideshowFullscreen() {
    const ex = document.exitFullscreen || document.webkitExitFullscreen;
    if (ex && isSlideshowFullscreen()) {
        try { ex.call(document).catch(() => {}); } catch (_) { /* ignore */ }
    }
}
function toggleSlideshowFullscreen() {
    if (isSlideshowFullscreen()) exitSlideshowFullscreen();
    else requestSlideshowFullscreen();
    bumpSlideshowIdle();
}

function bumpSlideshowIdle() {
    slideshowModal.classList.remove('idle');
    clearTimeout(slideshowIdleTimer);
    slideshowIdleTimer = setTimeout(() => {
        if (slideshowModal.classList.contains('open') && !slideshowPaused) {
            slideshowModal.classList.add('idle');
        }
    }, 2500);
}

function closeSlideshow() {
    if (!slideshowModal.classList.contains('open')) return;
    slideshowModal.classList.remove('open', 'idle');
    clearTimeout(slideshowTimer);
    clearTimeout(slideshowIdleTimer);
    cancelAnimationFrame(slideshowProgressRAF);
    exitSlideshowFullscreen();
    unlockScroll();
}

document.getElementById('slideshow-close').addEventListener('click', closeSlideshow);

// Silently merge new detections into a running slideshow after a feed refresh
function refreshSlideshowPhotos() {
    if (!slideshowModal.classList.contains('open')) return;
    if (!slideshowPhotos.length) return;

    const currentId = slideshowPhotos[slideshowIdx]?.id;
    const sort = slideshowSortMode;

    let newPhotos;

    if (slideshowFilterSpecies) {
        // Species-specific slideshow — only include photos of that species
        const visible = applyClientFilters(allDetections);
        newPhotos = visible
            .filter(d => d.species === slideshowFilterSpecies && birdPhotoUrl(d))
            .map(d => ({ id: d.id, url: d.image_url, date: d.detected_at, species: d.species }));
        if (!newPhotos.length) return;
    } else if (sort === 'liked') {
        const species = buildGalleryData();
        const all = [];
        for (const s of species) for (const p of s.photos) all.push(p);
        newPhotos = all.filter(p => (getReactionTotal(p.id) || 0) > 0);
        newPhotos.sort((a, b) => getReactionTotal(b.id) - getReactionTotal(a.id));
        if (!newPhotos.length) return;
    } else {
        const species = buildGalleryData();
        if (sort === 'count')  species.sort((a, b) => b.photos.length - a.photos.length);
        if (sort === 'alpha')  species.sort((a, b) => a.species.localeCompare(b.species));
        if (sort === 'recent') species.sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));
        const all = [];
        for (const s of species) for (const p of s.photos) all.push(p);
        if (!all.length) return;

        if (sort === 'random') {
            // Keep existing order, append only genuinely new photos
            const existingIds = new Set(slideshowPhotos.map(p => p.id));
            const added = all.filter(p => !existingIds.has(p.id));
            if (!added.length) return;
            shuffleArray(added);
            // Insert new photos after the current position so they appear naturally
            slideshowPhotos.splice(slideshowIdx + 1, 0, ...added);
            document.getElementById('slideshow-counter').textContent =
                `${slideshowIdx + 1} / ${slideshowPhotos.length}`;
            return;
        }

        newPhotos = all;
    }

    // Check if anything actually changed
    if (newPhotos.length === slideshowPhotos.length &&
        newPhotos.every((p, i) => p.id === slideshowPhotos[i].id)) return;

    slideshowPhotos = newPhotos;

    // Restore position to the photo we were showing
    if (currentId) {
        const newIdx = slideshowPhotos.findIndex(p => p.id === currentId);
        slideshowIdx = newIdx >= 0 ? newIdx : Math.min(slideshowIdx, slideshowPhotos.length - 1);
    }

    document.getElementById('slideshow-counter').textContent =
        `${slideshowIdx + 1} / ${slideshowPhotos.length}`;
}
document.getElementById('slideshow-prev').addEventListener('click', () => slideshowNav(-1));
document.getElementById('slideshow-next').addEventListener('click', () => slideshowNav(1));
// Reveal chrome on any pointer activity inside the modal
slideshowModal.addEventListener('mousemove', bumpSlideshowIdle);
slideshowModal.addEventListener('touchstart', bumpSlideshowIdle, { passive: true });

// Keep the fullscreen button icon in sync when the user exits via Esc, etc.
function syncFullscreenButton() {
    const btn = document.getElementById('slideshow-fullscreen-btn');
    if (!btn) return;
    btn.textContent = isSlideshowFullscreen() ? '⤢' : '⛶';
}
document.addEventListener('fullscreenchange', syncFullscreenButton);
document.addEventListener('webkitfullscreenchange', syncFullscreenButton);

// Arrow keys for slideshow navigation
document.addEventListener('keydown', e => {
    if (!slideshowModal.classList.contains('open')) return;
    if (e.key === 'ArrowLeft')  { slideshowNav(-1); e.preventDefault(); }
    if (e.key === 'ArrowRight') { slideshowNav(1);  e.preventDefault(); }
    if (e.key === ' ')          { toggleSlideshowPause(); e.preventDefault(); }
    if (e.key === 'f' || e.key === 'F') { toggleSlideshowFullscreen(); e.preventDefault(); }
    if (e.key === 't' || e.key === 'T') { cycleSlideshowTransition(); e.preventDefault(); }
});

// ── Species photo carousel ────────────────────────────────
const carouselModal = document.getElementById('carousel-modal');

function closeCarousel() {
    carouselModal.classList.remove('open');
    unlockScroll();
}

document.getElementById('carousel-close').addEventListener('click', closeCarousel);
carouselModal.addEventListener('click', e => { if (e.target === carouselModal) closeCarousel(); });

function openCarousel(species) {
    if (!species) return;
    const photos = allDetections.filter(d => d.species === species && birdPhotoUrl(d));
    document.getElementById('carousel-title').textContent = `📸 ${species} — ${photos.length} photo${photos.length !== 1 ? 's' : ''}`;
    const grid = document.getElementById('carousel-grid');
    if (!photos.length) {
        grid.innerHTML = '<p class="carousel-empty">No photos found for this species.</p>';
    } else {
        grid.innerHTML = photos.map(d =>
            `<img src="${escUrl(d.image_url)}" alt="${esc(d.species)}" loading="lazy" title="${fmtDetectedAt(d.detected_at)}">`
        ).join('');
        // Clicking a carousel photo opens the full lightbox
        grid.querySelectorAll('img').forEach(img => img.addEventListener('click', () => {
            closeCarousel();
            openLightbox(img.src, img.alt);
        }));
    }
    carouselModal.classList.add('open');
    lockScroll();
}

// ── Liked Detections (Stats tab) ─────────────────────────
let likesResortTimer = null;
let likesPollInterval = null;
let lastLikesSignature = '';

function likesSignature(rows) {
    return rows.map(r => `${r.d.id}:${r.wow}:${r.liked}:${r.celebrate}:${r.bird}`).join('|');
}

function buildLikesRows() {
    const visible = applyClientFilters(allDetections);
    return visible.map(d => {
        const data = reactionCache[d.id] || {};
        const liked     = data.liked?.count || 0;
        return { d, liked, total: liked };
    }).filter(r => r.total > 0)
      .sort((a, b) => b.total - a.total);
}

function likesRowHtml(r, rank) {
    const rarityClass = r.d.rarity ? 'rarity-' + r.d.rarity.toLowerCase().replace(/\s+/g, '-') : '';
    const photoBtn = r.d.image_url
        ? `<img src="${escUrl(r.d.image_url)}" alt="${esc(r.d.species)}" style="width:32px;height:32px;object-fit:cover;border-radius:4px;cursor:pointer;vertical-align:middle;" onclick="openLightbox('${escJs(r.d.image_url)}','${escJs(r.d.species)}')">`
        : '';
    const videoBtn = r.d.video_url
        ? `<a href="${escUrl(r.d.video_url)}" data-video-play="${escUrl(r.d.video_url)}" target="_blank" rel="noopener" title="Watch video" style="font-size:1.75rem;vertical-align:middle;text-decoration:none;">🎬</a>`
        : '';
    const rxBtn = (emoji, count) => {
        const reacted = isReacted(r.d.id, emoji);
        return `<button class="reaction-btn${reacted ? ' reacted' : ''}" data-reaction-id="${r.d.id}" data-emoji="${emoji}" style="font-size:0.85rem;padding:2px 6px;">${emoji}${count ? ' ' + count : ''}</button>`;
    };
    return `<tr data-likes-id="${r.d.id}">
        <td class="stats-rank likes-rank">${rank}</td>
        <td class="stats-species-name" style="white-space:nowrap;">${esc(r.d.species || 'Unknown')}${r.d.rarity
            ? ` <span class="rarity-badge ${rarityClass}">${esc(r.d.rarity)}</span>` : ''}</td>
        <td style="white-space:nowrap;">${r.d.feeders?.display_name ? feederMarkByName(r.d.feeders.display_name) + esc(r.d.feeders.display_name) : ''}</td>
        <td>${r.d.zip_code ? esc(r.d.zip_code) : ''}</td>
        <td style="white-space:nowrap;">${fmtDetectedAt(r.d.detected_at)}</td>
        <td style="text-align:center;">${rxBtn('❤️', r.liked)}</td>
        <td class="likes-total" data-total="${r.total}" style="text-align:center;font-weight:600;">${r.total}</td>
        <td style="text-align:center;white-space:nowrap;">${photoBtn} ${videoBtn}</td>
    </tr>`;
}

function likesTableHtml(rows) {
    return `<table class="stats-table" style="table-layout:auto;">
        <thead><tr>
            <th class="stats-rank">#</th>
            <th>Species</th>
            <th>Feeder</th>
            <th>ZIP</th>
            <th>Detected</th>
            <th style="text-align:center;">❤️</th>
            <th style="text-align:center;">Total</th>
            <th style="text-align:center;">Media</th>
        </tr></thead>
        <tbody>${rows.map((r, i) => likesRowHtml(r, i + 1)).join('')}</tbody>
    </table>`;
}

async function renderLikesPanel() {
    const panel = document.getElementById('stats-likes');
    panel.innerHTML = '<div class="feed-loading">Loading reaction data…</div>';

    if (!feedExhausted) await loadAllDetections();
    await loadReactionTotals();
    const ids = allDetections.map(d => d.id);
    if (ids.length) await loadReactionCounts(ids);

    const rows = buildLikesRows();
    if (rows.length === 0) {
        panel.innerHTML = '<div class="feed-empty">No reactions yet. Like some detections to see stats here!</div>';
        lastLikesSignature = '';
        return;
    }
    lastLikesSignature = likesSignature(rows);

    // Wire up click handler (event delegation)
    panel.onclick = (e) => {
        const rxBtn = e.target.closest('[data-reaction-id]');
        if (!rxBtn) return;
        toggleReaction(rxBtn.dataset.reactionId, rxBtn.dataset.emoji, rxBtn);
        // Update total cell in-place
        const row = rxBtn.closest('tr');
        if (row) {
            const countCells = row.querySelectorAll('[data-reaction-id]');
            let total = 0;
            countCells.forEach(btn => {
                const txt = btn.textContent.replace(/[^\d]/g, '');
                total += parseInt(txt, 10) || 0;
            });
            const totalCell = row.querySelector('.likes-total');
            if (totalCell) { totalCell.textContent = total; totalCell.dataset.total = total; }
        }
        // Debounce animated re-sort after 3s of inactivity
        clearTimeout(likesResortTimer);
        likesResortTimer = setTimeout(() => resortLikesPanel(), 3000);
    };

    panel.innerHTML = likesTableHtml(rows);
}

async function resortLikesPanel() {
    const panel = document.getElementById('stats-likes');
    const tbody = panel.querySelector('tbody');
    if (!tbody) return;

    // Ensure all detections are loaded (auto-refresh may have reset to page 1)
    if (!feedExhausted) await loadAllDetections();

    // Fetch fresh data from server (includes other users' reactions)
    await loadReactionTotals();
    const ids = allDetections.map(d => d.id);
    if (ids.length) await loadReactionCounts(ids);

    // Build new sorted rows
    const rows = buildLikesRows();
    if (rows.length === 0) {
        panel.innerHTML = '<div class="feed-empty">No reactions yet. Like some detections to see stats here!</div>';
        lastLikesSignature = '';
        return;
    }

    // Skip the DOM rebuild entirely when nothing has changed.
    // This is the common case on idle polls and eliminates the scroll jump
    // caused by tbody.innerHTML replacement + scroll anchor recalculation.
    const signature = likesSignature(rows);
    if (signature === lastLikesSignature) return;
    lastLikesSignature = signature;

    // Capture old positions and scores RIGHT BEFORE DOM change (after all async work)
    const scrollY = window.scrollY;
    const oldRows = tbody.querySelectorAll('tr[data-likes-id]');
    const oldPositions = {};
    const oldScores = {};
    oldRows.forEach(tr => {
        const id = tr.dataset.likesId;
        oldPositions[id] = tr.getBoundingClientRect();
        const totalCell = tr.querySelector('.likes-total');
        oldScores[id] = parseInt(totalCell?.dataset.total, 10) || 0;
    });

    // Replace tbody content
    tbody.innerHTML = rows.map((r, i) => likesRowHtml(r, i + 1)).join('');

    // Restore scroll position
    window.scrollTo(0, scrollY);

    // FLIP animation: move new rows from old positions
    const newRows = tbody.querySelectorAll('tr[data-likes-id]');
    newRows.forEach(tr => {
        const id = tr.dataset.likesId;
        const newRect = tr.getBoundingClientRect();

        if (oldPositions[id]) {
            const deltaY = oldPositions[id].top - newRect.top;
            if (Math.abs(deltaY) > 1) {
                // Invert: place at old position instantly
                tr.style.transform = `translateY(${deltaY}px)`;
                // Force layout so the browser registers the starting position
                tr.getBoundingClientRect();
                // Play: animate to final position
                tr.classList.add('likes-row-flip');
                tr.style.transform = '';
                tr.addEventListener('transitionend', () => {
                    tr.classList.remove('likes-row-flip');
                }, { once: true });
            }
        } else {
            // New row that wasn't in the table before
            tr.classList.add('likes-row-new');
            tr.addEventListener('animationend', () => tr.classList.remove('likes-row-new'), { once: true });
        }

        // Flash score cells that changed
        const newTotal = parseInt(tr.querySelector('.likes-total')?.dataset.total, 10) || 0;
        if (oldScores[id] !== undefined && oldScores[id] !== newTotal) {
            const totalCell = tr.querySelector('.likes-total');
            if (totalCell) {
                totalCell.classList.add('likes-score-changed');
                totalCell.addEventListener('animationend', () => totalCell.classList.remove('likes-score-changed'), { once: true });
            }
            // Also flash individual emoji cells that changed
            tr.querySelectorAll('[data-reaction-id]').forEach(btn => {
                btn.closest('td')?.classList.add('likes-score-changed');
                btn.closest('td')?.addEventListener('animationend', function() { this.classList.remove('likes-score-changed'); }, { once: true });
            });
        }
    });
}

// ── Species comparison (Stats tab) ────────────────────────
function renderCompare() {
    const species = [...new Set(allDetections.map(d => d.species).filter(Boolean))].sort();
    const panel   = document.getElementById('stats-compare');
    if (species.length < 2) {
        panel.innerHTML = '<p style="color:var(--color-gray-500);padding:1rem;">Not enough species data to compare.</p>';
        return;
    }
    const sel = (id, label, defaultIdx) => `
        <div style="display:flex;flex-direction:column;gap:4px;flex:1;min-width:140px;">
            <label style="font-size:0.8rem;font-weight:600;color:var(--color-gray-500);">${label}</label>
            <select id="${id}" class="filter-select" onchange="updateCompare()">
                ${species.map((s, i) => `<option value="${s}"${i === defaultIdx ? ' selected' : ''}>${s}</option>`).join('')}
            </select>
        </div>`;
    panel.innerHTML = `
        <div class="compare-selects">
            ${sel('compare-a', 'Species A', 0)}
            <div style="padding-top:20px;font-size:1.25rem;color:var(--color-gray-500);">⚖️</div>
            ${sel('compare-b', 'Species B', 1)}
        </div>
        <div id="compare-result"></div>`;
    updateCompare();
}

function updateCompare() {
    const a = document.getElementById('compare-a')?.value;
    const b = document.getElementById('compare-b')?.value;
    if (!a || !b) return;
    const statsFor = sp => {
        const rows = allDetections.filter(d => d.species === sp);
        const days = new Set(rows.map(d => d.detected_at ? localDayKey(d.detected_at) : null).filter(Boolean)).size;
        const feeders = new Set(rows.map(d => d.feeders?.display_name).filter(Boolean)).size;
        const temps = rows.map(d => d.temperature).filter(t => t != null);
        const avgTemp = temps.length ? (temps.reduce((s, t) => s + t, 0) / temps.length).toFixed(1) : '—';
        const hours = rows.map(d => new Date(d.detected_at).getHours());
        const peakHour = hours.length ? hours.reduce((a, b, _, arr) => {
            const freq = v => arr.filter(x => x === v).length;
            return freq(a) >= freq(b) ? a : b;
        }) : null;
        const peakStr = peakHour !== null ? `${peakHour}:00–${peakHour + 1}:00` : '—';
        return { count: rows.length, days, feeders, avgTemp, peakStr };
    };
    const sa = statsFor(a), sb = statsFor(b);
    const win = (va, vb) => va > vb ? ['compare-winner', ''] : va < vb ? ['', 'compare-winner'] : ['', ''];
    const [wa1, wb1] = win(sa.count, sb.count);
    const [wa2, wb2] = win(sa.days, sb.days);
    const [wa3, wb3] = win(sa.feeders, sb.feeders);
    document.getElementById('compare-result').innerHTML = `
        <table class="compare-table">
            <thead><tr><th>Metric</th><th>${esc(a)}</th><th>${esc(b)}</th></tr></thead>
            <tbody>
                <tr><td>Total detections</td><td class="${wa1}">${sa.count}</td><td class="${wb1}">${sb.count}</td></tr>
                <tr><td>Active days</td><td class="${wa2}">${sa.days}</td><td class="${wb2}">${sb.days}</td></tr>
                <tr><td>Feeders visited</td><td class="${wa3}">${sa.feeders}</td><td class="${wb3}">${sb.feeders}</td></tr>
                <tr><td>Avg temperature</td><td>${sa.avgTemp}${sa.avgTemp !== '—' ? '°F' : ''}</td><td>${sb.avgTemp}${sb.avgTemp !== '—' ? '°F' : ''}</td></tr>
                <tr><td>Peak hour</td><td>${sa.peakStr}</td><td>${sb.peakStr}</td></tr>
            </tbody>
        </table>`;
}

// ── Helpers ──────────────────────────────────────────────
function esc(str) {
    if (!str) return '';
    return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
              .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

/**
 * Escape for a SINGLE-QUOTED JS STRING that lives inside a double-quoted HTML
 * attribute — i.e. onclick="fn('...')".
 *
 * esc() is wrong there and fails silently. It turns ' into &#39;, the HTML
 * parser decodes that back to ' when it parses the attribute, and the JS the
 * browser then evaluates is  fn('Cooper's Hawk')  — a syntax error, so the
 * handler never runs and the button looks dead with nothing in the UI to say
 * why. That hit every bird whose name carries an apostrophe, which in North
 * America is a lot of them: Cooper's Hawk, Brewer's Blackbird, Anna's
 * Hummingbird, Bewick's Wren, Wilson's Warbler.
 *
 * So: backslash-escape the apostrophe for JS, and HTML-escape everything else.
 * The apostrophe is deliberately NOT turned into an entity, and " becomes
 * &quot; which decodes to a plain " that is harmless inside a '-quoted string.
 * Order matters — backslashes first, or the escapes we add get re-escaped.
 *
 * Still XSS-safe: < > & are entity-escaped, and ' cannot terminate the literal.
 * Where a handler is being written or edited, prefer data- attributes and
 * fn(this) — no escaping question arises at all.
 */
function escJs(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * A photo or video address for a src or href. Feeders send these, so only web addresses get
 * through (never javascript:), escaped so a quote mark can't end the attribute early.
 * Private media is signed into an https address before it reaches a page.
 */
function escUrl(url) {
    return /^https?:\/\//i.test(url || '') ? esc(String(url)) : '';
}

// ── Push notifications for rare birds ────────────────────
let notificationsEnabled = false;
const seenRareIds = new Set(JSON.parse(localStorage.getItem('bwai-seen-rare') || '[]'));

function updateNotifBtn() {
    const btn = document.getElementById('notif-toggle');
    if (notificationsEnabled) {
        btn.textContent  = '🔔 Notifying';
        btn.style.background = '#2d5a3d';
    } else {
        btn.textContent  = '🔔 Notify rare';
        btn.style.background = 'var(--color-gray-500)';
    }
}

async function requestNotifPermission() {
    if (!('Notification' in window)) { alert('Notifications are not supported in this browser.'); return; }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
        notificationsEnabled = true;
        document.getElementById('notif-banner').style.display = 'none';
        updateNotifBtn();
    }
}

function toggleNotifications() {
    if (!('Notification' in window)) { alert('Notifications are not supported in this browser.'); return; }
    if (Notification.permission === 'denied') {
        alert('Notification permission was denied. Please enable it in your browser settings and reload.');
        return;
    }
    if (!notificationsEnabled) {
        if (Notification.permission === 'granted') {
            notificationsEnabled = true;
            updateNotifBtn();
        } else {
            // Show the inline banner asking for permission
            document.getElementById('notif-banner').style.display = 'flex';
        }
    } else {
        notificationsEnabled = false;
        updateNotifBtn();
    }
}

function checkForRareNotifications(detections) {
    if (!notificationsEnabled || Notification.permission !== 'granted') return;
    const rare = detections.filter(d =>
        (d.rarity === 'Rare' || d.rarity === 'Very Rare') && !isPendingId(d) && !seenRareIds.has(d.id)
    );
    rare.forEach(d => {
        seenRareIds.add(d.id);
        localStorage.setItem('bwai-seen-rare', JSON.stringify([...seenRareIds]));
        if (d.rarity === 'Very Rare') launchConfetti();
        const notif = new Notification(`${d.rarity} bird detected! 🐦`, {
            body: `${d.species}${d.feeders?.display_name ? ' at ' + d.feeders.display_name : ''}${d.zip_code ? ' (' + d.zip_code + ')' : ''}`,
            icon: d.image_url || '',
            tag:  String(d.id),
        });
        notif.onclick = () => { window.focus(); notif.close(); };
    });
}

// Offer notifications if not yet decided
window.addEventListener('load', () => {
    if ('Notification' in window && Notification.permission === 'default') {
        setTimeout(() => {
            document.getElementById('notif-banner').style.display = 'flex';
        }, 4000);
    }
});

// ── Animated KPI counter ─────────────────────────────────
function animateCount(el, target, duration = 600) {
    const start    = performance.now();
    const from     = parseInt(el.textContent.replace(/\D/g, '')) || 0;
    const isFloat  = String(target).includes('.');
    const decimals = isFloat ? 1 : 0;
    function step(now) {
        const t   = Math.min((now - start) / duration, 1);
        const ease = 1 - Math.pow(1 - t, 3);   // ease-out cubic
        const val  = from + (target - from) * ease;
        el.textContent = isFloat ? val.toFixed(decimals) : Math.round(val).toLocaleString();
        if (t < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
}

// ── Very Rare confetti burst ─────────────────────────────
const CONFETTI_COLORS = ['#2d5a3d','#d4a574','#e74c3c','#3498db','#f39c12','#9b59b6','#fff'];

function launchConfetti(count = 80) {
    for (let i = 0; i < count; i++) {
        const el = document.createElement('div');
        el.className = 'confetti-piece';
        el.style.left     = Math.random() * 100 + 'vw';
        el.style.top      = '-10px';
        el.style.background = CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)];
        el.style.animationDuration = (1.2 + Math.random() * 1.6) + 's';
        el.style.animationDelay   = (Math.random() * 0.6) + 's';
        document.body.appendChild(el);
        el.addEventListener('animationend', () => el.remove());
    }
}

// ── Sharing a detection ──────────────────────────────────
//
// 🔗 Share opens a small menu: the phone's own share sheet (with the photo
// itself where the browser can send files, so Instagram, Messages, etc. get
// the picture and not just a link), the main social sites, email, copy link
// and download. Only public detections can be shared: a private feeder's rows
// carry d._private (set in signPrivateMedia) and get no Share button at all.
//
// Every outbound link carries utm_source/utm_medium so GoatCounter shows which
// network a visit came from. GoatCounter reads utm_source as the referrer.
const SHARE_SITE = 'https://www.birdwatchai.com/docs/community.html';
// Link previews: the live relay's /s/{id} gives Facebook, iMessage, X etc. the sighting's photo
// and sends people on to SHARE_SITE with the same utm tags (birdwatchai-server
// tools/BirdWatch.LiveRelay/SharePreview.cs). Deployed to the droplet 2026-12-12;
// set false to fall back to plain community.html links.
const SHARE_PREVIEW_READY = true;
const SHARE_PREVIEW_BASE  = 'https://live.birdwatchai.com/s/';

function shareUrl(id, source) {
    if (SHARE_PREVIEW_READY)
        return `${SHARE_PREVIEW_BASE}${encodeURIComponent(id)}?s=${encodeURIComponent(source)}`;
    return `${SHARE_SITE}?id=${encodeURIComponent(id)}&utm_source=${encodeURIComponent(source)}&utm_medium=share`;
}

function shareDetectionInfo(id, cardEl) {
    const d = (typeof allDetections !== 'undefined' ? allDetections : [])
        .find(x => String(x.id) === String(id)) || null;
    // Fall back to the card DOM: reliable even after auto-refresh has replaced allDetections.
    const species = d?.species
        || cardEl?.querySelector('.card-title')?.childNodes[0]?.textContent?.trim() || '';
    const feeder = d?.feeders?.display_name
        || cardEl?.querySelector('.card-feeder')?.textContent?.trim() || '';
    let image = d?.image_url || cardEl?.querySelector('img.card-photo')?.getAttribute('src') || '';
    // Only real public URLs leave the site (never a signed private link).
    if (!/^https:\/\//.test(image) || /\/object\/sign\//.test(image)) image = '';
    const heard = d ? (typeof isHeardDetection === 'function' && isHeardDetection(d)) : false;
    let video = d?.video_url || '';
    if (!/^https:\/\//.test(video) || /\/object\/sign\//.test(video) || heard) video = '';
    return { d, species, feeder, image: heard ? '' : image, video, isPrivate: !!d?._private };
}

// ── Caption ──────────────────────────────────────────────
// The Share menu opens with an editable caption built from a template; the ticks under it add or drop
// the date, place, confidence and hashtags. Whatever is in the box is what goes out: into X, Bluesky,
// Reddit, email and the phone's share sheet, and onto the clipboard for Facebook and Instagram, which
// don't let a website fill in the post. The ticks are remembered; the edited text is not.
const SHARE_CAPTION_KEY = 'bwai-share-caption';
function shareCaptionOpts() {
    try { return Object.assign({ time: true, place: false, conf: false, tags: true }, JSON.parse(localStorage.getItem(SHARE_CAPTION_KEY) || '{}')); }
    catch (_) { return { time: true, place: false, conf: false, tags: true }; }
}
function saveShareCaptionOpts(o) { try { localStorage.setItem(SHARE_CAPTION_KEY, JSON.stringify(o)); } catch (_) {} }

function shareHashtag(species) {
    const t = String(species || '').replace(/[^A-Za-z0-9]+/g, '');
    return t ? '#' + t : '';
}

function shareWhen(iso) {
    const t = iso ? new Date(iso) : null;
    if (!t || isNaN(t)) return '';
    return t.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ', ' +
           t.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function shareCaption(info, o) {
    const d = info.d || {};
    let line = info.species ? `🐦 ${info.species}${info.feeder ? ' at ' + info.feeder : ''}` : '🐦 A bird sighting';
    const bits = [];
    if (o.time) { const w = shareWhen(d.detected_at); if (w) bits.push(w); }
    if (o.place && d.zip_code) bits.push('near ' + d.zip_code);
    if (o.conf && d.confidence != null) {
        const pct = d.confidence <= 1 ? d.confidence * 100 : d.confidence;
        bits.push(Math.round(pct) + '% sure');
    }
    if (bits.length) line += ' · ' + bits.join(' · ');
    line += '\nSpotted by BirdWatchAI';
    if (o.tags) line += '\n' + ['#birding', '#birdwatching', shareHashtag(info.species), '#BirdWatchAI'].filter(Boolean).join(' ');
    return line;
}

// Kept for anything outside the menu that wants the one-line version.
function shareText(info) {
    if (!info.species) return 'A bird sighting on BirdWatchAI';
    return `${info.species}${info.feeder ? ' at ' + info.feeder : ''}, spotted by BirdWatchAI`;
}

function shareCopy(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text)
            .then(() => showToast(okMsg || 'Link copied!'))
            .catch(() => prompt('Copy this link:', text));
    } else {
        prompt('Copy this link:', text);
    }
}

function shareFileName(info, suffix, ext) {
    const base = (info.species || 'birdwatchai-sighting').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-');
    return `${base || 'bird'}${suffix ? '-' + suffix : ''}-BirdWatchAI.${ext || 'jpg'}`;
}

function shareDownloadBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function closeShareMenu() {
    const m = document.getElementById('share-menu');
    if (m) m.remove();
    document.removeEventListener('keydown', shareMenuKey);
}
function shareMenuKey(e) { if (e.key === 'Escape') closeShareMenu(); }

// 🔗 Share: caption box, then the sighting's media (photo, branded card, video clip) to the phone's share
// sheet or as a download, then the social sites, then copy link. Files are fetched while the menu is open
// because iOS only lets navigator.share run straight from a tap; the video is fetched only when asked
// for (it can be several MB), so it takes two taps: "Get video", then "Share video".
function shareDetection(id, cardEl) {
    const info = shareDetectionInfo(id, cardEl);
    if (info.isPrivate) { showToast('Sightings from private feeders can’t be shared'); return; }
    closeShareMenu();

    const title = info.species ? `${info.species} — BirdWatchAI` : 'BirdWatchAI sighting';
    const enc   = encodeURIComponent;
    const opts  = shareCaptionOpts();
    const canFiles = !!(navigator.canShare && typeof File === 'function');
    const files = { photo: null, card: null, video: null };

    const menu = document.createElement('div');
    menu.id = 'share-menu';
    menu.className = 'share-menu-overlay';
    menu.innerHTML = `
        <div class="share-menu" role="dialog" aria-label="Share this sighting">
            <div class="share-menu-head">
                ${info.image ? `<img class="share-menu-thumb" src="${esc(info.image)}" alt="">` : ''}
                <div class="share-menu-title">${esc(info.species || 'This sighting')}${info.feeder ? `<span>${esc(info.feeder)}</span>` : ''}</div>
                <button class="share-menu-close" aria-label="Close">✕</button>
            </div>
            <label class="share-caption-label" for="share-caption">Caption <span>(edit it if you like)</span></label>
            <textarea id="share-caption" class="share-caption" rows="4"></textarea>
            <div class="share-caption-opts">
                <label><input type="checkbox" data-opt="time"${opts.time ? ' checked' : ''}> Date &amp; time</label>
                <label><input type="checkbox" data-opt="place"${opts.place ? ' checked' : ''}> ZIP code</label>
                <label><input type="checkbox" data-opt="conf"${opts.conf ? ' checked' : ''}> Confidence</label>
                <label><input type="checkbox" data-opt="tags"${opts.tags ? ' checked' : ''}> Hashtags</label>
            </div>
            <div class="share-menu-media">
                ${info.image ? `<div class="share-media-row"><span>📷 Photo</span>
                    ${canFiles ? '<button data-share="photo" disabled>Preparing…</button>' : ''}
                    <button data-share="dl-photo">⬇ Save</button></div>` : ''}
                ${info.image && window.bwShareCard ? `<div class="share-media-row"><span>🖼 Card <small>photo with title, for Instagram</small></span>
                    ${canFiles ? '<button data-share="card" disabled>Preparing…</button>' : ''}
                    <button data-share="dl-card" disabled>⬇ Save</button></div>` : ''}
                ${info.video ? `<div class="share-media-row"><span>🎬 Video clip</span>
                    ${canFiles ? '<button data-share="video-get">Get video</button>' : ''}
                    <button data-share="dl-video">⬇ Save</button></div>` : ''}
            </div>
            <div class="share-menu-native">
                ${navigator.share ? '<button data-share="native">📤 Share link…</button>' : ''}
            </div>
            <div class="share-menu-grid">
                <button data-net="facebook">Facebook</button>
                <button data-net="x">X</button>
                <button data-net="bluesky">Bluesky</button>
                <button data-net="reddit">Reddit</button>
                ${info.image ? '<button data-net="pinterest">Pinterest</button>' : ''}
                <button data-net="email">Email</button>
            </div>
            <div class="share-menu-foot">
                <button data-share="copy-caption">📋 Copy caption</button>
                <button data-share="copy">🔗 Copy link</button>
            </div>
        </div>`;
    document.body.appendChild(menu);
    document.addEventListener('keydown', shareMenuKey);

    const box = menu.querySelector('#share-caption');
    box.value = shareCaption(info, opts);
    const caption = () => box.value.trim();
    menu.querySelectorAll('[data-opt]').forEach(cb => cb.addEventListener('change', () => {
        opts[cb.dataset.opt] = cb.checked;
        saveShareCaptionOpts(opts);
        box.value = shareCaption(info, opts);
    }));
    const btn = what => menu.querySelector(`[data-share="${what}"]`);
    const ready = (what, label) => { const b = btn(what); if (b) { b.disabled = false; b.textContent = label; } };

    // Photo, then the card made from it.
    let photoBlob = null;
    if (info.image) {
        fetch(info.image).then(r => (r.ok ? r.blob() : null)).then(async blob => {
            if (!blob) throw new Error('no photo');
            photoBlob = blob;
            const f = new File([blob], shareFileName(info), { type: blob.type || 'image/jpeg' });
            try { if (canFiles && navigator.canShare({ files: [f] })) files.photo = f; } catch (_) {}
            files.photo ? ready('photo', '📤 Share') : btn('photo')?.remove();
            if (window.bwShareCard) {
                const sub = [info.feeder, shareWhen(info.d?.detected_at)].filter(Boolean).join(' · ');
                const cardBlob = await window.bwShareCard.render({ blob, title: info.species || 'Bird sighting', subtitle: sub });
                const cf = new File([cardBlob], shareFileName(info, 'card'), { type: 'image/jpeg' });
                try { if (canFiles && navigator.canShare({ files: [cf] })) files.card = cf; } catch (_) {}
                files.cardBlob = cardBlob;
                files.card ? ready('card', '📤 Share') : btn('card')?.remove();
                ready('dl-card', '⬇ Save');
            }
        }).catch(() => { btn('photo')?.remove(); btn('card')?.remove(); btn('dl-card')?.remove(); });
    }

    function netUrl(net) {
        const text = caption(), u = shareUrl(id, net);
        switch (net) {
            case 'facebook':  return `https://www.facebook.com/sharer/sharer.php?u=${enc(u)}`;
            case 'x':         return `https://x.com/intent/post?text=${enc(text)}&url=${enc(u)}`;
            case 'bluesky':   return `https://bsky.app/intent/compose?text=${enc(text + ' ' + u)}`;
            case 'reddit':    return `https://www.reddit.com/submit?url=${enc(u)}&title=${enc(text.split('\n')[0])}`;
            case 'pinterest': return `https://www.pinterest.com/pin/create/button/?url=${enc(u)}&media=${enc(info.image)}&description=${enc(text)}`;
            case 'email':     return `mailto:?subject=${enc(title)}&body=${enc(text + '\n\n' + u)}`;
        }
        return u;
    }

    function shareFile(f, label) {
        navigator.share({ files: [f], title, text: caption() + '\n' + shareUrl(id, 'share_' + label) })
            .then(closeShareMenu)
            .catch(err => { if (err && err.name !== 'AbortError') showToast('Couldn’t share that — try ⬇ Save'); });
    }

    menu.addEventListener('click', e => {
        if (e.target === menu || e.target.closest('.share-menu-close')) { closeShareMenu(); return; }
        const n = e.target.closest('[data-net]');
        if (n) {
            const net = n.dataset.net;
            // Facebook ignores any text a site sends, so the caption goes on the clipboard to paste.
            if (net === 'facebook') shareCopy(caption(), 'Caption copied — paste it into your post');
            if (net === 'email') location.href = netUrl(net);
            else window.open(netUrl(net), '_blank', 'noopener');
            setTimeout(closeShareMenu, 50);
            return;
        }
        const b = e.target.closest('[data-share]');
        if (!b || b.disabled) return;
        const what = b.dataset.share;
        if (what === 'photo' && files.photo) shareFile(files.photo, 'photo');
        else if (what === 'card' && files.card) shareFile(files.card, 'card');
        else if (what === 'video' && files.video) shareFile(files.video, 'video');
        else if (what === 'video-get') {
            b.disabled = true; b.textContent = 'Getting…';
            fetch(info.video).then(r => (r.ok ? r.blob() : null)).then(blob => {
                if (!blob) throw new Error('no video');
                const f = new File([blob], shareFileName(info, 'clip', 'mp4'), { type: 'video/mp4' });
                if (navigator.canShare({ files: [f] })) {
                    files.video = f;
                    b.dataset.share = 'video'; b.disabled = false; b.textContent = '📤 Share video';
                } else { b.remove(); showToast('This browser can’t share videos — use ⬇ Save'); }
            }).catch(() => { b.remove(); showToast('Couldn’t get the video'); });
        } else if (what === 'native') {
            navigator.share({ title, text: caption(), url: shareUrl(id, 'share') })
                .then(closeShareMenu)
                .catch(err => { if (err && err.name !== 'AbortError') { closeShareMenu(); shareCopy(shareUrl(id, 'link')); } });
        } else if (what === 'copy') {
            closeShareMenu();
            shareCopy(shareUrl(id, 'link'));
        } else if (what === 'copy-caption') {
            shareCopy(caption() + '\n' + shareUrl(id, 'link'), 'Caption copied!');
        } else if (what === 'dl-photo' || what === 'dl-video') {
            const url = what === 'dl-photo' ? info.image : info.video;
            const name = what === 'dl-photo' ? shareFileName(info) : shareFileName(info, 'clip', 'mp4');
            b.disabled = true;
            (what === 'dl-photo' && photoBlob ? Promise.resolve(photoBlob) : fetch(url).then(r => r.blob()))
                .then(blob => { shareDownloadBlob(blob, name); b.disabled = false; })
                .catch(() => { window.open(url, '_blank', 'noopener'); b.disabled = false; });
        } else if (what === 'dl-card' && files.cardBlob) {
            shareDownloadBlob(files.cardBlob, shareFileName(info, 'card'));
        }
    });
}

// ── AI Species Research panel ────────────────────────────
const aiPanel = document.getElementById('ai-panel');
const aiPanelOverlay = document.getElementById('ai-panel-overlay');
const aiPanelTitle = document.getElementById('ai-panel-title');
const aiPanelBody = document.getElementById('ai-panel-body');

function openAIResearch(species) {
    if (!species) return;
    aiPanelTitle.textContent = species;
    aiPanelBody.innerHTML = '<div class="ai-panel-loading">Loading species info…</div>';
    aiPanel.classList.add('open');
    aiPanelOverlay.classList.add('open');
    document.body.style.overflow = 'hidden';
    fetchSpeciesSummary(species);
}

function closeAIPanel() {
    aiPanel.classList.remove('open');
    aiPanelOverlay.classList.remove('open');
    document.body.style.overflow = '';
}

// Wikipedia page-summary pictures for heard birds no feeder has photographed (heardExampleHtml in
// community-views.js). Same source as the Web panel below. One lookup per species per visit;
// a species without a picture stays hidden rather than showing a broken image.
const wikiThumbCache = new Map();
function wikiThumb(species) {
    if (!wikiThumbCache.has(species)) {
        const title = species.replace(/’/g, "'");
        wikiThumbCache.set(species,
            fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`)
                .then(r => (r.ok ? r.json() : null))
                .then(d => (d && d.thumbnail && d.thumbnail.source) || null)
                .catch(() => null));
    }
    return wikiThumbCache.get(species);
}
function fillWikiPhotos(root) {
    (root || document).querySelectorAll('img[data-wiki-photo]:not([data-wiki-done])').forEach(img => {
        img.setAttribute('data-wiki-done', '1');
        wikiThumb(img.getAttribute('data-wiki-photo')).then(url => {
            if (!url || !img.isConnected) return;
            img.src = url;
            img.hidden = false;
            const credit = img.parentElement && img.parentElement.querySelector('[data-wiki-credit]');
            if (credit) credit.hidden = false;
        });
    });
}

async function fetchSpeciesSummary(species) {
    // Build quick links section immediately
    const linksHtml = `
        <div class="ai-panel-section">
            <h4>🔗 Quick Links</h4>
            <div class="ai-panel-links">
                <a href="https://www.allaboutbirds.org/guide/${encodeURIComponent(species.replace(/\s+/g, '_'))}" target="_blank" rel="noopener">🐦 All About Birds</a>
                <a href="https://www.audubon.org/field-guide/bird/${encodeURIComponent(species.toLowerCase().replace(/\s+/g, '-'))}" target="_blank" rel="noopener">🌿 Audubon</a>
                <a href="https://www.google.com/search?q=${encodeURIComponent(species + ' bird species news')}" target="_blank" rel="noopener">🔍 Google News</a>
            </div>
        </div>`;

    // Fetch Wikipedia summary
    try {
        // Wikipedia titles use a straight apostrophe. A curly one - which is
        // what prose and some species lists carry - produces a confident
        // "no summary found" for a bird that has a perfectly good article,
        // e.g. Clark's Nutcracker.
        const title = species.replace(/’/g, "'");
        const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`);
        if (!res.ok) throw new Error('Not found');
        const data = await res.json();

        const thumb = data.thumbnail
            ? `<img class="ai-panel-thumb" src="${escUrl(data.thumbnail.source)}" alt="${esc(species)}">`
            : '';
        const extract = data.extract || 'No summary available.';

        aiPanelBody.innerHTML = `
            ${thumb}
            <div class="ai-panel-section">
                <h4>📋 Overview</h4>
                <p class="ai-panel-extract">${extract}</p>
            </div>
            ${linksHtml}`;
    } catch {
        aiPanelBody.innerHTML = `
            <div class="ai-panel-section">
                <p class="ai-panel-extract" style="color:var(--color-gray-500);">No Wikipedia summary found for "${esc(species)}". Try the links below for more information.</p>
            </div>
            ${linksHtml}`;
    }
}

// Close AI panel on Escape
document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && aiPanel.classList.contains('open')) {
        closeAIPanel();
    }
});

function showToast(msg) {
    let t = document.getElementById('share-toast');
    if (!t) {
        t = document.createElement('div');
        t.id = 'share-toast';
        t.style.cssText = 'position:fixed;bottom:5rem;left:50%;transform:translateX(-50%);' +
            'background:#2d5a3d;color:white;padding:8px 18px;border-radius:20px;font-size:0.875rem;' +
            'z-index:9998;pointer-events:none;opacity:0;transition:opacity 0.2s;';
        document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = '1';
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.style.opacity = '0'; }, 4000);
}

