// License activations admin page (admin-activations.html).
//
// One table row per machine a license key has reported from (license_activations), plus one row
// per key that has never reported ("Not reported"). Data: license_activations_admin_list, behind
// an admin moderator session. The session token is the one the community page keeps in
// sessionStorage, so the page works when opened from Site admin in the same tab.
//
// Self-contained on purpose: it does not load the community scripts. Two homes: the standalone
// admin-activations.html, and embedded as the Activations section of Site admin in community.html
// (detected by #mod-admin-modal), where it loads when Site admin or the section is opened.

(function () {
    'use strict';

    const SUPABASE_URL = 'https://lsamggztfizmkyljdgwq.supabase.co';
    const ANON_KEY     = 'sb_publishable_-80LQjkx2s82XnURj2DfQQ_d7ARz3js';

    const $ = id => document.getElementById(id);
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    function token() { try { return sessionStorage.getItem('bwai-mod-token'); } catch { return null; } }
    function isAdmin() { try { return sessionStorage.getItem('bwai-mod-role') === 'admin'; } catch { return false; } }

    async function rpc(fn, params) {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
            method: 'POST',
            headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error(body?.message || body?.hint || `HTTP ${res.status}`);
        return body;
    }

    let toastTimer;
    function toast(msg) {
        const t = $('aa-toast');
        t.textContent = msg;
        t.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
    }

    const fmt = iso => {
        if (!iso) return '';
        const d = new Date(iso);
        const sameYear = d.getFullYear() === new Date().getFullYear();
        return d.toLocaleString([], { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }),
                                      hour: 'numeric', minute: '2-digit' }).replace(/:00 /, ' ');
    };
    const ago = iso => {
        if (!iso) return '';
        const s = (Date.now() - new Date(iso).getTime()) / 1000;
        if (s < 3600) return Math.max(1, Math.round(s / 60)) + ' min ago';
        if (s < 86400) return Math.round(s / 3600) + ' h ago';
        return Math.round(s / 86400) + ' d ago';
    };
    const platformLabel = p => {
        if (!p) return '';
        const docker = p.endsWith('-docker');
        const base = p.replace(/-docker$/, '');
        const name = { 'win-x64': 'Windows', 'win-arm64': 'Windows ARM', 'linux-arm64': 'Pi / ARM64',
                       'linux-arm': 'Pi / ARM32', 'linux-x64': 'Linux x64', 'osx-arm64': 'macOS',
                       'osx-x64': 'macOS' }[base] || base;
        return name + (docker ? ' · Docker' : '');
    };

    // ── State ──────────────────────────────────────────────
    let rows = [];               // flattened
    let status = 'all';
    let sortKey = 'last', sortDesc = true;
    let expanded = null;         // rowKey of the row whose details are open

    function flatten(keys) {
        const out = [];
        for (const k of keys) {
            const base = {
                licenseId: k.license_id, customer: k.customer_name || '', email: k.customer_email || '',
                source: k.source || '', isTest: !!k.is_test, inTable: !!k.in_table, revoked: !!k.revoked_at,
                active: k.active, limit: k.limit, limitOverride: !!k.limit_override, issued: k.issued_at,
                revokedAt: k.revoked_at || null, revokedReason: k.revoked_reason || '',
                comment: k.comment || '', commentBy: k.comment_by || '', commentAt: k.comment_at || null,
                info: k.key_info || null, orderRef: k.order_reference || '',
                // The community feeder this key is (license_activations_admin_list derives it from
                // the license id, setup-license-activations-feeder.sql). Per key, not per machine:
                // one license is one feeder wherever it runs. Null when the key's feeder has never
                // shared to the community, or before that SQL is applied.
                feeder: k.feeder_name || '',
                // undefined (not null) while the old list function is live, so the column stays
                // blank instead of calling every key "not sharing".
                feederId: k.feeder_id === undefined ? undefined : k.feeder_id,
            };
            const machines = k.machines || [];
            if (!machines.length) {
                out.push({ ...base, status: 'none' });
                continue;
            }
            for (const m of machines) {
                out.push({ ...base, id: m.id, machine: m.machine, status: m.status, legacy: !!m.legacy,
                           platform: m.platform || '', version: m.app_version || '',
                           first: m.first_seen_at, last: m.last_seen_at, attempts: m.attempts || 1,
                           releasedBy: m.released_by || '' });
            }
        }
        return out;
    }

    const sortVal = {
        customer: r => (r.customer || r.email || '~').toLowerCase(),
        license:  r => r.licenseId,
        use:      r => (r.isTest ? -1 : r.active - r.limit),
        machine:  r => r.machine || '',
        feeder:   r => (r.feeder || '~').toLowerCase(),
        status:   r => ({ refused: 0, active: 1, none: 2, released: 3 })[r.status],
        platform: r => r.platform,
        version:  r => (r.version || '').split('.').map(n => n.padStart(6, '0')).join('.'),
        first:    r => r.first || r.issued || '',
        last:     r => r.last || '',
    };

    function render() {
        const q = $('aa-q').value.trim().toLowerCase();
        const hideTest = $('aa-hide-test').checked;
        const hideRevoked = $('aa-hide-revoked').checked;
        const view = rows.filter(r =>
            (status === 'all' || r.status === status) &&
            (!hideTest || !r.isTest) &&
            (!hideRevoked || !r.revoked) &&
            (!q || [r.customer, r.email, r.licenseId, r.machine, r.feeder, r.platform, r.version, r.comment,
                    r.info?.phone, r.info?.address, r.info?.orderReference]
                    .some(v => (v || '').toLowerCase().includes(q))));

        const f = sortVal[sortKey];
        view.sort((a, b) => {
            const x = f(a), y = f(b);
            const c = x < y ? -1 : x > y ? 1 : 0;
            return sortDesc ? -c : c;
        });

        const body = $('aa-rows');
        if (!view.length) {
            body.innerHTML = `<tr><td colspan="10" class="aa-empty">${rows.length ? 'Nothing matches.' : 'No licenses yet.'}</td></tr>`;
            return;
        }
        body.innerHTML = view.map(r => rowHtml(r) + (rowKey(r) === expanded ? detailHtml(r) : '')).join('');
    }

    const rowKey = r => r.licenseId + '|' + (r.id || '');

    // The expanded row: everything the key carries, the admin comment, and revoke / restore.
    function detailHtml(r) {
        const i = r.info || {};
        const field = (label, value) => value
            ? `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>` : '';
        const date = v => { const d = v && new Date(v); return d && !isNaN(d) ? fmt(v) : (v || ''); };
        const lid = esc(r.licenseId);
        const revokedLine = r.revoked
            ? `<p class="aa-revoked-line">Revoked ${esc(fmt(r.revokedAt))}${r.revokedReason ? ' — ' + esc(r.revokedReason) : ''}.
                 Feeders using it switch to the free tier at their next daily check.</p>` : '';
        return `<tr class="aa-detail"><td colspan="10">
            <div class="aa-detail-grid">
              <dl class="aa-fields">
                ${field('License', r.licenseId)}
                ${field('Name', i.customerName || r.customer)}
                ${field('Email', i.email || r.email)}
                ${field('Phone', i.phone)}
                ${field('Address', i.address)}
                ${field('Issued', date(i.issueDate || r.issued))}
                ${field('Expires', i.expirationDate ? date(i.expirationDate) : 'Never')}
                ${field('Product version', i.productVersion)}
                ${field('Order', i.orderReference || r.orderRef)}
                ${field('Source', r.source || (r.inTable ? '' : 'LicenseKeyTool (not sold through the shop)'))}
              </dl>
              <div class="aa-admin">
                <label for="aa-comment-${lid}">Comment</label>
                <textarea id="aa-comment-${lid}" data-comment-for="${lid}" rows="3"
                  placeholder="Notes about this key (e.g. why it was revoked)">${esc(r.comment)}</textarea>
                ${r.commentAt && r.comment ? `<span class="aa-sub">Last edited ${esc(fmt(r.commentAt))}${r.commentBy ? ' by ' + esc(r.commentBy) : ''}</span>` : ''}
                <div class="aa-admin-buttons">
                  <button type="button" class="aa-btn small" data-save-comment="${lid}">Save comment</button>
                  ${r.status === 'active'
                    ? `<button type="button" class="aa-btn small" data-release="${esc(r.id)}"
                         data-who="${esc(r.customer || r.licenseId)}"
                         title="Free this machine's slot, e.g. when the customer replaced their computer or Pi">Release machine ${esc(r.machine || '')}</button>`
                    : ''}
                  ${r.revoked
                    ? `<button type="button" class="aa-btn small" data-unrevoke="${lid}">Restore key</button>`
                    : `<button type="button" class="aa-btn small danger" data-revoke="${lid}">Revoke key…</button>`}
                </div>
                ${revokedLine}
              </div>
            </div>
          </td></tr>`;
    }

    function rowHtml(r) {
        const who = r.customer
            ? `<span class="aa-cust">${esc(r.customer)}</span>`
            : `<span class="aa-cust aa-dim" title="${r.inTable ? '' : 'Key made outside the shop; its name arrives when the feeder next updates'}">${r.inTable ? '(no name)' : '(name pending)'}</span>`;
        const email = r.email ? `<span class="aa-sub">${esc(r.email)}</span>` : '';

        const tags = [
            !r.inTable ? '<span class="aa-pill" title="Made with LicenseKeyTool, not sold through the shop">beta</span>' : '',
            r.isTest ? '<span class="aa-pill">test</span>' : '',
            r.revoked ? '<span class="aa-pill revoked">revoked</span>' : '',
        ].join('');

        const use = r.isTest
            ? `<span class="aa-dim" title="Test keys have no limit">${r.active} / ∞</span>`
            : `<button type="button" class="aa-use${r.active > r.limit ? ' over' : ''}${r.limitOverride ? ' custom' : ''}"
                 data-limit="${esc(r.licenseId)}" data-current="${r.limit}"
                 title="${r.limitOverride ? 'Custom limit. ' : ''}Click to change this key's machine limit">${r.active} / ${r.limit}</button>`;

        let pill;
        switch (r.status) {
            case 'active':
                pill = `<span class="aa-pill active">active</span>` +
                       (r.legacy ? `<span class="aa-pill" title="Activated before reporting existed; recorded on first start of an updated build">pre-existing</span>` : '');
                break;
            case 'refused':
                pill = `<span class="aa-pill refused" title="Activation refused: key already on its machine limit">refused${r.attempts > 1 ? ' ×' + r.attempts : ''}</span>`;
                break;
            case 'released':
                pill = `<span class="aa-pill">released${r.releasedBy ? ' (' + esc(r.releasedBy) + ')' : ''}</span>`;
                break;
            default:
                pill = `<span class="aa-dim">not reported</span>`;
        }


        const open = rowKey(r) === expanded;
        const note = r.comment ? ` <span class="aa-note-icon" title="${esc(r.comment)}">💬</span>` : '';
        return `<tr class="aa-row${open ? ' open' : ''}" data-row="${esc(rowKey(r))}" title="Click for key details">
            <td><span class="aa-caret">${open ? '▾' : '▸'}</span>${who}${email}</td>
            <td><span class="aa-mono">${esc(r.licenseId)}</span> ${tags}${note}</td>
            <td>${use}</td>
            <td>${r.machine ? `<span class="aa-mono" title="Start of the hashed machine id">${esc(r.machine)}</span>` : ''}</td>
            <td>${r.feeder ? esc(r.feeder)
                : (r.feederId === null && r.status !== 'none' ? '<span class="aa-dim" title="This key\'s feeder has not shared to the community">not sharing</span>' : '')}</td>
            <td>${pill}</td>
            <td>${r.last ? `${esc(ago(r.last))}<span class="aa-sub">${esc(fmt(r.last))}</span>` : ''}</td>
            <td>${esc(platformLabel(r.platform))}</td>
            <td>${r.version ? 'v' + esc(r.version) : ''}</td>
            <td>${r.first ? `<span title="${esc(fmt(r.first))}">${esc(fmt(r.first))}</span>`
                          : (r.issued ? `<span class="aa-dim" title="Issued">issued ${esc(fmt(r.issued))}</span>` : '')}</td>
        </tr>`;
    }

    function renderStats(keys) {
        const real = keys.filter(k => !k.is_test);
        const machines = keys.flatMap(k => k.machines || []);
        const stat = (n, label, alert) =>
            `<div class="aa-stat${alert && n ? ' alert' : ''}"><b>${n}</b><span>${label}</span></div>`;
        $('aa-stats').innerHTML = [
            stat(real.length, 'customer keys'),
            stat(machines.filter(m => m.status === 'active').length, 'active machines'),
            stat(real.filter(k => !(k.machines || []).length).length, 'keys not reported yet'),
            stat(keys.filter(k => !k.is_test && k.active > k.limit).length, 'keys over limit', true),
            stat(machines.filter(m => m.status === 'refused').length, 'refused machines', true),
            stat(real.filter(k => k.revoked_at).length, 'revoked keys'),
        ].join('');
    }

    async function load() {
        $('aa-refresh').disabled = true;
        try {
            const keys = await rpc('license_activations_admin_list', { p_token: token() });
            const list = Array.isArray(keys) ? keys : [];
            rows = flatten(list);
            renderStats(list);
            render();
        } catch (e) {
            if (/admin moderator session required/i.test(e.message)) { showSignIn(); return; }
            $('aa-rows').innerHTML = `<tr><td colspan="10" class="aa-empty">Error: ${esc(e.message)}</td></tr>`;
        } finally {
            $('aa-refresh').disabled = false;
        }
    }

    function showSignIn() {
        $('aa-app').hidden = true;
        $('aa-signin').hidden = false;
        $('aa-refresh').hidden = true;
    }

    // ── Events ─────────────────────────────────────────────
    $('aa-q').addEventListener('input', render);
    $('aa-hide-test').addEventListener('change', () => {
        try { localStorage.setItem('bwai-aa-hide-test', $('aa-hide-test').checked ? '1' : ''); } catch {}
        render();
    });
    $('aa-hide-revoked').addEventListener('change', () => {
        try { localStorage.setItem('bwai-aa-hide-revoked', $('aa-hide-revoked').checked ? '1' : ''); } catch {}
        render();
    });
    $('aa-refresh').addEventListener('click', load);

    document.querySelector('.aa-chips').addEventListener('click', e => {
        const b = e.target.closest('button[data-status]');
        if (!b) return;
        status = b.dataset.status;
        for (const c of document.querySelectorAll('.aa-chips button')) c.classList.toggle('on', c === b);
        render();
    });

    document.querySelector('.aa-table thead').addEventListener('click', e => {
        const th = e.target.closest('th[data-sort]');
        if (!th) return;
        const key = th.dataset.sort;
        if (key === sortKey) sortDesc = !sortDesc;
        else { sortKey = key; sortDesc = key === 'last' || key === 'first' || key === 'use'; }
        for (const h of document.querySelectorAll('.aa-table th')) h.classList.remove('sorted', 'desc');
        th.classList.add('sorted');
        if (sortDesc) th.classList.add('desc');
        render();
    });

    $('aa-rows').addEventListener('click', async e => {
        const save = e.target.closest('[data-save-comment]');
        if (save) {
            const id = save.dataset.saveComment;
            const text = document.querySelector(`[data-comment-for="${CSS.escape(id)}"]`)?.value ?? '';
            try {
                await rpc('license_admin_set_comment', { p_token: token(), p_license_id: id, p_comment: text });
                toast(text.trim() ? 'Comment saved.' : 'Comment cleared.');
                load();
            } catch (err) { toast('Could not save: ' + err.message); }
            return;
        }
        const rev = e.target.closest('[data-revoke]');
        if (rev) {
            const id = rev.dataset.revoke;
            const box = document.querySelector(`[data-comment-for="${CSS.escape(id)}"]`);
            const reason = prompt(`Revoke ${id}?\n\nIt can't be activated anywhere new, and feeders using it switch to the ` +
                `free tier at their next daily check. You can restore it later.\n\nReason (saved as the key's comment):`,
                box?.value || '');
            if (reason === null) return;
            try {
                await rpc('license_admin_set_revoked', { p_token: token(), p_license_id: id, p_revoked: true, p_comment: reason });
                toast('Key revoked.');
                load();
            } catch (err) { toast('Could not revoke: ' + err.message); }
            return;
        }
        const unrev = e.target.closest('[data-unrevoke]');
        if (unrev) {
            const id = unrev.dataset.unrevoke;
            if (!confirm(`Restore ${id}?\nIt can be activated again. Feeders that already switched to the free tier need the key entered again.`)) return;
            try {
                await rpc('license_admin_set_revoked', { p_token: token(), p_license_id: id, p_revoked: false });
                toast('Key restored.');
                load();
            } catch (err) { toast('Could not restore: ' + err.message); }
            return;
        }
        const rel = e.target.closest('[data-release]');
        if (rel) {
            if (!confirm(`Release this machine for ${rel.dataset.who}?\nThe key can then be activated on another computer.`)) return;
            try {
                await rpc('license_activation_admin_release', { p_token: token(), p_id: rel.dataset.release });
                toast('Machine released.');
                load();
            } catch (err) { toast('Release failed: ' + err.message); }
            return;
        }
        if (e.target.closest('.aa-detail')) return;   // clicks inside the details panel
        const lim = e.target.closest('[data-limit]');
        if (lim) {
            const answer = prompt(`Machine limit for ${lim.dataset.limit}\n(blank = default of 2)`, lim.dataset.current);
            if (answer === null) return;
            const v = answer.trim();
            const p_max = v === '' ? null : parseInt(v, 10);
            if (p_max !== null && !(p_max >= 1 && p_max <= 100)) { toast('Enter a number from 1 to 100.'); return; }
            try {
                await rpc('license_activation_admin_set_limit', { p_token: token(), p_license_id: lim.dataset.limit, p_max });
                toast(p_max === null ? 'Limit reset to 2.' : `Limit set to ${p_max}.`);
                load();
            } catch (err) { toast('Could not set limit: ' + err.message); }
            return;
        }
        const tr = e.target.closest('tr[data-row]');
        if (tr && !e.target.closest('button, a, input, select, textarea')) {
            expanded = expanded === tr.dataset.row ? null : tr.dataset.row;
            render();
        }
    });

    // ── Start ──────────────────────────────────────────────
    try { $('aa-hide-test').checked = localStorage.getItem('bwai-aa-hide-test') === '1'; } catch {}
    try { $('aa-hide-revoked').checked = localStorage.getItem('bwai-aa-hide-revoked') === '1'; } catch {}

    function start() {
        if (!token() || !isAdmin()) { showSignIn(); return; }
        $('aa-signin').hidden = true;
        $('aa-refresh').hidden = false;
        $('aa-app').hidden = false;
        load();
    }

    if (document.getElementById('mod-admin-modal')) {
        // Embedded in Site admin: the visitor may not be signed in yet, so wait to be opened.
        document.getElementById('navbar-admin-btn')?.addEventListener('click', start);
        document.querySelector('[data-admin-tab="activations"]')?.addEventListener('click', start);
        window.refreshActivations = start;
        return;
    }
    start();
})();
