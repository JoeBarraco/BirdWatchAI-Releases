// ── "While you were away": likes and comments on your feeders ─────────────
//
// A feeder owner had no way to find out that someone liked or commented on one
// of their detections short of scrolling the feed (suggestion, Dec 2026). The
// asked-for options were a daily email or a summary when you sign in. This is
// the sign-in summary: it needs nothing new on the server, so it could ship
// from this repo alone, and it reaches the owner where they can act on it (tap
// through to the detection and reply). A daily email can be added later as an
// edge function; if that happens, this dialog should stay as the in-site half.
//
// WHO SEES IT
// Only a signed-in account (a real Supabase session, not a moderator token)
// that owns at least one feeder through "My feeders" (feeder_owners). It opens
// once per page load, and only when there is something new; an owner with no
// new activity never sees a dialog.
//
// "SINCE WHEN"
// The last time this browser checked, kept per account in localStorage. That
// is a per-device convenience, not a record: signing in on a second device
// shows the same activity again there, which is harmless. A first visit looks
// back FIRST_LOOK_DAYS so a new owner sees something rather than nothing, and
// the window is capped at MAX_LOOK_DAYS so a long absence doesn't produce an
// endless list. If that ever needs to follow the account across devices, it
// belongs in a column on user_profiles, not here.
//
// HOW IT READS
// Comments: detection_comments is readable by everyone, so one request with
// the member's JWT, inner-joined to community_detections and filtered to the
// owner's feeder ids. RLS on community_detections applies as the owner, so
// detections from their private feeders are included.
// Likes: detection_reactions has a SELECT policy for the anon role only (the
// site has always read likes with the anon key, see showLikers), so likes are
// read the same way. The join therefore only sees detections anon can see:
// likes on a PRIVATE feeder's detections are not counted. That is a small gap
// (only members can like those) and closing it needs a security-definer RPC.
//
// Your own likes and comments on your own feeders are left out — nobody needs
// to be told about themselves.

