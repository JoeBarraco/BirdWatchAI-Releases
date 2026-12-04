// BirdWatchAI Home Classroom — the Classroom for a family
//
// A parent with a BirdWatchAI feeder runs the same lessons a school does,
// for their own children, on a TV or a tablet. Each child is a "class" with
// their own grade band. Server: supabase/setup-home-classroom.sql, whose
// header says why a Home Classroom is a private one-family community rather
// than a classroom with no community (everything else then just works:
// access, terms, privacy, the lessons themselves).
//
// What this file does on top of the school Classroom:
//   * offers "Start a Home Classroom" (7-day trial) to anyone signed in
//     who has no classroom yet;
//   * walks the parent through connecting their feeder, which only the
//     BirdWatchAI app can do (a feeder proves it is theirs with its device
//     key), and approving it here with one press;
//   * shows the trial or term, with a box to enter a code;
//   * says "child" where a school says "class", and leaves out the parts
//     of school that mean nothing at home (the school challenge, staff).

// Price, decided 2026-11-18: $39 a year for up to four children, after a
// 7-day free trial. The Gumroad product is bwa-home-classroom (see the
// webhook's SCHOOL_PRODUCTS). CH_BUY_READY stays false until that product
// exists on Gumroad, so nobody is sent to a page that is not there yet;
// until then the banner states the price and how to get a code.
const CH_PRICE = '$39 a year';
const CH_BUY_URL = 'https://birdbrainllc.gumroad.com/l/bwa-home-classroom?utm_source=birdwatchai.com&utm_medium=community-site&utm_campaign=home-classroom';
const CH_BUY_READY = true;
// Decided 2026-11-18: a 7-day trial, with no grace after it. The server's
// home_classroom_trial_days() is the real one; this is only the words.
const CH_TRIAL_DAYS = 7;

function chBuyHtml() {
    return CH_BUY_READY
        ? `<a class="classroom-btn-primary ch-buy" data-shop-item="home-classroom" href="${CH_BUY_URL}" target="_blank" rel="noopener">Get a year, ${CH_PRICE.replace(' a year', '')}</a>`
        : `<span class="classroom-muted">${CH_PRICE}. Write to support@birdwatchai.com for a code.</span>`;
}

function chIsHome(communityId) {
    const id = communityId || (typeof classroomCommunityId !== 'undefined' ? classroomCommunityId : '');
    const c = (typeof myCommunities !== 'undefined' && Array.isArray(myCommunities))
        ? myCommunities.find(x => x && x.id === id) : null;
    return !!(c && c.is_home);
}

function chHomeCommunity() {
    return (typeof myCommunities !== 'undefined' && Array.isArray(myCommunities))
        ? myCommunities.find(x => x && x.is_home && x.role === 'owner') : null;
}

// ── For someone with no classroom yet ────────────────────

/** What the panel shows a signed-in person who is nobody's teacher. */
function chPitchHtml() {
    return `
      <div class="ch-pitch">
        <h3>🏡 Home Classroom</h3>
        <p>Turn your bird feeder into lessons for your children. Every question is built from what
           <em>your</em> feeder saw this week: which bird came most, how many on Tuesday, whose song is this.
           Counting, charts and science for ages 5 to 14, with a reading-aloud voice and Spanish for the
           youngest.</p>
        <ul>
            <li>One “class” per child, each at their own level (K–2, 3–5 or 6–8)</li>
            <li>Play on the TV or a laptop; siblings can answer on their own phones or tablets</li>
            <li>A journal of your year, and a certificate for the fridge</li>
            <li>Nothing about your children is stored: no accounts for them, no names unless you type one</li>
        </ul>
        <p><strong>Free for ${CH_TRIAL_DAYS} days, then ${CH_PRICE}</strong> for up to four children. No card needed to start.
           No feeder of your own? Learn from public BirdWatchAI feeders. Have one? Connect it whenever you like.</p>
        <label class="ch-name">What shall we call it?
            <input type="text" id="ch-name" maxlength="80" placeholder="e.g. The Lopez Kitchen Window"></label>
        <button class="classroom-btn-primary big" id="ch-start-btn" onclick="chStart()">Start my free week</button>
        ${CH_BUY_READY ? `<p class="ch-buy-now">Already sure? <a data-shop-item="home-classroom" href="${CH_BUY_URL}" target="_blank" rel="noopener">Buy a year for ${CH_PRICE.replace(' a year', '')}</a>,
           then start your Home Classroom here and type the code from the email into the box at the top.</p>` : ''}
        <p class="classroom-muted ch-teacher-note">A teacher? Your school’s Classroom appears here once a moderator
           of your school’s community makes you a teacher.</p>
      </div>`;
}

