// BirdWatchAI Community — 🏆 Weekly awards: a trophy on the title line that opens them.
//
// It was a panel above the feed for one evening; the owner found it took far too much room.
//
// Two halves: last week's winners, and who is ahead this week. The rules (camera sightings only,
// one award per feeder, no repeat of the same award, Monday to Sunday 7 PM Eastern) all live in
// setup-weekly-awards.sql; this file only draws what community_weekly_awards() returns, which is
// null while the awards are off.
//
// The Featured feeder strip (community-plans.js) shows last week's winner unless a feeder is pinned.
//
// Depends on: sbRpc, esc, escJs, showFeaturedFeeder.

const AWARDS = {
    rarest:      { icon: '💎', name: 'Rarest Visitor',   text: (v, s) => s || 'A rare bird' },
    new_species: { icon: '🌱', name: 'Most New Species', text: (v, s) => s ? `First ${s}` : `${v} first-time species` },
    variety:     { icon: '🌈', name: 'Most Variety',     text: v => `${v} species seen` },
    busiest:     { icon: '🐦', name: 'Busiest Feeder',   text: v => `${v.toLocaleString()} visits` },
    ears:        { icon: '🎵', name: 'Best Ears',        text: v => `${v} species heard` },
};
let weeklyAwards = null;

async function fetchWeeklyAwards() {
    try {
        const { data, error } = await sbRpc('community_weekly_awards', {}, false);
        weeklyAwards = error ? null : (data || null);
    } catch (_) { weeklyAwards = null; }
    return weeklyAwards;
}

function awardFeederBtn(name) {
    return `<button type="button" class="award-feeder" onclick="showFeaturedFeeder('${escJs(name || '')}')" title="Show only this feeder's sightings">${esc(name || 'Feeder')}</button>`;
}

function weeklyAwardsHtml(w) {
    const last = w.last || {}, now = w.now || {};
    const known = rows => (rows || []).filter(r => AWARDS[r.award]);
    const et = (iso, o) => new Date(iso).toLocaleDateString('en-US', { timeZone: 'America/New_York', ...o });

    const winners = known(last.winners).map(r => {
        const a = AWARDS[r.award];
        return `<li><span class="award-icon" aria-hidden="true">${a.icon}</span><span class="award-body">
            <span class="award-name">${a.name}</span>${awardFeederBtn(r.feeder)}
            <span class="award-value">${esc(a.text(r.value, r.species))}</span></span></li>`;
    }).join('');

    const waiting = Date.now() < new Date(now.started);   // Sunday evening, before Monday
    const young = Date.now() - new Date(now.started) < 86400000;
    const leaders = young ? '' : known(now.leaders).map(r => {
        const a = AWARDS[r.award];
        const next = r.next ? `<span class="award-next">Next: ${esc(r.next)}, ${esc(a.text(r.next_value, r.next_species))}</span>` : '';
        return `<li><span class="award-icon" aria-hidden="true">${a.icon}</span><span class="award-body">
            <span class="award-name">${a.name}</span>${awardFeederBtn(r.feeder)}
            <span class="award-value">${esc(a.text(r.value, r.species))}</span>${next}</span></li>`;
    }).join('');

    const hours = Math.max(0, (new Date(now.closes) - Date.now()) / 3600000);
    const left = waiting ? 'starts Monday' : hours >= 48 ? `${Math.floor(hours / 24)} days left` : hours >= 1 ? `${Math.floor(hours)} hour${hours < 2 ? '' : 's'} left` : 'Closing soon';
    const p = last.photo;
    const records = rows => known(rows).map(r => `<p class="award-record">🏅 <strong>${esc(r.label)} record:</strong>
        ${esc(r.feeder)}, ${esc(AWARDS[r.award].text(r.value))} in a week (was ${Number(r.previous).toLocaleString()})</p>`).join('');

    // Records to beat: one row per award, one column per span.
    const marks = known(w.marks);
    const spans = ['all_time', 'year', 'season'].map(s => marks.find(m => m.scope === s)).filter(Boolean);
    const cell = (a, s) => {
        const m = marks.find(x => x.award === a && x.scope === s);
        return m ? `${esc(AWARDS[a].text(m.value))}<br><span>${esc(m.feeder)}, ${et(m.week_end, { month: 'short', day: 'numeric', year: 'numeric' })}</span>` : '—';
    };
    const marksHtml = marks.length ? `<details class="award-rules"><summary>🏅 Records to beat</summary>
        <div class="award-marks"><table><thead><tr><th>Best week</th>${spans.map(s => `<th>${esc(s.label)}</th>`).join('')}</tr></thead>
        <tbody>${Object.keys(AWARDS).filter(a => marks.some(m => m.award === a)).map(a =>
            `<tr><th>${AWARDS[a].icon} ${AWARDS[a].name}</th>${spans.map(s => `<td>${cell(a, s.scope)}</td>`).join('')}</tr>`).join('')}
        </tbody></table></div></details>` : '';
    return `
        <section class="award-half award-now" aria-label="This week so far">
            <h3>📊 ${waiting ? 'Next week' : 'This week so far'} <span class="award-when">${left}</span></h3>
            ${leaders ? `<ul>${leaders}</ul>`
                : `<p class="award-empty">${waiting ? 'The new week starts Monday at midnight Eastern.' : young ? 'A new week just started. Standings appear after the first day.' : 'No feeder has qualified yet this week.'}</p>`}
            ${waiting ? '' : records(now.records)}
        </section>
        <section class="award-half award-last" aria-label="Last week's winners">
            <h3>🏆 Last week's winners ${last.week_end ? `<span class="award-when">week ending ${et(last.week_end, { month: 'short', day: 'numeric' })}</span>` : ''}</h3>
            ${p && /^https:\/\//.test(p.image_url || '') ? `<figure><img src="${esc(p.image_url)}" alt="${esc(p.species || '')}" loading="lazy" onerror="this.closest('figure').remove()">
                <figcaption>${esc(p.species || '')} at ${esc(p.feeder || '')}</figcaption></figure>` : ''}
            ${winners ? `<ul>${winners}</ul>` : '<p class="award-empty">No awards last week.</p>'}
            ${records(last.records)}
        </section>
        ${marksHtml}
        <details class="award-rules"><summary>How it works</summary>
            Weeks start Monday, and winners are decided Sunday at 7 PM Eastern. Only birds seen on camera count, except for Best Ears.
            A feeder can win one award a week, and can't win the same one two weeks in a row, so the
            leader shown is the feeder that would win today. New Species is for feeders past their first week.
            Records go to the best single week, whether or not that feeder won the award.
        </details>`;
}

