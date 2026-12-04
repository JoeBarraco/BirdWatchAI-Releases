// BirdWatchAI Community — Site admin → 💳 Plans.
//
// Every feeder's Community plan, with a "Set plan" form (admin_set_feeder_storage_tier,
// setup-feeder-storage-grants.sql) and the Featured-feeder pin (admin_set_featured_feeder,
// setup-feeder-storage-features.sql). Both RPCs check the admin's moderator token.
//
// A plan set here with no end date is a free plan from BirdWatchAI ("comped"): Stripe never
// touches it. With an end date it lapses like a paid plan (30-day grace, then Free).
//
// Self-wiring like community-admin-users.js. Depends on sbRpc, getModToken, isAdmin, showToast.

(function () {
    'use strict';

    const NAMES = { free: 'Free', plus: 'Plus', pro: 'Pro' };
    let state = null;

    function e(s) {
        return String(s ?? '').replace(/[&<>"']/g, c =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    const day = iso => iso ? new Date(iso).toLocaleDateString() : '';

    document.getElementById('navbar-admin-btn')?.addEventListener('click', () => { refresh(); });

    async function refresh() {
        const list = document.getElementById('admin-plans-list');
        const head = document.getElementById('admin-plans-head');
        if (!list) return;
        const token = typeof getModToken === 'function' && getModToken();
        if (!token || !(typeof isAdmin === 'function' && isAdmin())) { list.innerHTML = ''; return; }
        list.innerHTML = '<li style="color:var(--color-gray-500)">Loading…</li>';
        let data, error;
        try {
            ({ data, error } = await sbRpc('admin_list_feeder_plans', { p_token: token }, false));
        } catch (err) { error = err; }
        if (error) {
            list.innerHTML = `<li style="color:#e74c3c">${e(error.message || 'Failed to load')}</li>`;
            return;
        }
        state = data || { feeders: [] };
        const pin = state.pin;
        const pinned = pin && state.feeders.find(f => f.feeder_id === pin.feeder_id);
        head.innerHTML = `
            <div class="ap-meta">Plan enforcement: <strong>${state.enforced ? 'ON' : 'off'}</strong>
                ${state.enforced ? '' : '(every feeder gets every feature until it is turned on)'}</div>
            <div class="ap-meta">Featured feeder: ${pinned
                ? `<strong>${e(pinned.display_name)}</strong>, pinned by ${e(pin.pinned_by)}${pin.until ? ` until ${day(pin.until)}` : ''}
                   <button type="button" class="classroom-btn" style="background:#2e7d32;color:#fff;border-color:#2e7d32;" onclick="adminPlansUnpin()" title="Go back to the weekly rotation">📌 Unpin</button>`
                : `none pinned, so it rotates weekly among public Pro feeders with recent sightings.
                   <span id="admin-plans-rotation"></span>`}</div>`;
        if (!pinned) {
            // Show which feeder the rotation is showing right now, so "I unpinned it and it's
            // still featured" reads as the rotation's pick, not a failed unpin.
            sbRpc('community_featured_feeder', {}, false).then(({ data }) => {
                const span = document.getElementById('admin-plans-rotation');
                if (span && data && data.feeder_id) {
                    span.innerHTML = `This week: <strong>${e(data.display_name || 'Feeder')}</strong>.
                        Pin a feeder with 🌟 Feature to show a different one.`;
                }
            }).catch(() => {});
        }
        const rows = state.feeders || [];
        if (!rows.length) { list.innerHTML = '<li style="color:var(--color-gray-500)">No feeders.</li>'; return; }
        list.innerHTML = rows.map(f => {
            const isPinned = !!pinned && f.feeder_id === pinned.feeder_id;
            const eff = f.effective_tier || 'free';
            const source = f.subscription_id ? 'paid (Stripe)'
                : f.granted_by && f.granted_by !== 'stripe' ? `set by ${f.granted_by}` : '';
            const until = f.storage_renews_at
                ? (new Date(f.storage_renews_at) > new Date() ? `until ${day(f.storage_renews_at)}` : `ended ${day(f.storage_renews_at)}`)
                : (eff !== 'free' ? 'no end date' : '');
            const meta = [
                f.is_public ? 'public' : 'private',
                f.owners ? `owner ${f.owners}` : 'unclaimed',
                f.kept ? `${f.kept} kept` : null,
                f.last_detection_at ? `last sighting ${day(f.last_detection_at)}` : null,
            ].filter(Boolean).join(' · ');
            return `
            <li class="ap-row" data-feeder="${e(f.feeder_id)}"${isPinned ? ' style="border-left:4px solid #2e7d32;padding-left:0.5rem;"' : ''}>
                <div class="ap-head">
                    <span><strong>${e(f.display_name || 'Feeder')}</strong>
                        <span class="mf-plan mf-plan-${e(eff)}"> ${e(NAMES[eff] || eff)}</span>
                        <span class="ap-meta">${e([until, source].filter(Boolean).join(' · '))}</span></span>
                    <span>
                        ${isPinned
                            ? `<button type="button" class="classroom-btn" style="background:#2e7d32;color:#fff;border-color:#2e7d32;" onclick="adminPlansUnpin()" title="Featured${pin.until ? ` until ${day(pin.until)}` : ' until you unpin it'}. Click to unpin.">🌟 Featured · Unpin</button>`
                            : f.is_public ? `<button type="button" class="classroom-btn" onclick="adminPlansPin('${e(f.feeder_id)}')">🌟 Feature</button>` : ''}
                        <button type="button" class="classroom-btn" onclick="adminPlansEdit('${e(f.feeder_id)}')">Set plan</button>
                    </span>
                </div>
                <div class="ap-meta">${e(meta)}${f.note ? ` · note: ${e(f.note)}` : ''}</div>
                <div class="ap-form" hidden></div>
            </li>`;
        }).join('');
    }

    window.adminPlansEdit = function (feederId) {
        const f = state?.feeders?.find(x => x.feeder_id === feederId);
        const li = document.querySelector(`#admin-plans-list li[data-feeder="${feederId}"]`);
        if (!f || !li) return;
        const form = li.querySelector('.ap-form');
        if (!form.hidden) { form.hidden = true; return; }
        const date = f.storage_renews_at ? f.storage_renews_at.slice(0, 10) : '';
        form.innerHTML = `
            <select aria-label="Plan">
                ${['free', 'plus', 'pro'].map(t => `<option value="${t}"${t === f.storage_tier ? ' selected' : ''}>${NAMES[t]}</option>`).join('')}
            </select>
            <label class="ap-meta">ends <input type="date" value="${e(date)}" aria-label="End date (blank = no end)"></label>
            <input type="text" placeholder="Note (why)" value="${e(f.granted_by === 'stripe' ? '' : f.note || '')}" aria-label="Note">
            <button type="button" class="classroom-btn-primary">Save</button>
            ${f.subscription_id ? '<span class="ap-meta">⚠ Paid via Stripe: the next Stripe update will overwrite this.</span>' : ''}`;
        form.hidden = false;
        form.querySelector('button').onclick = async (ev) => {
            const btn = ev.currentTarget;
            const tier = form.querySelector('select').value;
            const d = form.querySelector('input[type="date"]').value;
            const note = form.querySelector('input[type="text"]').value.trim();
            btn.disabled = true;
            const { error } = await sbRpc('admin_set_feeder_storage_tier', {
                p_token: getModToken(), p_feeder_id: feederId, p_tier: tier,
                p_renews_at: d ? new Date(d + 'T23:59:59').toISOString() : null,
                p_note: note || null,
            }, false);
            btn.disabled = false;
            if (error) { showToast(error.message || 'Could not save.'); return; }
            showToast(`${f.display_name || 'Feeder'} is now on ${NAMES[tier]}`);
            refresh();
        };
    };

    window.adminPlansPin = async function (feederId) {
        const f = state?.feeders?.find(x => x.feeder_id === feederId);
        const days = prompt(`Feature "${f?.display_name || 'this feeder'}" for how many days?\n(Leave blank to feature it until you unpin it.)`, '7');
        if (days === null) return;
        const n = parseInt(days, 10);
        const until = n > 0 ? new Date(Date.now() + n * 86400000).toISOString() : null;
        const { error } = await sbRpc('admin_set_featured_feeder', { p_token: getModToken(), p_feeder_id: feederId, p_until: until }, false);
        if (error) { showToast(error.message || 'Could not pin it.'); return; }
        showToast('Featured feeder pinned');
        refresh();
        if (typeof loadFeaturedFeeder === 'function') loadFeaturedFeeder();
    };

    window.adminPlansUnpin = async function () {
        const { error } = await sbRpc('admin_set_featured_feeder', { p_token: getModToken(), p_feeder_id: null, p_until: null }, false);
        if (error) { showToast(error.message || 'Could not unpin.'); return; }
        showToast('Back to weekly rotation');
        refresh();
        if (typeof loadFeaturedFeeder === 'function') loadFeaturedFeeder();
    };
})();
