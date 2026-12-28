/* site.js — shared by index, shop, install, faq and sightings.
   Moved out of index.html's inline scripts when the page was split (2026-11-30).
   Every block checks its element exists, since each page carries only some of them. */

function toggleMainTheme() {
    const current = document.documentElement.getAttribute('data-theme');
    const next    = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('bwai-theme', next);
    const btn = document.getElementById('theme-toggle-main');
    if (btn) btn.textContent = next === 'dark' ? '☀️ Theme' : '🌙 Theme';
}
// Set correct icon on load
document.addEventListener('DOMContentLoaded', () => {
    const theme = document.documentElement.getAttribute('data-theme') ||
        (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const btn = document.getElementById('theme-toggle-main');
    if (btn) btn.textContent = theme === 'dark' ? '☀️ Theme' : '🌙 Theme';
});

// ── Live recent sightings gallery ─────────────────────────
(async () => {
    const SUPABASE_URL = 'https://lsamggztfizmkyljdgwq.supabase.co';
    const ANON_KEY     = 'sb_publishable_-80LQjkx2s82XnURj2DfQQ_d7ARz3js';
    const grid         = document.getElementById('sightings-grid');
    if (!grid) return;
    try {
        const url = `${SUPABASE_URL}/rest/v1/community_detections` +
            `?select=id,species,rarity,detected_at,image_url,zip_code,is_bird,feeders(display_name)&is_heard=eq.false` +
            `&image_url=not.is.null&order=detected_at.desc&limit=12`;
        const res  = await fetch(url, { headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` } });
        const data = await res.json();
        if (!data.length) { grid.innerHTML = '<div class="sightings-loading">No recent sightings yet.</div>'; return; }

        function esc(s) {
            if (!s) return '';
            return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
        }

        grid.innerHTML = data.map(d => {
            const rarityClass = d.rarity === 'Very Rare' ? 'sighting-rarity-very-rare'
                              : d.rarity === 'Rare'      ? 'sighting-rarity-rare' : '';
            const meta = [
                d.rarity ? `<span class="${rarityClass}">${esc(d.rarity)}</span>` : null,
                d.feeders?.display_name ? esc(d.feeders.display_name) : (d.zip_code ? esc(d.zip_code) : null),
            ].filter(Boolean).join(' · ');

            return `<a class="sighting-card" href="docs/community.html?id=${d.id}" title="${esc(d.species)}">
                <img src="${esc(d.image_url)}" alt="${esc(d.species)}" loading="lazy">
                <div class="sighting-overlay">
                    <span class="sighting-species">${d.is_bird === false ? '🐾 ' : ''}${esc(d.species)}</span>
                    ${meta ? `<div class="sighting-meta">${meta}</div>` : ''}
                </div>
            </a>`;
        }).join('');
    } catch {
        grid.innerHTML = '<div class="sightings-loading">Could not load recent sightings.</div>';
    }
})();

// ── Shared config ─────────────────────────────────────────
const _SB_URL  = 'https://lsamggztfizmkyljdgwq.supabase.co';
const _SB_KEY  = 'sb_publishable_-80LQjkx2s82XnURj2DfQQ_d7ARz3js';
const _headers = { apikey: _SB_KEY, Authorization: `Bearer ${_SB_KEY}` };
function _esc(s) { return s ? s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;') : ''; }

// ── Live Ticker ───────────────────────────────────────────
(async () => {
    try {
        const res  = await fetch(`${_SB_URL}/rest/v1/community_detections?select=species,rarity,detected_at,is_bird,feeders(display_name)&is_heard=eq.false&order=detected_at.desc&limit=20`, { headers: _headers });
        const data = await res.json();
        if (!data.length) return;
        const items = data.map(d => {
            const ago  = Math.round((Date.now() - new Date(d.detected_at)) / 60000);
            const when = ago < 1 ? 'just now' : ago < 60 ? `${ago}m ago` : `${Math.round(ago/60)}h ago`;
            const where = d.feeders?.display_name ? ` at ${_esc(d.feeders.display_name)}` : '';
            const rare = d.rarity && d.rarity !== 'Common' ? ` · <em>${_esc(d.rarity)}</em>` : '';
            return `<span class="ticker-item">${d.is_bird === false ? '🐾' : '🐦'} <strong>${_esc(d.species)}</strong>${where}${rare} <span class="ticker-sep">·</span> ${when}</span>`;
        }).join('<span class="ticker-sep">|</span>');
        const inner = document.getElementById('ticker-inner');
        inner.innerHTML = items + '<span style="padding:0 4rem;"></span>' + items;
        const ticker = document.getElementById('live-ticker');
        ticker.style.display = 'block';
        document.body.classList.add('ticker-visible');
        // Adjust animation speed based on content width
        const duration = Math.max(20, Math.round(inner.scrollWidth / 80));
        inner.style.animationDuration = duration + 's';
    } catch (_) {}
})();

// ── This Week's Highlights ────────────────────────────────
(async () => {
    const panel = document.getElementById('highlights-grid');
    if (!panel) return;
    try {
        const since = new Date(Date.now() - 7 * 86400000).toISOString();
        const res   = await fetch(`${_SB_URL}/rest/v1/community_detections?select=species,rarity,detected_at,image_url,feeders(display_name)&is_heard=eq.false&is_bird=eq.true&id_pending=eq.false&detected_at=gte.${encodeURIComponent(since)}&limit=500&order=detected_at.desc`, { headers: _headers });
        const data  = await res.json();
        if (!data.length) { panel.innerHTML = '<div class="highlights-loading">No data yet this week.</div>'; return; }

        // Rarest bird
        const rarityRank = { 'Very Rare': 3, 'Rare': 2, 'Uncommon': 1, 'Common': 0 };
        const rarest = [...data].sort((a,b) => (rarityRank[b.rarity]||0) - (rarityRank[a.rarity]||0))[0];
        // Most active feeder
        const feederCounts = {};
        data.forEach(d => { const n = d.feeders?.display_name; if (n) feederCounts[n] = (feederCounts[n]||0)+1; });
        const topFeeder = Object.entries(feederCounts).sort((a,b)=>b[1]-a[1])[0];
        // Total detections
        const uniqueSpecies = new Set(data.map(d=>d.species)).size;
        // Peak day
        const dayCounts = {};
        data.forEach(d => { const day = d.detected_at?.slice(0,10); if(day) dayCounts[day]=(dayCounts[day]||0)+1; });
        const peakDay = Object.entries(dayCounts).sort((a,b)=>b[1]-a[1])[0];
        const peakDayStr = peakDay ? new Date(peakDay[0]).toLocaleDateString('en-US',{weekday:'long',month:'short',day:'numeric'}) : '—';
        // New species this week vs prior week
        const priorSince = new Date(Date.now() - 14*86400000).toISOString();
        const res2 = await fetch(`${_SB_URL}/rest/v1/community_detections?select=species,detected_at&is_heard=eq.false&is_bird=eq.true&id_pending=eq.false&detected_at=gte.${encodeURIComponent(priorSince)}&detected_at=lt.${encodeURIComponent(since)}&limit=500`, { headers: _headers });
        const priorData = await res2.json();
        const priorSpecies = new Set(priorData.map(d=>d.species));
        const newThisWeek = [...new Set(data.map(d=>d.species))].filter(s=>!priorSpecies.has(s)).length;

        panel.innerHTML = [
            { icon:'🏆', label:'Rarest This Week', value: rarest ? _esc(rarest.species) : '—', sub: rarest?.rarity || '' },
            { icon:'<svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" style="vertical-align:-.15em;flex-shrink:0"><rect x="5" y="11" width="14" height="10" fill="#f5b945"/><path d="M2 11L12 3L22 11Z" fill="#e68a1a"/><circle cx="12" cy="15" r="2.2" fill="#3d2a0d"/><rect x="11" y="17" width="2" height="2.5" fill="#8b5a2b"/></svg>', label:'Most Active Feeder', value: topFeeder ? _esc(topFeeder[0]) : '—', sub: topFeeder ? `${topFeeder[1]} detections` : '' },
            { icon:'🐦', label:'Unique Species', value: uniqueSpecies, sub: `detected this week` },
            { icon:'📅', label:'Busiest Day', value: peakDayStr, sub: peakDay ? `${peakDay[1]} detections` : '' },
            { icon:'🌟', label:'New Species', value: newThisWeek, sub: `not seen the week before` },
            { icon:'📊', label:'Total Detections', value: data.length.toLocaleString(), sub: `in the last 7 days` },
        ].map(h => `
            <div class="highlight-card">
                <div class="highlight-icon">${h.icon}</div>
                <div class="highlight-label">${h.label}</div>
                <div class="highlight-value">${h.value}</div>
                ${h.sub ? `<div class="highlight-sub">${h.sub}</div>` : ''}
            </div>`).join('');
    } catch {
        panel.innerHTML = '<div class="highlights-loading">Could not load highlights.</div>';
    }
})();

// ── Migration Pulse ───────────────────────────────────────
(async () => {
    const panel = document.getElementById('migration-content');
    if (!panel) return;
    try {
        const since = new Date(Date.now() - 30*86400000).toISOString();
        const res   = await fetch(`${_SB_URL}/rest/v1/community_detections?select=species,detected_at,image_url&is_heard=eq.false&is_bird=eq.true&id_pending=eq.false&detected_at=gte.${encodeURIComponent(since)}&limit=500&order=detected_at.desc`, { headers: _headers });
        const data  = await res.json();
        if (!data.length) { panel.innerHTML = '<div class="highlights-loading">No data for this month.</div>'; return; }

        // Count by species, pick top 12, attach a sample image
        const spMap = {};
        data.forEach(d => {
            if (!d.species) return;
            if (!spMap[d.species]) spMap[d.species] = { count: 0, img: null };
            spMap[d.species].count++;
            if (!spMap[d.species].img && d.image_url) spMap[d.species].img = d.image_url;
        });
        const top = Object.entries(spMap).sort((a,b)=>b[1].count-a[1].count).slice(0,12);
        const maxCount = top[0]?.[1]?.count || 1;
        const monthName = new Date().toLocaleDateString('en-US',{month:'long'});

        panel.innerHTML = `<p style="color:var(--color-gray-500);font-size:0.875rem;margin-bottom:0.75rem;">Top species detected in <strong>${monthName}</strong> across all community feeders:</p>
            <div class="migration-grid">
                ${top.map(([sp, info]) => `
                    <a href="docs/community.html" class="migration-card" style="text-decoration:none;">
                        ${info.img ? `<img src="${_esc(info.img)}" alt="${_esc(sp)}" loading="lazy">` : `<div style="width:52px;height:52px;background:var(--color-gray-100);border-radius:8px;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:1.5rem;">🐦</div>`}
                        <div class="migration-card-info">
                            <div class="migration-species">${_esc(sp)}</div>
                            <div class="migration-count">${info.count} detection${info.count!==1?'s':''}</div>
                            <div class="migration-bar-wrap"><div class="migration-bar" style="width:${(info.count/maxCount*100).toFixed(1)}%"></div></div>
                        </div>
                    </a>`).join('')}
            </div>`;
    } catch {
        panel.innerHTML = '<div class="highlights-loading">Could not load migration data.</div>';
    }
})();

// ── Community Detection Map ───────────────────────────────
(async () => {
    const mapEl = document.getElementById('community-map');
    if (!mapEl || typeof L === 'undefined') return;
    const mapFail = (msg) => {
        if (mapEl) mapEl.innerHTML = `<div class="map-fallback">${msg}</div>`;
    };
    try {
        // The zip lives on the feeder, not the detection. Detections carried
        // their own zip_code until 2026-06-18 and every row since has it null,
        // so read the feeder's zip and fall back to the row's own for the
        // older records. Filtering on zip_code=not.is.null here is what
        // silently emptied this map.
        const since = new Date(Date.now() - 30*86400000).toISOString();
        const res   = await fetch(`${_SB_URL}/rest/v1/community_detections?select=species,rarity,detected_at,zip_code,image_url,feeders(zip_code)&is_heard=eq.false&is_bird=eq.true&id_pending=eq.false&detected_at=gte.${encodeURIComponent(since)}&limit=500&order=detected_at.desc`, { headers: _headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data  = await res.json();
        data.forEach(d => { d.zip_code = d.zip_code || d.feeders?.zip_code || null; });
        if (!data.some(d => d.zip_code)) {
            mapFail('No location-tagged sightings in the last 30 days yet.');
            return;
        }

        // Geocode unique zip codes
        const zips = [...new Set(data.map(d=>d.zip_code).filter(Boolean))].slice(0,80);
        const coords = {};
        await Promise.allSettled(zips.map(async zip => {
            try {
                const r = await fetch(`https://api.zippopotam.us/us/${zip}`);
                if (!r.ok) return;
                const j = await r.json();
                coords[zip] = [parseFloat(j.places[0].latitude), parseFloat(j.places[0].longitude)];
            } catch {}
        }));

        const map = L.map('community-map', { scrollWheelZoom: false }).setView([39.5, -98.35], 4);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© OpenStreetMap contributors', maxZoom: 13
        }).addTo(map);

        // Group by zip, add circle markers
        const zipGroups = {};
        data.forEach(d => {
            if (!d.zip_code || !coords[d.zip_code]) return;
            if (!zipGroups[d.zip_code]) zipGroups[d.zip_code] = [];
            zipGroups[d.zip_code].push(d);
        });

        Object.entries(zipGroups).forEach(([zip, items]) => {
            const [lat, lng] = coords[zip];
            const radius = Math.min(6 + Math.sqrt(items.length) * 3, 24);
            const hasRare = items.some(d => d.rarity === 'Rare' || d.rarity === 'Very Rare');
            const color   = hasRare ? '#c0392b' : '#2d5a3d';
            const sample  = items.find(d => d.image_url);
            const popupHtml = `<div style="font-family:sans-serif;font-size:13px;max-width:180px;">
                ${sample?.image_url ? `<img src="${_esc(sample.image_url)}" style="width:100%;border-radius:6px;margin-bottom:6px;">` : ''}
                <strong>${items.length} detection${items.length!==1?'s':''}</strong> near ${zip}<br>
                <span style="color:#666;">${[...new Set(items.map(d=>d.species))].slice(0,3).join(', ')}${items.length>3?'…':''}</span>
            </div>`;
            L.circleMarker([lat, lng], { radius, color, fillColor: color, fillOpacity: 0.55, weight: 2 })
                .bindPopup(popupHtml)
                .addTo(map);
        });

        // Zoom to fit all hotspots
        const allCoords = Object.keys(zipGroups).map(zip => coords[zip]);
        if (allCoords.length) {
            const bounds = L.latLngBounds(allCoords);
            map.fitBounds(bounds.pad(0.3), { maxZoom: 12 });
        }
    } catch (err) {
        console.error('Detection Hotspots map failed:', err);
        mapFail('The map could not be loaded right now.');
    }
})();

