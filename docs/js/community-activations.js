// BirdWatchAI Community — Activations admin panel.
//
// Admin-only. One row per license key: who bought it and which machines it is activated on, as
// reported by the feeder app to the license-activation edge function
// (supabase/setup-license-activations.sql). A key may be active on 2 machines unless a per-license
// limit is set here; a 3rd activation is refused and shows up as a "refused" machine. Releasing a
// machine frees its slot (customer replaced their Pi). Machines are identified only by the first
// characters of a salted hash — the raw machine id never leaves the feeder.
//
// Depends only on globals from community-core.js / community-auth.js: sbRpc, getModToken, isAdmin.

(function () {
    'use strict';

    const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const toast = msg => (typeof showToast === 'function' ? showToast(msg) : console.log('[activations]', msg));
    function when(iso) {
        if (!iso) return '—';
        try {
            return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric',
                                                      hour: 'numeric', minute: '2-digit' });
        } catch { return iso; }
    }
    const tag = (text, cls, style) =>
        `<span class="mod-role-tag ${cls || ''}" ${style ? `style="${style}"` : ''}>${esc(text)}</span>`;

    document.getElementById('navbar-admin-btn')?.addEventListener('click', () => { refreshActivations(); });
    document.querySelector('[data-admin-tab="activations"]')?.addEventListener('click', () => { refreshActivations(); });

    let loading = false;
    async function refreshActivations() {
        const list = document.getElementById('admin-activations-list');
        const head = document.getElementById('admin-activations-head');
        if (!list || loading) return;
        const token = typeof getModToken === 'function' && getModToken();
        if (!token || !(typeof isAdmin === 'function' && isAdmin())) { list.innerHTML = ''; return; }

        loading = true;
        list.innerHTML = '<li style="color:var(--color-gray-500)">Loading…</li>';
        const { data, error } = await sbRpc('license_activations_admin_list', { p_token: token }, false);
        loading = false;
        if (error) {
            list.innerHTML = `<li style="color:#e74c3c">Error: ${esc(error.message || error.hint || 'failed to load')}</li>`;
            return;
        }
        const rows = Array.isArray(data) ? data : [];
        const real = rows.filter(r => !r.is_test);
        const reported = real.filter(r => (r.machines || []).length);
        const over = rows.filter(r => r.active > r.limit);
        const refused = rows.filter(r => (r.machines || []).some(m => m.status === 'refused'));
        if (head) {
            head.innerHTML = `<p style="font-size:0.8rem;color:var(--color-gray-500);margin:0">
                ${real.length} customer key${real.length === 1 ? '' : 's'} · ${reported.length} reported in
                · ${over.length} over the limit · ${refused.length} with refused attempts</p>`;
        }
        if (!rows.length) {
            list.innerHTML = '<li style="color:var(--color-gray-500)">No licenses yet.</li>';
            return;
        }
        list.innerHTML = rows.map(renderLicense).join('');
        // Re-apply the filter box, if anything is typed in it.
        document.querySelector('[data-admin-filter="admin-activations-list"]')
            ?.dispatchEvent(new Event('input'));
    }

    function renderLicense(r) {
        const machines = r.machines || [];
        const overLimit = r.active > r.limit;
        const count = r.is_test
            ? tag(`${r.active} active · test key, no limit`, '', 'opacity:.75')
            : tag(`${r.active} / ${r.limit} machines`, overLimit ? 'admin' : (r.active ? 'moderator' : ''),
                  overLimit ? 'background:#e74c3c;color:#fff' : (r.active ? '' : 'opacity:.6'));
        const flags = [
            r.revoked_at ? tag('revoked', '', 'background:#7f8c8d;color:#fff') : '',
            r.is_test ? tag('test', '', 'opacity:.6') : '',
            !r.in_table ? tag('not in licenses table', '', 'opacity:.6') : '',
            r.source ? tag(r.source, '', 'opacity:.6') : ''
        ].join(' ');
        const who = esc(r.customer_name || '(no name)') +
            (r.customer_email ? ` <span style="color:var(--color-gray-500)">${esc(r.customer_email)}</span>` : '');

        const lid = esc(r.license_id);
        const limitOptions = [1, 2, 3, 4, 5, 10]
            .map(n => `<option value="${n}" ${r.limit_override && r.limit === n ? 'selected' : ''}>${n}</option>`).join('');
        const limitControl = r.is_test ? '' : `
            <label style="font-size:0.75rem;color:var(--color-gray-500);margin-left:auto">limit
              <select onchange="actSetLimit('${lid}', this.value)" style="font-size:0.75rem">
                <option value="" ${r.limit_override ? '' : 'selected'}>default (2)</option>${limitOptions}
              </select></label>`;

        const machineRows = machines.length
            ? machines.map(m => renderMachine(m, r)).join('')
            : `<div style="font-size:0.75rem;color:var(--color-gray-500);padding:0.25rem 0 0 1rem">
                 Not reported yet — an install activated before reporting existed reports in the first
                 time it runs an updated build.</div>`;

        return `<li style="display:block">
            <div style="display:flex;flex-wrap:wrap;gap:0.4rem;align-items:center">
              <strong>${who}</strong> ${count} ${flags} ${limitControl}
            </div>
            <div style="font-size:0.75rem;color:var(--color-gray-500)">
              <code>${lid}</code> · issued ${when(r.issued_at)}${r.last_seen_at ? ' · last report ' + when(r.last_seen_at) : ''}
            </div>
            ${machineRows}
          </li>`;
    }

    function renderMachine(m, r) {
        const status = m.status === 'active'
            ? tag('active', 'moderator')
            : m.status === 'refused'
                ? tag(`refused${m.attempts > 1 ? ' ×' + m.attempts : ''}`, '', 'background:#e67e22;color:#fff')
                : tag(`released${m.released_by ? ' by ' + m.released_by : ''}`, '', 'opacity:.6');
        const legacy = m.legacy ? tag('activated before reporting', '', 'opacity:.6') : '';
        const release = m.status === 'active'
            ? `<button class="mod-remove-btn" onclick="actRelease('${esc(m.id)}','${esc(r.customer_name || r.license_id)}')">Release</button>`
            : '';
        return `<div style="display:flex;flex-wrap:wrap;gap:0.4rem;align-items:center;font-size:0.8rem;padding:0.3rem 0 0 1rem">
            <code title="first characters of the hashed machine id">${esc(m.machine)}…</code>
            ${status} ${legacy}
            <span style="color:var(--color-gray-500)">${esc(m.platform || '?')} · v${esc(m.app_version || '?')}
              · first ${when(m.first_seen_at)} · last ${when(m.last_seen_at)}</span>
            ${release}
          </div>`;
    }

    async function actRelease(id, who) {
        if (!confirmInline(`Release this machine for ${who}? The key can then be activated on another computer.`)) return;
        const { error } = await sbRpc('license_activation_admin_release', { p_token: getModToken(), p_id: id }, false);
        if (error) { toast('Release failed: ' + (error.message || 'error')); return; }
        toast('Machine released.');
        refreshActivations();
    }

    async function actSetLimit(licenseId, value) {
        const p_max = value === '' ? null : parseInt(value, 10);
        const { error } = await sbRpc('license_activation_admin_set_limit',
            { p_token: getModToken(), p_license_id: licenseId, p_max }, false);
        if (error) { toast('Could not set limit: ' + (error.message || 'error')); return; }
        toast(p_max === null ? 'Limit reset to the default (2).' : `Limit set to ${p_max}.`);
        refreshActivations();
    }

    // The page already asks with the browser's confirm() for other admin actions; keep that.
    function confirmInline(msg) { return window.confirm(msg); }

    window.refreshActivations = refreshActivations;
    window.actRelease = actRelease;
    window.actSetLimit = actSetLimit;
})();
