// ── My feeders: update the food, and open the dashboard at home ──────────
//
// Server side: supabase/setup-feeder-food-remote.sql. The feeder checks in
// about once a minute with what's in it and picks up requests left here. Its
// own log is the truth, so a change shows as waiting until the feeder has
// written it down.
//
// Food names are typed by owners: always esc() them.

const FF_POLL_MS = 4000;
const FF_STALE_MS = 10 * 60 * 1000;
let ffLinks = new Map();       // feeder_id → { local_urls, has_food, synced_at }
const ffOpen = new Map();      // feeder_id → { data, spot, code, known, note, error, timer }

// Older database or feeder: no buttons, and nothing else on the page changes.
async function loadFeederLinks() {
    try {
        const { data } = await sbRpc('my_feeder_links', {}, true);
        ffLinks = new Map((Array.isArray(data) ? data : []).map(l => [l.feeder_id, l]));
    } catch (_) { ffLinks = new Map(); }
}

// The database only keeps home-network addresses; checked again here because it becomes a link.
const FF_HOME_URL = /^http:\/\/((10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})|[A-Za-z0-9-]{1,63}(\.(local|lan|home))?):\d{2,5}$/;

function ffHomeUrls(f) {
    return ((ffLinks.get(f.feeder_id) || {}).local_urls || []).filter(u => FF_HOME_URL.test(u));
}

// Always both buttons, greyed out when the feeder can't do it yet; feederHomeLine says why.
function feederLinkButtons(f) {
    const home = ffHomeUrls(f)[0];
    const hasFood = !!(ffLinks.get(f.feeder_id) || {}).has_food;
    return (home
        ? `<a class="classroom-btn" href="${esc(home)}" target="_blank" rel="noopener">🏠 Open at home</a>`
        : '<button type="button" class="classroom-btn" disabled>🏠 Open at home</button>')
        + `<button type="button" class="classroom-btn" data-ff-toggle="${esc(f.feeder_id)}" aria-expanded="false" ${hasFood ? '' : 'disabled'}>🌻 Food</button>`;
}