async function chStart() {
    const btn = document.getElementById('ch-start-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Setting it up…'; }
    const name = (document.getElementById('ch-name') || {}).value || '';
    const { data, error } = await sbRpc('home_classroom_start', { p_name: name }, true);
    if (error || !data) {
        showToast((error && error.message) || 'Could not start a Home Classroom.');
        if (btn) { btn.disabled = false; btn.textContent = 'Start my free week'; }
        return;
    }
    if (typeof loadMyCommunities === 'function') await loadMyCommunities();
    classroomCommunityId = data.community_id;
    if (typeof openClassroomPanel === 'function') openClassroomPanel();
    const sel = document.getElementById('classroom-community-select');
    if (sel) { sel.value = data.community_id; classroomCommunityId = data.community_id; }
    if (typeof refreshClassroomPanel === 'function') await refreshClassroomPanel();
    // The offer may have been open in the right-hand pane (a teacher starting
    // one for their own family); it has done its job.
    if (typeof classroomLeftPick !== 'undefined' && classroomLeftPick.kind === 'home') classroomLeftPick = { kind: 'class' };
    if (typeof hideClassroomHistory === 'function') hideClassroomHistory();
    if (typeof renderClassroomList === 'function') renderClassroomList();
    showToast(data.trial === false
        ? 'Your Home Classroom is ready. Enter a code to start lessons.'
        : 'Your Home Classroom is ready. Next: add a child.');
}

/**
 * A teacher or school owner can have a Home Classroom too, for their own
 * children. They never see the pitch (the panel opens on their school), so
 * the class list carries one row for it until they have one; once they do,
 * the community picker at the top switches between school and home.
 */
function chHomeRowHtml() {
    if (chHomeCommunity()) return '';
    const on = typeof classroomPickIs === 'function' && classroomPickIs('home');
    return `<button type="button" class="classroom-row classroom-row-act ch-home-row${on ? ' on' : ''}"
                onclick="pickClassroomAction('home')">
            <span class="classroom-row-name">🏡 Home Classroom</span>
            <span class="classroom-row-meta">Lessons from your own feeder, for your own children</span>
        </button>`;
}

function chShowPitchInPane() {
    const box = document.getElementById('classroom-history');
    if (!box) return;
    box.style.display = '';
    box.innerHTML = chPitchHtml().replace(/<p class="classroom-muted ch-teacher-note">[\s\S]*?<\/p>/, '');
}

// ── Inside a Home Classroom ──────────────────────────────

/**
 * Runs after every panel refresh. Renders the family's own banner (trial
 * or term, a code box, and the connect-your-feeder steps when no feeder is
 * connected yet) and swaps the school words for family ones.
 */
async function chAfterRefresh() {
    document.body.classList.toggle('ch-home', chIsHome());
    const h = document.getElementById('classroom-panel-h');
    if (h) h.textContent = chIsHome() ? 'Home Classroom' : 'Community Classroom';
    const intro = document.getElementById('classroom-panel-intro');
    if (intro && !intro.dataset.school) intro.dataset.school = intro.textContent.trim();
    if (intro) {
        intro.textContent = chIsHome()
            ? 'Pick a child, then start a lesson: a question about your feeder goes on the TV, '
              + 'you ask, and tap their answer. Nothing about your children is stored.'
            : intro.dataset.school;
    }
    if (!chIsHome()) {
        const foot = document.getElementById('ch-term-foot');
        if (foot) foot.style.display = 'none';
        const slot = document.getElementById('ch-logo-slot');
        if (slot) slot.innerHTML = '';
        return;
    }
    const title = document.getElementById('classroom-pane-title');
    if (title) title.textContent = title.textContent.replace(/^Classes/, 'Children');
    await chRenderBanner();
}

