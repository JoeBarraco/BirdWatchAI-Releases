// BirdWatchAI Community Feed - Views (feed, map, stats rendering)

// ── Location helpers (GPS preferred, feeder GPS fallback, zip last) ──
function hasGps(o) {
    return o && o.latitude != null && o.longitude != null
        && Number.isFinite(+o.latitude) && Number.isFinite(+o.longitude);
}

function fmtLatLng(lat, lng, digits = 4) {
    return `${(+lat).toFixed(digits)}, ${(+lng).toFixed(digits)}`;
}

// A detection may reference its feeder either as a flat `feeder_id` column
// (from the raw table) or as the joined `feeders.id` object shape.
function feederIdOf(o) {
    if (!o) return null;
    return o.feeder_id ?? o.feeders?.id ?? null;
}

// Build feederId → {lat,lng} index from allFeeders, skipping feeders
// without GPS. Returns an empty Map if allFeeders is not loaded yet.
function buildFeederGpsIndex(feeders) {
    const idx = new Map();
    if (!Array.isArray(feeders)) return idx;
    for (const f of feeders) {
        if (!hasGps(f)) continue;
        const id = f.id ?? f.feeder_id;
        if (id == null) continue;
        idx.set(String(id), { lat: +f.latitude, lng: +f.longitude });
    }
    return idx;
}

// Effective map location for a detection: direct GPS wins, else the
// linked feeder's GPS if we have it. Returns null when neither is known.
function detectionMapPoint(d, feederGps) {
    if (hasGps(d)) return { lat: +d.latitude, lng: +d.longitude, source: 'detection' };
    const fid = feederIdOf(d);
    if (fid != null && feederGps) {
        const p = feederGps.get(String(fid));
        if (p) return { lat: p.lat, lng: p.lng, source: 'feeder' };
    }
    return null;
}

// Text for a card's comment button: "💬 Comment", "💬 1 comment", "💬 3 comments".
function commentBtnLabel(n) {
    return n ? `💬 ${n} comment${n === 1 ? '' : 's'}` : '💬 Comment';
}

function formatLocationChip(o) {
    if (hasGps(o)) {
        const lat = +o.latitude, lng = +o.longitude;
        const url = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}&zoom=12#map=12/${lat}/${lng}`;
        return `<a class="card-loc-link" href="${url}" target="_blank" rel="noopener" title="Open on OpenStreetMap">📍 ${fmtLatLng(lat, lng, 3)}</a>`;
    }
    if (o && o.zip_code) return `<span class="card-meta-item">📍 ${esc(o.zip_code)}</span>`;
    return '';
}

// The little mark that sits before a feeder's name. A feeder that has
// uploaded a logo gets it here, in place of the generic birdhouse — same slot,
// same size, so a card with a logo and one without still line up.
//
// By this point a private feeder's marker has already been exchanged for a
// signed URL (signPrivateMedia), or blanked if that failed, so anything left
// is safe to put in a src. The onerror fallback matters anyway: a signed URL
// outlives its token, and a feeder can delete its logo object at any time.
const FEEDER_GLYPH =
    '<svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" ' +
    'style="vertical-align:-.15em;flex-shrink:0">' +
    '<rect x="5" y="11" width="14" height="10" fill="#f5b945"/>' +
    '<path d="M2 11L12 3L22 11Z" fill="#e68a1a"/>' +
    '<circle cx="12" cy="15" r="2.2" fill="#3d2a0d"/>' +
    '<rect x="11" y="17" width="2" height="2.5" fill="#8b5a2b"/></svg>';

