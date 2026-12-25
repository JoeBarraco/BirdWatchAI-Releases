// BirdWatchAI Community — the admin panel's Users section.
//
// Admin-only. One row per account, most recently active first:
// when they joined, when they last signed in, what communities and classrooms
// they belong to, and how much they have done. It exists so "has this teacher
// signed in since we set them up?" can be answered from the admin panel
// instead of the Supabase dashboard.
//
// Everything shown comes from admin_list_user_activity
// (supabase/setup-admin-user-activity.sql), which only reads data the database
// already keeps. Nothing here records anything about anyone.
//
// Ban, Unban and Delete are the only things here that change anything. The list of bans comes from
// admin_list_bans (setup-admin-user-bans.sql); the change goes through the admin-user-manage edge
// function, because the account itself can only be banned or deleted from the server.
//
// Depends only on globals from community-core.js / community-auth.js: sbRpc,
// getModToken, isAdmin, showToast, SUPABASE_URL, ANON_KEY. Self-contained otherwise, like community-remote.js, so
// the section works whatever version of the other scripts the CDN is serving.

(function () {
    'use strict';

    function auEsc(s) {
        return String(s ?? '').replace(/[&<>"']/g, c =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // Days rather than hours past the first day: the question this section
    // answers is "are they still using it", and "412 h ago" makes the reader
    // do arithmetic to get to "about two weeks".
    function auRel(iso) {
        if (!iso) return 'never';
        const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
        if (secs < 3600) return Math.max(1, Math.round(secs / 60)) + ' min ago';
        if (secs < 86400) return Math.round(secs / 3600) + ' h ago';
        const days = Math.round(secs / 86400);
        if (days < 60) return days + ' day' + (days === 1 ? '' : 's') + ' ago';
        return new Date(iso).toLocaleDateString();
    }

    // "3 comments" / "1 comment", and nothing at all for zero: a row listing
    // eight zero counts buries the one thing the person actually did.
    function auCount(n, word) {
        if (!n) return null;
        return `${n} ${word}${n === 1 ? '' : 's'}`;
    }

    // Self-wiring, same pattern as the community roster and remote support:
    // hook the admin button and own our section.
    document.getElementById('navbar-admin-btn')
        ?.addEventListener('click', () => { refreshAdminUserActivity(); });

    async function refreshAdminUserActivity() {
        const list = document.getElementById('admin-user-activity-list');
        if (!list) return;
        const token = typeof getModToken === 'function' && getModToken();
        if (!token || !(typeof isAdmin === 'function' && isAdmin())) { list.innerHTML = ''; return; }

        list.innerHTML = '<tr><td colspan="10" class="aa-empty">Loading…</td></tr>';

        // Wrapped for the same reason as the community roster: an exception
        // must not leave the section on "Loading…", which looks like a hang.
        let data, error;
        try {
            ({ data, error } = await sbRpc('admin_list_user_activity', { p_token: token }, false));
        } catch (err) {
            list.innerHTML = `<tr><td colspan="10" class="aa-empty aa-error">${auEsc(err.message || 'Request failed')}</td></tr>`;
            return;
        }
        if (error) {
            // Before the SQL is applied the RPC simply does not exist; say
            // that rather than showing PostgREST's schema-cache wording.
            const missing = /could not find the function|does not exist/i.test(error.message || '');
            list.innerHTML = `<tr><td colspan="10" class="aa-empty aa-error">${auEsc(missing
                ? 'Not set up yet: apply supabase/setup-admin-user-activity.sql.'
                : (error.message || 'Failed to load'))}</td></tr>`;
            return;
        }

        // Separate from the user list, so the list still works where bans aren't set up yet: then
        // `bans` stays null and no buttons are offered.
        let bans = null;
        try {
            const res = await sbRpc('admin_list_bans', { p_token: token }, false);
            if (!res.error) bans = new Map((res.data || []).map(b => [b.email, b]));
        } catch (_) { /* as above */ }

        const users = Array.isArray(data) ? data : [];
        // A banned address outlives its account. Without a row of its own it could never be unbanned.
        const known = new Set(users.map(u => (u.email || '').toLowerCase()));
        for (const b of bans ? bans.values() : []) {
            if (!known.has(b.email)) users.push({ email: b.email, display_name: '(account deleted)', gone: true });
        }
        if (!users.length) {
            list.innerHTML = '<tr><td colspan="10" class="aa-empty">No accounts yet.</td></tr>';
            return;
        }

        // One row per account (a table since Site admin became a full page). data-v holds the
        // sortable value for the column headers (community-admin-tabs.js sorts any admin table).
        const ts = iso => iso ? new Date(iso).getTime() : 0;
        list.innerHTML = users.map(u => {
            const modNewer = u.last_mod_login_at && (!u.last_sign_in_at || u.last_mod_login_at > u.last_sign_in_at);
            const signedAt = modNewer ? u.last_mod_login_at : u.last_sign_in_at;
            const communities = (u.communities || []).map(c =>
                `${auEsc(c.name)} <span class="aa-dim">(${auEsc(c.role)})</span>`).join('<br>');
            const classes = (u.classrooms || []).map(auEsc).join(', ');
            const did = [
                auCount(u.comment_count, 'comment'),
                auCount(u.reaction_count, 'reaction'),
                auCount(u.flag_count, 'flag'),
                auCount(u.follow_count, 'follow'),
                auCount(u.feedback_count, 'classroom note'),
                auCount(u.question_count, 'own question'),
                auCount(u.life_list_count, 'life-list bird'),
            ].filter(Boolean).join(' · ');
            const didTotal = (u.comment_count || 0) + (u.reaction_count || 0) + (u.flag_count || 0) +
                (u.follow_count || 0) + (u.feedback_count || 0) + (u.question_count || 0) + (u.life_list_count || 0);
            return `
                <tr>
                    <td data-v="${auEsc((u.display_name || u.email || '').toLowerCase())}">
                        <span class="aa-cust">${auEsc(u.display_name || '—')}</span>
                        ${u.mod_role ? ` <span class="aa-pill">${auEsc(u.mod_role)}</span>` : ''}</td>
                    <td>${auEsc(u.email)}</td>
                    <td data-v="${ts(u.last_activity_at)}" title="${auEsc(u.last_activity_at ? new Date(u.last_activity_at).toLocaleString() : '')}">${auEsc(auRel(u.last_activity_at))}</td>
                    <td data-v="${ts(signedAt)}">${auEsc(auRel(signedAt))}${modNewer ? ' <span class="aa-dim">(mod)</span>' : ''}</td>
                    <td data-v="${ts(u.joined_at)}">${u.joined_at ? auEsc(new Date(u.joined_at).toLocaleDateString()) : '<span class="aa-dim">—</span>'}</td>
                    <td class="wrap" data-v="${(u.communities || []).length}">${communities || '<span class="aa-dim">none</span>'}</td>
                    <td class="wrap" data-v="${(u.classrooms || []).length}">${classes || '<span class="aa-dim">—</span>'}</td>
                    <td data-v="${u.feeder_count || 0}">${u.feeder_count
                        ? `${u.feeder_count} <span class="aa-dim">· ${auEsc(auRel(u.last_feeder_checkin_at))}</span>` : '<span class="aa-dim">—</span>'}</td>
                    <td class="wrap" data-v="${didTotal}">${did ? auEsc(did) : '<span class="aa-dim">—</span>'}</td>
                    ${banCell(u, bans)}
                </tr>`;
        }).join('');
        list.querySelectorAll('button[data-delete]').forEach(b => {
            b.onclick = () => deleteUser(b, users.find(u => u.email === b.dataset.email));
        });
        list.querySelectorAll('button[data-ban]').forEach(b => {
            b.onclick = () => changeBan(b, users.find(u => u.email === b.dataset.email));
        });
    }

    function banCell(u, bans) {
        if (!bans) return '<td data-v="0"><span class="aa-dim">—</span></td>';
        const ban = bans.get((u.email || '').toLowerCase());
        const btn = (what, label, cls) =>
            `<button class="aa-btn small ${cls}" data-ban="${what}" data-email="${auEsc(u.email)}">${label}</button>`;
        // Not for a row that is only a leftover ban: there is no account behind it.
        const del = u.gone ? '' : ` <button class="aa-btn small danger" data-delete data-email="${auEsc(u.email)}">Delete…</button>`;
        if (ban) {
            const when = `Banned ${new Date(ban.banned_at).toLocaleDateString()} by ${ban.banned_by}`;
            return `<td class="wrap" data-v="1"><span class="aa-pill revoked" title="${auEsc(when)}">banned</span>
                ${ban.reason ? `<span class="aa-dim">${auEsc(ban.reason)}</span>` : ''} ${btn('unban', 'Unban', '')}${del}</td>`;
        }
        // The server refuses site moderators (you included), so don't offer a button that can't work.
        if (u.mod_role || !u.email) return '<td data-v="0"><span class="aa-dim">—</span></td>';
        return `<td data-v="0">${btn('ban', 'Ban…', 'danger')}${del}</td>`;
    }

    async function changeBan(btn, u) {
        const banning = btn.dataset.ban === 'ban';
        const body = { action: btn.dataset.ban, token: getModToken() };
        if (banning) {
            const reason = prompt(`Ban ${u.email}?\n\nThey won't be able to sign in with this address. ` +
                'Nothing of theirs is deleted, and you can unban them later.\n\nReason (optional, only admins see it):', '');
            if (reason === null) return;
            body.user_id = u.id;
            body.reason = reason;
        } else {
            if (!confirm(`Unban ${u.email}? They will be able to sign in again.`)) return;
            body.email = u.email;
        }
        const out = await manage(btn, body);
        if (!out) return;
        showToast(`${u.email} is ${banning ? 'banned' : 'no longer banned'}`);
        refreshAdminUserActivity();
    }

    async function deleteUser(btn, u) {
        // Typed, not clicked: there is no undo, and Delete sits next to Ban. The server checks the
        // address against the account as well.
        const typed = prompt(`Delete ${u.email} for good?\n\nThis removes their account, comments, reactions, ` +
            'follows, life list and memberships. It can\'t be undone, and they could sign up again ' +
            '(ban them first to prevent that).\n\nType their email address to confirm:', '');
        if (typed === null) return;
        if (typed.trim().toLowerCase() !== u.email.trim().toLowerCase()) {
            alert('That isn\'t their email address, so nothing was deleted.');
            return;
        }
        const out = await manage(btn, { action: 'delete', token: getModToken(), user_id: u.id, email: typed });
        if (!out) return;
        showToast(`${u.email} was deleted`);
        refreshAdminUserActivity();
    }

    // Null when it failed, having said why.
    async function manage(btn, body) {
        btn.disabled = true;
        try {
            const res = await fetch(`${SUPABASE_URL.replace('.supabase.co', '.supabase.co/functions/v1')}/admin-user-manage`, {
                method: 'POST',
                headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(out.error || 'Could not change that account');
            return out;
        } catch (err) {
            btn.disabled = false;
            // An expired session has its own prompt. The rest is an alert, not a toast: a refusal
            // lists what to reassign first, which takes longer to read than a toast stays up.
            if (!(typeof handleModSessionError === 'function' && handleModSessionError(err))) alert(err.message);
            return null;
        }
    }
})();
