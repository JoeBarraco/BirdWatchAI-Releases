// BirdWatchAI Community — Site admin → 📈 Installs.
//
// How many BirdWatchAI feeders are out there, from the opt-in "Count my feeder" step in the
// feeder's setup wizard. Asked for in the suggestion box on 2026-12-20: "is there anyway we can
// determine they are out their setup/running with no activation?" Before this, a free feeder
// that didn't share to the community was invisible.
//
// Only feeders whose owner said yes are here, so this is a floor, not a census. Each row is a
// random id the feeder made up when its owner opted in; it can't be joined to the community
// feeder, the license or the machine, by design (privacy.html#install-count). Turning it off on
// the feeder deletes the row.
//
// Data: admin_list_installs (setup-install-count.sql), behind the admin moderator token.
// Self-wiring like community-admin-users.js. Depends on sbRpc, getModToken, isAdmin.

(function () {
    'use strict';

    function e(s) {
        return String(s ?? '').replace(/[&<>"']/g, c =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    const day = iso => iso ? new Date(iso).toLocaleDateString() : '';
    const ts  = iso => iso ? new Date(iso).getTime() : 0;

    document.getElementById('navbar-admin-btn')?.addEventListener('click', () => { refresh(); });

    async function refresh() {
        const list = document.getElementById('admin-installs-list');
        const head = document.getElementById('admin-installs-head');
        if (!list) return;
        const token = typeof getModToken === 'function' && getModToken();
        if (!token || !(typeof isAdmin === 'function' && isAdmin())) { list.innerHTML = ''; return; }
        list.innerHTML = '<tr><td colspan="8" class="aa-empty">Loading…</td></tr>';

        // Wrapped so an exception can't leave the tab on "Loading…", which reads as a hang.
        let data, error;
        try {
            ({ data, error } = await sbRpc('admin_list_installs', { p_token: token }, false));
        } catch (err) { error = err; }
        if (error) {
            list.innerHTML = `<tr><td colspan="8" class="aa-empty aa-error">${e(error.message || 'Failed to load')}</td></tr>`;
            return;
        }
        data = data || { installs: [] };
        if (head) head.innerHTML = `
            <div class="ap-meta"><strong>${data.total || 0}</strong> counted ·
                <strong>${data.active_14d || 0}</strong> seen in the last 14 days ·
                <strong>${data.new_30d || 0}</strong> new in 30 days ·
                ${data.with_email || 0} left an email, ${data.updates || 0} want update emails</div>`;

        const rows = data.installs || [];
        if (!rows.length) {
            list.innerHTML = '<tr><td colspan="8" class="aa-empty">No feeders counted yet.</td></tr>';
            return;
        }
        list.innerHTML = rows.map(i => `
            <tr>
                <td data-v="${ts(i.last_seen_at)}" title="${e(new Date(i.last_seen_at).toLocaleString())}">${e(day(i.last_seen_at))}</td>
                <td data-v="${ts(i.first_seen_at)}">${e(day(i.first_seen_at))}</td>
                <td>${i.edition ? e(i.edition) : '<span class="aa-dim">—</span>'}</td>
                <td class="wrap">${e([i.hardware, i.platform].filter(Boolean).join(' · ')) || '<span class="aa-dim">—</span>'}</td>
                <td data-v="${e((i.app_version || '').split('.').map(n => n.padStart(6, '0')).join('.'))}">${i.app_version ? 'v' + e(i.app_version) : ''}</td>
                <td>${i.zip ? e(i.zip) : '<span class="aa-dim">—</span>'}</td>
                <td class="wrap">${i.email
                    ? `${e(i.email)}${i.email_updates ? ' <span class="aa-pill">updates</span>' : ''}`
                    : '<span class="aa-dim">—</span>'}</td>
                <td><span class="aa-mono" title="Start of the feeder's random install id">${e(i.install_id)}</span></td>
            </tr>`).join('');
    }
})();