function feederHomeLine(f) {
    const urls = ffHomeUrls(f);
    const line = html => `<span class="mf-note">${html}</span>`;
    if (!ffLinks.has(f.feeder_id)) return line('Update this feeder to use these buttons.');
    if (!urls.length) return line("This feeder hasn't found its home address yet. Open its dashboard once on your Wi-Fi and the button turns on within a minute.");
    if (urls.length < 2) return '';
    return line(`Not opening? Try ${urls.slice(1)
        .map(u => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u.replace('http://', ''))}</a>`).join(' or ')}`);
}

function ffPanel(id) { return document.querySelector(`[data-ff-panel="${CSS.escape(id)}"]`); }

function closeFeederFood(id) {
    clearTimeout(ffOpen.get(id)?.timer);
    ffOpen.delete(id);
    ffPanel(id)?.remove();
    document.querySelector(`[data-ff-toggle="${CSS.escape(id)}"]`)?.setAttribute('aria-expanded', 'false');
}

function closeAllFeederFood() {
    [...ffOpen.keys()].forEach(closeFeederFood);
    stopFoodScan();
}

async function toggleFeederFood(id, btn) {
    if (ffOpen.has(id)) { closeFeederFood(id); return; }
    const panel = document.createElement('div');
    panel.className = 'ff-panel';
    panel.dataset.ffPanel = id;
    panel.innerHTML = '<p class="classroom-muted">Loading…</p>';
    btn.closest('li').appendChild(panel);
    btn.setAttribute('aria-expanded', 'true');
    ffOpen.set(id, {});
    await refreshFeederFood(id);
}

async function refreshFeederFood(id) {
    const s = ffOpen.get(id);
    if (!s) return;
    clearTimeout(s.timer);
    const { data, error } = await sbRpc('feeder_food_get', { p_feeder_id: id }, true);
    if (ffOpen.get(id) !== s) return;
    if (error) { if (!s.data) { s.error = error.message || 'Could not load the food.'; renderFeederFood(id); } }
    else {
        const changed = JSON.stringify(data) !== JSON.stringify(s.data);
        s.data = data;
        // Don't redraw under someone who is typing.
        if (changed && !s.spot) renderFeederFood(id);
    }
    if (s.data?.waiting?.length) s.timer = setTimeout(() => refreshFeederFood(id), FF_POLL_MS);
}

function ffWhen(iso) {
    return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function renderFeederFood(id) {
    const s = ffOpen.get(id), panel = ffPanel(id);
    if (!s || !panel) return;
    const food = s.data?.food;
    const error = s.error ? `<p class="ff-error" role="alert">${esc(s.error)}</p>` : '';
    if (!food) { panel.innerHTML = error || '<p class="classroom-muted">This feeder hasn\'t sent its food yet. Look again in a minute.</p>'; return; }

    const waiting = s.data.waiting || [];
    const stale = Date.now() - Date.parse(s.data.synced_at) > FF_STALE_MS;
    panel.innerHTML = error
        + (stale ? `<p class="ff-note">This feeder last checked in ${esc(ffWhen(s.data.synced_at))}. Changes wait until it's back online.</p>` : '')
        + (s.data.problems || []).map(p => `<p class="ff-error">${esc(p.problem)}</p>`).join('')
        + food.spots.map(sp => {
            const w = waiting.filter(x => x.spot === sp.id);
            const now = sp.food === null ? 'Not set' : sp.food === '' ? 'Empty' : sp.food;
            const when = sp.food === '' ? (sp.since ? `since ${ffWhen(sp.since)}` : '') : sp.filled ? `filled ${ffWhen(sp.filled)}` : '';
            return `<div class="ff-spot" data-spot="${esc(sp.id)}">
                <div class="ff-what"><span class="classroom-muted">${esc(sp.name)}</span><strong>${esc(now)}</strong>
                    ${when ? `<span class="classroom-muted">${esc(when)}</span>` : ''}</div>
                <div class="mf-actions">
                    ${sp.food ? `<button type="button" class="classroom-btn-primary mf-plan-btn" data-ff-do="refill" ${w.length ? 'disabled' : ''}>Refilled</button>` : ''}
                    <button type="button" class="classroom-btn" data-ff-do="edit">${sp.food ? 'Change food' : 'Add food'}</button>
                    <button type="button" class="classroom-btn" data-ff-do="scan">📷 Scan</button>
                </div>
                ${w.map(x => `<p class="ff-waiting" role="status">⏳ ${x.kind === 'refill' ? 'Refill' : x.food ? esc(x.food) : 'Empty'}: waiting for the feeder, usually about a minute.
                    <button type="button" class="ff-link" data-ff-cancel="${esc(x.id)}">Cancel</button></p>`).join('')}
                ${s.spot === sp.id ? ffForm(s, sp) : ''}
            </div>`;
        }).join('')
        + (food.history?.length ? `<details class="ff-history"><summary>Recent changes</summary><ul>${food.history.map(h =>
            `<li><span class="classroom-muted">${esc(ffWhen(h.at))}</span> ${esc(h.spot)}: ${esc(h.what)}</li>`).join('')}</ul></details>` : '');
}

function ffForm(s, sp) {
    const known = s.known || '';
    const choices = [...new Set([known, ...sp.choices].filter(Boolean))];
    return `<form class="ff-form">
        ${s.note ? `<p class="ff-note">${esc(s.note)}</p>` : ''}
        ${s.code ? '' : `<label>Barcode number (optional)
            <span class="ff-inline"><input type="text" name="code" inputmode="numeric" autocomplete="off" maxlength="20" placeholder="e.g. 0 70187 43004 4">
            <button type="button" class="classroom-btn" data-ff-do="lookup">Look up</button></span></label>`}
        <label>Food
            <select name="food">
                <option value="">Choose…</option>
                ${choices.map(c => `<option ${c === known ? 'selected' : ''}>${esc(c)}</option>`).join('')}
                <option value="|other">Other or your own mix…</option>
                ${s.code ? '' : '<option value="|empty">Nothing (empty)</option>'}
            </select></label>
        <label class="ff-other" hidden>Name it <input type="text" name="other" maxlength="60" placeholder="e.g. Sunflower and safflower mix"></label>
        <div class="mf-actions">
            <button type="submit" class="classroom-btn-primary mf-plan-btn">Save</button>
            <button type="button" class="classroom-btn" data-ff-do="close">Cancel</button>
        </div></form>`;
}

function ffEdit(id, spot, extra) {
    const s = ffOpen.get(id);
    if (!s) return;
    Object.assign(s, { spot, code: null, known: null, note: null, error: null }, extra);
    renderFeederFood(id);
}