// `variant` picks the presentation, which differs by where it lands:
//   'card'   — a block above the feeder name, the feeder's identity on its row
//   'inline' — sits in a line of text, capped to the line box (detail modal,
//              stats leaderboard), where a block would break the layout
function feederMark(feeder, variant) {
    const logo = feeder && feeder.logo_url;
    if (!logo || typeof logo !== 'string' || !/^https:\/\//i.test(logo)) return FEEDER_GLYPH;
    // Logos come with Community Plus / Pro (community-plans.js).
    if (typeof feederLogoAllowed === 'function' && !feederLogoAllowed(feeder)) return FEEDER_GLYPH;
    const cls = variant === 'inline' ? 'detail-feeder-logo' : 'card-feeder-logo';
    return `<img class="${cls}" src="${esc(logo)}" alt="" loading="lazy" ` +
           `onerror="this.replaceWith(Object.assign(document.createElement('span'),` +
           `{innerHTML:${JSON.stringify(FEEDER_GLYPH).replace(/"/g, '&quot;')}}))">`;
}

// Views that only know a feeder by name — the stats leaderboard groups by
// display_name — still need its logo. The loaded detections already carry it on
// the embedded feeder, so derive the lookup from those rather than issuing
// another query. Rebuilt only when the row count changes; renderStats runs on
// every filter change and this would otherwise walk thousands of rows each time.
let _feederLogoMap = null;
let _feederLogoMapFor = -1;

function feederLogoMap() {
    const rows = (typeof allDetections !== 'undefined' && Array.isArray(allDetections))
        ? allDetections : [];
    if (_feederLogoMap && _feederLogoMapFor === rows.length) return _feederLogoMap;
    const m = new Map();
    for (const d of rows) {
        const name = d.feeders?.display_name;
        const url  = d.feeders?.logo_url;
        if (typeof feederLogoAllowed === 'function' && !feederLogoAllowed(d.feeders)) continue;
        if (name && url && !m.has(name)) m.set(name, url);
    }
    _feederLogoMap = m;
    _feederLogoMapFor = rows.length;
    return m;
}

// Inline mark for a feeder known only by name. Falls back to nothing rather
// than the birdhouse glyph: the leaderboard is a dense table and a glyph on
// every row would be noise where a logo is a useful distinction.
function feederMarkByName(name) {
    const url = feederLogoMap().get(name);
    if (!url) return '';
    return `<img class="stats-feeder-logo" src="${esc(url)}" alt="" loading="lazy" ` +
           `onerror="this.remove()"> `;
}

// Haversine distance in miles between two lat/lng pairs
function haversineMiles(lat1, lng1, lat2, lng2) {
    const R = 3958.7613; // Earth radius in miles
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// ── Render feed ──────────────────────────────────────────
function renderFeed() {
    let visible = applyClientFilters(allDetections);

    // Apply sort order
    const sortOrder = document.getElementById('sort-filter')?.value || 'recent';
    if (sortOrder === 'liked') {
        visible = [...visible].sort((a, b) => getReactionTotal(b.id) - getReactionTotal(a.id));
    } else if (sortOrder === 'commented') {
        visible = [...visible].sort((a, b) => (commentCounts[b.id] || 0) - (commentCounts[a.id] || 0));
    } else if (sortOrder === 'oldest') {
        visible = [...visible].sort((a, b) => (a.detected_at || '').localeCompare(b.detected_at || ''));
    }

    const newTopId = visible[0]?.id ?? null;
    // The top card of an oldest-first feed, or of a past date range, is never a new arrival.
    const hasNew   = lastTopId !== null && newTopId !== lastTopId && !feedIsHistorical();
    lastTopId      = newTopId;

    feedVisibleCount = visible.length;
    updateFeedCount();

    if (visible.length === 0) {
        document.getElementById('feed-view').innerHTML =
            '<div class="feed-empty">No detections match your filters.</div>';
        return;
    }

    // Cap the DOM. Everything below this point walks `visible`, so slice before
    // the map rather than inside it — the cost being avoided is the string
    // build and the parse, not the iteration.
    if (visible.length > feedRenderLimit) visible = visible.slice(0, feedRenderLimit);

    // Compute first-of-season species set using cached full-year data
    const firstOfSeason = new Set();
    if (seasonEarliestBySpecies) {
        visible.forEach(d => {
            // Birds only: a season of squirrels is not news.
            if (countsInStats(d) && d.detected_at && seasonEarliestBySpecies[d.species] === d.detected_at) {
                firstOfSeason.add(d.id);
            }
        });
    }

    document.getElementById('feed-view').innerHTML = visible.map((d, i) => {
        const rarityClass = d.rarity
            ? 'rarity-' + d.rarity.toLowerCase().replace(/\s+/g, '-')
            : '';
        const isNew = hasNew && i === 0;
        const isFirst = firstOfSeason.has(d.id);
        const reactions = getReactions(d.id);

        const cCount = commentCounts[d.id] || 0;
        const onLifeList = currentUser && userLifeList.includes(d.species);
        const feederId = d.feeder_id || d.feeders?.id;
        const isFollowing = feederId && userFollowedFeeders.includes(feederId);

        // Layout: the left column is the detection — the photo, then the facts
        // about it — and the right rail is everything you can do with it. That
        // split is why `+ Life List` and `☆ Follow` are no longer inline in the
        // text: they sat there for historical reasons, and buttons on both
        // sides made the card read as neither one thing nor the other.
        // Signed-out visitors see both too: they open the sign-in box, which says what for.
        const lifeListBtn = isBirdDetection(d)
            ? `<button class="life-list-add-btn${onLifeList ? ' on-list' : ''}" onclick="toggleLifeListSpecies('${escJs(d.species)}', '${d.id}', this)" title="${onLifeList ? 'Remove from life list' : 'Add to life list'}">${onLifeList ? '✓ On life list' : '+ Life list'}</button>`
            : '';
        const followBtn = feederId
            ? `<button class="follow-feeder-btn${isFollowing ? ' following' : ''}" onclick="toggleFollowFeeder('${feederId}', this)" title="${isFollowing ? 'Stop following' : 'Follow'} ${esc(d.feeders?.display_name || 'this feeder')}">${isFollowing ? '★ Following' : '☆ Follow feeder'}</button>`
            : '';
        const likeCount = reactions['❤️'] || 0;
        const reacted   = isReacted(d.id, '❤️');

        return `
        <div class="card${isNew ? ' new' : ''}${typeof modSelected !== 'undefined' && modSelecting && modSelected.has(String(d.id)) ? ' card-mod-selected' : ''}" data-id="${d.id}">
            ${typeof modSelectHtml === 'function' ? modSelectHtml(d) : ''}
            <div class="card-main">
                ${isHeardDetection(d)
                    ? `<div class="card-photo-pair">${d.image_url ? `<img class="card-photo" src="${escUrl(d.image_url)}" alt="Spectrogram of the ${esc(d.species)} song" loading="lazy" data-carousel-species="${esc(d.species)}">` : '<div class="card-photo card-photo-missing"></div>'}${heardExampleHtml(d)}</div>`
                    : d.image_url ? `<img class="card-photo" src="${escUrl(d.image_url)}" alt="${esc(d.species)}" loading="lazy" data-carousel-species="${esc(d.species)}">`
                    : typeof expiredMediaHtml === 'function' ? expiredMediaHtml(d) : ''}
                <div class="card-title">
                    <span class="species-link" data-species="${esc(d.species)}" style="cursor:pointer;text-decoration:underline dotted;">${esc(d.species)}</span>${d.rarity
                        ? ` <span class="${rarityClass}">· ${esc(d.rarity)}</span>` : ''}${isFirst
                        ? ' <span class="badge-first-season">🌱 First of Season</span>' : ''}${isBirdDetection(d)
                        ? '' : ' <span class="badge-visitor" title="Not a bird: a visitor identified by the feeder">🐾 Visitor</span>'}${isHeardDetection(d)
                        ? ' <span class="badge-heard" title="Identified by its song. The picture is a spectrogram of the song.">🎵 Heard</span>' : ''}${isSweepVideo(d)
                        ? ' <span class="badge-sweep" title="Squirrel Sweep, the BirdWatchAI squirrel arm, is in this video.">🧹 Squirrel Sweep</span>' : ''}${isPendingId(d)
                        ? ' <span class="badge-pending-id" title="The owner corrected this one to a rare bird or one that is new for this feeder. It counts in the stats once somebody else agrees.">❓ Needs confirmation</span>' : ''}
                </div>
                ${idCorrectionHtml(d)}
                <div class="card-meta">
                    ${d.feeders?.display_name ? `<span class="card-feeder">${feederMark(d.feeders)} ${esc(d.feeders.display_name)}${typeof feederPlanChip === 'function' ? feederPlanChip(d.feeders) : ''}</span>` : ''}${formatLocationChip(d)}
                </div>
                <div class="card-meta">
                    <span class="card-meta-item">🕐 ${fmtDetectedAt(d.detected_at)}</span>${d.temperature != null
                        ? `<span class="card-meta-item">🌡️ ${d.temperature}°F</span>` : ''}
                </div>
                ${isHeardDetection(d) && d.audio_url ? `<audio class="card-audio" controls preload="none" src="${esc(d.audio_url)}" aria-label="${esc(d.species)} song"></audio>` : ''}
            </div>
            <div class="card-side">
                ${lifeListBtn}
                ${followBtn}
                <div class="card-reactions">
                    <button class="reaction-btn${reacted ? ' reacted' : ''}" data-reaction-id="${d.id}" data-emoji="❤️" data-label="like">${likeBtnText(likeCount, reacted)}</button>${likeCount ? `<button class="likers-btn" onclick="showLikers('${d.id}', this.parentElement)" title="See who liked">Liked by…</button>` : ''}
                </div>
                ${typeof keepButtonHtml === 'function' ? keepButtonHtml(d) : ''}
                ${d.video_url ? `<a class="card-video" href="${escUrl(d.video_url)}" data-video-play="${escUrl(d.video_url)}" target="_blank" rel="noopener">🎬 Watch video</a>` : ''}
                ${feederId && typeof liveSlotHtml === 'function' ? liveSlotHtml(feederId, d.feeders?.display_name) : ''}
                <button class="card-ai" data-ai-species="${esc(d.species)}" title="Species info and links">🌐 Web</button>
                ${d._private ? '' : `<button class="card-share" data-share-id="${d.id}" title="Share this sighting">🔗 Share</button>`}
                <button class="card-comment-btn" onclick="openComments('${d.id}')" title="Comments">${commentBtnLabel(cCount)}</button>
                ${typeof ownsFeeder === 'function' && ownsFeeder(feederId) ? ''
                    : `<button class="card-comment-btn" onclick="openSuggestSpecies('${d.id}')" title="Tell the owner which bird you think this is">🐦 Different bird?</button>`}
                ${isPendingId(d) && !(typeof ownsFeeder === 'function' && ownsFeeder(feederId))
                    ? `<button class="card-comment-btn card-confirm-btn" onclick="confirmSpeciesId('${d.id}', this)" title="You looked, and you agree with this name">✅ I agree: ${esc(d.species)}</button>` : ''}
                <button class="card-flag-btn" onclick="openFlag('${d.id}')" title="Report this detection">🚩 Report</button>
                ${isModLoggedIn() ? `<div class="mod-actions">
                    <button onclick="openModEdit('${d.id}')">✏️ Edit</button>
                    ${isPendingId(d) ? `<button onclick="modConfirmSpeciesId('${d.id}', this)">✅ Confirm ID</button>` : ''}
                    <button class="mod-delete-btn" onclick="confirmModDelete('${d.id}')">🗑️ Delete</button>
                    ${typeof modSelecting === 'undefined' || !modSelecting ? `<button onclick="startModSelect('${d.id}')" title="Select several detections to delete at once">☑ Select</button>` : ''}
                </div>` : ''}
            </div>
        </div>`;
    }).join('');
    // Heard birds nobody has photographed: their Wikipedia picture (community-social.js).
    if (typeof fillWikiPhotos === 'function') fillWikiPhotos(document.getElementById('feed-view'));
    // A shared link's card keeps its highlight through redraws (community-auth.js).
    if (typeof reapplySharedHighlight === 'function') reapplySharedHighlight();
}

// Who named it, when that wasn't the AI. The AI's own answer stays readable so anyone can judge.
function idCorrectionHtml(d) {
    if (!d.ai_species) return '';
    const who = d.corrected_by === 'moderator' ? 'Corrected by a moderator'
              : d.corrected_by === 'learned' ? 'Corrected automatically by the feeder' : 'Corrected by the owner';
    const pct = Number.isFinite(d.ai_confidence) ? `, ${Math.round(d.ai_confidence)}%` : '';
    return `<div class="card-meta card-id-correction">✏️ ${who}${d.id_confirmed_at && d.corrected_by !== 'moderator' ? ', confirmed' : ''} · AI said ${esc(d.ai_species)}${pct}</div>`;
}

// What a heard bird looks like, beside the picture of its song and the same size: the clearest
// community photo of the species from any feeder, or, when nobody has photographed it, Wikipedia's
// (fillWikiPhotos swaps it in and reveals the credit link). Owls usually take the second path.
function heardExampleHtml(d) {
    let best = null;
    for (const x of allDetections) {
        if (x.species !== d.species || !birdPhotoUrl(x)) continue;
        if (!best || (x.confidence || 0) > (best.confidence || 0)) best = x;
    }
    if (best) {
        const where = best.feeders?.display_name ? ` at ${esc(best.feeders.display_name)}` : '';
        return `<div class="heard-example"><img class="heard-example-img" src="${esc(best.image_url)}" alt="What a ${esc(d.species)} looks like" loading="lazy">`
             + `<span class="heard-example-note">Seen${where}</span></div>`;
    }
    const wiki = 'https://en.wikipedia.org/wiki/' + encodeURIComponent(d.species.replace(/’/g, "'").replace(/ /g, '_'));
    return `<div class="heard-example"><img class="heard-example-img" data-wiki-photo="${esc(d.species)}" alt="What a ${esc(d.species)} looks like" hidden>`
         + `<a class="heard-example-note" data-wiki-credit href="${wiki}" target="_blank" rel="noopener" hidden>Photo: Wikipedia</a></div>`;
}

// ── Map layer toggle ─────────────────────────────────────
function setMapLayer(layer, btn) {
    mapLayer = layer;
    document.querySelectorAll('#map-layer-pins, #map-layer-heat')
        .forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderMap();
}

// ── Feeder pins on map ───────────────────────────────────
let feederMarkerGroup = null;
let showFeedersOnMap  = true;   // toggleable from filter bar

function toggleFeedersOnMap(btn) {
    showFeedersOnMap = !showFeedersOnMap;
    if (btn) {
        btn.classList.toggle('active', showFeedersOnMap);
        btn.setAttribute('aria-pressed', String(showFeedersOnMap));
    }
    renderMap();
}

function makeFeederIcon(online) {
    const fill = online ? '#2d5a3d' : '#9a9088';
    return L.divIcon({
        className: '',
        html: `<div title="Bird feeder" style="
            width:26px;height:26px;border-radius:6px;
            background:${fill};
            display:flex;align-items:center;justify-content:center;
            color:#fff;font-size:14px;line-height:1;
            border:2px solid rgba(255,255,255,0.95);
            box-shadow:0 2px 6px rgba(0,0,0,0.4);
        ">🪺</div>`,
        iconSize: [26, 26],
        iconAnchor: [13, 13],
        popupAnchor: [0, -14],
    });
}

function collectFeederPins() {
    if (!Array.isArray(allFeeders) || !allFeeders.length) return [];
    // Respect the community scope. Detection pins go through applyClientFilters
    // and are already scoped; feeder pins are collected separately and were
    // not, so selecting a community left every feeder on the platform on the
    // map. Null when no community is selected (community-communities.js).
    const scopeIds = (typeof communityScopeFeederIds === 'function')
        ? communityScopeFeederIds()
        : null;
    const seen = new Set();
    const pins = [];
    for (const f of allFeeders) {
        if (scopeIds && !scopeIds.has(String(f.id || f.feeder_id))) continue;
        if (!hasGps(f)) continue;
        const lat = +f.latitude, lng = +f.longitude;
        const key = `${lat.toFixed(4)},${lng.toFixed(4)}|${f.display_name || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const hb = feederHeartbeat(f);
        pins.push({
            lat, lng,
            name: f.display_name || 'Unnamed feeder',
            online: feederIsOnline(f),
            heartbeat: hb,
            heartbeatLabel: fmtFeederHeartbeat(f),
        });
    }
    return pins;
}

// Trigger feeder load when map view is opened so feeder pins are available
async function ensureFeedersLoaded() {
    if (Array.isArray(allFeeders) && allFeeders.length) return;
    try { await loadFeeders(); } catch { /* ignore */ }
}

function filterByFeederFromMap(name) {
    if (!name) return;
    const sel = document.getElementById('feeder-filter');
    if (sel) {
        const exists = Array.from(sel.options).some(o => o.value === name);
        if (!exists) {
            const opt = document.createElement('option');
            opt.value = name;
            opt.textContent = name;
            sel.appendChild(opt);
        }
        sel.value = name;
    }
    const feedTab = Array.from(document.querySelectorAll('.view-tab'))
        .find(b => /switchView\('feed'/.test(b.getAttribute('onclick') || ''));
    if (feedTab) switchView('feed', feedTab);
    refilter();
}

// ── Map rendering ────────────────────────────────────────
function initMap() {
    if (map) return;
    map = L.map('map').setView([39.5, -98.35], 4);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
        maxZoom: 18,
    }).addTo(map);
}

async function geocodeZip(zip) {
    if (zip in geocodeCache) return geocodeCache[zip];
    try {
        const res = await fetch(`https://api.zippopotam.us/us/${encodeURIComponent(zip)}`);
        if (!res.ok) { geocodeCache[zip] = null; return null; }
        const data = await res.json();
        const place = data.places?.[0];
        if (!place) { geocodeCache[zip] = null; return null; }
        const coords = { lat: parseFloat(place.latitude), lng: parseFloat(place.longitude) };
        geocodeCache[zip] = coords;
        return coords;
    } catch {
        geocodeCache[zip] = null;
        return null;
    }
}

// ── Species color palette ────────────────────────────────
const PALETTE = [
    '#e74c3c','#3498db','#2ecc71','#f39c12','#9b59b6',
    '#1abc9c','#e67e22','#e91e63','#00bcd4','#8bc34a',
    '#ff5722','#607d8b','#c0392b','#ff9800','#673ab7',
    '#2980b9','#27ae60','#d35400','#8e44ad','#16a085',
];
const speciesColorMap = {};
let paletteIdx = 0;

function speciesColor(species) {
    if (!speciesColorMap[species]) {
        speciesColorMap[species] = PALETTE[paletteIdx % PALETTE.length];
        paletteIdx++;
    }
    return speciesColorMap[species];
}

function makeIcon(color, count, pulse = false) {
    const label = count > 99 ? '99+' : String(count);
    return L.divIcon({
        className: '',
        html: `<div class="${pulse ? 'marker-new' : ''}" style="
            background:${color};
            width:32px;height:32px;border-radius:50%;
            display:flex;align-items:center;justify-content:center;
            color:#fff;font-weight:700;font-size:11px;font-family:sans-serif;
            border:2px solid rgba(255,255,255,0.9);
            box-shadow:0 2px 6px rgba(0,0,0,0.4);
            cursor:pointer;
        ">${label}</div>`,
        iconSize: [32, 32],
        iconAnchor: [16, 16],
        popupAnchor: [0, -20],
    });
}

function renderLegend(usedSpecies) {
    const legend = document.getElementById('map-legend');
    if (!legend) return;
    if (usedSpecies.length === 0) { legend.innerHTML = ''; return; }
    legend.innerHTML = usedSpecies.map(s =>
        `<span style="display:inline-flex;align-items:center;gap:5px;margin:3px 8px 3px 0;font-size:0.8rem;">
            <span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:${speciesColor(s)};flex-shrink:0;"></span>
            ${esc(s)}
        </span>`
    ).join('');
}

// The map summarises the whole period, so it needs the whole period — the same
// contract gallery, clips and stats each declare with their own wrapper. The
// map never had one, so it drew whatever the feed had paged in: 60 rows of
// 10,011, with marker counts to match and nothing on screen admitting it.
async function loadAllThenRenderMap() {
    if (!feedExhausted) {
        const loading = document.getElementById('map-loading');
        if (loading) {
            loading.textContent = 'Loading all detections…';
            loading.style.display = 'block';
        }
        await loadAllDetections();
        if (loading) loading.style.display = 'none';
        // Bail if the operator switched tabs while the pages were in flight;
        // renderMap() would otherwise measure a hidden div and lay out wrong.
        if (currentView !== 'map') return;
    }
    renderMap();
}

async function renderMap() {
    initMap();

    const loading = document.getElementById('map-loading');
    const noData  = document.getElementById('map-no-data');

    if (markerGroup) { map.removeLayer(markerGroup); markerGroup = null; }
    if (heatLayer)   { map.removeLayer(heatLayer);   heatLayer   = null; }
    if (feederMarkerGroup) { map.removeLayer(feederMarkerGroup); feederMarkerGroup = null; }
    renderLegend([]);

    // Ensure feeders are loaded so detections without direct lat/lng can
    // still be plotted at their linked feeder's location.
    await ensureFeedersLoaded();
    const feederGps = buildFeederGpsIndex(allFeeders);

    const speciesFilter = document.getElementById('map-species-filter').value;
    const visible = applyClientFilters(allDetections).filter(d =>
        !speciesFilter || d.species === speciesFilter
    );

    try {
        // Group detections by (location key, species)
        let locSpecies = {};

        // ① Detections with a known point — direct GPS OR feeder-GPS fallback
        for (const d of visible) {
            const pt = detectionMapPoint(d, feederGps);
            if (!pt) continue;                 // no point yet; may still qualify via zip in ②
            const sp      = d.species || 'Unknown';
            const locKey  = `${pt.lat.toFixed(3)},${pt.lng.toFixed(3)}`;
            const fullKey = `${locKey}|${sp}`;
            if (!locSpecies[fullKey]) {
                locSpecies[fullKey] = { lat: pt.lat, lng: pt.lng, species: sp, count: 0, images: [] };
            }
            locSpecies[fullKey].count++;
            if (birdPhotoUrl(d)) locSpecies[fullKey].images.push(birdPhotoUrl(d));
        }

        // ② Zip-only detections — fall back to geocoding
        const zipDetections = {};
        for (const d of visible) {
            if (detectionMapPoint(d, feederGps)) continue;  // already plotted via lat/lng or feeder
            if (!d.zip_code) continue;
            (zipDetections[d.zip_code] ||= []).push(d);
        }
        const uniqueZips = Object.keys(zipDetections);
        if (uniqueZips.length > 0) {
            loading.textContent = `Geocoding ${uniqueZips.length} location${uniqueZips.length !== 1 ? 's' : ''}…`;
            loading.style.display = 'block';
            const coords = await Promise.all(uniqueZips.map(z => geocodeZip(z)));
            loading.style.display = 'none';

            uniqueZips.forEach((zip, i) => {
                if (!coords[i]) return;
                for (const d of zipDetections[zip]) {
                    const sp      = d.species || 'Unknown';
                    const fullKey = `${zip}|${sp}`;
                    if (!locSpecies[fullKey]) {
                        locSpecies[fullKey] = { lat: coords[i].lat, lng: coords[i].lng, species: sp, count: 0, images: [] };
                    }
                    locSpecies[fullKey].count++;
                    if (birdPhotoUrl(d)) locSpecies[fullKey].images.push(birdPhotoUrl(d));
                }
            });
        }

        const entries = Object.values(locSpecies).filter(e => e.lat != null);
        const feederPins = showFeedersOnMap ? collectFeederPins() : [];

        if (entries.length === 0 && feederPins.length === 0) {
            noData.textContent = 'No location data for the current filters. Detections need GPS, a linked feeder with GPS, or a US zip code to appear on the map.';
            noData.style.display = '';
            return;
        }
        noData.style.display = 'none';

        const usedSpecies = [...new Set(entries.map(e => e.species))].sort();
        const allPoints = [
            ...entries.map(e => [e.lat, e.lng]),
            ...feederPins.map(f => [f.lat, f.lng]),
        ];
        const bounds = allPoints.length ? L.latLngBounds(allPoints) : null;

        if (mapLayer === 'heat') {
            // ── Heatmap layer ──────────────────────────────────
            if (entries.length) {
                const heatPoints = entries.map(e => [e.lat, e.lng, e.count]);
                heatLayer = L.heatLayer(heatPoints, {
                    radius: 35, blur: 25, maxZoom: 12,
                    gradient: { 0.2: '#4575b4', 0.4: '#91cf60', 0.65: '#fee090', 0.85: '#f46d43', 1.0: '#a50026' },
                }).addTo(map);
            }
            // Feeders still shown as pins on top of heat
            if (feederPins.length) {
                if (!feederMarkerGroup) feederMarkerGroup = L.layerGroup();
                feederMarkerGroup.clearLayers();
                feederMarkerGroup.addTo(map);
                for (const f of feederPins) {
                    L.marker([f.lat, f.lng], { icon: makeFeederIcon(f.online) })
                        .bindPopup(`<strong>🪺 ${esc(f.name)}</strong><br><span style="font-size:0.8rem;color:${f.online ? '#2d5a3d' : '#888'};">${f.online ? '● Online' : '○ Offline'}</span>`)
                        .addTo(feederMarkerGroup);
                }
            } else if (feederMarkerGroup) {
                feederMarkerGroup.clearLayers();
            }
            renderLegend([]);
        } else {
            // ── Pin layer ──────────────────────────────────────
            markerGroup = L.layerGroup().addTo(map);

            // Determine the newest detection's location key for pulse
            const newestD   = visible.slice().sort((a,b) => new Date(b.detected_at) - new Date(a.detected_at))[0];
            let   newestKey = '';
            if (newestD) {
                const pt = detectionMapPoint(newestD, feederGps);
                newestKey = pt
                    ? `${pt.lat.toFixed(3)},${pt.lng.toFixed(3)}`
                    : (newestD.zip_code || '');
            }

            // Slight offset when multiple species share the same lat/lng
            const locOffset = {};
            for (const e of entries) {
                const locKey  = `${e.lat.toFixed(3)},${e.lng.toFixed(3)}`;
                const isNewest = e.locKey === newestKey || locKey === newestKey;
                if (!locOffset[locKey]) locOffset[locKey] = 0;
                const idx    = locOffset[locKey]++;
                const angle  = (idx * 137.5 * Math.PI) / 180; // golden angle spread
                const radius = idx === 0 ? 0 : 0.015;
                const lat    = e.lat + radius * Math.cos(angle);
                const lng    = e.lng + radius * Math.sin(angle);

                const color  = speciesColor(e.species);
                const marker = L.marker([lat, lng], { icon: makeIcon(color, e.count, isNewest) });

                const thumbs = e.images.slice(0, 6).map(url =>
                    `<img src="${url}" style="width:72px;height:54px;object-fit:cover;border-radius:4px;flex-shrink:0;" loading="lazy">`
                ).join('');
                const thumbGrid = thumbs
                    ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;">${thumbs}</div>`
                    : '';

                marker.bindPopup(
                    `<div style="min-width:160px;">` +
                    `<strong style="font-size:0.95rem;">${esc(e.species)}</strong><br>` +
                    `<span style="font-size:0.8rem;color:#777;">${e.count} detection${e.count !== 1 ? 's' : ''}</span>` +
                    thumbGrid +
                    `<div style="margin-top:8px;">` +
                    `<a href="#" style="font-size:0.8rem;color:#2d5a3d;font-weight:600;" ` +
                    `onclick="event.preventDefault();filterBySpeciesFromMap(${JSON.stringify(e.species)})">` +
                    `View in feed →</a></div>` +
                    `</div>`,
                    { maxWidth: 260 }
                );
                marker.addTo(markerGroup);
            }

            // Feeder pins (overlay on top of detections)
            if (feederPins.length) {
                if (!feederMarkerGroup) feederMarkerGroup = L.layerGroup();
                feederMarkerGroup.clearLayers();
                feederMarkerGroup.addTo(map);
                for (const f of feederPins) {
                    const m = L.marker([f.lat, f.lng], { icon: makeFeederIcon(f.online) });
                    const lastSeen = f.heartbeat
                        ? `<div style="font-size:0.75rem;color:#777;margin-top:2px;">Last seen ${esc(f.heartbeatLabel)}</div>`
                        : '';
                    m.bindPopup(
                        `<div style="min-width:160px;">` +
                        `<strong style="font-size:0.95rem;">🪺 ${esc(f.name)}</strong><br>` +
                        `<span style="font-size:0.8rem;color:${f.online ? '#2d5a3d' : '#888'};font-weight:600;">${f.online ? '● Online' : '○ Offline'}</span>` +
                        lastSeen +
                        (f.name ? `<div style="margin-top:8px;"><a href="#" style="font-size:0.8rem;color:#2d5a3d;font-weight:600;" ` +
                            `onclick="event.preventDefault();filterByFeederFromMap(${JSON.stringify(f.name)})">View detections →</a></div>` : '') +
                        `</div>`,
                        { maxWidth: 260 }
                    );
                    m.addTo(feederMarkerGroup);
                }
            } else if (feederMarkerGroup) {
                feederMarkerGroup.clearLayers();
            }

            renderLegend(usedSpecies);
        }

        // Fit map to all data points
        map.invalidateSize();
        if (bounds) map.fitBounds(bounds.pad(0.5), { maxZoom: 12 });

    } catch (err) {
        loading.style.display = 'none';
        noData.textContent = `Map error: ${err.message}`;
        noData.style.display = '';
    }
}

// ── View switching ───────────────────────────────────────
function switchView(view, btn) {
    // Manually switching tabs clears the back-to-stats context
    clearStatsContext();
    currentView = view;
    document.querySelectorAll('.view-tab').forEach(t => { t.classList.remove('active'); t.setAttribute('aria-selected', 'false'); });
    btn.classList.add('active');
    btn.setAttribute('aria-selected', 'true');

    document.getElementById('feed-view').style.display    = view === 'feed'    ? 'grid'  : 'none';
    document.getElementById('map-view').style.display     = view === 'map'     ? 'block' : 'none';
    document.getElementById('gallery-view').style.display = view === 'gallery' ? 'block' : 'none';
    document.getElementById('clips-view').style.display   = view === 'clips'   ? 'block' : 'none';
    document.getElementById('stats-view').style.display   = view === 'stats'   ? 'block' : 'none';
    document.getElementById('feeders-view').style.display = view === 'feeders' ? 'block' : 'none';

    // Gallery has no heard birds, so its Type filter drops the two birdsong choices.
    if (typeof updateKindFilterForView === 'function') {
        const before = document.getElementById('kind-filter')?.value;
        updateKindFilterForView(view);
        if (document.getElementById('kind-filter')?.value !== before) syncKindFilterToUrl();
    }

    // Stop likes polling when leaving stats view
    if (view !== 'stats') stopLikesPoll();
    // Stop feeder auto-refresh when leaving feeders view
    if (view !== 'feeders') stopFeedersAutoRefresh();

    if (view === 'map') {
        // Kick off feeder load in parallel so feeder pins are available
        ensureFeedersLoaded().then(() => { if (currentView === 'map') renderMap(); });
        // Double rAF: wait for the browser to actually paint the div
        // before Leaflet measures its dimensions
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (!map) initMap();
            map.invalidateSize();
            loadAllThenRenderMap();
        }));
    } else if (view === 'gallery') {
        loadAllThenRenderGallery();
    } else if (view === 'clips') {
        loadAllThenRenderClips();
    } else if (view === 'stats') {
        loadAllThenRenderStats();
    } else if (view === 'feeders') {
        loadFeeders();
        startFeedersAutoRefresh();
    }
}