// ── Feeder Directory ─────────────────────────────────────
(async () => {
    const panel = document.getElementById('feeder-dir-grid');
    if (!panel) return;
    try {
        const since = new Date(Date.now() - 30*86400000).toISOString();
        const res   = await fetch(`${_SB_URL}/rest/v1/community_detections?select=species,detected_at,image_url,feeders(display_name)&is_heard=eq.false&is_bird=eq.true&id_pending=eq.false&detected_at=gte.${encodeURIComponent(since)}&limit=500&order=detected_at.desc`, { headers: _headers });
        const data  = await res.json();
        if (!data.length) { panel.innerHTML = '<div class="highlights-loading">No feeders found.</div>'; return; }

        // Group by feeder
        const feeders = {};
        data.forEach(d => {
            const name = d.feeders?.display_name;
            if (!name) return;
            if (!feeders[name]) feeders[name] = { count: 0, species: new Set(), images: [], lastSeen: null };
            feeders[name].count++;
            if (d.species) feeders[name].species.add(d.species);
            if (d.image_url && feeders[name].images.length < 3) feeders[name].images.push(d.image_url);
            if (!feeders[name].lastSeen || d.detected_at > feeders[name].lastSeen) feeders[name].lastSeen = d.detected_at;
        });

        const sorted = Object.entries(feeders).sort((a,b) => b[1].count - a[1].count).slice(0, 12);

        panel.innerHTML = sorted.map(([name, info]) => {
            const ago = Math.round((Date.now() - new Date(info.lastSeen)) / 60000);
            const lastStr = ago < 1 ? 'just now' : ago < 60 ? `${ago}m ago` : ago < 1440 ? `${Math.round(ago/60)}h ago` : `${Math.round(ago/1440)}d ago`;
            const topSp = [...info.species].slice(0, 3).join(', ');
            const imgs = info.images.map(u => `<img src="${_esc(u)}" alt="" loading="lazy">`).join('');
            return `<a class="feeder-dir-card" href="docs/community.html?feeder=${encodeURIComponent(name)}">
                ${imgs ? `<div class="feeder-dir-img">${imgs}</div>` : ''}
                <div class="feeder-dir-name">${_esc(name)}</div>
                <div class="feeder-dir-stats">
                    <span class="feeder-dir-stat"><strong>${info.count}</strong> detections</span>
                    <span class="feeder-dir-stat"><strong>${info.species.size}</strong> species</span>
                </div>
                ${topSp ? `<div class="feeder-dir-species">${_esc(topSp)}…</div>` : ''}
                <div class="feeder-dir-last">Last seen: ${lastStr}</div>
            </a>`;
        }).join('');
    } catch {
        panel.innerHTML = '<div class="highlights-loading">Could not load feeders.</div>';
    }
})();

