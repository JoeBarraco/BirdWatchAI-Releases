// BirdWatchAI Slideshow — the web page's stand-in for the screensaver's
// Electron main process.
//
// docs/slideshow.html runs the Windows screensaver's renderer
// (js/slideshow-player.js) in an ordinary browser tab, for anyone who is not
// on Windows. The renderer talks to window.screensaverAPI; this file provides
// it: settings from localStorage, the feed from js/slideshow-feed.js, a
// refresh timer, and the page furniture a screensaver does not need —
// a toolbar, full screen, a settings panel, keeping the display awake, and
// "Fill all screens" for multi-monitor setups.
//
// MULTIPLE MONITORS
// A browser window covers one screen. "Fill all screens" uses the Window
// Management API (Chrome and Edge) to open one more window per extra screen,
// each with ?screen=i&of=n&seed=s. Every window loads the feed itself, but the
// shared seed gives them the same order, and each shows every n-th photo of
// it from offset i — the screensaver's deal, so no two screens show the same
// bird at once. Browsers without the API (Safari, Firefox) can still drag a
// second window to the other monitor; it runs its own independent slideshow.

(function () {
    'use strict';

    const SETTINGS_KEY = 'bwai-slideshow-settings';
    const params = new URLSearchParams(location.search);

    // The defaults are the screensaver's (screensaver/main.js).
    const DEFAULTS = {
        transition:     'random',
        interval:       6000,
        sortMode:       'random',
        photoAge:       'all',
        feeders:        [],
        showCaption:    true,
        showProgress:   true,
        showClock:      true,
        playClips:      true,
        clipEvery:      5,
        clipSeconds:    12,
        showVisitors:   true,
        showHeard:      false,
        sweepsOnly:     false,
        refreshMinutes: 5,
    };

    function loadSettings() {
        try {
            return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
        } catch { return Object.assign({}, DEFAULTS); }
    }
    function saveSettings(s) {
        try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* private mode */ }
    }

    // Which screen this window is, out of how many. Changes when this window
    // fills all screens.
    let screenIndex = Math.max(0, parseInt(params.get('screen') || '0', 10) || 0);
    let screenCount = Math.max(1, parseInt(params.get('of') || '1', 10) || 1);
    let seed = parseInt(params.get('seed') || '', 10);
    if (!Number.isFinite(seed)) seed = Math.floor(Math.random() * 2 ** 31);
    const isChild = screenIndex > 0 && !!window.opener;

    let settings = loadSettings();
    let lastResult = null;
    let refreshTimer = null;

    function rendererSettings() {
        return Object.assign({}, window.BwSlideshowFeed.playbackSettings(settings), {
            monitorIndex: screenIndex,
            monitorCount: screenCount,
            // Offset each screen's changes so the wall does not flip in unison.
            staggerDelay: screenCount > 1 ? Math.round(screenIndex * settings.interval / screenCount) : 0,
        });
    }

    // ── The bridge the renderer expects ────────────────────────
    let onSettingsCb = () => {}, onFeedCb = () => {};
    window.screensaverAPI = {
        onSettings: cb => { onSettingsCb = cb; },
        onFeed:     cb => { onFeedCb = cb; },
        onUpdate:   () => {},          // the web page is always the latest version
        signalActivity: () => {},      // a click does not end a web page
    };

    async function loadFeed() {
        const result = await window.BwSlideshowFeed.load(window.BwSlideshowFeed.playbackSettings(settings), seed);
        // Keep the last good feed: a failed refresh must not empty a running show.
        if (result.photos.length || !lastResult) lastResult = result;
        return result;
    }

    async function refresh() {
        const result = await loadFeed();
        onFeedCb(result);
    }

    function scheduleRefresh() {
        clearInterval(refreshTimer);
        refreshTimer = setInterval(refresh, Math.max(1, settings.refreshMinutes || 5) * 60 * 1000);
    }

    // Start over with the current settings and screen split.
    async function restart(reload) {
        onSettingsCb(rendererSettings());
        if (reload || !lastResult) await loadFeed();
        if (typeof window.bwRestartSlideshow === 'function') window.bwRestartSlideshow(lastResult);
        scheduleRefresh();
    }

    // ── Keep the display awake ─────────────────────────────────
    // A slideshow that lets the monitor sleep after ten minutes is not much of
    // a slideshow. Chrome, Edge and Safari support this; the lock is dropped
    // whenever the tab is hidden, so it is re-taken when the tab comes back.
    let wakeLock = null;
    async function keepAwake() {
        if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
        try {
            wakeLock = await navigator.wakeLock.request('screen');
        } catch { /* battery saver, or not allowed: the show goes on regardless */ }
    }
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') keepAwake();
    });

    // ── Toolbar and cursor ─────────────────────────────────────
    const ui = document.getElementById('ss-ui');
    const toastEl = document.getElementById('ss-toast');
    let uiTimer = null;

    function showUi() {
        document.body.classList.add('ss-active');
        if (typeof window.bumpIdle === 'function') window.bumpIdle();
        clearTimeout(uiTimer);
        uiTimer = setTimeout(() => {
            if (!panelOpen()) document.body.classList.remove('ss-active');
        }, 3000);
    }
    ['mousemove', 'touchstart', 'keydown'].forEach(ev =>
        document.addEventListener(ev, showUi, { passive: true }));

    let toastTimer = null;
    function toast(msg, ms) {
        toastEl.textContent = msg;
        toastEl.classList.add('visible');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toastEl.classList.remove('visible'), ms || 5000);
    }

    // ── Full screen ────────────────────────────────────────────
    const fsSupported = !!document.documentElement.requestFullscreen;
    const btnFull = document.getElementById('ss-btn-full');

    function isFullscreen() { return !!document.fullscreenElement; }
    async function toggleFullscreen() {
        try {
            if (isFullscreen()) await document.exitFullscreen();
            else await document.documentElement.requestFullscreen();
        } catch { /* refused: nothing to do */ }
    }
    if (!fsSupported) btnFull.hidden = true;   // iPhone Safari has no element full screen
    btnFull.addEventListener('click', toggleFullscreen);
    document.addEventListener('fullscreenchange', () => {
        btnFull.textContent = isFullscreen() ? '⤡ Exit full screen' : '⛶ Full screen';
        updateChildHint();
    });
    document.getElementById('slideshow').addEventListener('dblclick', toggleFullscreen);

    // ── Fill all screens ───────────────────────────────────────
    const btnAll = document.getElementById('ss-btn-all');
    const btnCloseOthers = document.getElementById('ss-btn-close-others');
    const children = [];

    const wmSupported = 'getScreenDetails' in window;
    // Only offer it where it can work: the API exists and there is a second
    // screen. screen.isExtended is false on a single-monitor machine.
    if (!wmSupported || isChild || window.screen.isExtended === false) btnAll.hidden = true;

    async function wmPermission() {
        try {
            const st = await navigator.permissions.query({ name: 'window-management' });
            return st.state;
        } catch { return 'prompt'; }
    }

    async function fillAllScreens() {
        // The windows must open within this click's user activation, and a
        // permission prompt outlives it. So the first click only asks; once
        // allowed, a click opens everything at once.
        const state = await wmPermission();
        if (state === 'denied') {
            toast('Your browser is blocking window placement for this site. Allow "Window management" in the site settings, or drag a second window to the other screen.', 9000);
            return;
        }
        let details;
        try {
            details = await window.getScreenDetails();
        } catch {
            toast('Could not see your other screens. Drag a second slideshow window there instead.', 7000);
            return;
        }
        if (state !== 'granted') {
            toast('Thanks! Now click "Fill all screens" once more.', 6000);
            return;
        }

        const screens = details.screens;
        if (screens.length < 2) {
            toast('Only one screen found.');
            return;
        }
        const current = details.currentScreen;
        const others = screens.filter(s => s !== current);

        closeChildren();
        screenIndex = 0;
        screenCount = screens.length;

        // Full screen here FIRST. Chrome's "fullscreen companion window" rule
        // lets a page that has just gone full screen on one screen open a
        // window on another within the same click; the other way round, the
        // first window.open uses up the click and full screen is refused.
        try { await document.documentElement.requestFullscreen({ screen: current }); } catch { /* fine as a window */ }

        others.forEach((s, i) => {
            const url = `slideshow.html?screen=${i + 1}&of=${screenCount}&seed=${seed}`;
            // "fullscreen" opens it full screen straight away where the browser
            // supports full-screen popups (Chrome 119+); elsewhere it opens as
            // a window covering that screen, and a click there finishes the job.
            const features = `popup,fullscreen,left=${s.availLeft},top=${s.availTop},` +
                `width=${s.availWidth},height=${s.availHeight}`;
            const w = window.open(url, `bwai-slideshow-${i + 1}`, features);
            if (w) children.push(w);
        });

        if (children.length < others.length) {
            toast('Your browser blocked some of the windows. Allow pop-ups for birdwatchai.com and try again.', 8000);
        }

        btnCloseOthers.hidden = children.length === 0;
        restart(false);
    }

    function closeChildren() {
        while (children.length) {
            const w = children.pop();
            try { w.close(); } catch { /* already gone */ }
        }
        btnCloseOthers.hidden = true;
    }

    btnAll.addEventListener('click', fillAllScreens);
    btnCloseOthers.addEventListener('click', () => {
        closeChildren();
        screenIndex = 0;
        screenCount = 1;
        restart(false);
    });
    // The other screens belong to this one: close them with it.
    window.addEventListener('pagehide', closeChildren);

    // A child window that did not open full screen: one click anywhere fixes it.
    const childHint = document.getElementById('ss-child-hint');
    function updateChildHint() {
        childHint.hidden = !(isChild && fsSupported && !isFullscreen());
    }
    if (isChild) {
        childHint.addEventListener('click', () => {
            document.documentElement.requestFullscreen().catch(() => {});
        });
        // If the main window goes away, so does this one.
        setInterval(() => { if (!window.opener || window.opener.closed) window.close(); }, 2000);
    }

    // ── Keyboard ───────────────────────────────────────────────
    document.addEventListener('keydown', (e) => {
        if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
        if (e.key === 'f' || e.key === 'F') toggleFullscreen();
        else if ((e.key === 's' || e.key === 'S') && !isChild) openPanel();
        else if (e.key === 'Escape' && panelOpen()) closePanel();
    });

    // ── Settings panel ─────────────────────────────────────────
    const panel = document.getElementById('ss-panel');
    const form = document.getElementById('ss-form');
    const feederList = document.getElementById('ss-feeders');
    const accountEl = document.getElementById('ss-account');
    const btnSettings = document.getElementById('ss-btn-settings');
    if (isChild) btnSettings.hidden = true;   // settings live in the main window

    function panelOpen() { return !panel.hidden; }

    const SELECTS = ['transition', 'interval', 'sortMode', 'photoAge', 'clipEvery', 'clipSeconds', 'refreshMinutes'];
    const NUMERIC = new Set(['interval', 'clipEvery', 'clipSeconds', 'refreshMinutes']);
    const CHECKS  = ['showCaption', 'showProgress', 'showClock', 'playClips', 'showVisitors', 'showHeard', 'sweepsOnly'];

    function fillForm() {
        for (const id of SELECTS) form.elements[id].value = String(settings[id]);
        for (const id of CHECKS) form.elements[id].checked = !!settings[id];
        syncClipFields();
    }
    function syncClipFields() {
        // Only Squirrel Sweep videos decides all of these itself; they keep their values.
        const sweeps = form.elements.sweepsOnly.checked;
        for (const id of ['playClips', 'showVisitors', 'showHeard']) form.elements[id].disabled = sweeps;
        const on = form.elements.playClips.checked && !sweeps;
        form.elements.clipEvery.disabled = !on;
        form.elements.clipSeconds.disabled = !on;
    }
    form.elements.playClips.addEventListener('change', syncClipFields);
    form.elements.sweepsOnly.addEventListener('change', () => { syncClipFields(); fillFeeders(); });

    async function fillFeeders() {
        feederList.innerHTML = '<p class="ss-hint">Loading feeders…</p>';
        try {
            const names = await window.BwSlideshowFeed.listFeeders({
                showHeard: form.elements.showHeard.checked,
                showVisitors: form.elements.showVisitors.checked,
                sweepsOnly: form.elements.sweepsOnly.checked,
            });
            const chosen = new Set(settings.feeders || []);
            feederList.innerHTML = '';
            if (!names.length) {
                feederList.innerHTML = '<p class="ss-hint">No feeders with photos yet.</p>';
                return;
            }
            for (const name of names) {
                const label = document.createElement('label');
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.value = name;
                box.checked = chosen.has(name);
                label.append(box, ' ', name);
                feederList.append(label);
            }
        } catch {
            feederList.innerHTML = '<p class="ss-hint">Could not load the feeder list. Every feeder will be shown.</p>';
        }
    }

    function fillAccount() {
        const auth = window.BwSlideshowFeed.auth;
        if (auth.hasSession()) {
            const who = auth.email();
            accountEl.textContent = `Signed in${who ? ' as ' + who : ''}: photos from your private communities are included.`;
        } else {
            accountEl.innerHTML = 'Showing public feeders. <a href="community.html" target="_blank" rel="noopener">Sign in on the Community page</a> to include your private communities, then reopen this page.';
        }
    }

    function openPanel() {
        if (isChild) return;
        fillForm();
        fillAccount();
        fillFeeders();
        panel.hidden = false;
        document.body.classList.add('ss-active');
        clearTimeout(uiTimer);
    }
    function closePanel() {
        panel.hidden = true;
        showUi();
    }

    btnSettings.addEventListener('click', openPanel);
    document.getElementById('ss-btn-cancel').addEventListener('click', closePanel);
    panel.addEventListener('click', (e) => { if (e.target === panel) closePanel(); });

    form.addEventListener('submit', (e) => {
        e.preventDefault();
        const next = Object.assign({}, settings);
        for (const id of SELECTS) {
            const v = form.elements[id].value;
            next[id] = NUMERIC.has(id) ? parseInt(v, 10) : v;
        }
        for (const id of CHECKS) next[id] = form.elements[id].checked;
        const boxes = [...feederList.querySelectorAll('input[type=checkbox]')];
        const picked = boxes.filter(b => b.checked).map(b => b.value);
        // All ticked is the same as none ticked: every feeder, including ones
        // that join later.
        next.feeders = boxes.length && picked.length === boxes.length ? [] : picked;

        settings = next;
        saveSettings(settings);
        closePanel();
        toast('Saved. Loading photos…', 2500);
        restart(true);
    });

    // A change saved in the main window reaches the other screens through the
    // storage event, which fires in every other window of this site.
    window.addEventListener('storage', (e) => {
        if (e.key !== SETTINGS_KEY) return;
        settings = loadSettings();
        restart(true);
    });

    // ── Go ─────────────────────────────────────────────────────
    document.getElementById('ss-btn-help').addEventListener('click', () => {
        toast(wmSupported
            ? 'F: full screen · S: settings · Double-click: full screen. "Fill all screens" puts a slideshow on every monitor.'
            : 'F: full screen · S: settings · Double-click: full screen. For another monitor, open this page in a second window and drag it there.', 9000);
    });

    async function start() {
        updateChildHint();
        onSettingsCb(rendererSettings());
        const result = await loadFeed();
        onFeedCb(result);
        scheduleRefresh();
        keepAwake();
        if (!isChild) showUi();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
})();