async function ffSend(id, kind, spot, food, code) {
    const s = ffOpen.get(id);
    const { error } = await sbRpc('feeder_food_request',
        { p_feeder_id: id, p_kind: kind, p_spot: spot, p_food: food || '', p_barcode: code || null }, true);
    if (error) { s.error = error.message || 'Could not save that.'; renderFeederFood(id); return; }
    ffEdit(id, null);
    await refreshFeederFood(id);
}

// ── Barcodes ─────────────────────────────────────────────────────────────

// Same rule as BarcodeReader.ParseTyped on the feeder: the last digit checks the rest.
function parseBarcode(text) {
    const d = String(text || '').replace(/[\s-]/g, '');
    if (!/^\d+$/.test(d)) return null;
    if (d.length === 8) return d;
    if (d.length !== 12 && d.length !== 13) return null;
    let sum = 0;
    for (let i = d.length - 2, w = 3; i >= 0; i--, w = 4 - w) sum += w * +d[i];
    if ((10 - sum % 10) % 10 !== +d[d.length - 1]) return null;
    return d.length === 13 && d[0] === '0' ? d.slice(1) : d;
}

async function ffUseCode(id, spot, code) {
    const s = ffOpen.get(id);
    if (!s) return;
    let known = s.data?.food?.names?.[code] || null, note;
    if (!known) {
        const { data } = await sbRpc('food_barcode_lookup', { p_code: code });
        known = typeof data === 'string' ? data : null;
        note = known ? `The community knows this one: ${known}. Pick something else if that's not right.`
                     : `New barcode (${code}). Say what it is once, and it will be filled in next time.`;
    } else note = `This is ${known}.`;
    ffEdit(id, spot, { code, known, note });
}

let ffScan = null;

function stopFoodScan() {
    if (!ffScan) return;
    ffScan.stopped = true;
    ffScan.stream?.getTracks().forEach(t => t.stop());
    ffScan.box.remove();
    ffScan = null;
}

function loadZxing() {
    if (window.ZXing) return Promise.resolve();
    return new Promise((ok, no) => {
        const el = document.createElement('script');
        el.src = 'js/vendor-zxing.min.js';
        el.onload = ok; el.onerror = () => { el.remove(); no(new Error('scanner')); };
        document.head.appendChild(el);
    });
}

// The phone's own scanner where there is one (Android Chrome), ZXing everywhere else (iPhone).
async function barcodeFinder() {
    if ('BarcodeDetector' in window) {
        const formats = await BarcodeDetector.getSupportedFormats().catch(() => []);
        const wanted = ['upc_a', 'ean_13', 'upc_e', 'ean_8'].filter(f => formats.includes(f));
        if (wanted.includes('upc_a') && wanted.includes('ean_13')) {
            const detector = new BarcodeDetector({ formats: wanted });
            return async video => (await detector.detect(video))[0]?.rawValue;
        }
    }
    await loadZxing();
    const hints = new Map([
        [ZXing.DecodeHintType.POSSIBLE_FORMATS, [ZXing.BarcodeFormat.UPC_A, ZXing.BarcodeFormat.EAN_13, ZXing.BarcodeFormat.UPC_E, ZXing.BarcodeFormat.EAN_8]],
        [ZXing.DecodeHintType.TRY_HARDER, true]]);
    const reader = new ZXing.MultiFormatReader();
    reader.setHints(hints);
    const canvas = document.createElement('canvas');
    return async video => {
        // Only the band the guide box shows: quicker, and it's where the barcode is.
        const w = video.videoWidth, h = Math.round(video.videoHeight * 0.5);
        if (!w || !h) return null;
        const scale = Math.min(1, 1280 / w);
        canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
        canvas.getContext('2d', { willReadFrequently: true })
            .drawImage(video, 0, (video.videoHeight - h) / 2, w, h, 0, 0, canvas.width, canvas.height);
        try {
            const image = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(canvas)));
            return reader.decodeWithState(image).getText();
        } catch (_) { return null; }   // nothing in this frame
    };
}

