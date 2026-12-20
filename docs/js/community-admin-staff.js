// BirdWatchAI Community — Site admin → 👥 Moderators → Community moderators & teachers.
//
// The Moderators tab used to list only site moderators (the moderators table). A moderator or
// teacher inside a community, private ones included, is a different thing (community_members.role)
// and could only be seen or changed by that community's owner, from inside it. Flagged on
// 2026-12-20: "private community moderators don't show there". This lists every owner, moderator
// and teacher in every community and lets an admin change moderator / teacher / member.
//
// Owners are listed but not changeable: a community needs exactly one owner and
// communities.owner_user_id must agree with it, so that is an ownership transfer, not a role edit.
// Teacher is only offered in school communities (the server refuses it elsewhere anyway).
// Changing someone to member drops them off this list on the next refresh; they stay in the
// community.
//
// Data: admin_list_community_staff / admin_set_community_role (setup-admin-moderator-roles.sql),
// behind the admin moderator token; every change is logged server-side.
// Self-wiring like community-admin-users.js. Depends on sbRpc, getModToken, isAdmin, showToast.

(function () {
    'use strict';

    function e(s) {
        return String(s ?? '').replace(/[&<>"']/g, c =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    const LABEL = { owner: 'owner', moderator: 'moderator', teacher: 'teacher', viewer: 'member' };
    let rows = [];

    document.getElementById('navbar-admin-btn')?.addEventListener('click', () => { refresh(); });

    async function refresh() {
        const list = document.getElementById('admin-community-staff-list');
        if (!list) return;
        const token = typeof getModToken === 'function' && getModToken();
        if (!token || !(typeof isAdmin === 'function' && isAdmin())) { list.innerHTML = ''; return; }
        list.innerHTML = '<tr><td colspan="4" class="aa-empty">Loading…</td></tr>';
        let data, error;
        try {
            ({ data, error } = await sbRpc('admin_list_community_staff', { p_token: token }, false));
        } catch (err) { error = err; }
        if (error) {
            list.innerHTML = `<tr><td colspan="4" class="aa-empty aa-error">${e(error.message || 'Failed to load')}</td></tr>`;
            return;
        }
        rows = data || [];
        if (!rows.length) {
            list.innerHTML = '<tr><td colspan="4" class="aa-empty">No community moderators or teachers yet.</td></tr>';
            return;
        }
        list.innerHTML = rows.map((r, i) => {
            const roles = ['moderator', ...(r.kind === 'school' ? ['teacher'] : []), 'viewer'];
            const role = r.role === 'owner'
                ? '<span class="mod-role-tag admin" title="Ownership is changed by a transfer, not here">owner</span>'
                : `<select aria-label="Role for ${e(r.email)} in ${e(r.community_name)}" data-i="${i}" data-was="${e(r.role)}">
                       ${roles.map(x => `<option value="${x}"${x === r.role ? ' selected' : ''}>${LABEL[x]}</option>`).join('')}
                   </select>`;
            return `
            <tr>
                <td class="wrap" data-v="${e((r.community_name || '').toLowerCase())}"><span class="aa-cust">${e(r.community_name)}</span>
                    <span class="aa-dim">· ${e(r.visibility || '')}${r.kind ? ' ' + e(r.kind) : ''}</span></td>
                <td class="wrap" data-v="${e((r.display_name || r.email || '').toLowerCase())}">${r.display_name ? `${e(r.display_name)} <span class="aa-dim">· ${e(r.email)}</span>` : e(r.email || '—')}</td>
                <td data-v="${({ owner: 0, moderator: 1, teacher: 2 })[r.role] ?? 3}">${role}</td>
                <td data-v="${r.added_at ? new Date(r.added_at).getTime() : 0}">${r.added_at ? new Date(r.added_at).toLocaleDateString() : ''}</td>
            </tr>`;
        }).join('');
        list.querySelectorAll('select[data-i]').forEach(sel => sel.onchange = () => change(sel));
    }

    async function change(sel) {
        const r = rows[+sel.dataset.i];
        const role = sel.value;
        if (!r || !confirm(`Make ${r.display_name || r.email} ${role === 'viewer' ? 'a member' : 'a ' + role} of "${r.community_name}"?`)) {
            sel.value = sel.dataset.was;
            return;
        }
        sel.disabled = true;
        const { error } = await sbRpc('admin_set_community_role', {
            p_token: getModToken(), p_community_id: r.community_id, p_user_id: r.user_id, p_role: role,
        }, false);
        sel.disabled = false;
        if (error) { sel.value = sel.dataset.was; showToast(error.message || 'Could not change the role.'); return; }
        sel.dataset.was = role;
        showToast(`${r.display_name || r.email} is now ${LABEL[role]} in ${r.community_name}`);
        if (role === 'viewer') refresh();
    }
})();