// The 🏆 on the title line. It pulses until this browser has opened the current results, so it
// starts again when a new week's winners are in. Storage can be missing or throw; then it just pulses.
const AWARDS_SEEN = 'bw-awards-seen';
let awardsLinkOpened = false;

function showAwardsTrophy(w) {
    const btn = document.getElementById('awards-trophy');
    if (!btn) return;
    btn.hidden = !w;
    if (!w) return;
    let seen = null;
    try { seen = localStorage.getItem(AWARDS_SEEN); } catch (_) { /* pulses */ }
    btn.classList.toggle('is-new', seen !== String(w.last?.week_end));
    // The link in a winner's notification (FeederNoticeComposer.Award in the server repo). Once:
    // the feed's refreshes come back through here.
    if (!awardsLinkOpened && new URLSearchParams(location.search).has('awards')) {
        awardsLinkOpened = true;
        openWeeklyAwards();
    }
}

function openWeeklyAwards() {
    const dlg = document.getElementById('awards-dialog');
    if (!dlg || !weeklyAwards) return;
    document.getElementById('weekly-awards').innerHTML = weeklyAwardsHtml(weeklyAwards);
    dlg.showModal();
    document.getElementById('awards-trophy')?.classList.remove('is-new');
    try { localStorage.setItem(AWARDS_SEEN, String(weeklyAwards.last?.week_end)); } catch (_) { /* fine */ }
}

// Closes on a click outside the box (the backdrop belongs to the dialog itself), or on a feeder's
// name, whose own click has already filtered the feed behind it.
document.getElementById('awards-dialog')?.addEventListener('click', ev => {
    if (ev.target === ev.currentTarget || ev.target.closest('.award-feeder')) ev.currentTarget.close();
});

// The chip on a winner's card in the Feeders view, for the week after the win.
function awardChipHtml(feederId) {
    const won = (weeklyAwards?.last?.winners || []).find(r => r.feeder_id === feederId && AWARDS[r.award]);
    return won ? `<div class="award-chip" title="Won last week">🏆 ${AWARDS[won.award].name}</div>` : '';
}
