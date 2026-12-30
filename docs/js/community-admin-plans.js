// BirdWatchAI Community — Site admin → 🐦 Feeders (was 💳 Plans).
//
// Renamed 2026-12-20 from the suggestion box: "In admin panel there should be a feeder list with
// admin control for each feeder" and "As admin I should be able to tie a user to a feeder". This
// tab already listed every feeder, so it became that list instead of a second one beside it. It
// adds the owners form (admin_set_feeder_owner, setup-admin-feeders.sql: add by email or remove,
// logged) and the last check-in / app version. The tab key stays "plans" so the remembered tab
// and any links keep working.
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
    // owner_list arrives once setup-admin-feeders.sql is applied; until then only the joined
    // `owners` string exists, and the table should still read right.
    const owners = f => Array.isArray(f.owner_list) ? f.owner_list
        : (f.owners ? String(f.owners).split(', ').filter(Boolean) : []);

    // How much of the last 7 days the feeder was online here, with 30 days on hover. The server
    // can't tell "its internet was down" from "it was switched off"; the feeder's own Stats page can.
    const pct = v => v >= 99.95 ? '100%' : `${Number(v).toFixed(1)}%`;
    function uptimeCell(u) {
        if (!u || u.pct_7d == null) return '<td data-v="-1"><span class="aa-dim">—</span></td>';
        const since = new Date(u.since);
        // A feeder watched for two days shouldn't pass for one watched for thirty.
        const young = Date.now() - since < 30 * 86400000;
        return `<td data-v="${e(u.pct_7d)}" title="${e(`Last 30 days: ${pct(u.pct_30d)}${young ? `. Recorded since ${since.toLocaleDateString()}` : ''}`)}">${e(pct(u.pct_7d))}</td>`;
    }

    // The Set plan and Owners forms share the feeder's one sub-row. Clicking the button for the
    // form already open closes it; clicking the other swaps it in.
    function openSub(feederId, mode) {
        const sub = document.querySelector(`#admin-plans-list tr[data-form-for="${CSS.escape(feederId)}"]`);
        if (!sub) return null;
        if (!sub.hidden && sub.dataset.mode === mode) { sub.hidden = true; return null; }
        sub.dataset.mode = mode;
        sub.hidden = false;
        return sub.querySelector('.ap-form');
    }

    document.getElementById('navbar-admin-btn')?.addEventListener('click', () => { refresh(); });

    async function refresh() {
        const list = document.getElementById('admin-plans-list');
        const head = document.getElementById('admin-plans-head');
        if (!list) return;
        const token = typeof getModToken === 'function' && getModToken();
        if (!token || !(typeof isAdmin === 'function' && isAdmin())) { list.innerHTML = ''; return; }
        list.innerHTML = '<tr><td colspan="12" class="aa-empty">Loading…</td></tr>';
        let data, error;
        try {
            ({ data, error } = await sbRpc('admin_list_feeder_plans', { p_token: token }, false));
        } catch (err) { error = err; }
        if (error) {
            list.innerHTML = `<tr><td colspan="12" class="aa-empty aa-error">${e(error.message || 'Failed to load')}</td></tr>`;
            return;
        }
        state = data || { feeders: [] };
        // Its own call, so the list still loads if it fails or before setup-feeder-uptime.sql is
        // applied. The column shows a dash then.
        const uptime = new Map();
        try {
            const up = await sbRpc('admin_feeder_uptime', { p_token: token }, false);
            if (Array.isArray(up.data)) up.data.forEach(u => uptime.set(u.feeder_id, u));
        } catch { /* the rest of the list is still worth showing */ }
        const pin = state.pin;
        const pinned = pin && state.feeders.find(f => f.feeder_id === pin.feeder_id);
        head.innerHTML = `
            <div class="ap-meta">Plan enforcement: <strong>${state.enforced ? 'ON' : 'off'}</strong>
                ${state.enforced ? '' : '(every feeder gets every feature until it is turned on)'}</div>
            <div class="ap-meta">Featured feeder: ${pinned
                ? `<strong>${e(pinned.display_name)}</strong>, pinned by ${e(pin.pinned_by)}${pin.until ? ` until ${day(pin.until)}` : ''}
                   <button type="button" class="classroom-btn" style="background:#2e7d32;color:#fff;border-color:#2e7d32;" onclick="adminPlansUnpin()" title="Go back to the weekly rotation">📌 Unpin</button>`
                : `none pinned, so it picks last week's award winner by itself (or, with weekly awards off, rotates among public Pro feeders).
                   <span id="admin-plans-rotation"></span>`}</div>
            <div class="ap-meta" id="admin-awards"></div>
            <div id="admin-awards-preview" class="weekly-awards" hidden></div>`;
        awardsLine();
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
        if (!rows.length) { list.innerHTML = '<tr><td colspan="12" class="aa-empty">No feeders.</td></tr>'; return; }
        // One row per feeder; the Set plan form opens in a row underneath (tr.admin-subrow, kept with
        // its feeder when the table is sorted).
        const ts = iso => iso ? new Date(iso).getTime() : 0;
        const rank = { free: 0, plus: 1, pro: 2 };
        list.innerHTML = rows.map(f => {
            const isPinned = !!pinned && f.feeder_id === pinned.feeder_id;
            const eff = f.effective_tier || 'free';
            const source = f.subscription_id ? 'Stripe (paid)'
                : f.granted_by && f.granted_by !== 'stripe' ? `set by ${f.granted_by}` : '';
            const future = f.storage_renews_at && new Date(f.storage_renews_at) > new Date();
            const ends = f.storage_renews_at
                ? (future ? day(f.storage_renews_at) : `ended ${day(f.storage_renews_at)}`)
                : (eff !== 'free' ? 'no end date' : '');
            const feature = isPinned
                ? `<button type="button" class="aa-btn small aa-on" onclick="adminPlansUnpin()" title="Featured${pin.until ? ` until ${day(pin.until)}` : ' until you unpin it'}. Click to unpin.">🌟 Featured · Unpin</button>`
                : f.is_public ? `<button type="button" class="aa-btn small" onclick="adminPlansPin('${e(f.feeder_id)}')">🌟 Feature</button>` : '';
            return `
            <tr class="plan-row${isPinned ? ' aa-pinned' : ''}" data-feeder="${e(f.feeder_id)}">
                <td data-v="${e((f.display_name || '').toLowerCase())}" class="wrap"><span class="aa-cust">${e(f.display_name || 'Feeder')}</span></td>
                <td data-v="${rank[eff] ?? 0}"><span class="mf-plan mf-plan-${e(eff)}">${e(NAMES[eff] || eff)}</span></td>
                <td data-v="${f.storage_renews_at ? ts(f.storage_renews_at) : (eff !== 'free' ? 9e15 : 0)}">${e(ends) || '<span class="aa-dim">—</span>'}</td>
                <td class="wrap">${e(source) || '<span class="aa-dim">—</span>'}</td>
                <td>${f.is_public ? 'public' : '<span class="aa-dim">private</span>'}</td>
                <td class="wrap">${owners(f).length ? e(owners(f).join(', ')) : '<span class="aa-dim">unclaimed</span>'}</td>
                <td data-v="${ts(f.last_heartbeat_at)}" title="${e(f.last_heartbeat_at ? new Date(f.last_heartbeat_at).toLocaleString() : '')}">${f.last_heartbeat_at
                    ? `${day(f.last_heartbeat_at)}${f.app_version ? ` <span class="aa-dim">· ${e(f.app_version)}</span>` : ''}`
                    : '<span class="aa-dim">—</span>'}</td>
                ${uptimeCell(uptime.get(f.feeder_id))}
                <td data-v="${f.kept || 0}">${f.kept || '<span class="aa-dim">—</span>'}</td>
                <td data-v="${ts(f.last_detection_at)}">${f.last_detection_at ? day(f.last_detection_at) : '<span class="aa-dim">—</span>'}</td>
                <td class="wrap aa-note-cell">${f.note ? e(f.note) : ''}</td>
                <td class="aa-actions">${feature}
                    <button type="button" class="aa-btn small" onclick="adminFeederOwners('${e(f.feeder_id)}')">Owners</button>
                    <button type="button" class="aa-btn small" onclick="adminPlansEdit('${e(f.feeder_id)}')">Set plan</button></td>
            </tr>
            <tr class="admin-subrow" data-form-for="${e(f.feeder_id)}" hidden><td colspan="12"><div class="ap-form"></div></td></tr>`;
        }).join('');
    }

    window.adminPlansEdit = function (feederId) {
        const f = state?.feeders?.find(x => x.feeder_id === feederId);
        if (!f) return;
        const form = openSub(feederId, 'plan');
        if (!form) return;
        const date = f.storage_renews_at ? f.storage_renews_at.slice(0, 10) : '';
        form.innerHTML = `
            <select aria-label="Plan">
                ${['free', 'plus', 'pro'].map(t => `<option value="${t}"${t === f.storage_tier ? ' selected' : ''}>${NAMES[t]}</option>`).join('')}
            </select>
            <label class="ap-meta">ends <input type="date" value="${e(date)}" aria-label="End date (blank = no end)"></label>
            <input type="text" placeholder="Note (why)" value="${e(f.granted_by === 'stripe' ? '' : f.note || '')}" aria-label="Note">
            <button type="button" class="classroom-btn-primary">Save</button>
            ${f.subscription_id ? '<span class="ap-meta">⚠ Paid via Stripe: the next Stripe update will overwrite this.</span>' : ''}`;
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

    // Owners: who gets this feeder's like/comment emails and can edit its sightings. The
    // person must have signed in on the site once (there is no account to link before that);
    // the RPC says so if not. Every add and remove is logged server-side.
    window.adminFeederOwners = function (feederId) {
        const f = state?.feeders?.find(x => x.feeder_id === feederId);
        if (!f) return;
        const form = openSub(feederId, 'owners');
        if (!form) return;
        const list = owners(f);
        form.innerHTML = `
            ${list.length
                ? list.map(em => `<span class="ap-meta">${e(em)}
                    <button type="button" class="aa-btn small danger" data-remove="${e(em)}">Remove</button></span>`).join(' ')
                : '<span class="ap-meta">No owner yet.</span>'}
            <input type="email" placeholder="Add owner by email" aria-label="Owner email">
            <button type="button" class="classroom-btn-primary" data-add>Add owner</button>`;
        const send = async (email, add, btn) => {
            if (btn) btn.disabled = true;
            const { error } = await sbRpc('admin_set_feeder_owner', {
                p_token: getModToken(), p_feeder_id: feederId, p_email: email, p_owner: add,
            }, false);
            if (btn) btn.disabled = false;
            if (error) { showToast(error.message || 'Could not change the owner.'); return; }
            showToast(add ? `${email} now owns ${f.display_name || 'this feeder'}`
                          : `${email} removed from ${f.display_name || 'this feeder'}`);
            refresh();
        };
        form.querySelector('[data-add]').onclick = ev => {
            const email = form.querySelector('input[type="email"]').value.trim();
            if (!email) { showToast('Type their email first.'); return; }
            send(email, true, ev.currentTarget);
        };
        form.querySelectorAll('[data-remove]').forEach(b => b.onclick = ev => {
            const email = ev.currentTarget.dataset.remove;
            if (!confirm(`Remove ${email} as an owner of "${f.display_name || 'this feeder'}"? They stop getting its notifications and can no longer edit its sightings.`)) return;
            send(email, false, ev.currentTarget);
        });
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

    // Weekly awards: on or off, and a preview that works while they are off. The line stays empty
    // until setup-weekly-awards.sql is applied.
    async function awardsLine(on = null) {
        const line = document.getElementById('admin-awards');
        const { data, error } = await sbRpc('admin_weekly_awards', { p_token: getModToken(), p_on: on }, false);
        if (error || !data) { if (on !== null) showToast(error?.message || 'Could not change it.'); return; }
        if (!line) return;
        const btn = (label, act) => `<button type="button" class="classroom-btn" onclick="${act}">${label}</button>`;
        line.innerHTML = `Weekly awards: <strong>${data.enabled ? 'ON' : 'off'}</strong>
            ${data.enabled ? '(🏆 beside the page title, and last week\'s winner is featured unless you pin a feeder)' : ''}
            ${btn(data.enabled ? 'Turn off' : '🏆 Turn on', `adminAwardsSet(${!data.enabled})`)}
            ${btn('Preview', 'adminAwardsPreview()')}`;
        const box = document.getElementById('admin-awards-preview');
        if (box) box.innerHTML = weeklyAwardsHtml(data.awards);
        if (on !== null) {
            showToast(on ? 'Weekly awards are on' : 'Weekly awards are off');
            if (typeof loadFeaturedFeeder === 'function') loadFeaturedFeeder();
        }
    }
    window.adminAwardsSet = on => awardsLine(on);
    window.adminAwardsPreview = () => {
        const box = document.getElementById('admin-awards-preview');
        if (box) box.hidden = !box.hidden;
    };

    window.adminPlansUnpin = async function () {
        const { error } = await sbRpc('admin_set_featured_feeder', { p_token: getModToken(), p_feeder_id: null, p_until: null }, false);
        if (error) { showToast(error.message || 'Could not unpin.'); return; }
        showToast('Back to weekly rotation');
        refresh();
        if (typeof loadFeaturedFeeder === 'function') loadFeaturedFeeder();
    };
})();
