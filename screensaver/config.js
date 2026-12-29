// BirdWatchAI Community Feed — Configuration window logic
//
// No Supabase calls here any more. The feeder list and the account live in the
// main process, which owns the session; this window only drives the form.

const transitionEl   = document.getElementById('transition');
const intervalEl     = document.getElementById('interval');
const sortModeEl     = document.getElementById('sortMode');
const photoAgeEl     = document.getElementById('photoAge');
const feederListEl   = document.getElementById('feeder-list');
const showCaptionEl  = document.getElementById('showCaption');
const showProgressEl = document.getElementById('showProgress');
const refreshEl      = document.getElementById('refreshMinutes');
const cacheMBEl      = document.getElementById('cacheMB');
const clipCacheMBEl  = document.getElementById('clipCacheMB');
const cacheStatsEl   = document.getElementById('cache-stats');
const statusMsg      = document.getElementById('status-msg');
const showClockEl    = document.getElementById('showClock');
const playClipsEl    = document.getElementById('playClips');
const clipEveryEl    = document.getElementById('clipEvery');
const clipSecondsEl  = document.getElementById('clipSeconds');
const checkUpdatesEl = document.getElementById('checkUpdates');
const showVisitorsEl = document.getElementById('showVisitors');
const showHeardEl    = document.getElementById('showHeard');
const sweepsOnlyEl   = document.getElementById('sweepsOnly');
const versionLineEl  = document.getElementById('version-line');
const updateLineEl   = document.getElementById('update-line');

const accountStatusEl = document.getElementById('account-status');
const accountOutEl    = document.getElementById('account-signed-out');
const accountInEl     = document.getElementById('account-signed-in');
const accountEmailEl  = document.getElementById('account-email');
const accountCodeRow  = document.getElementById('account-code-row');
const accountCodeEl   = document.getElementById('account-code');
const accountMsgEl    = document.getElementById('account-msg');

// Selected feeder display names from saved settings ([] = all feeders)
let selectedFeeders = [];

// ── Account ────────────────────────────────────────────────

function setAccountMsg(text, kind) {
    accountMsgEl.textContent = text || '';
    accountMsgEl.className = 'account-msg' + (kind ? ` ${kind}` : '');
}

function renderAccount(status) {
    const signedIn = status && status.signedIn;
    accountStatusEl.textContent = signedIn
        ? `Signed in as ${status.email}`
        : 'Not signed in — public feeders only.';
    accountStatusEl.className = 'account-status' + (signedIn ? ' signed-in' : '');
    accountOutEl.hidden = !!signedIn;
    accountInEl.hidden  = !signedIn;
}

async function refreshAccount() {
    try {
        renderAccount(await window.screensaverAPI.authStatus());
    } catch {
        renderAccount(null);
    }
}

document.getElementById('btn-send-code').addEventListener('click', async () => {
    const email = accountEmailEl.value.trim();
    if (!email) { setAccountMsg('Enter your email address first.', 'error'); return; }

    setAccountMsg('Sending…');
    try {
        await window.screensaverAPI.authRequest(email);
        accountCodeRow.hidden = false;
        accountCodeEl.focus();
        setAccountMsg('Check your email — copy the link without clicking it, then paste it above.', 'success');
    } catch (err) {
        setAccountMsg(cleanError(err), 'error');
    }
});

document.getElementById('btn-verify').addEventListener('click', doVerify);
accountCodeEl.addEventListener('keydown', e => { if (e.key === 'Enter') doVerify(); });

async function doVerify() {
    const email = accountEmailEl.value.trim();
    const code  = accountCodeEl.value.trim();
    if (!code) { setAccountMsg('Paste the link from the email (or type the code).', 'error'); return; }

    setAccountMsg('Signing in…');
    try {
        const status = await window.screensaverAPI.authVerify(email, code);
        renderAccount(status);
        accountCodeEl.value = '';
        accountCodeRow.hidden = true;
        setAccountMsg('Signed in. Your private feeders are listed below.', 'success');
        await loadFeeders();   // the list widens now that RLS sees the account
    } catch (err) {
        setAccountMsg(cleanError(err), 'error');
    }
}

document.getElementById('btn-signout').addEventListener('click', async () => {
    setAccountMsg('Signing out…');
    try {
        renderAccount(await window.screensaverAPI.authSignOut());
        setAccountMsg('Signed out. Cached photos cleared.', 'success');
        await Promise.all([loadFeeders(), showCacheStats()]);
    } catch (err) {
        setAccountMsg(cleanError(err), 'error');
    }
});

// Electron prefixes IPC errors with "Error invoking remote method '…':".
function cleanError(err) {
    const msg = (err && err.message) || String(err);
    return msg.replace(/^Error invoking remote method '[^']*':\s*/, '')
              .replace(/^Error:\s*/, '');
}

// ── Feeders ────────────────────────────────────────────────

