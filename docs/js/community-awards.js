// BirdWatchAI Community — 🏆 Weekly awards, above the feed.
//
// Two halves: last week's winners, and who is ahead this week. The rules (camera sightings only,
// one award per feeder, no repeat of the same award, Monday to Sunday 7 PM Eastern) all live in
// setup-weekly-awards.sql; this file only draws what community_weekly_awards() returns, which is
// null while the awards are off.
//
// It shares its spot with the Featured feeder: loadFeaturedFeeder() (community-plans.js) shows a
// pinned feeder if there is one, otherwise the awards if they are on, otherwise the weekly rotation.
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
    return `
        <section class="award-half award-now" aria-label="This week so far">
            <h3>📊 ${waiting ? 'Next week' : 'This week so far'} <span class="award-when">${left}</span></h3>
            ${leaders ? `<ul>${leaders}</ul>`
                : `<p class="award-empty">${waiting ? 'The new week starts Monday at midnight Eastern.' : young ? 'A new week just started. Standings appear after the first day.' : 'No feeder has qualified yet this week.'}</p>`}
        </section>
        <section class="award-half award-last" aria-label="Last week's winners">
            <h3>🏆 Last week's winners ${last.week_end ? `<span class="award-when">week ending ${et(last.week_end, { month: 'short', day: 'numeric' })}</span>` : ''}</h3>
            ${p && /^https:\/\//.test(p.image_url || '') ? `<figure><img src="${esc(p.image_url)}" alt="${esc(p.species || '')}" loading="lazy" onerror="this.closest('figure').remove()">
                <figcaption>${esc(p.species || '')} at ${esc(p.feeder || '')}</figcaption></figure>` : ''}
            ${winners ? `<ul>${winners}</ul>` : '<p class="award-empty">No awards last week.</p>'}
        </section>
        <details class="award-rules"><summary>How it works</summary>
            Weeks start Monday, and winners are decided Sunday at 7 PM Eastern. Only birds seen on camera count, except for Best Ears.
            A feeder can win one award a week, and can't win the same one two weeks in a row, so the
            leader shown is the feeder that would win today. New Species is for feeders past their first week.
        </details>`;
}

// True when the awards took the spot.
function showWeeklyAwards(w) {
    const box = document.getElementById('weekly-awards');
    if (!box) return false;
    if (!w) { box.hidden = true; box.innerHTML = ''; return false; }
    box.innerHTML = weeklyAwardsHtml(w);
    box.hidden = false;
    return true;
}

// The chip on a winner's card in the Feeders view, for the week after the win.
function awardChipHtml(feederId) {
    const won = (weeklyAwards?.last?.winners || []).find(r => r.feeder_id === feederId && AWARDS[r.award]);
    return won ? `<div class="award-chip" title="Won last week">🏆 ${AWARDS[won.award].name}</div>` : '';
}