(function () {
    'use strict';

    const SEEN_KEY_PREFIX = 'bwai-owner-activity-seen:';
    const FIRST_LOOK_DAYS = 7;
    const MAX_LOOK_DAYS   = 30;
    const MAX_ROWS        = 200;  // per kind; more than this is "lots", and the list says so
    const MAX_DETECTIONS  = 12;   // detections listed in the dialog; the rest are summarised

    let checkedThisLoad = false;

    function seenKey(uid) { return SEEN_KEY_PREFIX + uid; }

    function readSince(uid) {
        const floor = Date.now() - MAX_LOOK_DAYS * 864e5;
        let t = NaN;
        try { t = Date.parse(localStorage.getItem(seenKey(uid)) || ''); } catch { /* storage off */ }
        if (!Number.isFinite(t)) t = Date.now() - FIRST_LOOK_DAYS * 864e5;
        return new Date(Math.max(t, floor)).toISOString();
    }

    function markSeen(uid, iso) {
        try { localStorage.setItem(seenKey(uid), iso); } catch { /* storage off: it shows again next time */ }
    }

    async function getJson(url, authenticated) {
        const res = await fetch(url, { headers: sbHeaders(authenticated) });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
    }

    async function checkOwnerActivity() {
        if (checkedThisLoad) return;
        if (typeof sbAuthed !== 'function' || !sbAuthed()) return;
        const uid = typeof currentUser !== 'undefined' && currentUser && currentUser.role !== 'moderator'
            ? currentUser.id : null;
        if (!uid) return;
        checkedThisLoad = true;

        // Taken BEFORE the reads, so anything that arrives while they run is
        // picked up next time instead of falling between the two windows.
        const checkedAt = new Date().toISOString();
        const since = readSince(uid);

        try {
            const { data, error } = await sbRpc('my_feeders', {}, true);
            if (error || !Array.isArray(data) || !data.length) return;
            const feederName = new Map(data.map(f => [f.feeder_id, f.display_name || 'Your feeder']));
            const ids = [...feederName.keys()].join(',');
            const sinceQ = encodeURIComponent(since);
            const join = 'community_detections!inner(id,species,feeder_id,detected_at)';

            const [comments, likes] = await Promise.all([
                getJson(`${SUPABASE_URL}/rest/v1/detection_comments`
                    + `?select=id,detection_id,user_id,body,created_at,${join}`
                    + `&community_detections.feeder_id=in.(${ids})`
                    + `&created_at=gt.${sinceQ}&user_id=neq.${uid}`
                    + `&order=created_at.desc&limit=${MAX_ROWS}`, true),
                getJson(`${SUPABASE_URL}/rest/v1/detection_reactions`
                    + `?select=detection_id,created_at,${join}`
                    + `&community_detections.feeder_id=in.(${ids})`
                    + `&emoji=eq.liked&created_at=gt.${sinceQ}&user_id=neq.${uid}`
                    + `&order=created_at.desc&limit=${MAX_ROWS}`, false),
            ]);

            markSeen(uid, checkedAt);
            if (!comments.length && !likes.length) return;

            // Commenter names, the same way the likers popover finds them.
            const authorIds = [...new Set(comments.map(c => c.user_id).filter(Boolean))];
            let names = new Map();
            if (authorIds.length) {
                try {
                    const profiles = await getJson(`${SUPABASE_URL}/rest/v1/user_profiles`
                        + `?id=in.(${authorIds.join(',')})&select=id,display_name`, false);
                    names = new Map(profiles.map(p => [p.id, (p.display_name || '').trim()]));
                } catch { /* names are a nicety; "Someone" reads fine */ }
            }

            render(group(comments, likes, feederName, names), comments.length, likes.length, since);
        } catch {
            // A failed check is not worth an error dialog on sign-in. Leave the
            // window where it was so the next visit tries the same range again.
            checkedThisLoad = false;
        }
    }

    // One entry per detection, newest activity first.
    function group(comments, likes, feederName, names) {
        const byDet = new Map();
        const entry = (row) => {
            const d = row.community_detections || {};
            let e = byDet.get(row.detection_id);
            if (!e) {
                e = {
                    id: row.detection_id,
                    species: d.species || 'A detection',
                    feeder: feederName.get(d.feeder_id) || 'Your feeder',
                    detectedAt: d.detected_at,
                    likes: 0, comments: [], latest: '',
                };
                byDet.set(row.detection_id, e);
            }
            if (row.created_at > e.latest) e.latest = row.created_at;
            return e;
        };
        for (const l of likes) entry(l).likes++;
        for (const c of comments) {
            entry(c).comments.push({
                who: names.get(c.user_id) || 'Someone',
                body: c.body || '',
                at: c.created_at,
            });
        }
        return [...byDet.values()].sort((a, b) => (a.latest < b.latest ? 1 : -1));
    }

    function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

    function render(items, nComments, nLikes, since) {
        const modal = document.getElementById('owner-activity-modal');
        const body  = document.getElementById('owner-activity-body');
        if (!modal || !body) return;

        const capped = nComments >= MAX_ROWS || nLikes >= MAX_ROWS ? '+' : '';
        const parts = [];
        if (nLikes)    parts.push(`❤️ ${plural(nLikes, 'like', 'likes')}${capped}`);
        if (nComments) parts.push(`💬 ${plural(nComments, 'comment', 'comments')}${capped}`);
        // A date, not timeAgo(): "since 3d ago" reads badly in a sentence.
        const sinceText = new Date(since).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

        const shown = items.slice(0, MAX_DETECTIONS);
        const rest = items.length - shown.length;
        body.innerHTML = `
            <p class="oa-summary">${parts.join(' · ')} on your feeders since ${esc(sinceText)}.</p>
            <ul class="oa-list">${shown.map(e => `
                <li class="oa-item">
                    <a class="oa-det" href="?id=${encodeURIComponent(e.id)}">
                        <strong>${esc(e.species)}</strong>
                        <span class="classroom-muted">at ${esc(e.feeder)}</span>
                    </a>
                    ${e.likes ? `<div class="oa-likes">❤️ ${plural(e.likes, 'new like', 'new likes')}</div>` : ''}
                    ${e.comments.slice(0, 3).map(c => `
                        <div class="oa-comment"><span class="oa-who">${esc(c.who)}:</span> ${esc(c.body.length > 140 ? c.body.slice(0, 140) + '…' : c.body)}</div>`).join('')}
                    ${e.comments.length > 3 ? `<div class="classroom-muted oa-more">and ${plural(e.comments.length - 3, 'more comment', 'more comments')}</div>` : ''}
                </li>`).join('')}
            </ul>
            ${rest > 0 ? `<p class="classroom-muted oa-more">…and activity on ${plural(rest, 'other detection', 'other detections')}.</p>` : ''}`;
        modal.classList.add('open');
    }

    window.closeOwnerActivity = function () {
        document.getElementById('owner-activity-modal')?.classList.remove('open');
    };

    document.getElementById('owner-activity-modal')?.addEventListener('click', e => {
        if (e.target.id === 'owner-activity-modal') window.closeOwnerActivity();
    });
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') window.closeOwnerActivity();
    });

    // Sign-in is asynchronous and happens in community-auth.js. Rather than
    // add a hook there, watch the Sign Out item, which updateCommunityUI shows
    // once a session is live (the same trick community-my-feeders.js uses).
    // The short delay lets currentUser settle after the token arrives.
    const signOut = document.getElementById('navbar-community-logout');
    const kick = () => setTimeout(checkOwnerActivity, 1200);
    if (signOut) new MutationObserver(() => {
        if (signOut.style.display !== 'none') kick();
    }).observe(signOut, { attributes: true, attributeFilter: ['style'] });
    window.addEventListener('load', kick);
})();