async function loadFeeders() {
    // Keep what is ticked across a reload of the list (the Also Show boxes reload it).
    if (feederListEl.querySelector('.feeder-item')) selectedFeeders = collectFeeders();
    feederListEl.innerHTML = '<p class="feeder-loading">Loading feeders…</p>';
    try {
        renderFeeders(await window.screensaverAPI.listFeeders({
            showVisitors: showVisitorsEl.checked,
            showHeard:    showHeardEl.checked,
            sweepsOnly:   sweepsOnlyEl.checked,
        }));
    } catch (err) {
        console.error('Failed to load feeders:', err);
        feederListEl.innerHTML =
            '<p class="feeder-loading">Could not load feeders — showing all photos.</p>';
    }
}

function renderFeeders(feeders) {
    if (!feeders.length) {
        feederListEl.innerHTML =
            '<p class="feeder-loading">No feeders found — showing all photos.</p>';
        return;
    }

    // An empty saved list means "all feeders" → check everything.
    const showAll = selectedFeeders.length === 0;

    feederListEl.innerHTML = '';

    // "All feeders" master toggle
    const allLabel = document.createElement('label');
    allLabel.className = 'feeder-all';
    const allCb = document.createElement('input');
    allCb.type = 'checkbox';
    allCb.id = 'feeder-all';
    allCb.checked = showAll || feeders.every(f => selectedFeeders.includes(f));
    allLabel.appendChild(allCb);
    allLabel.appendChild(document.createTextNode('All feeders'));
    feederListEl.appendChild(allLabel);

    // Individual feeders
    for (const name of feeders) {
        const label = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'feeder-item';
        cb.value = name;
        cb.checked = showAll || selectedFeeders.includes(name);
        label.appendChild(cb);
        label.appendChild(document.createTextNode(name));
        feederListEl.appendChild(label);
    }

    const itemCbs = () => [...feederListEl.querySelectorAll('.feeder-item')];

    // Master toggles all
    allCb.addEventListener('change', () => {
        itemCbs().forEach(cb => { cb.checked = allCb.checked; });
    });

    // Any individual change syncs the master state
    itemCbs().forEach(cb => {
        cb.addEventListener('change', () => {
            allCb.checked = itemCbs().every(c => c.checked);
        });
    });
}

// Read the selected feeders from the form.
// Returns [] when all (or none) are selected, meaning "all feeders".
function collectFeeders() {
    const items = [...feederListEl.querySelectorAll('.feeder-item')];
    if (!items.length) return selectedFeeders;
    const checked = items.filter(cb => cb.checked).map(cb => cb.value);
    // All selected → store [] so newly-added feeders are included automatically.
    if (checked.length === items.length) return [];
    return checked;
}

// ── Photo cache ────────────────────────────────────────────