async function chRenderBanner() {
    const box = document.getElementById('classroom-term-banner');
    if (!box) return;
    const s = typeof classroomSchool !== 'undefined' ? classroomSchool : null;
    const c = (myCommunities || []).find(x => x.id === classroomCommunityId) || {};

    // The term: trial days left, the paid year, or stopped.
    let term = '';
    if (s && !s.perpetual) {
        const ends = s.expires_at ? new Date(s.expires_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : null;
        term = s.state === 'active'
            ? `<strong>Your Home Classroom runs until ${esc(ends)}</strong>${s.days_left != null && s.days_left <= 30 ? ` (${s.days_left} day${s.days_left === 1 ? '' : 's'} left)` : ''}.`
            : s.state === 'grace'
            ? `<strong>Your Home Classroom ended on ${esc(ends)}.</strong> Lessons keep working for a little while.`
            : '<strong>Your Home Classroom needs a code to start lessons.</strong> Everything you have done is still here.';
    }

    // Feeders: connected, waiting for approval, or none yet.
    const approved = (typeof classroomFeederOpts !== 'undefined' ? classroomFeederOpts : []);
    const { data: pending } = await sbRpc('community_pending_feeders', { p_community_id: classroomCommunityId }, true);
    const waiting = Array.isArray(pending) ? pending : [];

    // Optional: a family can learn from public feeders alone. Open when a
    // feeder is waiting to be approved, folded away otherwise.
    const connect = approved.length ? '' : `
        <details class="ch-connect"${waiting.length ? ' open' : ''}>
            <summary class="classroom-group-title">${waiting.length ? 'Your feeder is waiting to be approved'
                : 'Have your own BirdWatchAI feeder? Connect it (optional)'}</summary>
            ${waiting.length ? `
                <p>Your feeder has asked to join. Approve it and the lessons can start:</p>
                ${waiting.map(f => `<div class="ch-pending"><strong>${esc(f.display_name || 'A feeder')}</strong>
                    <button class="classroom-btn-primary" onclick="chApprove('${escJs(f.feeder_id)}')">Approve</button></div>`).join('')}`
            : `<ol>
                <li>On the computer your bird camera is connected to, open the <strong>BirdWatchAI</strong> app.</li>
                <li>Go to <strong>Settings → Community → Communities</strong>.</li>
                <li>Under <strong>Join a private community by code</strong>, type
                    <code class="ch-code">${esc(c.slug || '')}</code>
                    <button class="classroom-btn" onclick="chCopy('${escJs(c.slug || '')}')">📋 Copy</button>
                    and click <strong>Request to join</strong>.</li>
                <li>Come back here and press <button class="classroom-btn" onclick="refreshClassroomPanel()">Check again</button>,
                    then <strong>Approve</strong> it.</li>
               </ol>
               <p class="classroom-muted">Joining your Home Classroom does not make your feeder public or private: that is still
                  set in the app. Lessons only ever show your feeder’s data to you.</p>`}
        </details>
        ${waiting.length ? '' : '<p class="classroom-muted ch-nofeeder">No feeder? Add a child and pick public feeders to learn from.</p>'}`;

    // Once a feeder IS connected the steps above vanish, and nothing used to
    // take their place. The feeder belongs to the home, but each child picks
    // it separately under Edit, so a family could connect a feeder and still
    // have a child learning from public feeders without knowing it. Flagged
    // as "not obvious how to set a feeder to a home classroom. It looks like
    // it can be done by individual students, but not for the home." This
    // says which feeder the home has, who is not using it, and offers to fix
    // that in one press. It sets nothing on its own: a parent may have
    // pointed one child at public feeders on purpose.
    // classroomList is already this community's classrooms: here, the children.
    const kids = (typeof classroomList !== 'undefined' ? classroomList : []).filter(Boolean);
    const without = kids.filter(r => !r.home_feeder_id);
    const only = approved.length === 1 ? approved[0] : null;
    const feederLine = !approved.length ? '' : `
        <div class="ch-feeder">
            <strong>🐦 ${approved.length === 1
                ? `Your feeder: ${esc(only.display_name || 'Feeder')}`
                : `Your feeders: ${approved.map(f => esc(f.display_name || 'Feeder')).join(', ')}`}</strong>
            ${!kids.length ? '<span class="classroom-muted">Add a child and it is picked for them.</span>'
              : !without.length ? `<span class="classroom-muted">Every child’s lessons use it.</span>`
              : `<span>${esc(without.map(r => r.name).join(', '))} ${without.length === 1 ? 'is' : 'are'}
                    not using ${approved.length === 1 ? 'it' : 'one'} yet.</span>
                 ${only ? `<button class="classroom-btn-primary" onclick="chUseFeederForAll('${escJs(only.id)}')">Use it for every child</button>`
                        : '<span class="classroom-muted">Pick one for each child under Edit.</span>'}`}
            <span class="classroom-muted">One child can still use a different feeder: press Edit on that child.</span>
        </div>`;

    const codeBox = s && !s.perpetual ? `
        <div class="ch-codebox">
            ${chBuyHtml()}
            <input type="text" id="ch-code" maxlength="20" placeholder="Have a code? BWH-…" autocomplete="off">
            <button class="classroom-btn" onclick="chApplyCode()">Apply</button>
        </div>` : '';

    // Nov 2026 rework ("too confusing to navigate"): the top of the panel is
    // for what a parent came to do. The term and code box sit in a slim strip
    // at the foot of the panel while the plan is comfortably active, and only
    // come up top when they need attention: ending within 14 days, ended, or
    // waiting for a code. The logo controls move under the logo itself, in
    // the left column, which is what they change.
    const urgent = !!(s && !s.perpetual && (s.state !== 'active'
                     || (s.days_left != null && s.days_left <= 14)));
    const termHtml = term ? `<div class="ch-term"><span>${term}</span>${codeBox}</div>` : '';
    let foot = document.getElementById('ch-term-foot');
    if (!foot) {
        const panes = document.querySelector('#classroom-panel-body .classroom-panes');
        if (panes) {
            foot = document.createElement('div');
            foot.id = 'ch-term-foot';
            foot.className = 'classroom-term ch-banner ch-term-foot';
            panes.insertAdjacentElement('afterend', foot);
        }
    }
    if (foot) {
        foot.innerHTML = urgent ? '' : termHtml;
        foot.style.display = (!urgent && termHtml) ? '' : 'none';
    }
    const top = (urgent ? termHtml : '') + connect + feederLine;
    box.className = 'classroom-term ch-banner' + (s && s.state === 'lapsed' ? ' lapsed' : '')
                  + (urgent ? ' ch-urgent' : '');
    box.innerHTML = top;
    box.style.display = top.trim() ? '' : 'none';

    let logoSlot = document.getElementById('ch-logo-slot');
    if (!logoSlot) {
        const crest = document.getElementById('classroom-community-crest');
        if (crest) {
            logoSlot = document.createElement('div');
            logoSlot.id = 'ch-logo-slot';
            logoSlot.className = 'ch-logo-slot';
            crest.insertAdjacentElement('afterend', logoSlot);
        }
    }
    if (logoSlot) logoSlot.innerHTML = typeof chLogoHtml === 'function' ? chLogoHtml() : '';
}

async function chApprove(feederId) {
    const { error } = await sbRpc('community_decide_feeder',
        { p_community_id: classroomCommunityId, p_feeder_id: feederId, p_decision: 'approved' }, true);
    if (error) { showToast(error.message || 'Could not approve it.'); return; }
    showToast('Feeder connected. Now add a child and start a lesson.');
    await refreshClassroomPanel();
}

/**
 * The banner's "Use it for every child": point each child that has no
 * feeder of their own at the home's feeder. Only those children. One that
 * already has a feeder chose it, and this is not the place to undo that.
 * Each child's other settings, data source included, are left alone:
 * classroom_update only changes what it is given.
 */
async function chUseFeederForAll(feederId) {
    const kids = (typeof classroomList !== 'undefined' ? classroomList : [])
        .filter(r => r && !r.home_feeder_id);
    let failed = 0;
    for (const r of kids) {
        const { error } = await sbRpc('classroom_update',
            { p_classroom_id: r.id, p_home_feeder_id: feederId }, true);
        if (error) failed++;
    }
    showToast(failed ? `Could not update ${failed} of ${kids.length}. Try Edit on that child.`
                     : 'Done. Every child’s lessons now use your feeder.');
    await refreshClassroomPanel();
}

async function chApplyCode() {
    const code = ((document.getElementById('ch-code') || {}).value || '').trim();
    if (!code) { showToast('Type the code from your purchase email.'); return; }
    const { data, error } = await sbRpc('community_apply_school_code',
        { p_code: code, p_community_id: classroomCommunityId }, true);
    if (error) { showToast(error.message || 'That code did not work.'); return; }
    const until = data && data.expires_at
        ? new Date(data.expires_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : '';
    showToast(until ? `Thank you! Your Home Classroom runs until ${until}.` : 'Code applied.');
    await refreshClassroomPanel();
}

async function chCopy(t) {
    try { await navigator.clipboard.writeText(t); showToast('Copied.'); }
    catch { prompt('Copy this:', t); }
}

/** The left-column rows, reworded and pruned for a family. */
function chSchoolRows(rows) {
    if (!chIsHome()) return rows;
    return rows
        // 'idea' ("Suggest anything else") moved to the header's account
        // menu for families: two near-identical Suggest rows was one of the
        // things reported as confusing.
        .filter(r => r.kind !== 'challenge' && r.kind !== 'feedback' && r.kind !== 'idea')
        .map(r => r.kind === 'new'
            ? { ...r, label: 'Add a child', meta: r.disabled ? r.meta : 'A name or nickname, and their grade' }
            : r);
}

// ── ?home=1 — the homepage's "Start your free week" lands here ──────────
//
// Opens Classroom on the Home Classroom: the offer for someone with no
// classroom, the Home Classroom row's offer for a teacher, or their Home
// Classroom itself if they already have one. Signed out, it asks them to
// sign in first and finishes the job when they have (updateClassroomNavUI
// runs again on every sign-in, and calls this).
let chHomeLinkDone = false;
let chHomeLinkAsked = false;

function chFollowHomeLink() {
    if (chHomeLinkDone) return;
    let wanted = false;
    try { wanted = new URLSearchParams(location.search).get('home') === '1'; } catch { /* no */ }
    if (!wanted) { chHomeLinkDone = true; return; }
    const signedIn = typeof hasAuthSession === 'function' && hasAuthSession();
    if (!signedIn) {
        if (!chHomeLinkAsked && typeof openUserLogin === 'function') {
            chHomeLinkAsked = true;
            openUserLogin();
            showToast('Sign in or create a free account to start your Home Classroom.');
        }
        return;
    }
    chHomeLinkDone = true;
    if (typeof openClassroomPanel !== 'function') return;
    const mine = chHomeCommunity();
    openClassroomPanel();
    if (mine) {
        const sel = document.getElementById('classroom-community-select');
        if (sel) sel.value = mine.id;
        classroomCommunityId = mine.id;
        if (typeof refreshClassroomPanel === 'function') refreshClassroomPanel();
    } else if (typeof classroomCommunities === 'function' && classroomCommunities().length) {
        // A teacher: their school opens first; put the offer beside it.
        setTimeout(() => { if (typeof pickClassroomAction === 'function') pickClassroomAction('home'); }, 600);
    }
}

// Signed out, nothing calls updateClassroomNavUI on load, so check once the
// page has settled. Four seconds, not sooner: a returning visitor's saved
// sign-in is restored asynchronously, and asking someone who IS signed in to
// sign in would be worse than waiting. Signed in, the membership refresh
// gets there first and this does nothing.
window.addEventListener('load', () => {
    setTimeout(() => {
        if (!chHomeLinkDone && !(typeof hasAuthSession === 'function' && hasAuthSession())) chFollowHomeLink();
    }, 4000);
});