// ── Feeders status view ─────────────────────────────────
const FEEDER_OFFLINE_THRESHOLD_MS = 10 * 60 * 1000;
let allFeeders = [];
let feedersAutoRefreshTimer = null;
let feedersControlsBound = false;

function startFeedersAutoRefresh() {
    stopFeedersAutoRefresh();
    feedersAutoRefreshTimer = setInterval(() => {
        if (currentView === 'feeders' && !document.hidden) loadFeeders();
    }, 30000);
}

function stopFeedersAutoRefresh() {
    if (feedersAutoRefreshTimer) {
        clearInterval(feedersAutoRefreshTimer);
        feedersAutoRefreshTimer = null;
    }
}

function bindFeedersControls() {
    if (feedersControlsBound) return;
    feedersControlsBound = true;
    document.getElementById('feeders-search').addEventListener('input', renderFeeders);
    document.getElementById('feeders-status-filter').addEventListener('change', renderFeeders);
    document.getElementById('feeders-sort').addEventListener('change', renderFeeders);
}

async function loadFeeders() {
    const grid = document.getElementById('feeders-grid');
    if (!grid) return;   // tab markup not on page (stale cache); bail quietly
    bindFeedersControls();
    if (!allFeeders.length) {
        grid.innerHTML = '<div class="feeders-loading">Loading feeders…</div>';
    }
    try {
        const url = `${SUPABASE_URL}/rest/v1/feeder_status?select=*&order=display_name.asc&limit=1000`;
        const res = await fetch(url, {
            headers: sbHeaders(sbAuthed())
        });
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status}${body ? ' — ' + body.slice(0, 200) : ''}`);
        }
        allFeeders = await res.json();
        // Which feeders are offering live view right now (community-live.js). Not awaited: the
        // grid renders immediately and gains its "Watch live" buttons a moment later.
        if (typeof refreshLiveAvailability === 'function') refreshLiveAvailability(allFeeders);
        // Badge stats are fetched once per page load and shared with the
        // Stats leaderboard. Awaited (not fire-and-forget) so the cards
        // render with their badge strips already in place rather than
        // visibly reflowing a moment later. A failed/missing view resolves
        // rather than throwing, so feeders still render without badges.
        if (typeof ensureBadgeStats === 'function') await ensureBadgeStats();
        renderFeeders();
    } catch (err) {
        grid.innerHTML = `<div class="feed-error">Error loading feeders: ${esc(err.message)}</div>`;
    }
}

// The Feeders tab's Refresh button. Badges move on the scale of days, so
// the 30s auto-refresh reuses the cached evaluation; only an explicit
// refresh re-derives them.
function refreshFeedersAndBadges() {
    if (typeof invalidateBadgeStats === 'function') invalidateBadgeStats();
    loadFeeders();
}

function feederHeartbeat(f) {
    return f.last_heartbeat_at || null;
}

function feederAgeMs(f) {
    if (typeof f.seconds_since_heartbeat === 'number') return f.seconds_since_heartbeat * 1000;
    const hb = feederHeartbeat(f);
    if (!hb) return Infinity;
    const age = Date.now() - new Date(hb).getTime();
    return age >= 0 ? age : 0;
}

function feederIsOnline(f) {
    return feederAgeMs(f) < FEEDER_OFFLINE_THRESHOLD_MS;
}

function feederIsMonitoring(f) {
    if (!feederIsOnline(f)) return false;
    const s = (f.status || '').trim();
    return /^monitoring\b/i.test(s);
}

function feederState(f) {
    if (!feederIsOnline(f)) return 'offline';
    return feederIsMonitoring(f) ? 'monitoring' : 'idle';
}

function fmtFeederHeartbeat(f) {
    const hb = feederHeartbeat(f);
    if (!hb) return 'Never';
    const ageMs = feederAgeMs(f);
    if (!Number.isFinite(ageMs)) return 'Never';
    if (ageMs < 1000) return 'Just now';
    const sec = Math.floor(ageMs / 1000);
    if (sec < 60)  return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60)  return `${min} min${min === 1 ? '' : 's'} ago`;
    const hr  = Math.floor(min / 60);
    if (hr  < 24)  return `${hr} hour${hr === 1 ? '' : 's'} ago`;
    const day = Math.floor(hr / 24);
    if (day < 30)  return `${day} day${day === 1 ? '' : 's'} ago`;
    return new Date(hb).toLocaleDateString();
}

function renderFeeders() {
    const grid    = document.getElementById('feeders-grid');
    const summary = document.getElementById('feeders-summary');
    if (!grid) return;

    const search   = (document.getElementById('feeders-search')?.value || '').trim().toLowerCase();
    const statusFi = document.getElementById('feeders-status-filter')?.value || '';
    const sortBy   = document.getElementById('feeders-sort')?.value || 'status';

    // Respect the community scope. Both the summary counts and the grid have to
    // describe the selected community — scoping only the grid would leave "12
    // registered feeders" sitting above three cards.
    // Null when no community is selected (community-communities.js).
    const scopeIds = (typeof communityScopeFeederIds === 'function')
        ? communityScopeFeederIds()
        : null;
    const feeders = scopeIds
        ? allFeeders.filter(f => scopeIds.has(String(f.id || f.feeder_id)))
        : allFeeders;

    const monitoringCount = feeders.filter(feederIsMonitoring).length;
    const onlineCount     = feeders.filter(feederIsOnline).length;
    const idleCount       = onlineCount - monitoringCount;
    const offlineCount    = feeders.length - onlineCount;
    summary.innerHTML = feeders.length
        ? `<strong>${feeders.length}</strong> registered feeder${feeders.length === 1 ? '' : 's'}
           &nbsp;·&nbsp; <span class="feeder-status-dot monitoring"></span> ${monitoringCount} monitoring
           &nbsp;·&nbsp; <span class="feeder-status-dot idle"></span> ${idleCount} idle
           &nbsp;·&nbsp; <span class="feeder-status-dot offline"></span> ${offlineCount} offline`
        : '';

    let visible = feeders.filter(f => {
        const state = feederState(f);
        if (statusFi === 'monitoring' && state !== 'monitoring') return false;
        if (statusFi === 'idle'       && state !== 'idle')       return false;
        if (statusFi === 'online'     && state === 'offline')    return false;
        if (statusFi === 'offline'    && state !== 'offline')    return false;
        if (search) {
            const hay = [f.display_name, f.zip_code, f.status].filter(Boolean).join(' ').toLowerCase();
            if (!hay.includes(search)) return false;
        }
        return true;
    });

    if (sortBy === 'name') {
        visible.sort((a, b) => (a.display_name || '').localeCompare(b.display_name || ''));
    } else if (sortBy === 'recent') {
        visible.sort((a, b) => feederAgeMs(a) - feederAgeMs(b));
    } else {
        // status: monitoring first, then idle, then offline; tiebreak by smallest age
        const rank = { monitoring: 0, idle: 1, offline: 2 };
        visible.sort((a, b) => {
            const ra = rank[feederState(a)];
            const rb = rank[feederState(b)];
            if (ra !== rb) return ra - rb;
            return feederAgeMs(a) - feederAgeMs(b);
        });
    }

    if (!visible.length) {
        // Distinguish "this community has no feeders" from "your filters
        // exclude them all" — checking allFeeders here would say "no feeders
        // match your filters" for an empty community with no filters set.
        grid.innerHTML = feeders.length
            ? '<div class="feeders-empty">No feeders match your filters.</div>'
            : scopeIds
                ? '<div class="feeders-empty">No feeders have joined this community yet.</div>'
                : '<div class="feeders-empty">No feeders registered yet.</div>';
        return;
    }

    grid.innerHTML = visible.map(f => {
        const state = feederState(f);
        const stateClass = state;
        const stateLabel = state === 'monitoring' ? 'Monitoring'
                         : state === 'idle'       ? 'Idle'
                                                  : 'Offline';
        // The pill already says monitoring / idle / offline, so the feeder's own status text is only
        // worth a row when it says something else ("paused", "camera error", …).
        const statusRaw = (f.status || '').trim();
        const statusRow = statusRaw && !['monitoring', 'online', 'idle', 'offline'].includes(statusRaw.toLowerCase())
            ? `<div><dt>Status</dt><dd>${esc(statusRaw)}</dd></div>` : '';
        const hb = feederHeartbeat(f);
        const locationCell = renderFeederLocationCell(f);
        const fid = esc(f.id || f.feeder_id || '');
        const name = esc(f.display_name || 'Unnamed feeder');
        const modItems = isModLoggedIn() && (f.id || f.feeder_id) ? `
                    <button class="feeder-mod-merge" data-feeder-id="${fid}" data-feeder-name="${name}" onclick="openModMergeFeeder(this)">🔀 Merge into…</button>
                    <button class="feeder-mod-delete" data-feeder-id="${fid}" data-feeder-name="${name}" onclick="confirmModDeleteFeeder(this)">🗑️ Delete feeder</button>` : '';
        return `
        <div class="feeder-card ${stateClass}">
            <div class="feeder-card-header">
                <span class="feeder-status-dot ${stateClass}" aria-hidden="true"></span>
                <h3 class="feeder-name" title="${name}">${feederMarkByName(f.display_name)}${name}</h3>
                <span class="feeder-state-pill ${stateClass}">${stateLabel}</span>
            </div>
            <dl class="feeder-meta">
                ${statusRow}
                <div><dt>Location</dt><dd>${locationCell}</dd></div>
                <div><dt>Last seen</dt><dd title="${hb ? esc(new Date(hb).toLocaleString()) : ''}">${esc(fmtFeederHeartbeat(f))}</dd></div>
                <div><dt>Version</dt><dd class="feeder-version">${f.app_version ? esc(String(f.app_version).split('+')[0]) : '—'}</dd></div>
            </dl>
            ${typeof awardChipHtml === 'function' ? awardChipHtml(f.id || f.feeder_id) : ''}
            ${typeof feederBadgeStripHtml === 'function' ? feederBadgeStripHtml(f.id || f.feeder_id) : ''}
            <div class="feeder-actions">
                <div class="feeder-actions-main">
                    ${typeof liveButtonHtml === 'function' ? liveButtonHtml(f) : ''}
                    ${f.display_name ? `<button class="feeder-view-detections" data-feeder-name="${name}" onclick="viewFeederDetections(this)" title="View this feeder's detections">Detections →</button>` : ''}
                </div>
                <div class="feeder-actions-icons">
                    ${f.display_name ? `<button class="feeder-icon-btn feeder-copy-link" data-feeder-name="${name}" onclick="copyFeederDeepLink(this)" title="Copy a shareable link to this feeder" aria-label="Copy link">🔗</button>` : ''}
                    ${hasGps(f) ? `<button class="feeder-icon-btn feeder-show-on-map" data-feeder-id="${esc(f.feeder_id || f.id || f.display_name || '')}" data-feeder-lat="${(+f.latitude).toFixed(6)}" data-feeder-lng="${(+f.longitude).toFixed(6)}" data-feeder-name="${name}" onclick="showFeederOnMap(this)" title="Show on map" aria-label="Show on map">🗺️</button>` : ''}
                    ${modItems ? `<details class="feeder-more">
                        <summary class="feeder-icon-btn" title="Moderator actions" aria-label="Moderator actions">⋯</summary>
                        <div class="feeder-more-menu">${modItems}
                        </div>
                    </details>` : ''}
                </div>
            </div>
        </div>`;
    }).join('');
}

function renderFeederLocationCell(f) {
    if (hasGps(f)) {
        const lat = +f.latitude, lng = +f.longitude;
        const url = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}&zoom=14#map=14/${lat}/${lng}`;
        return `<a href="${url}" target="_blank" rel="noopener" title="Open on OpenStreetMap">📍 ${fmtLatLng(lat, lng, 4)}</a>`;
    }
    if (f.zip_code) return `📮 ${esc(f.zip_code)}`;
    return '—';
}