// ── Newsletter signup (handles both inline and main forms) ─
async function submitNewsletter(e) {
    e.preventDefault();
    // Determine which form was submitted
    const form = e.target;
    const emailInput = form.querySelector('input[type=email]');
    const email = emailInput.value.trim();
    // Find the closest message element
    const isInline = form.classList.contains('inline-newsletter-form');
    const msg = isInline
        ? document.getElementById('inline-newsletter-msg')
        : document.getElementById('newsletter-msg');
    const btn = form.querySelector('button[type=submit]');
    if (!email) return;
    btn.disabled = true; btn.textContent = 'Subscribing…';
    try {
        const res = await fetch(`${_SB_URL}/rest/v1/newsletter_signups`, {
            method: 'POST',
            headers: { ..._headers, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
            body: JSON.stringify({ email })
        });
        if (res.ok || res.status === 409) {
            const text = res.status === 409 ? 'You\'re already subscribed!' : '🎉 Subscribed! See you Sunday.';
            msg.textContent = text;
            msg.style.display = 'block';
            form.style.display = 'none';
            // If inline form succeeded, also update the main form
            if (isInline) {
                const mainForm = document.getElementById('newsletter-form');
                const mainMsg  = document.getElementById('newsletter-msg');
                if (mainForm && mainMsg) {
                    mainForm.style.display = 'none';
                    mainMsg.textContent = text;
                    mainMsg.style.display = 'block';
                }
            }
        } else {
            throw new Error('HTTP ' + res.status);
        }
    } catch {
        msg.textContent = 'Something went wrong — please try again.';
        msg.style.color = '#e74c3c';
        msg.style.display = 'block';
        btn.disabled = false; btn.textContent = 'Subscribe Free';
    }
}

// ── Install command copy ─────────────────────────────────
// Takes the button so it can find its own code block — copyWidgetCode below
// grabs the first .code-copy-btn on the page, which is no longer the only one.
function copyInstallCode(btn) {
    const code = document.getElementById('install-code');
    if (!code) return;
    navigator.clipboard.writeText(code.textContent).then(() => {
        btn.textContent = 'Copied!';
        setTimeout(() => btn.textContent = 'Copy', 2000);
    }).catch(() => {});
}

// ── Widget embed code copy ───────────────────────────────
function copyWidgetCode() {
    const code = `<iframe\n  src="https://joebarraco.github.io/BirdWatchAI-Releases/docs/widget.html"\n  width="360" height="480"\n  style="border:none;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,0.15);"\n  loading="lazy"\n  title="BirdWatchAI Live Feed"\n></iframe>`;
    navigator.clipboard.writeText(code).then(() => {
        const btn = document.querySelector('.code-copy-btn');
        if (!btn) return;
        btn.textContent = 'Copied!';
        setTimeout(() => btn.textContent = 'Copy', 2000);
    }).catch(() => {});
}

// ── On This Day Last Year ────────────────────────────────
(async () => {
    if (!document.getElementById('on-this-day-grid')) return;
    try {
        const now = new Date();
        const lastYear = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate());
        const dayStart = lastYear.toISOString().slice(0, 10) + 'T00:00:00';
        const dayEnd   = lastYear.toISOString().slice(0, 10) + 'T23:59:59';
        const res = await fetch(`${_SB_URL}/rest/v1/community_detections?select=species,rarity,detected_at,image_url,feeders(display_name)&is_heard=eq.false&is_bird=eq.true&id_pending=eq.false&detected_at=gte.${encodeURIComponent(dayStart)}&detected_at=lte.${encodeURIComponent(dayEnd)}&order=detected_at.desc&limit=50`, { headers: _headers });
        const data = await res.json();
        if (!Array.isArray(data) || !data.length) return;

        const section = document.getElementById('on-this-day-content');
        const grid = document.getElementById('on-this-day-grid');

        const uniqueSpecies = [...new Set(data.map(d => d.species))];
        const dateStr = lastYear.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

        const cards = data.filter(d => d.image_url).slice(0, 6);
        const speciesCount = uniqueSpecies.length;

        grid.innerHTML = `
            <div class="on-this-day-summary">
                <p>On <strong>${dateStr}</strong>, community feeders spotted <strong>${speciesCount} species</strong> across <strong>${data.length} detections</strong>.</p>
            </div>
            <div class="on-this-day-cards">
                ${cards.map(d => {
                    const rarityClass = d.rarity === 'Very Rare' ? 'sighting-rarity-very-rare'
                                      : d.rarity === 'Rare'      ? 'sighting-rarity-rare' : '';
                    return `<div class="on-this-day-card">
                        <img src="${_esc(d.image_url)}" alt="${_esc(d.species)}" loading="lazy">
                        <div class="on-this-day-card-info">
                            <strong>${_esc(d.species)}</strong>
                            ${d.rarity && d.rarity !== 'Common' ? `<span class="${rarityClass}">${_esc(d.rarity)}</span>` : ''}
                            ${d.feeders?.display_name ? `<span class="on-this-day-feeder">${_esc(d.feeders.display_name)}</span>` : ''}
                        </div>
                    </div>`;
                }).join('')}
            </div>
            ${uniqueSpecies.length > 6 ? `<p class="on-this-day-more">Also spotted: ${uniqueSpecies.slice(6, 14).map(s => _esc(s)).join(', ')}${uniqueSpecies.length > 14 ? '…' : ''}</p>` : ''}`;

        section.style.display = 'block';
    } catch (_) {}
})();

// Show unsubscribe confirmation if redirected back from unsubscribe function
if (new URLSearchParams(location.search).get('unsubscribed') === '1') {
    // The function redirects to the home page, which only has the inline form;
    // sightings.html has the main one. Use whichever this page has.
    const mainMsg = document.getElementById('newsletter-msg');
    const msg  = mainMsg || document.getElementById('inline-newsletter-msg');
    const form = document.getElementById('newsletter-form') || document.querySelector('.inline-newsletter-form');
    if (msg && form) {
        form.style.display = 'none';
        msg.textContent = "You've been unsubscribed. Sorry to see you go!";
        if (mainMsg) msg.style.color = '#888';  // the inline box is white on green
        msg.style.display = 'block';
        msg.scrollIntoView({ block: 'center' });
    }
    // Clean URL without reloading
    history.replaceState(null, '', location.pathname);
}

// ── Service Worker registration ───────────────────────────
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
}