function formatBytes(n) {
    if (!n) return '0 MB';
    const mb = n / (1024 * 1024);
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

async function showCacheStats() {
    try {
        const { photos, clips } = await window.screensaverAPI.cacheStats();
        const parts = [];
        if (photos && photos.files) {
            parts.push(`${photos.files} photo${photos.files === 1 ? '' : 's'} (${formatBytes(photos.bytes)})`);
        }
        if (clips && clips.files) {
            parts.push(`${clips.files} clip${clips.files === 1 ? '' : 's'} (${formatBytes(clips.bytes)})`);
        }
        cacheStatsEl.textContent = parts.length
            ? `Currently holding ${parts.join(' and ')}.`
            : 'Nothing cached yet.';
    } catch {
        cacheStatsEl.textContent = '';
    }
}

document.getElementById('btn-clear-cache').addEventListener('click', async () => {
    await window.screensaverAPI.clearCache();
    await showCacheStats();
});

// ── Updates ────────────────────────────────────────────────

async function showVersion() {
    try {
        const v = await window.screensaverAPI.appVersion();
        versionLineEl.textContent = `You have version ${v}. `;
    } catch {
        versionLineEl.textContent = '';
    }
}

// `force` skips the once-a-day cache, for the "Check now" button.
async function showUpdate(force) {
    updateLineEl.textContent = force ? 'Checking…' : '';
    try {
        const info = await window.screensaverAPI.checkUpdate(!!force);
        if (info && info.available) {
            updateLineEl.textContent = `Version ${info.version} is available. `;
            const a = document.createElement('a');
            a.href = '#';
            a.className = 'update-link';
            a.textContent = info.zip ? 'What\'s new' : 'Download it';
            a.addEventListener('click', (e) => {
                e.preventDefault();
                window.screensaverAPI.openExternal(info.url);
            });
            updateLineEl.appendChild(a);
            if (info.zip) showUpdateNow(info.version);
        } else {
            updateLineEl.textContent = force ? 'That is the latest version.' : '';
        }
    } catch {
        updateLineEl.textContent = force ? 'Could not reach GitHub.' : '';
    }
}

document.getElementById('btn-check-update')
    .addEventListener('click', () => showUpdate(true));

// The Update now button: downloads, checks and installs the new version. Windows asks once
// for administrator permission, because the screensaver lives in Program Files and System32.
const updateNowBtn = document.getElementById('btn-update-now');
const updateStatusEl = document.getElementById('update-status');

function showUpdateNow(version) {
    updateNowBtn.hidden = false;
    updateNowBtn.textContent = `Update to ${version} now`;
}

window.screensaverAPI.onUpdateProgress(({ stage, progress }) => {
    updateStatusEl.textContent =
        stage === 'download' ? `Downloading… ${Math.round((progress || 0) * 100)}%` :
        stage === 'unpack'   ? 'Unpacking…' :
        'Installing — click Yes if Windows asks for permission. The screensaver will close and Screen Saver Settings will reopen.';
});

updateNowBtn.addEventListener('click', async () => {
    updateNowBtn.disabled = true;
    updateStatusEl.textContent = 'Starting…';
    const r = await window.screensaverAPI.installUpdate();
    if (!r || !r.started) {
        updateStatusEl.textContent = (r && r.error) || 'The update did not start.';
        updateNowBtn.disabled = false;
    }
});

// ── Load / save ────────────────────────────────────────────

async function loadSettings() {
    const settings = await window.screensaverAPI.getSettings();

    transitionEl.value  = settings.transition  || 'random';
    intervalEl.value    = String(settings.interval || 6000);
    sortModeEl.value    = settings.sortMode    || 'random';
    photoAgeEl.value    = settings.photoAge    || 'all';
    refreshEl.value     = String(settings.refreshMinutes || 5);
    cacheMBEl.value     = String(settings.cacheMB || 512);
    // Not `|| 2048`: 0 is "don't save clips", and falsy, so it would
    // round-trip back to 2 GB the moment Settings was reopened.
    clipCacheMBEl.value = String(
        settings.clipCacheMB === 0 ? 0 : (settings.clipCacheMB || 2048));
    showCaptionEl.checked  = settings.showCaption  !== false;
    showProgressEl.checked = settings.showProgress !== false;
    showClockEl.checked    = settings.showClock    !== false;
    playClipsEl.checked    = settings.playClips    !== false;
    checkUpdatesEl.checked = settings.checkUpdates !== false;
    // Visitors were always in the slideshow and heard birds never were, so those are the
    // defaults for a settings file from before 1.4.4.
    showVisitorsEl.checked = settings.showVisitors !== false;
    showHeardEl.checked    = settings.showHeard === true;
    sweepsOnlyEl.checked   = settings.sweepsOnly === true;
    syncSweepsOnly();
    // Not `|| 5`: 0 is "only video clips", and falsy, so it would round-trip
    // back to "every 5 photos" the moment Settings was reopened.
    clipEveryEl.value      = String(Number.isFinite(settings.clipEvery) ? settings.clipEvery : 5);
    clipSecondsEl.value    = String(settings.clipSeconds || 12);

    selectedFeeders = Array.isArray(settings.feeders) ? settings.feeders : [];

    await Promise.all([
        refreshAccount(), loadFeeders(), showCacheStats(),
        showVersion(), showUpdate(false),
    ]);
}

document.getElementById('btn-save').addEventListener('click', async () => {
    const settings = {
        transition:     transitionEl.value,
        interval:       parseInt(intervalEl.value, 10),
        sortMode:       sortModeEl.value,
        photoAge:       photoAgeEl.value,
        feeders:        collectFeeders(),
        showCaption:    showCaptionEl.checked,
        showProgress:   showProgressEl.checked,
        showClock:      showClockEl.checked,
        playClips:      playClipsEl.checked,
        clipEvery:      parseInt(clipEveryEl.value, 10),
        clipSeconds:    parseInt(clipSecondsEl.value, 10),
        checkUpdates:   checkUpdatesEl.checked,
        showVisitors:   showVisitorsEl.checked,
        showHeard:      showHeardEl.checked,
        sweepsOnly:     sweepsOnlyEl.checked,
        refreshMinutes: parseInt(refreshEl.value, 10),
        cacheMB:        parseInt(cacheMBEl.value, 10),
        clipCacheMB:    parseInt(clipCacheMBEl.value, 10),
    };

    await window.screensaverAPI.saveSettings(settings);

    statusMsg.textContent = 'Settings saved!';
    setTimeout(() => window.close(), 600);
});

// The feeder list follows the Also Show boxes: it lists feeders that have something to show.
showVisitorsEl.addEventListener('change', loadFeeders);
showHeardEl.addEventListener('change', loadFeeders);

// Only Squirrel Sweep videos decides these itself. They keep their values for when it is unticked.
function syncSweepsOnly() {
    for (const el of [showVisitorsEl, showHeardEl, playClipsEl, clipEveryEl, clipSecondsEl]) {
        el.disabled = sweepsOnlyEl.checked;
    }
}
sweepsOnlyEl.addEventListener('change', () => { syncSweepsOnly(); loadFeeders(); });

// Cancel — close without saving
document.getElementById('btn-cancel').addEventListener('click', () => {
    window.close();
});

// Init
loadSettings();