function showFeederOnMap(btn) {
    const lat = parseFloat(btn?.dataset?.feederLat);
    const lng = parseFloat(btn?.dataset?.feederLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const mapTab = Array.from(document.querySelectorAll('.view-tab'))
        .find(b => /switchView\('map'/.test(b.getAttribute('onclick') || ''));
    if (mapTab) switchView('map', mapTab);
    requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!map) initMap();
        map.invalidateSize();
        map.setView([lat, lng], 13);
        if (typeof renderMap === 'function') renderMap();
    }));
}

function viewFeederDetections(btn) {
    // Read the name from a data attribute (not interpolated into the
    // onclick string) so feeder names containing quotes don't break
    // the click handler.
    const displayName = btn && btn.dataset ? btn.dataset.feederName : '';
    if (!displayName) return;

    const sel = document.getElementById('feeder-filter');
    if (sel) {
        // The Feed's feeder dropdown is populated from recent detection
        // data; a feeder with no detections in the active period won't
        // have an <option>, and assigning value would silently no-op
        // (leaving any previous selection in place — i.e. "wrong feeder").
        // Inject the option if it isn't already there.
        const exists = Array.from(sel.options).some(o => o.value === displayName);
        if (!exists) {
            const opt = document.createElement('option');
            opt.value = displayName;
            opt.textContent = displayName;
            sel.appendChild(opt);
        }
        sel.value = displayName;
    }

    const feedTab = Array.from(document.querySelectorAll('.view-tab'))
        .find(b => /switchView\('feed'/.test(b.getAttribute('onclick') || ''));
    if (feedTab) switchView('feed', feedTab);
    refilter();
}

// ── Deep-link support ────────────────────────────────────
// Shareable links to a specific feeder's view. Two halves:
//
//   read:  on the first loadFeed completion, if URL has ?feeder=Name
//          (decoded), switch to the Feed view pre-filtered to that
//          feeder — same end-state as clicking the feeder card's
//          "View detections →" button.
//   write: whenever the user changes the feeder filter manually we
//          mirror the choice into the URL with history.replaceState
//          (no new history entry per keystroke), so the address bar
//          is always copy-pasteable as a deep link.
let deepLinkApplied = false;

function applyDeepLinkParams() {
    if (deepLinkApplied) return;
    deepLinkApplied = true;
    try {
        const params = new URLSearchParams(location.search);
        const feeder = params.get('feeder');
        if (feeder) {
            // viewFeederDetections handles the dropdown (injecting the
            // option if it isn't there yet because feed data hasn't loaded
            // every feeder's name), the view switch, and the refilter. We
            // synthesize the {dataset} object it expects so we don't have
            // to duplicate any of that logic here.
            viewFeederDetections({ dataset: { feederName: feeder } });
        }
    } catch { /* malformed URL — ignore */ }
}

/** Update ?feeder=… in the URL bar without pushing a new history entry. */
function syncFeederFilterToUrl(displayName) {
    try {
        const url = new URL(location.href);
        if (displayName) url.searchParams.set('feeder', displayName);
        else             url.searchParams.delete('feeder');
        history.replaceState(null, '', url.toString());
    } catch { /* ignore */ }
}

/**
 * Copy a deep-link to this feeder to the clipboard. Invoked from the
 * "🔗 Copy link" button on each feeder card. Falls back to a prompt() so
 * older browsers / non-secure contexts can still grab the URL manually.
 */
function copyFeederDeepLink(btn) {
    const displayName = btn && btn.dataset ? btn.dataset.feederName : '';
    if (!displayName) return;
    const url = new URL(location.href);
    url.searchParams.set('feeder', displayName);
    const link = url.toString();
    const showOk = () => { if (typeof showToast === 'function') showToast(`Link to "${displayName}" copied.`); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(showOk, () => prompt('Copy link', link));
    } else {
        prompt('Copy link', link);
    }
}

// ── Stats ────────────────────────────────────────────────
let activeStatsTab = 'life-list';

function stopLikesPoll() {
    clearInterval(likesPollInterval);
    likesPollInterval = null;
    clearTimeout(likesResortTimer);
    likesResortTimer = null;
}

// Auto-poll disabled: it caused a visible refresh flash every few seconds.
// The Likes panel now only updates in response to user actions (clicking a
// reaction triggers the debounced animated re-sort), switching to the
// Likes tab, or feed auto-refresh routing through resortLikesPanel below.
function startLikesPoll() { /* no-op */ }

async function renderFullStats() {
    renderStats();
    if (activeStatsTab === 'calendar') renderCalendar();
    if (activeStatsTab === 'records')  renderRecords();
    if (activeStatsTab === 'pairs')    renderPairs();
    if (activeStatsTab === 'compare')  renderCompare();
    if (activeStatsTab === 'trend')    renderTrend();
    if (activeStatsTab === 'likes') {
        // Surgical update only — avoids the "Loading reaction data…" flash
        // that renderLikesPanel would cause. If the panel hasn't been
        // rendered yet (no tbody), fall back to a full render.
        const panel = document.getElementById('stats-likes');
        if (panel && panel.querySelector('tbody')) {
            await resortLikesPanel();
        } else {
            await renderLikesPanel();
        }
    }
}

function switchStatsTab(tabName, btn) {
    activeStatsTab = tabName;
    document.querySelectorAll('.stats-tab').forEach(t => { t.classList.remove('active'); t.setAttribute('aria-selected', 'false'); });
    btn.classList.add('active');
    btn.setAttribute('aria-selected', 'true');
    // On mobile, scroll the active tab into view
    btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    document.querySelectorAll('.stats-panel').forEach(p => p.style.display = 'none');
    document.getElementById('stats-' + tabName).style.display = '';
    if (tabName === 'calendar') renderCalendar();
    if (tabName === 'records')  renderRecords();
    if (tabName === 'pairs')    renderPairs();
    if (tabName === 'compare')  renderCompare();
    if (tabName === 'trend')    renderTrend();
    if (tabName === 'likes') {
        renderLikesPanel();
    } else {
        stopLikesPoll();
    }
}

function fmtHour(h) {
    if (h === 0)  return '12am';
    if (h < 12)   return h + 'am';
    if (h === 12) return '12pm';
    return (h - 12) + 'pm';
}

// detected_at is stored as a UTC ISO string. For viewer-facing day/hour buckets
// (Records, Trend, Pairs, Leaderboard streaks, Bird of the Day) we want the
// viewer's local day, not the UTC day — otherwise evening sightings get
// attributed to "tomorrow" and the busiest-hour label is off by the viewer's
// UTC offset. The Calendar tab deliberately stays in UTC (see comment there).
function localDayKey(iso) {
    const d = new Date(iso);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}
function localHourKey(iso) {
    const d = new Date(iso);
    return localDayKey(iso) + ' ' + String(d.getHours()).padStart(2, '0');
}
function localDayKeyFromDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

// Pulls the entire filtered period into memory. Only the paths that genuinely
// need it should call this — see hasClientOnlyFilter().
//
// This used to page serially at 60 rows a time: 9,376 rows meant 156 round
// trips at ~165ms each, 27 seconds, and it called deduplicateDetections() on a
// growing array inside the loop for an O(n^2) finish. Now it asks for the exact
// count once, then fetches 1000-row pages concurrently and dedupes once.
async function loadAllDetections() {
    if (feedExhausted) return;
    try {
        // First page doubles as the count probe.
        const first = await fetchDetectionPage(0, BULK_PAGE_SIZE, true);
        const total = first.total;
        let rows = first.rows;

        // `complete` gates feedExhausted. Marking the set exhausted when it
        // isn't is the dangerous failure here: infinite scroll stops, and stats
        // and gallery quietly describe a subset as if it were everything.
        let complete = true;
        if (total !== null) {
            serverTotal = total;
            const pages = Math.ceil(total / BULK_PAGE_SIZE) - 1;   // page 0 is done
            if (pages > 0) {
                const rest = await mapConcurrent(pages, BULK_CONCURRENCY, async i => {
                    try {
                        const { rows: r } = await fetchDetectionPage((i + 1) * BULK_PAGE_SIZE, BULK_PAGE_SIZE, false);
                        return r;
                    } catch (e) { return null; }   // null, not [] — a hole, not an empty page
                });
                if (rest.some(r => r === null)) complete = false;
                rows = rows.concat(...rest.filter(Boolean));
            }
        } else {
            // No Content-Range to plan from. Fall back to sequential paging
            // rather than trusting page 0 to be the whole set.
            let offset = rows.length;
            while (rows.length && offset % BULK_PAGE_SIZE === 0) {
                const { rows: r } = await fetchDetectionPage(offset, BULK_PAGE_SIZE, false);
                rows = rows.concat(r);
                offset += r.length;
                if (r.length < BULK_PAGE_SIZE) break;
            }
        }

        // Replace rather than append. We re-fetch the ~60 rows already held,
        // which costs nothing, and it keeps us clear of the offset arithmetic
        // that partial-page starts would otherwise require.
        allDetections = rows;
        deduplicateDetections();
        if (oldestFirst()) sortNewestFirst();
        feedOffset = allDetections.length;
        feedExhausted = complete;
    } catch (e) {
        return;   // keep whatever we already had rather than blanking the feed
    }
    // Private feeders' media arrives as private:// markers; exchange them for
    // signed URLs before any view renders (community-communities.js).
    if (typeof signPrivateMedia === 'function') await signPrivateMedia(allDetections);
}

async function loadAllThenRenderStats() {
    await loadAllDetections();
    // The Leaderboard sub-tab carries badge columns, so the (cached,
    // page-lifetime) badge evaluation has to be in hand before the table
    // is built. Resolves even when the view is missing, in which case the
    // badge columns are simply omitted.
    if (typeof ensureBadgeStats === 'function') await ensureBadgeStats();
    renderFullStats();
}

function renderStats() {
    if (currentView !== 'stats') return;
    // Every Stats tab (here, Trend, Calendar, Records, Pairs) counts birds only: see
    // isBirdDetection, and countsInStats. The feed, map, gallery and CSV export still include visitors.
    const visible = applyClientFilters(allDetections).filter(countsInStats);
    const total   = visible.length;

    // ── Month-over-month helpers ──────────────────────────
    const now        = new Date();
    const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString();
    const lastMonthEnd   = thisMonthStart;

    const thisMo = applyClientFilters(allDetections).filter(countsInStats).filter(d => d.detected_at >= thisMonthStart);
    const lastMo = applyClientFilters(allDetections).filter(countsInStats).filter(d => d.detected_at >= lastMonthStart && d.detected_at < lastMonthEnd);

    function momDelta(curr, prev) {
        if (!prev) return '';
        const pct = Math.round(((curr - prev) / prev) * 100);
        if (pct === 0) return '';
        const arrow = pct > 0 ? '↑' : '↓';
        const color = pct > 0 ? '#2d5a3d' : '#c62828';
        return `<span style="font-size:0.7rem;color:${color};display:block;margin-top:2px;">${arrow}${Math.abs(pct)}% vs last month</span>`;
    }

    // ── Summary KPIs ─────────────────────────────────────
    const uniqueSpecies = new Set(visible.map(d => d.species).filter(Boolean));
    // Count distinct locations: GPS bucketed to ~1.1mi cells, else zip
    const uniqueLocations = new Set(visible.map(d => {
        if (hasGps(d)) {
            const lat = Math.round((+d.latitude) / 0.02) * 0.02;
            const lng = Math.round((+d.longitude) / 0.02) * 0.02;
            return `gps:${lat.toFixed(2)},${lng.toFixed(2)}`;
        }
        return d.zip_code ? `zip:${d.zip_code}` : null;
    }).filter(Boolean));
    const uniqueZips = uniqueLocations;  // legacy alias used below
    const withTemp      = visible.filter(d => d.temperature != null);
    const avgTemp       = withTemp.length
        ? (withTemp.reduce((s, d) => s + d.temperature, 0) / withTemp.length).toFixed(1)
        : null;

    const thisTotal   = thisMo.length;
    const lastTotal   = lastMo.length;
    const thisSpecies = new Set(thisMo.map(d => d.species).filter(Boolean)).size;
    const lastSpecies = new Set(lastMo.map(d => d.species).filter(Boolean)).size;

    document.getElementById('stats-summary').innerHTML = `
        <div class="stats-kpi-row">
            <div class="stats-kpi">
                <div class="stats-kpi-value" id="kpi-total">0</div>
                <div class="stats-kpi-label">Total Detections</div>
                ${momDelta(thisTotal, lastTotal)}
            </div>
            <div class="stats-kpi">
                <div class="stats-kpi-value" id="kpi-species">0</div>
                <div class="stats-kpi-label">Species Seen</div>
                ${momDelta(thisSpecies, lastSpecies)}
            </div>
            <div class="stats-kpi">
                <div class="stats-kpi-value" id="kpi-locations">0</div>
                <div class="stats-kpi-label">Locations</div>
            </div>
            ${avgTemp !== null ? `<div class="stats-kpi">
                <div class="stats-kpi-value" id="kpi-temp">0</div>
                <div class="stats-kpi-label">Avg Temperature</div>
            </div>` : ''}
        </div>`;

    // Animate KPI values
    animateCount(document.getElementById('kpi-total'),     total);
    animateCount(document.getElementById('kpi-species'),   uniqueSpecies.size);
    animateCount(document.getElementById('kpi-locations'), uniqueZips.size);
    if (avgTemp !== null) {
        const tempEl = document.getElementById('kpi-temp');
        if (tempEl) {
            animateCount(tempEl, parseFloat(avgTemp));
            setTimeout(() => { if (tempEl) tempEl.textContent = avgTemp + '°F'; }, 700);
        }
    }

    // ── Life List ─────────────────────────────────────────
    const spMap = {};
    visible.forEach(d => {
        const sp = d.species || 'Unknown';
        if (!spMap[sp]) spMap[sp] = { count: 0, hours: new Array(24).fill(0), rarity: '' };
        spMap[sp].count++;
        spMap[sp].hours[new Date(d.detected_at).getHours()]++;
        if (!spMap[sp].rarity && d.rarity) spMap[sp].rarity = d.rarity;
    });

    const maxCount = Math.max(...Object.values(spMap).map(s => s.count), 1);
    const lifeList = Object.entries(spMap)
        .map(([name, data]) => ({
            name,
            count: data.count,
            pct: total > 0 ? ((data.count / total) * 100).toFixed(1) : '0.0',
            peakHour: data.hours.indexOf(Math.max(...data.hours)),
            rarity: data.rarity,
        }))
        .sort((a, b) => b.count - a.count);

    // HTML-attribute escaper used by every chart block in this function. Wraps a value
    // intended for an attribute that uses either single- OR double-quote delimiters.
    function escAttr(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // ── Rarity mix (stacked bar at top of Life List) ──────
    // Each rarity bucket is split into species sub-segments colored from speciesColor() so the
    // hover surfaces "Rare: Northern Cardinal — 12" instead of just the rarity total. The first
    // segment of every rarity group is tagged --group-start so the CSS can drop a thin divider.
    const RARITY_ORDER = [
        { key: 'Very Rare', cls: 'very-rare', color: '#c62828' },
        { key: 'Rare',      cls: 'rare',      color: '#e65100' },
        { key: 'Uncommon',  cls: 'uncommon',  color: '#9e9e9e' },
        { key: 'Common',    cls: 'common',    color: '#2e7d32' },
    ];
    const rarityCounts = {};
    const raritySpecies = {}; // rarity → { species: count }
    visible.forEach(d => {
        const r = d.rarity || 'Unknown';
        const sp = d.species || 'Unknown';
        rarityCounts[r] = (rarityCounts[r] || 0) + 1;
        if (!raritySpecies[r]) raritySpecies[r] = Object.create(null);
        raritySpecies[r][sp] = (raritySpecies[r][sp] || 0) + 1;
    });
    const rarityTotal = Object.values(rarityCounts).reduce((a, b) => a + b, 0);
    const rarityMixHtml = rarityTotal === 0 ? '' : (() => {
        // One row per rarity, each row's track split into species sub-segments — mirrors the
        // server's Stats "Rarity composition" panel. Each track is 100% width within its row so
        // species segments read as "what makes up this rarity" rather than "rarity vs rarity"
        // (the head label already carries the absolute count and % of the grand total).
        const ROW_ORDER = [
            { key: 'Very Rare', cls: 'very-rare' },
            { key: 'Rare',      cls: 'rare'      },
            { key: 'Uncommon',  cls: 'uncommon'  },
            { key: 'Common',    cls: 'common'    },
            { key: 'Unknown',   cls: 'unknown'   },
        ];
        const presentRows = ROW_ORDER.filter(r => rarityCounts[r.key] > 0);
        // Scale each rarity's stack width to the heaviest rarity in the window so the bars share
        // a single horizontal scale — Very Rare with 4 detections reads as a short bar next to
        // Common with 400, instead of every track filling its row regardless of count.
        const maxRarityCount = Math.max(...presentRows.map(r => rarityCounts[r.key]), 1);

        // Per-row bucket data — hovering the head / empty track area falls back to a full
        // species summary for that rarity (top 8 + Other), same pattern as the Activity bars.
        const buckets = presentRows.map(r => {
            const c = rarityCounts[r.key];
            const pct = ((c / rarityTotal) * 100).toFixed(1);
            return {
                title: `${r.key} — ${c.toLocaleString()} detection${c === 1 ? '' : 's'} (${pct}% of total)`,
                rows: bucketSpeciesRows(raritySpecies[r.key] || {}, c, 8)
            };
        });

        const rowsHtml = presentRows.map((r, i) => {
            const c = rarityCounts[r.key];
            const pct = ((c / rarityTotal) * 100).toFixed(1);
            // Build species sub-segments inside a full-width stack — flex:count proportional to
            // each species' contribution within this rarity. Sorted heaviest → lightest so the
            // dominant bird in this rarity reads first.
            const map = raritySpecies[r.key] || {};
            const sorted = Object.entries(map).sort((a, b) => b[1] - a[1]);
            const segs = sorted.map(([sp, n], idx) => {
                const fill = sp === 'Unknown' ? '#c8c4bd' : speciesColor(sp);
                const startCls = idx === 0 ? '' : ' bar-seg--group';
                const tip = `${r.key}: ${sp} — ${n.toLocaleString()}`;
                // data-bw-species lets the document-level click delegate (below) drive the
                // Activity-tab diurnal picker. Unknown is excluded — it's a catch-all bucket,
                // not a single species to pin in the picker.
                const speciesAttr = sp === 'Unknown' ? '' : ` data-bw-species="${escAttr(sp)}"`;
                return `<div class="bar-seg${startCls}"${speciesAttr} style="flex:${n} 0 0;background:${fill};"
                             data-bw-tip="${escAttr(tip)}"></div>`;
            }).join('');
            return `
                <div class="bar-row rarity-row" data-bw-bucket="${i}">
                    <div class="rarity-row-head">
                        <span class="rarity-badge rarity-${r.cls}">${r.key}</span>
                        <span class="rarity-row-count">${c.toLocaleString()} <span class="rarity-row-pct">${pct}%</span></span>
                    </div>
                    <div class="bar-track"><div class="bar-stack" style="width:${((c / maxRarityCount) * 100).toFixed(2)}%;">${segs}</div></div>
                </div>`;
        }).join('');

        return `
            <div class="rarity-mix-wrap">
                <div class="stats-section-title" style="margin-bottom:0.5rem;">Rarity Mix</div>
                <div class="rarity-mix-rows bar-chart-h" data-bw-chart="bars-h" data-bw-buckets='${escAttr(JSON.stringify(buckets))}'>${rowsHtml}</div>
            </div>`;
    })();

    document.getElementById('stats-life-list').innerHTML = lifeList.length === 0
        ? '<div class="feed-empty">No data for the current filters.</div>'
        : `${rarityMixHtml}<table class="stats-table">
            <thead><tr>
                <th class="stats-rank">#</th><th>Species</th><th class="stats-count">Detections</th>
                <th class="stats-pct">% of Total</th><th class="stats-peak">Peak Hour</th><th></th>
            </tr></thead>
            <tbody>${lifeList.map((s, i) => `
                <tr>
                    <td class="stats-rank">${i + 1}</td>
                    <td class="stats-species-name">${esc(s.name)}${s.rarity
                        ? ` <span class="rarity-badge rarity-${s.rarity.toLowerCase().replace(/\s+/g,'-')}">${esc(s.rarity)}</span>`
                        : ''}</td>
                    <td class="stats-count">${s.count.toLocaleString()}</td>
                    <td class="stats-pct">
                        <span class="pct-bar-wrap"><span class="pct-bar" style="width:${(s.count/maxCount*100).toFixed(1)}%"></span></span>
                        ${s.pct}%
                    </td>
                    <td class="stats-peak">${fmtHour(s.peakHour)}</td>
                    <td><button class="stats-view-btn" data-species="${esc(s.name)}" onclick="filterBySpecies(this)">View</button></td>
                </tr>`).join('')}
            </tbody>
        </table>`;

    // ── Hourly & Daily Activity ───────────────────────────
    const hourCounts = new Array(24).fill(0);
    const dayCounts  = new Array(7).fill(0);
    // Per-species breakdowns powering the hover tooltips on each bar — { hour|dow: { species: count } }.
    const hourSpecies = Array.from({ length: 24 }, () => Object.create(null));
    const daySpecies  = Array.from({ length: 7  }, () => Object.create(null));
    visible.forEach(d => {
        const dt = new Date(d.detected_at);
        const sp = d.species || 'Unknown';
        const h = dt.getHours();
        const dw = dt.getDay();
        hourCounts[h]++;
        dayCounts[dw]++;
        hourSpecies[h][sp] = (hourSpecies[h][sp] || 0) + 1;
        daySpecies[dw][sp] = (daySpecies[dw][sp] || 0) + 1;
    });
    const maxHour = Math.max(...hourCounts, 1);
    const maxDay  = Math.max(...dayCounts,  1);
    const DAY_NAMES_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const DAY_NAMES      = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    // Cache per-species hour buckets for the picker below (reuses spMap.hours)
    window._activitySpMap = spMap;

    // Species picker: default to the current species filter if set, otherwise the top species
    const activitySpeciesList = Object.entries(spMap)
        .sort((a, b) => b[1].count - a[1].count)
        .map(e => e[0]);
    const prevPick = document.getElementById('activity-species-pick')?.value;
    const defaultPick = activitySpeciesList.includes(prevPick)
        ? prevPick
        : (activitySpeciesList.includes(selectedSpecies) ? selectedSpecies : (activitySpeciesList[0] || ''));

    // Top-N + "Other" rolling tooltip rows for a per-bucket species breakdown. Picks the heaviest
    // contributors so a busy hour reads as the actual mix, not a wall of single-detection rows.
    function bucketSpeciesRows(speciesMap, total, topN) {
        const entries = Object.entries(speciesMap).sort((a, b) => b[1] - a[1]);
        const rows = entries.slice(0, topN).map(([sp, c]) => ({
            species: sp,
            color: speciesColor(sp),
            count: c
        }));
        const shown = rows.reduce((s, r) => s + r.count, 0);
        if (total > shown) rows.push({ species: 'Other', color: '#7a8694', count: total - shown });
        return rows;
    }

    // Render the species-stacked inner of a horizontal bar: a flex container whose total width is
    // `(total/scaleMax)*100%`, sliced into colored segments proportional to per-species count.
    // Each segment carries its own data-bw-tip so hovering one names exactly that bird; the
    // surrounding .bar-row keeps its data-bw-bucket as a fallback for hovering the label / count
    // area. Top-N + "Other" lump matches the rest of the page so stacks stay readable even when a
    // bucket has 20+ species.
    function stackedTrack(speciesMap, total, scaleMax, tipFor, topN = 8) {
        if (total === 0) return '<div class="bar-stack" style="width:0;"></div>';
        const entries = Object.entries(speciesMap).sort((a, b) => b[1] - a[1]);
        const top = entries.slice(0, topN);
        const shownSum = top.reduce((s, [, c]) => s + c, 0);
        const otherCount = total - shownSum;
        const widthPct = (total / scaleMax) * 100;
        // data-bw-species is the raw species name (no formatting) — the document-level click
        // delegate below uses it to drive the Activity-tab diurnal picker without parsing tooltip
        // text. Other / Unknown / pseudo-buckets are emitted without the attribute so they don't
        // get the clickable cursor.
        const segs = top.map(([sp, c], i) => {
            const tip = tipFor(sp, c);
            const startCls = i === 0 ? '' : ' bar-seg--group';
            return `<div class="bar-seg${startCls}" data-bw-species="${escAttr(sp)}"
                         style="flex:${c} 0 0;background:${speciesColor(sp)};"
                         data-bw-tip="${escAttr(tip)}"></div>`;
        }).join('');
        const otherSeg = otherCount > 0
            ? `<div class="bar-seg bar-seg--group bar-seg--other" style="flex:${otherCount} 0 0;background:#7a8694;"
                    data-bw-tip="${escAttr(tipFor('Other', otherCount))}"></div>`
            : '';
        return `<div class="bar-stack" style="width:${widthPct.toFixed(2)}%;">${segs}${otherSeg}</div>`;
    }

    // Both bar lists stay in calendar order — hours 12am → 11pm, days Sun → Sat. An
    // activity-by-time chart only reads as a rhythm if the axis is time, and this matches the
    // per-species diurnal chart below. We still bind each entry to its original index so
    // hourSpecies / daySpecies resolve correctly when we render the stacked segments below.
    const hourOrdered = hourCounts.map((c, h) => ({ c, h }));
    const dayOrdered  = dayCounts.map((c, d) => ({ c, d }));

    const hourBuckets = hourOrdered.map(({ c, h }) => ({
        title: `${fmtHour(h)} — ${c} detection${c === 1 ? '' : 's'}`,
        rows: bucketSpeciesRows(hourSpecies[h], c, 8)
    }));
    const dayBuckets = dayOrdered.map(({ c, d }) => ({
        title: `${DAY_NAMES_FULL[d]} — ${c} detection${c === 1 ? '' : 's'}`,
        rows: bucketSpeciesRows(daySpecies[d], c, 8)
    }));

    document.getElementById('stats-activity').innerHTML = `
        <div class="stats-section-title">Detections by Hour of Day</div>
        <div class="bar-chart-h" data-bw-chart="bars-h" data-bw-buckets='${escAttr(JSON.stringify(hourBuckets))}'>${hourOrdered.map(({ c, h }, i) => `
            <div class="bar-row" data-bw-bucket="${i}">
                <div class="bar-label">${fmtHour(h)}</div>
                <div class="bar-track">${stackedTrack(hourSpecies[h], c, maxHour, (sp, n) => `${sp} — ${n.toLocaleString()} at ${fmtHour(h)}`)}</div>
                <div class="bar-value">${c}</div>
            </div>`).join('')}
        </div>
        <div class="chart-axis-title" style="text-align:center;color:var(--color-gray-500);font-size:0.72rem;margin-top:0.35rem;">Hour of day (local)</div>
        <div class="stats-section-title" style="margin-top:2rem;">Detections by Day of Week</div>
        <div class="bar-chart-h" data-bw-chart="bars-h" data-bw-buckets='${escAttr(JSON.stringify(dayBuckets))}'>${dayOrdered.map(({ c, d }, i) => `
            <div class="bar-row" data-bw-bucket="${i}">
                <div class="bar-label">${DAY_NAMES[d]}</div>
                <div class="bar-track">${stackedTrack(daySpecies[d], c, maxDay, (sp, n) => `${sp} — ${n.toLocaleString()} on ${DAY_NAMES_FULL[d]}`)}</div>
                <div class="bar-value">${c}</div>
            </div>`).join('')}
        </div>
        <div class="chart-axis-title" style="text-align:center;color:var(--color-gray-500);font-size:0.72rem;margin-top:0.35rem;">Day of week</div>
        ${activitySpeciesList.length > 0 ? `
        <div class="stats-section-title" style="margin-top:2rem;display:flex;flex-wrap:wrap;align-items:center;gap:0.75rem;">
            <span>Diurnal Pattern by Species</span>
            <select id="activity-species-pick" class="filter-select" style="font-size:0.8rem;"
                    onchange="renderActivitySpeciesChart()">
                ${activitySpeciesList.map(sp => `
                    <option value="${esc(sp)}"${sp === defaultPick ? ' selected' : ''}>${esc(sp)}</option>`).join('')}
            </select>
        </div>
        <div id="activity-species-chart"></div>` : ''}`;

    if (activitySpeciesList.length > 0) renderActivitySpeciesChart();

    // ── Hotspots ──────────────────────────────────────────
    // Group by feeder display name when present (since each feeder has its
    // own GPS), then bucket GPS-only detections to ~1.1mi cells, and finally
    // fall back to zip code for legacy data.
    const hotspotStats = {};
    function ensureBucket(key, label, sample) {
        if (!hotspotStats[key]) {
            hotspotStats[key] = {
                key, label,
                count: 0, species: new Set(),
                lat: sample?.lat ?? null,
                lng: sample?.lng ?? null,
                kind: sample?.kind || 'unknown',
            };
        }
        return hotspotStats[key];
    }
    visible.forEach(d => {
        let bucket;
        const feederName = d.feeders?.display_name;
        if (feederName) {
            bucket = ensureBucket(`feeder:${feederName}`, `🪺 ${feederName}`, {
                lat: hasGps(d) ? +d.latitude : null,
                lng: hasGps(d) ? +d.longitude : null,
                kind: 'feeder',
            });
        } else if (hasGps(d)) {
            // Bucket to ~0.02° (~1.1 mi) cells so nearby GPS detections cluster
            const lat = +d.latitude, lng = +d.longitude;
            const cellLat = Math.round(lat / 0.02) * 0.02;
            const cellLng = Math.round(lng / 0.02) * 0.02;
            const key = `gps:${cellLat.toFixed(2)},${cellLng.toFixed(2)}`;
            bucket = ensureBucket(key, `📍 ${fmtLatLng(cellLat, cellLng, 2)}`, { lat: cellLat, lng: cellLng, kind: 'gps' });
        } else if (d.zip_code) {
            bucket = ensureBucket(`zip:${d.zip_code}`, `📮 ${d.zip_code}`, { kind: 'zip' });
        } else {
            return;
        }
        bucket.count++;
        if (d.species) bucket.species.add(d.species);
    });

    const hotspots = Object.values(hotspotStats)
        .map(h => ({ ...h, species: h.species.size }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 25);
    const maxHot = Math.max(...hotspots.map(h => h.count), 1);

    document.getElementById('stats-hotspots').innerHTML = hotspots.length === 0
        ? '<div class="feed-empty">No location data for the current filters.</div>'
        : `<table class="stats-table">
            <thead><tr>
                <th class="stats-rank">#</th><th>Location</th><th class="stats-count">Detections</th>
                <th class="stats-pct">% of Total</th><th class="stats-count">Unique Species</th>
            </tr></thead>
            <tbody>${hotspots.map((h, i) => {
                const mapLink = (h.lat != null && h.lng != null)
                    ? ` <a href="https://www.openstreetmap.org/?mlat=${h.lat}&mlon=${h.lng}&zoom=12#map=12/${h.lat}/${h.lng}" target="_blank" rel="noopener" title="Open on OpenStreetMap" style="font-size:0.8em;text-decoration:none;">🗺️</a>`
                    : '';
                return `
                <tr>
                    <td class="stats-rank">${i + 1}</td>
                    <td class="stats-species-name">${esc(h.label)}${mapLink}</td>
                    <td class="stats-count">${h.count.toLocaleString()}</td>
                    <td class="stats-pct">
                        <span class="pct-bar-wrap"><span class="pct-bar" style="width:${(h.count/maxHot*100).toFixed(1)}%"></span></span>
                        ${total > 0 ? ((h.count/total)*100).toFixed(1) : '0.0'}%
                    </td>
                    <td class="stats-count">${h.species}</td>
                </tr>`;
            }).join('')}
            </tbody>
        </table>`;

    // ── Temperature ───────────────────────────────────────
    const TEMP_RANGES = [
        { label: 'Below 32°F', min: -Infinity, max: 32,       count: 0, species: new Set(), spCounts: {} },
        { label: '32 – 50°F',  min: 32,        max: 50,       count: 0, species: new Set(), spCounts: {} },
        { label: '50 – 70°F',  min: 50,        max: 70,       count: 0, species: new Set(), spCounts: {} },
        { label: '70 – 85°F',  min: 70,        max: 85,       count: 0, species: new Set(), spCounts: {} },
        { label: 'Above 85°F', min: 85,        max: Infinity, count: 0, species: new Set(), spCounts: {} },
    ];
    let tempTotal = 0;
    visible.forEach(d => {
        if (d.temperature == null) return;
        tempTotal++;
        const r = TEMP_RANGES.find(r => d.temperature >= r.min && d.temperature < r.max);
        if (r) {
            r.count++;
            if (d.species) {
                r.species.add(d.species);
                r.spCounts[d.species] = (r.spCounts[d.species] || 0) + 1;
            }
        }
    });
    const maxTemp = Math.max(...TEMP_RANGES.map(r => r.count), 1);

    const topSpFor = r => Object.entries(r.spCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([sp, c]) => `<span class="temp-topsp-chip">${esc(sp)} <span class="temp-topsp-count">${c}</span></span>`)
        .join('');

    // Stack each temperature range by species so the bar reads as "who shows up in the cold,
    // who shows up in the heat". Bars are sorted heaviest → lightest so the dominant band reads
    // first regardless of where it sits on the temperature scale. The species table below keeps
    // the natural cold → hot order so it still reads as a weather scan.
    const tempRangesSorted = TEMP_RANGES.slice().sort((a, b) => b.count - a.count);
    const tempBuckets = tempRangesSorted.map(r => ({
        title: `${r.label} — ${r.count.toLocaleString()} detection${r.count === 1 ? '' : 's'} · ${r.species.size} species`,
        rows: bucketSpeciesRows(r.spCounts, r.count, 8)
    }));
    document.getElementById('stats-temperature').innerHTML = tempTotal === 0
        ? '<div class="feed-empty">No temperature data for the current filters.</div>'
        : `<div class="stats-section-title">Detections by Temperature Range</div>
           <div class="bar-chart-h" data-bw-chart="bars-h" data-bw-buckets='${escAttr(JSON.stringify(tempBuckets))}'>${tempRangesSorted.map((r, i) => `
               <div class="bar-row" data-bw-bucket="${i}">
                   <div class="bar-label-wide">${r.label}</div>
                   <div class="bar-track">${stackedTrack(r.spCounts, r.count, maxTemp, (sp, n) => `${sp} — ${n.toLocaleString()} in ${r.label}`)}</div>
                   <div class="bar-value">${r.count} <span class="bar-sub">${r.species.size} sp.</span></div>
               </div>`).join('')}
           </div>
           <div class="stats-section-title" style="margin-top:2rem;">Top Species by Temperature Band</div>
           <table class="stats-table temp-topsp-table">
               <thead><tr><th>Temperature</th><th>Top 3 Species</th></tr></thead>
               <tbody>${TEMP_RANGES.filter(r => r.count > 0).map(r => `
                   <tr>
                       <td class="stats-species-name" style="white-space:nowrap;">${r.label}</td>
                       <td>${topSpFor(r) || '<span style="color:var(--color-gray-500);">—</span>'}</td>
                   </tr>`).join('')}
               </tbody>
           </table>`;

    // ── Leaderboard ───────────────────────────────────────
    const feederStats = {};
    visible.forEach(d => {
        const name = d.feeders?.display_name;
        if (!name) return;
        if (!feederStats[name]) feederStats[name] = { count: 0, species: new Set(), rareCount: 0, days: new Set() };
        feederStats[name].count++;
        if (d.species) feederStats[name].species.add(d.species);
        if (d.rarity === 'Rare' || d.rarity === 'Very Rare') feederStats[name].rareCount++;
        feederStats[name].days.add(localDayKey(d.detected_at));
    });

    function calcStreak(daysSet) {
        const sorted = [...daysSet].sort().reverse();
        if (!sorted.length) return 0;
        const today     = localDayKeyFromDate(new Date());
        const yesterday = localDayKeyFromDate(new Date(Date.now() - 86400000));
        if (sorted[0] !== today && sorted[0] !== yesterday) return 0;
        let streak = 1;
        for (let i = 1; i < sorted.length; i++) {
            const diff = Math.round((new Date(sorted[i-1]) - new Date(sorted[i])) / 86400000);
            if (diff === 1) streak++; else break;
        }
        return streak;
    }

    const maxFeeder = Math.max(...Object.values(feederStats).map(f => f.count), 1);
    const leaderboard = Object.entries(feederStats)
        .map(([name, data]) => ({
            name, count: data.count, species: data.species.size,
            rareCount: data.rareCount, streak: calcStreak(data.days),
        }))
        .sort((a, b) => b.count - a.count);

    const medals = ['🥇', '🥈', '🥉'];

    // Badge columns. The counts to their left are scoped to the selected
    // PERIOD (they're derived from `visible`), whereas badges are always
    // all-time — that's inherent to what a badge is, and the header says
    // so rather than letting the mismatch look like a bug.
    const hasBadges = typeof badgeLeaderboardCellsHtml === 'function';

    document.getElementById('stats-leaderboard').innerHTML = leaderboard.length === 0
        ? '<div class="feed-empty">No feeder data for the current filters.</div>'
        : `<table class="stats-table">
            ${hasBadges ? `<caption class="stats-table-note">Badge columns are all-time; the counts to their left follow the selected period.</caption>` : ''}
            <thead><tr>
                <th class="stats-rank">#</th><th>Feeder</th><th class="stats-count">Detections</th>
                <th class="stats-pct">% of Total</th><th class="stats-count">Species</th><th class="stats-count">Streak</th><th class="stats-count">Rare / Very Rare</th>
                ${hasBadges ? badgeLeaderboardHeadHtml() : ''}
            </tr></thead>
            <tbody>${leaderboard.map((f, i) => `
                <tr>
                    <td class="stats-rank">${medals[i] ?? i + 1}</td>
                    <td class="stats-species-name">${feederMarkByName(f.name)}${esc(f.name)}</td>
                    <td class="stats-count">${f.count.toLocaleString()}</td>
                    <td class="stats-pct">
                        <span class="pct-bar-wrap"><span class="pct-bar" style="width:${(f.count/maxFeeder*100).toFixed(1)}%"></span></span>
                        ${total > 0 ? ((f.count/total)*100).toFixed(1) : '0.0'}%
                    </td>
                    <td class="stats-count">${f.species}</td>
                    <td class="stats-count">${f.streak >= 7 ? `🔥 ${f.streak}d <span class="streak-badge">HOT</span>` : f.streak > 0 ? `🔥 ${f.streak}d` : '—'}</td>
                    <td class="stats-count">${f.rareCount > 0 ? `<span style="color:#d32f2f;font-weight:600;">${f.rareCount}</span>` : '—'}</td>
                    ${hasBadges ? badgeLeaderboardCellsHtml(f.name) : ''}
                </tr>`).join('')}
            </tbody>
        </table>`;
}

// ── Per-species diurnal chart (Activity tab) ─────────────
function renderActivitySpeciesChart() {
    const chartEl = document.getElementById('activity-species-chart');
    const pick    = document.getElementById('activity-species-pick')?.value;
    const spMap   = window._activitySpMap || {};
    if (!chartEl || !pick || !spMap[pick]) return;
    const hours  = spMap[pick].hours;
    const maxVal = Math.max(...hours, 1);
    // Use the selected species' palette color so this chart's identity matches its appearance in
    // the trend chart, life list swatches, and the stacked Activity bars above.
    const color = speciesColor(pick);
    chartEl.innerHTML = `
        <div class="bar-chart-h">${hours.map((c, h) => `
            <div class="bar-row">
                <div class="bar-label">${fmtHour(h)}</div>
                <div class="bar-track"><div class="bar-fill" style="width:${(c/maxVal*100).toFixed(1)}%;background:${color};"></div></div>
                <div class="bar-value">${c}</div>
            </div>`).join('')}
        </div>`;
}

// ── Trend chart ──────────────────────────────────────────
let trendPeriod      = '';        // '' = all time
let trendHiddenSp    = new Set(); // species toggled off by user

function setTrendPeriod(period, btn) {
    trendPeriod = period;
    document.querySelectorAll('.trend-period-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderTrend();
}

function toggleTrendSpecies(sp) {
    if (trendHiddenSp.has(sp)) trendHiddenSp.delete(sp);
    else trendHiddenSp.add(sp);
    renderTrendChart();   // only redraw chart + legend, keep controls
}

function renderTrend() {
    const visible = applyClientFilters(allDetections).filter(countsInStats);
    const panel   = document.getElementById('stats-trend');
    if (!visible.length) {
        panel.innerHTML = '<div class="feed-empty">No data for the current filters.</div>';
        return;
    }

    // Apply trend-specific time filter
    let since = null;
    if (trendPeriod) {
        const now = new Date();
        if (trendPeriod === '7d')  { const d = new Date(now); d.setDate(d.getDate() - 7);  since = d.toISOString(); }
        if (trendPeriod === '14d') { const d = new Date(now); d.setDate(d.getDate() - 14); since = d.toISOString(); }
        if (trendPeriod === '30d') { const d = new Date(now); d.setDate(d.getDate() - 30); since = d.toISOString(); }
        if (trendPeriod === '90d') { const d = new Date(now); d.setDate(d.getDate() - 90); since = d.toISOString(); }
    }
    const filtered = since ? visible.filter(d => d.detected_at >= since) : visible;

    if (!filtered.length) {
        panel.innerHTML = '<div class="feed-empty">No data for the selected timeframe.</div>';
        return;
    }

    // Build species totals (all species, sorted by count)
    const spTotals = {};
    filtered.forEach(d => { spTotals[d.species || 'Unknown'] = (spTotals[d.species || 'Unknown'] || 0) + 1; });
    window._trendAllSpecies = Object.entries(spTotals).sort((a,b) => b[1]-a[1]).map(e => e[0]);
    window._trendFiltered   = filtered;

    // Build controls + chart container
    panel.innerHTML = `
        <div class="stats-section-title">Detections Over Time</div>
        <div class="trend-controls">
            <button class="trend-period-btn period-btn${trendPeriod === '' ? ' active' : ''}" onclick="setTrendPeriod('', this)">All Time</button>
            <button class="trend-period-btn period-btn${trendPeriod === '7d' ? ' active' : ''}" onclick="setTrendPeriod('7d', this)">7 Days</button>
            <button class="trend-period-btn period-btn${trendPeriod === '14d' ? ' active' : ''}" onclick="setTrendPeriod('14d', this)">14 Days</button>
            <button class="trend-period-btn period-btn${trendPeriod === '30d' ? ' active' : ''}" onclick="setTrendPeriod('30d', this)">30 Days</button>
            <button class="trend-period-btn period-btn${trendPeriod === '90d' ? ' active' : ''}" onclick="setTrendPeriod('90d', this)">90 Days</button>
        </div>
        <div id="trend-legend" style="margin-bottom:0.75rem;"></div>
        <div id="trend-chart"></div>`;

    renderTrendChart();
}

function renderTrendChart() {
    const allSpecies = window._trendAllSpecies || [];
    const filtered   = window._trendFiltered   || [];
    const shownSpecies = allSpecies.filter(sp => !trendHiddenSp.has(sp));

    // Day buckets (local day, so evening detections don't roll into "tomorrow")
    const dayMap = {};
    filtered.forEach(d => {
        const day = localDayKey(d.detected_at);
        if (!dayMap[day]) dayMap[day] = {};
        const sp = d.species || 'Unknown';
        dayMap[day][sp] = (dayMap[day][sp] || 0) + 1;
    });
    const days = Object.keys(dayMap).sort();

    // Legend (clickable)
    const legendEl = document.getElementById('trend-legend');
    if (legendEl) {
        legendEl.innerHTML = allSpecies.map((sp, i) => {
            const color = PALETTE[i % PALETTE.length];
            const hidden = trendHiddenSp.has(sp);
            // escJs, not esc(...).replace(/'/g,…): esc turns the apostrophe into
            // &#39; FIRST, so the replace finds nothing to escape, and the entity
            // still decodes back to a bare ' that breaks the JS literal. The
            // workaround was written for un-escaped input and quietly did nothing.
            return `<span onclick="toggleTrendSpecies('${escJs(sp)}')"
                style="display:inline-flex;align-items:center;gap:5px;margin-right:14px;font-size:0.8rem;cursor:pointer;${hidden ? 'opacity:0.3;text-decoration:line-through;' : ''}">
                <span style="display:inline-block;width:18px;height:3px;background:${color};border-radius:2px;"></span>${esc(sp)}
            </span>`;
        }).join('');
    }

    const chartEl = document.getElementById('trend-chart');
    if (!chartEl) return;

    if (days.length < 2) {
        chartEl.innerHTML = '<div class="feed-empty">Not enough data to draw a trend (need at least 2 days).</div>';
        return;
    }

    // Use stable color indices based on position in allSpecies
    const spColorIdx = {};
    allSpecies.forEach((sp, i) => { spColorIdx[sp] = i; });

    // SVG dimensions
    const W = 700, H = 260, PAD = { top: 20, right: 20, bottom: 50, left: 45 };
    const chartW = W - PAD.left - PAD.right;
    const chartH = H - PAD.top  - PAD.bottom;

    const maxVal = Math.max(...shownSpecies.map(sp => Math.max(...days.map(d => dayMap[d][sp] || 0))), 1);

    const xScale = i => PAD.left + (i / (days.length - 1)) * chartW;
    const yScale = v => PAD.top  + chartH - (v / maxVal) * chartH;

    // Y grid lines
    const yTicks = 4;
    let gridLines = '', yLabels = '';
    for (let t = 0; t <= yTicks; t++) {
        const v = Math.round((t / yTicks) * maxVal);
        const y = yScale(v);
        gridLines += `<line x1="${PAD.left}" y1="${y}" x2="${PAD.left + chartW}" y2="${y}" stroke="#e8e4de" stroke-width="1"/>`;
        yLabels   += `<text x="${PAD.left - 6}" y="${y + 4}" text-anchor="end" font-size="11" fill="#7a756d">${v}</text>`;
    }

    // X axis labels
    let xLabels = '';
    const labelStep = Math.max(1, Math.floor(days.length / 10));
    days.forEach((day, i) => {
        if (i % labelStep !== 0 && i !== days.length - 1) return;
        const x = xScale(i);
        const label = day.slice(5);
        xLabels += `<text x="${x}" y="${H - PAD.bottom + 16}" text-anchor="middle" font-size="10" fill="#7a756d">${label}</text>`;
    });

    // Polylines per shown species. Dots are drawn for v>0 as a visual cue; the per-day per-
    // species count surfaces via the hover crosshair tooltip (community-charts.js), not via
    // browser-native SVG <title> popups (which are sluggish and inconsistently styled).
    let polylines = '', dots = '';
    // Per-series xs / ys, captured here for the JSON sidecar so the crosshair runtime can snap to
    // the nearest day without re-doing the projection math.
    const xs = days.map((_, i) => xScale(i));
    const trendSeriesJson = [];
    shownSpecies.forEach(sp => {
        const color = PALETTE[spColorIdx[sp] % PALETTE.length];
        const counts = days.map(d => dayMap[d][sp] || 0);
        const ys = counts.map(v => yScale(v));
        const pts = xs.map((x, i) => `${x},${ys[i]}`).join(' ');
        polylines += `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" opacity="0.85"/>`;
        counts.forEach((v, i) => {
            if (v > 0) dots += `<circle cx="${xs[i]}" cy="${ys[i]}" r="3.5" fill="${color}" stroke="white" stroke-width="1.5" pointer-events="none"/>`;
        });
        trendSeriesJson.push({ species: sp, color, counts, ys });
    });

    // Rarity markers — show Rare / Very Rare as distinctive symbols above the baseline
    // so unusual sightings are easy to spot even when their species line is hidden.
    const RARE_COLOR      = '#e65100';
    const VERY_RARE_COLOR = '#c62828';
    const dayIdx = {};
    days.forEach((d, i) => { dayIdx[d] = i; });
    const rareByDay = {};  // day -> {rare:[species], veryRare:[species]}
    filtered.forEach(d => {
        if (!d.rarity || (d.rarity !== 'Rare' && d.rarity !== 'Very Rare')) return;
        const day = localDayKey(d.detected_at);
        if (!(day in dayIdx)) return;
        if (!rareByDay[day]) rareByDay[day] = { rare: [], veryRare: [] };
        const bucket = d.rarity === 'Very Rare' ? rareByDay[day].veryRare : rareByDay[day].rare;
        if (d.species && !bucket.includes(d.species)) bucket.push(d.species);
    });
    let rarityMarkers = '';
    Object.entries(rareByDay).forEach(([day, data]) => {
        const x = xScale(dayIdx[day]);
        const y = PAD.top + chartH - 6;
        if (data.veryRare.length) {
            const title = `Very Rare on ${day}: ${data.veryRare.join(', ')}`;
            rarityMarkers += `<polygon points="${x - 5},${y + 4} ${x + 5},${y + 4} ${x},${y - 6}"
                fill="${VERY_RARE_COLOR}" stroke="white" stroke-width="1.25">
                <title>${esc(title)}</title></polygon>`;
        }
        if (data.rare.length && !data.veryRare.length) {
            const title = `Rare on ${day}: ${data.rare.join(', ')}`;
            rarityMarkers += `<polygon points="${x - 5},${y + 4} ${x + 5},${y + 4} ${x},${y - 6}"
                fill="${RARE_COLOR}" stroke="white" stroke-width="1.25">
                <title>${esc(title)}</title></polygon>`;
        }
    });
    const hasAnyRare     = Object.values(rareByDay).some(r => r.rare.length);
    const hasAnyVeryRare = Object.values(rareByDay).some(r => r.veryRare.length);
    const rarityLegend = (hasAnyRare || hasAnyVeryRare)
        ? `<div class="trend-rarity-legend">
            ${hasAnyVeryRare ? `<span class="trend-rarity-legend-item">
                <span class="trend-rarity-swatch" style="border-bottom-color:${VERY_RARE_COLOR};"></span>Very Rare
            </span>` : ''}
            ${hasAnyRare ? `<span class="trend-rarity-legend-item">
                <span class="trend-rarity-swatch" style="border-bottom-color:${RARE_COLOR};"></span>Rare
            </span>` : ''}
        </div>`
        : '';

    // Friendly date headings for the crosshair tooltip — "Tue Jun 17" vs the raw "06-17".
    const fmtDayHeading = (key) => {
        const d = new Date(key + 'T00:00:00');
        return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    };
    const trendDataJson = JSON.stringify({
        xs,
        plotTop: PAD.top,
        plotBottom: PAD.top + chartH,
        days: days.map(fmtDayHeading),
        series: trendSeriesJson
    }).replace(/'/g, '&#39;');

    chartEl.innerHTML = `
        <div class="trend-svg-wrap" data-bw-chart="trend-svg" data-trend='${trendDataJson}'>
            <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" width="100%" style="display:block;height:auto;">
                ${gridLines}${yLabels}
                <line x1="${PAD.left}" y1="${PAD.top}" x2="${PAD.left}" y2="${PAD.top+chartH}" stroke="#d0cbc3" stroke-width="1"/>
                <line x1="${PAD.left}" y1="${PAD.top+chartH}" x2="${PAD.left+chartW}" y2="${PAD.top+chartH}" stroke="#d0cbc3" stroke-width="1"/>
                ${xLabels}${polylines}${dots}
                ${rarityMarkers}
                <rect class="trend-hover" x="${PAD.left}" y="${PAD.top}" width="${chartW}" height="${chartH}" fill="transparent"/>
            </svg>
            ${rarityLegend}
        </div>`;
}

// ── Calendar heatmap ─────────────────────────────────────
function renderCalendar() {
    const panel = document.getElementById('stats-calendar');
    if (!panel) return;
    const visible = applyClientFilters(allDetections).filter(countsInStats);
    if (!visible.length) {
        panel.innerHTML = '<div class="feed-empty">No data for the current filters.</div>';
        return;
    }

    // Count detections per local day (YYYY-MM-DD), plus a per-day species breakdown for the
    // hover tooltip — "Wed Jun 17 — 42 detections: Cardinal 12, Blue Jay 8, …".
    const dayCounts = {};
    const daySpeciesMap = {};
    visible.forEach(d => {
        const key = d.detected_at.slice(0, 10);
        dayCounts[key] = (dayCounts[key] || 0) + 1;
        const sp = d.species || 'Unknown';
        if (!daySpeciesMap[key]) daySpeciesMap[key] = Object.create(null);
        daySpeciesMap[key][sp] = (daySpeciesMap[key][sp] || 0) + 1;
    });

    // Always show a full 53-week span ending at the most recent detection
    // (GitHub-style). This keeps the heatmap a consistent width even when
    // only a few weeks of data exist.
    const keys = Object.keys(dayCounts).sort();
    // Use UTC throughout so slicing detected_at (UTC ISO) lines up with cells
    const firstDay = new Date(keys[0] + 'T00:00:00Z');
    const lastDay  = new Date(keys[keys.length - 1] + 'T00:00:00Z');
    const spanDays = 53 * 7;
    const startDate = new Date(lastDay.getTime() - (spanDays - 1) * 86400000);

    // Align start to the preceding Sunday (UTC) so weeks line up as columns
    const alignedStart = new Date(startDate);
    alignedStart.setUTCDate(alignedStart.getUTCDate() - alignedStart.getUTCDay());

    // Build cells week-by-week
    const MS = 86400000;
    const cells = [];
    for (let t = alignedStart.getTime(); t <= lastDay.getTime(); t += MS) {
        const d   = new Date(t);
        const key = d.toISOString().slice(0, 10);
        cells.push({ date: d, key, count: dayCounts[key] || 0, inRange: d >= startDate });
    }

    // Compute color scale from non-zero days
    const nonZero = cells.map(c => c.count).filter(c => c > 0);
    const maxCount = nonZero.length ? Math.max(...nonZero) : 1;
    function shade(c) {
        if (c === 0) return 'var(--color-gray-100)';
        const ratio = c / maxCount;
        if (ratio < 0.25) return '#c8e6c9';
        if (ratio < 0.50) return '#81c784';
        if (ratio < 0.75) return '#4caf50';
        return '#2d5a3d';
    }

    // SVG layout
    const CELL = 12, GAP = 2, STEP = CELL + GAP;
    const weeks = Math.ceil(cells.length / 7);
    const W = 40 + weeks * STEP;
    const H = 20 + 7 * STEP + 14;  // +14 for bottom padding

    // Month labels at the top
    const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    let monthLabels = '';
    let prevMonth = -1;
    for (let w = 0; w < weeks; w++) {
        const cell = cells[w * 7];
        if (!cell) continue;
        const m = cell.date.getUTCMonth();
        if (m !== prevMonth) {
            prevMonth = m;
            monthLabels += `<text x="${40 + w * STEP}" y="12" font-size="10" fill="#7a756d">${MONTHS[m]}</text>`;
        }
    }

    // Day-of-week labels
    const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dowLabels = DOW.map((name, i) =>
        (i % 2 === 1)
            ? `<text x="34" y="${20 + i * STEP + CELL - 2}" text-anchor="end" font-size="9" fill="#7a756d">${name}</text>`
            : ''
    ).join('');

    // Cell rects. Each in-range cell carries a data-bw-bucket index into calBuckets so the chart
    // runtime can render a styled tooltip with the species breakdown (replacing the SVG <title>).
    const calBuckets = [];
    let rects = '';
    cells.forEach((c, idx) => {
        if (!c.inRange) return;
        const w   = Math.floor(idx / 7);
        const dow = idx % 7;
        const x   = 40 + w * STEP;
        const y   = 20 + dow * STEP;
        const bucketIdx = calBuckets.length;
        const headingDate = new Date(c.key + 'T00:00:00');
        const heading = headingDate.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
        if (c.count === 0) {
            calBuckets.push({ title: `${heading} — no detections`, rows: [] });
        } else {
            const spMap = daySpeciesMap[c.key] || {};
            const sorted = Object.entries(spMap).sort((a, b) => b[1] - a[1]);
            const TOP_N = 10;
            const rows = sorted.slice(0, TOP_N).map(([sp, cn]) => ({ species: sp, color: speciesColor(sp), count: cn }));
            const shown = rows.reduce((s, r) => s + r.count, 0);
            if (c.count > shown) rows.push({ species: 'Other', color: '#7a8694', count: c.count - shown });
            calBuckets.push({
                title: `${heading} — ${c.count} detection${c.count === 1 ? '' : 's'}`,
                rows
            });
        }
        rects += `<rect x="${x}" y="${y}" width="${CELL}" height="${CELL}" rx="2" ry="2"
                    fill="${shade(c.count)}" stroke="var(--border)" stroke-width="0.5"
                    data-bw-bucket="${bucketIdx}"></rect>`;
    });
    const calBucketsJson = JSON.stringify(calBuckets)
        .replace(/&/g, '&amp;').replace(/'/g, '&#39;');

    // Legend (shade scale)
    const legendShades = [0, 1, Math.round(maxCount * 0.375), Math.round(maxCount * 0.625), maxCount];
    const legendRects = legendShades.map((c, i) => `
        <rect x="${i * (CELL + 2)}" y="0" width="${CELL}" height="${CELL}" rx="2" ry="2"
              fill="${shade(c)}" stroke="var(--border)" stroke-width="0.5"/>
    `).join('');

    // Summary totals
    const daysWithActivity = Object.keys(dayCounts).length;
    const totalDays = Math.round((lastDay - startDate) / MS) + 1;
    const activePct = totalDays > 0 ? ((daysWithActivity / totalDays) * 100).toFixed(0) : 0;
    const bestDay = cells.reduce((best, c) => c.count > (best?.count || 0) ? c : best, null);

    panel.innerHTML = `
        <div class="stats-section-title">Detection Calendar</div>
        <div style="font-size:0.8rem;color:var(--color-gray-500);margin-bottom:0.75rem;">
            ${daysWithActivity} active day${daysWithActivity === 1 ? '' : 's'} out of ${totalDays}
            (${activePct}% coverage)${bestDay
                ? ` &middot; busiest day: <strong>${bestDay.key}</strong> with ${bestDay.count} detections`
                : ''}
        </div>
        <div class="calendar-wrap" data-bw-chart="calendar" data-bw-buckets='${calBucketsJson}'>
            <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet"
                 style="display:block;width:100%;height:auto;max-height:240px;">
                ${monthLabels}
                ${dowLabels}
                ${rects}
            </svg>
        </div>
        <div class="calendar-legend">
            <span style="font-size:0.72rem;color:var(--color-gray-500);">Less</span>
            <svg width="${(CELL + 2) * legendShades.length}" height="${CELL}" style="vertical-align:middle;">
                ${legendRects}
            </svg>
            <span style="font-size:0.72rem;color:var(--color-gray-500);">More</span>
        </div>`;
}

// ── Records ──────────────────────────────────────────────
function renderRecords() {
    const panel = document.getElementById('stats-records');
    if (!panel) return;
    const visible = applyClientFilters(allDetections).filter(countsInStats);
    if (!visible.length) {
        panel.innerHTML = '<div class="feed-empty">No data for the current filters.</div>';
        return;
    }

    // Group by day + hour
    const byDay  = {};  // day -> { count, species:Set }
    const byHour = {};  // 'YYYY-MM-DD HH' -> count
    const firstSeen = {};  // species -> earliest ISO
    const lastSeen  = {};  // species -> latest ISO
    visible.forEach(d => {
        const day = localDayKey(d.detected_at);
        const hk  = localHourKey(d.detected_at);
        if (!byDay[day]) byDay[day] = { count: 0, species: new Set() };
        byDay[day].count++;
        if (d.species) byDay[day].species.add(d.species);
        byHour[hk] = (byHour[hk] || 0) + 1;
        if (d.species) {
            if (!firstSeen[d.species] || d.detected_at < firstSeen[d.species]) firstSeen[d.species] = d.detected_at;
            if (!lastSeen[d.species]  || d.detected_at > lastSeen[d.species])  lastSeen[d.species]  = d.detected_at;
        }
    });

    // Biggest day / biggest species-on-day / biggest hour
    const sortedDays = Object.entries(byDay).sort((a, b) => b[1].count - a[1].count);
    const bigDay     = sortedDays[0];
    const mostSpDay  = Object.entries(byDay).sort((a, b) => b[1].species.size - a[1].species.size)[0];
    const bigHourEntry = Object.entries(byHour).sort((a, b) => b[1] - a[1])[0];
    const bigHourLabel = bigHourEntry
        ? `${bigHourEntry[0].slice(0, 10)} ${fmtHour(parseInt(bigHourEntry[0].slice(11, 13), 10))}`
        : '—';

    // Streaks (active-day streaks based on consecutive days)
    const daySet    = new Set(Object.keys(byDay));
    const sortedAsc = [...daySet].sort();
    let longestStreak = 0, runLen = 0, prevDate = null;
    sortedAsc.forEach(day => {
        if (prevDate) {
            const diff = Math.round((new Date(day) - new Date(prevDate)) / 86400000);
            if (diff === 1) runLen++;
            else runLen = 1;
        } else {
            runLen = 1;
        }
        if (runLen > longestStreak) longestStreak = runLen;
        prevDate = day;
    });
    // Current streak (must include today or yesterday — local time)
    const todayKey     = localDayKeyFromDate(new Date());
    const yesterdayKey = localDayKeyFromDate(new Date(Date.now() - 86400000));
    let currentStreak = 0;
    if (daySet.has(todayKey) || daySet.has(yesterdayKey)) {
        let cursor = new Date();
        if (!daySet.has(todayKey)) cursor.setDate(cursor.getDate() - 1);
        while (daySet.has(localDayKeyFromDate(cursor))) {
            currentStreak++;
            cursor.setDate(cursor.getDate() - 1);
        }
    }

    // New arrivals: species whose first detection (within the loaded data) is in the past 14 days
    const cutoffNew = new Date(Date.now() - 14 * 86400000).toISOString();
    const arrivals = Object.entries(firstSeen)
        .filter(([, iso]) => iso >= cutoffNew)
        .sort((a, b) => b[1].localeCompare(a[1]))
        .slice(0, 10);

    // Dormant: species whose last detection was > 30 days ago
    const cutoffDormant = new Date(Date.now() - 30 * 86400000).toISOString();
    const dormant = Object.entries(lastSeen)
        .filter(([, iso]) => iso < cutoffDormant)
        .sort((a, b) => a[1].localeCompare(b[1]))  // longest-dormant first
        .slice(0, 10);

    const fmtDaysAgo = (iso) => {
        const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
        if (days === 0) return 'today';
        if (days === 1) return 'yesterday';
        return `${days}d ago`;
    };

    panel.innerHTML = `
        <div class="stats-section-title">Records &amp; Highlights</div>
        <div class="records-grid">
            <div class="record-card">
                <div class="record-label">Busiest day</div>
                <div class="record-value">${bigDay ? bigDay[1].count.toLocaleString() : '—'}</div>
                <div class="record-sub">${bigDay ? bigDay[0] : ''}</div>
            </div>
            <div class="record-card">
                <div class="record-label">Most species in a day</div>
                <div class="record-value">${mostSpDay ? mostSpDay[1].species.size : '—'}</div>
                <div class="record-sub">${mostSpDay ? mostSpDay[0] : ''}</div>
            </div>
            <div class="record-card">
                <div class="record-label">Busiest hour</div>
                <div class="record-value">${bigHourEntry ? bigHourEntry[1].toLocaleString() : '—'}</div>
                <div class="record-sub">${bigHourLabel}</div>
            </div>
            <div class="record-card">
                <div class="record-label">Current streak</div>
                <div class="record-value">${currentStreak > 0 ? '🔥 ' + currentStreak + 'd' : '—'}</div>
                <div class="record-sub">${currentStreak >= 7 ? 'on fire!' : 'consecutive active days'}</div>
            </div>
            <div class="record-card">
                <div class="record-label">Longest streak</div>
                <div class="record-value">${longestStreak > 0 ? longestStreak + 'd' : '—'}</div>
                <div class="record-sub">best run in this window</div>
            </div>
            <div class="record-card">
                <div class="record-label">Active days</div>
                <div class="record-value">${daySet.size}</div>
                <div class="record-sub">days with detections</div>
            </div>
        </div>

        <div class="records-lists">
            <div class="records-list-col">
                <div class="stats-section-title" style="margin-top:1.5rem;">🆕 New Arrivals (first seen in last 14 days)</div>
                ${arrivals.length === 0
                    ? '<div style="color:var(--color-gray-500);font-size:0.875rem;padding:0.5rem 0;">No new species in the past 14 days.</div>'
                    : `<table class="stats-table">
                        <thead><tr><th>Species</th><th class="stats-count">First Seen</th><th></th></tr></thead>
                        <tbody>${arrivals.map(([sp, iso]) => `
                            <tr>
                                <td class="stats-species-name">${esc(sp)}</td>
                                <td class="stats-count">${fmtDaysAgo(iso)}</td>
                                <td style="text-align:right;">
                                    <button class="stats-view-btn" data-species="${esc(sp)}" onclick="filterBySpecies(this)">View</button>
                                </td>
                            </tr>`).join('')}
                        </tbody>
                    </table>`}
            </div>
            <div class="records-list-col">
                <div class="stats-section-title" style="margin-top:1.5rem;">💤 Dormant (not seen in 30+ days)</div>
                ${dormant.length === 0
                    ? '<div style="color:var(--color-gray-500);font-size:0.875rem;padding:0.5rem 0;">No dormant species — every bird has been active recently.</div>'
                    : `<table class="stats-table">
                        <thead><tr><th>Species</th><th class="stats-count">Last Seen</th><th></th></tr></thead>
                        <tbody>${dormant.map(([sp, iso]) => `
                            <tr>
                                <td class="stats-species-name">${esc(sp)}</td>
                                <td class="stats-count">${fmtDaysAgo(iso)}</td>
                                <td style="text-align:right;">
                                    <button class="stats-view-btn" data-species="${esc(sp)}" onclick="filterBySpecies(this)">View</button>
                                </td>
                            </tr>`).join('')}
                        </tbody>
                    </table>`}
            </div>
        </div>`;
}

// ── Species co-occurrence (Pairs) ────────────────────────
function renderPairs() {
    const panel = document.getElementById('stats-pairs');
    if (!panel) return;
    const visible = applyClientFilters(allDetections).filter(countsInStats);
    if (!visible.length) {
        panel.innerHTML = '<div class="feed-empty">No data for the current filters.</div>';
        return;
    }

    // Bucket species by day
    const daySpecies = {};  // day -> Set(species)
    visible.forEach(d => {
        if (!d.species) return;
        const day = localDayKey(d.detected_at);
        if (!daySpecies[day]) daySpecies[day] = new Set();
        daySpecies[day].add(d.species);
    });

    // Count co-occurrences
    const pairCounts = {};
    Object.values(daySpecies).forEach(set => {
        const arr = [...set].sort();
        for (let i = 0; i < arr.length; i++) {
            for (let j = i + 1; j < arr.length; j++) {
                const key = arr[i] + '\u0000' + arr[j];
                pairCounts[key] = (pairCounts[key] || 0) + 1;
            }
        }
    });

    const top = Object.entries(pairCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 25)
        .map(([k, c]) => {
            const [a, b] = k.split('\u0000');
            return { a, b, days: c };
        });

    if (top.length === 0) {
        panel.innerHTML = `
            <div class="stats-section-title">Species Co-occurrence</div>
            <div class="feed-empty">Not enough overlap to show species pairs — need multiple species on the same day.</div>`;
        return;
    }

    const totalDays = Object.keys(daySpecies).length;
    const maxDays   = top[0].days;

    panel.innerHTML = `
        <div class="stats-section-title">Species Co-occurrence</div>
        <div style="font-size:0.8rem;color:var(--color-gray-500);margin-bottom:0.75rem;">
            Species pairs that appear on the same day most often
            (${totalDays} day${totalDays === 1 ? '' : 's'} of data).
        </div>
        <table class="stats-table">
            <thead><tr>
                <th class="stats-rank">#</th>
                <th>Species A</th>
                <th>Species B</th>
                <th class="stats-count">Days Together</th>
                <th class="stats-pct">% of Active Days</th>
            </tr></thead>
            <tbody>${top.map((p, i) => {
                const pct = totalDays > 0 ? ((p.days / totalDays) * 100).toFixed(1) : '0.0';
                return `
                <tr>
                    <td class="stats-rank">${i + 1}</td>
                    <td class="stats-species-name">${esc(p.a)}</td>
                    <td class="stats-species-name">${esc(p.b)}</td>
                    <td class="stats-count">${p.days}</td>
                    <td class="stats-pct">
                        <span class="pct-bar-wrap"><span class="pct-bar" style="width:${(p.days/maxDays*100).toFixed(1)}%"></span></span>
                        ${pct}%
                    </td>
                </tr>`;
            }).join('')}
            </tbody>
        </table>`;
}

// ── CSV export ───────────────────────────────────────────
function exportCSV() {
    const visible = applyClientFilters(allDetections);
    if (!visible.length) { alert('No detections to export.'); return; }
    const cols = ['detected_at', 'species', 'rarity', 'latitude', 'longitude', 'zip_code', 'temperature', 'feeder', 'likes', 'image_url', 'video_url'];
    const header = cols.join(',');
    const rows = visible.map(d => [
        d.detected_at,
        d.species || '',
        d.rarity || '',
        d.latitude != null ? d.latitude : '',
        d.longitude != null ? d.longitude : '',
        d.zip_code || '',
        d.temperature != null ? d.temperature : '',
        d.feeders?.display_name || '',
        getReactionTotal(d.id) || '',
        d.image_url || '',
        d.video_url || '',
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
    const csv  = [header, ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `birdwatchai-detections-${new Date().toISOString().slice(0,10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
}

// ── Back-to-Stats banner ─────────────────────────────────
// When the user clicks "View" on a species row in a stats panel, we
// remember where they came from so they can pop straight back instead
// of having to manually clear the species filter and re-navigate.
let previousStatsContext = null;

const STATS_TAB_LABELS = {
    'life-list':  'Life List',
    'activity':   'Activity',
    'calendar':   'Calendar',
    'hotspots':   'Hotspots',
    'temperature':'Temperature',
    'leaderboard':'Leaderboard',
    'trend':      'Trend',
    'records':    'Records',
    'pairs':      'Pairs',
    'compare':    'Compare',
    'likes':      'Likes',
};

function showBackToStatsBanner(speciesName) {
    const banner = document.getElementById('back-to-stats-banner');
    if (!banner || !previousStatsContext) return;
    document.getElementById('back-banner-target').textContent =
        STATS_TAB_LABELS[previousStatsContext.statsTab] || 'Stats';
    document.getElementById('back-banner-species').textContent = speciesName;
    banner.style.display = '';
}

function hideBackToStatsBanner() {
    const banner = document.getElementById('back-to-stats-banner');
    if (banner) banner.style.display = 'none';
}

function clearStatsContext() {
    previousStatsContext = null;
    hideBackToStatsBanner();
}

function backToStats() {
    if (!previousStatsContext) return;
    const ctx = previousStatsContext;
    previousStatsContext = null;
    hideBackToStatsBanner();

    // Restore the previous species filter (whatever was in effect before
    // the user clicked "View" — usually empty / All Species).
    selectedSpecies = ctx.previousSpecies || '';
    const specSel = document.getElementById('species-filter');
    if (specSel) specSel.value = selectedSpecies;

    // Switch back to the Stats view and the original sub-tab.
    const statsTabBtn = Array.from(document.querySelectorAll('.view-tab'))
        .find(b => /switchView\('stats'/.test(b.getAttribute('onclick') || ''));
    if (statsTabBtn) switchView('stats', statsTabBtn);

    const subTabBtn = Array.from(document.querySelectorAll('.stats-tab'))
        .find(b => new RegExp(`switchStatsTab\\('${ctx.statsTab}'`).test(b.getAttribute('onclick') || ''));
    if (subTabBtn) switchStatsTab(ctx.statsTab, subTabBtn);
}

function captureStatsContextIfActive() {
    // Only capture context when the user is actually on a stats sub-tab.
    if (currentView !== 'stats') return;
    previousStatsContext = {
        statsTab: activeStatsTab,
        previousSpecies: selectedSpecies,
    };
}

function filterBySpeciesFromMap(speciesName) {
    // Map clicks aren't from the stats view, so no back-context here.
    clearStatsContext();
    selectedSpecies = speciesName;
    document.getElementById('species-filter').value = speciesName;
    switchView('feed', document.querySelector('.view-tab'));
}

function filterBySpecies(btn) {
    const speciesName = btn.dataset.species;
    captureStatsContextIfActive();
    selectedSpecies = speciesName;
    document.getElementById('species-filter').value = speciesName;
    currentView = 'feed';
    document.querySelectorAll('.view-tab').forEach(t => t.classList.remove('active'));
    document.querySelector('.view-tab').classList.add('active');
    document.getElementById('feed-view').style.display    = 'grid';
    document.getElementById('map-view').style.display     = 'none';
    document.getElementById('gallery-view').style.display = 'none';
    document.getElementById('clips-view').style.display   = 'none';
    document.getElementById('stats-view').style.display   = 'none';
    document.getElementById('feeders-view').style.display = 'none';
    stopFeedersAutoRefresh();
    renderFeed();
    showBackToStatsBanner(speciesName);
}

// Click any species-colored segment in the Stats charts (Activity hour/DOW, Temperature,
// Rarity Mix) → auto-select that species in the Activity tab's Diurnal Pattern picker and
// reveal the resulting chart. Document-level delegation so it survives the renderStats()
// re-renders that blow away the chart DOM on every filter change.
document.addEventListener('click', (ev) => {
    const seg = ev.target.closest && ev.target.closest('[data-bw-species]');
    if (!seg) return;
    const sp = seg.getAttribute('data-bw-species');
    if (!sp) return;
    const picker = document.getElementById('activity-species-pick');
    if (!picker) return;

    // Only proceed if the species actually exists in the picker (which is filtered to the
    // current visible-detections window). Silently no-op otherwise so a stale click isn't
    // confusing.
    const opt = Array.from(picker.options).find(o => o.value === sp);
    if (!opt) return;

    picker.value = sp;
    if (typeof renderActivitySpeciesChart === 'function') renderActivitySpeciesChart();

    // If we're on a different stats sub-tab (Temperature, Life List), jump to Activity so the
    // user sees what their click did. Find the Activity tab button the same way the back-to-
    // stats banner does — by sniffing the onclick attribute.
    if (typeof activeStatsTab !== 'undefined' && activeStatsTab !== 'activity') {
        const activityBtn = Array.from(document.querySelectorAll('.stats-tab'))
            .find(b => /switchStatsTab\('activity'/.test(b.getAttribute('onclick') || ''));
        if (activityBtn) switchStatsTab('activity', activityBtn);
    }

    // Smooth-scroll the diurnal chart into view after the (possibly-just-shown) panel paints.
    requestAnimationFrame(() => {
        document.getElementById('activity-species-chart')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
});


// Feeder-card ⋯ menus are <details>: close any open one when clicking elsewhere.
document.addEventListener('click', e => {
    document.querySelectorAll('details.feeder-more[open]').forEach(d => {
        if (!d.contains(e.target)) d.removeAttribute('open');
    });
});
