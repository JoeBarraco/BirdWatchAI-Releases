// BirdWatchAI Community — Activations tab in the Site admin dialog.
//
// Just a summary line and a link: the full list (one row per activation) lives on its own page,
// admin-activations.html, because a dialog can't hold a table that grows with every sale.
//
// Depends only on globals from community-core.js / community-auth.js: sbRpc, getModToken, isAdmin.

(function () {
    'use strict';

    async function refreshActivationsSummary() {
        const head = document.getElementById('admin-activations-head');
        if (!head) return;
        const token = typeof getModToken === 'function' && getModToken();
        if (!token || !(typeof isAdmin === 'function' && isAdmin())) { head.innerHTML = ''; return; }

        const { data, error } = await sbRpc('license_activations_admin_list', { p_token: token }, false);
        if (error) { head.textContent = 'Could not load: ' + (error.message || 'error'); return; }
        const keys = Array.isArray(data) ? data : [];
        const real = keys.filter(k => !k.is_test);
        const machines = keys.flatMap(k => k.machines || []);
        const active = machines.filter(m => m.status === 'active').length;
        const notReported = real.filter(k => !(k.machines || []).length).length;
        const over = real.filter(k => k.active > k.limit).length;
        const refused = machines.filter(m => m.status === 'refused').length;
        const warn = over || refused
            ? ` · <strong style="color:#e74c3c">${over} over limit · ${refused} refused</strong>` : '';
        head.innerHTML = `<p style="font-size:0.9rem;margin:0">${real.length} customer keys · ${active} active machines
            · ${notReported} not reported yet${warn}</p>`;
    }

    document.getElementById('navbar-admin-btn')?.addEventListener('click', refreshActivationsSummary);
    document.querySelector('[data-admin-tab="activations"]')?.addEventListener('click', refreshActivationsSummary);
    window.refreshActivations = refreshActivationsSummary;
})();