async function startFoodScan(id, spot) {
    stopFoodScan();
    const box = document.createElement('div');
    box.className = 'ff-scan';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Scan a barcode');
    box.innerHTML = `<video playsinline muted></video><div class="ff-guide"></div>
        <p>Point the camera at the barcode on the bag</p>
        <div class="mf-actions"><button type="button" class="classroom-btn" data-scan="type">Type it instead</button>
        <button type="button" class="classroom-btn" data-scan="stop">Cancel</button></div>`;
    document.body.appendChild(box);
    const scan = ffScan = { box, stream: null, stopped: false };
    box.addEventListener('click', e => {
        const what = e.target.dataset?.scan;
        if (!what) return;
        stopFoodScan();
        if (what === 'type') ffEdit(id, spot);
    });
    const fail = message => {
        if (scan.stopped) return;
        stopFoodScan();
        ffEdit(id, spot);
        ffOpen.get(id).error = message;
        renderFeederFood(id);
    };
    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
        if (scan.stopped) { stream.getTracks().forEach(t => t.stop()); return; }
        scan.stream = stream;
        const video = box.querySelector('video');
        video.srcObject = stream;
        await video.play();
        const find = await barcodeFinder();
        let last = null;
        while (!scan.stopped) {
            const code = parseBarcode(await find(video).catch(() => null));
            // Twice in a row, so one misread frame can't pick the wrong bag.
            if (code && code === last) {
                stopFoodScan();
                navigator.vibrate?.(60);
                await ffUseCode(id, spot, code);
                return;
            }
            if (code) last = code;
            await new Promise(r => setTimeout(r, 120));
        }
    } catch (err) {
        fail(err?.name === 'NotAllowedError' ? 'The camera is blocked for this site. Allow it in your browser, or type the number under the barcode.'
            : 'Couldn\'t start the scanner here. Type the number under the barcode instead.');
    }
}

// ── Clicks ───────────────────────────────────────────────────────────────

document.getElementById('my-feeders-list')?.addEventListener('click', async e => {
    const toggle = e.target.closest('[data-ff-toggle]');
    if (toggle) { toggleFeederFood(toggle.dataset.ffToggle, toggle); return; }
    const panel = e.target.closest('[data-ff-panel]');
    if (!panel) return;
    const id = panel.dataset.ffPanel;
    const cancel = e.target.closest('[data-ff-cancel]');
    if (cancel) { cancel.disabled = true; await sbRpc('feeder_food_cancel', { p_id: cancel.dataset.ffCancel }, true); refreshFeederFood(id); return; }
    const btn = e.target.closest('[data-ff-do]');
    if (!btn) return;
    const spot = btn.closest('[data-spot]')?.dataset.spot;
    switch (btn.dataset.ffDo) {
        case 'refill': btn.disabled = true; await ffSend(id, 'refill', spot); break;
        case 'edit': ffEdit(id, spot); break;
        case 'close': ffEdit(id, null); break;
        case 'scan': startFoodScan(id, spot); break;
        case 'lookup': {
            const code = parseBarcode(btn.closest('form').elements.code.value);
            if (code) { btn.disabled = true; await ffUseCode(id, spot, code); break; }
            ffFormError(btn.closest('form'), 'That barcode number doesn\'t look right. Type all the digits, including the small ones at each end.');
        }
    }
});

// Shown inside the form, so what was typed stays.
function ffFormError(form, message) {
    form.querySelector('.ff-error')?.remove();
    form.insertAdjacentHTML('afterbegin', `<p class="ff-error" role="alert">${esc(message)}</p>`);
}

document.getElementById('my-feeders-list')?.addEventListener('change', e => {
    if (e.target.name === 'food' && e.target.form?.classList.contains('ff-form'))
        e.target.form.querySelector('.ff-other').hidden = e.target.value !== '|other';
});

document.getElementById('my-feeders-list')?.addEventListener('submit', async e => {
    const form = e.target.closest('.ff-form');
    if (!form) return;
    e.preventDefault();
    const id = form.closest('[data-ff-panel]').dataset.ffPanel, spot = form.closest('[data-spot]').dataset.spot;
    const pick = form.elements.food.value;
    // A number typed but not looked up is still this bag's number.
    let code = ffOpen.get(id)?.code;
    if (!code && form.elements.code?.value.trim()) {
        code = parseBarcode(form.elements.code.value);
        if (!code) { ffFormError(form, 'That barcode number doesn\'t look right. Fix it, or clear it.'); return; }
    }
    const food = pick === '|other' ? form.elements.other.value.trim() : pick === '|empty' ? '' : pick;
    if (!food && pick !== '|empty') { ffFormError(form, pick === '|other' ? 'Type a name for the food.' : 'Choose a food.'); return; }
    form.querySelector('[type=submit]').disabled = true;
    await ffSend(id, 'food', spot, food, food ? code : null);
});

document.addEventListener('keydown', e => { if (e.key === 'Escape' && ffScan) { stopFoodScan(); e.stopImmediatePropagation(); } }, true);
