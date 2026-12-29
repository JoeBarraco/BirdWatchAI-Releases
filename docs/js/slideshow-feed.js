// BirdWatchAI Slideshow — feed (browser port of screensaver/lib/feed.js)
//
// The web slideshow at docs/slideshow.html exists so people without Windows
// (Mac, Chromebook, a TV browser, an old tablet on a shelf) get the same
// Community Feed slideshow as the Windows screensaver. The renderer is a copy
// of the screensaver's; this file replaces the Electron main process's feed.
//
// Kept from the screensaver, deliberately, so the two show the same birds:
//   * the same query, the same optional-column tolerance (42703 retries),
//   * photo-age fallback to the most recent non-empty window,
//   * spread sampling for "all time" / "this year" (re-sampled daily),
//   * private communities through the member's sign-in, with signed URLs,
//   * the Community plan rules for logos and the PRO chip.
//
// Dropped, because a browser already does them or cannot:
//   * the on-disk photo / clip cache (the HTTP cache does this job),
//   * the offline feed rebuilt from disk.
//
// One addition: a seeded random number generator. "Fill all screens" opens
// one window per monitor, each loading the feed on its own. Giving them the
// same seed makes them settle on the same order, so each can take every Nth
// photo of it and no two screens show the same bird at once — the same deal
// the screensaver does from its single main process.

(function () {
    'use strict';

    const SUPABASE_URL = 'https://lsamggztfizmkyljdgwq.supabase.co';
    const ANON_KEY     = 'sb_publishable_-80LQjkx2s82XnURj2DfQQ_d7ARz3js';

    const PRIVATE_PREFIX = 'private://';
    const SIGNED_URL_TTL = 7200;
    const ROW_LIMIT      = 500;
    const RECENT_LIMIT   = 150;
    const HISTORY_TARGET = 450;
    const MAX_BUCKETS    = 24;
    const HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
    const HISTORY_KEY    = 'bwai-slideshow-history';

    // ── Seeded randomness ──────────────────────────────────────
    // mulberry32: small, fast, and good enough to shuffle a slideshow.
    let rng = Math.random;
    function seedRandom(seed) {
        if (!Number.isFinite(seed)) { rng = Math.random; return; }
        let a = seed >>> 0;
        rng = function () {
            a = (a + 0x6D2B79F5) >>> 0;
            let t = a;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    // ── Sign-in (shared with the community site) ───────────────
    //
    // The community pages keep the member's session in localStorage under
    // bwai-auth-token / bwai-auth-refresh, on this same origin. Reusing it
    // means someone signed in on the Community page gets their private
    // communities here with no second sign-in.
    //
    // Refresh tokens are single-use. If another tab (or another slideshow
    // window) has already refreshed, adopt its fresh pair from localStorage
    // instead of spending ours — the same rule community-auth.js follows.
    const auth = (function () {
        let refreshing = null;

        function stored() {
            try {
                return {
                    token:   localStorage.getItem('bwai-auth-token'),
                    refresh: localStorage.getItem('bwai-auth-refresh'),
                };
            } catch { return { token: null, refresh: null }; }
        }

        function payload(token) {
            try {
                const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
                return JSON.parse(atob(b64));
            } catch { return null; }
        }

        function expiryMs(token) {
            const p = payload(token);
            return p && p.exp ? p.exp * 1000 : 0;
        }

        async function refresh() {
            const { refresh: rt } = stored();
            if (!rt) return null;
            try {
                const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
                    method: 'POST',
                    headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ refresh_token: rt }),
                });
                if (res.status === 400 || res.status === 401) {
                    // Our refresh token is dead. Usually that is because a
                    // community tab spent it a moment ago — its fresh pair is
                    // then already in localStorage and token() adopts it. Only
                    // clear the saved session if nobody has replaced it, or a
                    // race would sign the member out of the community site.
                    try {
                        if (localStorage.getItem('bwai-auth-refresh') === rt) {
                            localStorage.removeItem('bwai-auth-token');
                            localStorage.removeItem('bwai-auth-refresh');
                        }
                    } catch { /* ignore */ }
                    return null;
                }
                if (!res.ok) return null;
                const data = await res.json();
                try {
                    localStorage.setItem('bwai-auth-token', data.access_token);
                    localStorage.setItem('bwai-auth-refresh', data.refresh_token);
                } catch { /* ignore */ }
                return data.access_token;
            } catch {
                return null;
            }
        }

        // A token good for at least another minute, or null for anonymous.
        async function token() {
            const { token: t } = stored();
            if (!t) return null;
            if (expiryMs(t) - Date.now() > 60 * 1000) return t;
            if (!refreshing) refreshing = refresh().finally(() => { refreshing = null; });
            const fresh = await refreshing;
            // Another window may have refreshed in the meantime.
            if (!fresh) {
                const again = stored().token;
                return again && expiryMs(again) - Date.now() > 60 * 1000 ? again : null;
            }
            return fresh;
        }

        let lastSignedIn = false;

        async function headers(extra) {
            const t = await token();
            lastSignedIn = !!t;
            return Object.assign({ apikey: ANON_KEY, Authorization: `Bearer ${t || ANON_KEY}` }, extra || {});
        }

        function email() {
            const t = stored().token;
            const p = t && payload(t);
            return (p && p.email) || null;
        }

        return {
            headers,
            isSignedIn: () => lastSignedIn,
            hasSession: () => !!stored().token,
            email,
        };
    })();

    // ── Period windows (weeks start Monday, like the site) ─────
    function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
    function startOfWeek(d) {
        const s = startOfDay(d);
        s.setDate(s.getDate() - (s.getDay() + 6) % 7);
        return s;
    }
    function labelDay(d, short) {
        return d.toLocaleDateString(undefined, short
            ? { month: 'long', day: 'numeric' }
            : { weekday: 'long', month: 'long', day: 'numeric' });
    }
    function windowFor(period, date) {
        const d = new Date(date);
        switch (period) {
            case 'today': {
                const start = startOfDay(d);
                const end = new Date(start); end.setDate(end.getDate() + 1);
                return { start, end, label: labelDay(start) };
            }
            case 'week': {
                const start = startOfWeek(d);
                const end = new Date(start); end.setDate(end.getDate() + 7);
                return { start, end, label: `week of ${labelDay(start, true)}` };
            }
            case 'month': {
                const start = new Date(d.getFullYear(), d.getMonth(), 1);
                const end = new Date(d.getFullYear(), d.getMonth() + 1, 1);
                return { start, end, label: start.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) };
            }
            case 'year': {
                const start = new Date(d.getFullYear(), 0, 1);
                const end = new Date(d.getFullYear() + 1, 0, 1);
                return { start, end, label: String(d.getFullYear()) };
            }
            default:
                return null;
        }
    }
    const isSpreadPeriod = p => p === 'all' || p === 'year';

    // ── Optional columns (see the screensaver's feed.js) ───────
    const BASE_SELECT = 'id,species,image_url,video_url,detected_at,temperature,rarity';
    let hasLogoCol = true, hasPlanCols = true, hasHeardCol = true, hasBirdCol = true;

    function feederSelect() {
        return 'feeders(display_name' +
            (hasLogoCol ? ',logo_url' : '') +
            (hasLogoCol && hasPlanCols ? ',storage_tier,storage_renews_at' : '') + ')';
    }
    function currentSelect(kinds) {
        return BASE_SELECT + (kinds && kinds.sweeps ? ',has_sweep' : '') + (hasHeardCol ? ',is_heard' : '') + (hasBirdCol ? ',is_bird' : '') +
            `,${feederSelect()}`;
    }
    function kindsOf(s) {
        return {
            heard:    !!(s && s.showHeard === true),
            visitors: !(s && s.showVisitors === false),
            sweeps:   !!(s && s.sweepsOnly === true),
        };
    }
    // "Only Squirrel Sweep videos" (1.4.8) decides several other settings: videos and no stills, and each
    // one played to its end, because a visit with several sweeps can run for minutes and the last sweep is
    // the punch line. The saved settings keep their own values for when the box is unticked again.
    const SWEEP_CLIP_SECONDS = 330;
    function playbackSettings(settings) {
        if (!settings || settings.sweepsOnly !== true) return settings;
        return { ...settings, playClips: true, clipEvery: 0, clipSeconds: SWEEP_CLIP_SECONDS };
    }
    function kindFilter(kinds) {
        const k = kinds || kindsOf(null);
        // Only videos with the Squirrel Sweep in them, whatever the other two say.
        if (k.sweeps) return '&has_sweep=is.true&video_url=not.is.null';
        return (hasHeardCol && !k.heard ? '&is_heard=not.is.true' : '') +
               (hasBirdCol && !k.visitors ? '&is_bird=not.is.false' : '');
    }

    // ── Community plans: PRO chip and logos ────────────────────
    const STORAGE_LAPSE_GRACE_MS = 30 * 24 * 3600 * 1000;
    function planTier(f) {
        if (!f || !hasPlanCols || !hasLogoCol) return null;
        const tier = f.storage_tier || 'free';
        if (f.storage_renews_at &&
            Date.now() > new Date(f.storage_renews_at).getTime() + STORAGE_LAPSE_GRACE_MS) return 'free';
        return tier;
    }
    let tiersEnforced = false, tiersEnforcedAt = 0;
    async function loadTiersEnforced() {
        if (tiersEnforcedAt && Date.now() - tiersEnforcedAt < 60 * 60 * 1000) return tiersEnforced;
        try {
            const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/storage_tiers_enforced`, {
                method: 'POST',
                headers: await auth.headers({ 'Content-Type': 'application/json' }),
                body: '{}',
            });
            tiersEnforced = res.ok && (await res.json()) === true;
            if (res.ok) tiersEnforcedAt = Date.now();
        } catch { tiersEnforced = false; }
        return tiersEnforced;
    }
    function logoKeyOf(r) {
        const f = r && r.feeders;
        if (!f || !f.logo_url) return null;
        if (!tiersEnforced) return f.logo_url;
        const tier = planTier(f);
        return tier === null || tier === 'plus' || tier === 'pro' ? f.logo_url : null;
    }

    // ── Feeder names -> ids (server-side filter) ───────────────
    const feederIdCache = new Map();
    async function resolveFeederIds(names) {
        if (!names || !names.length) return null;
        const key = [...names].sort().join('\u0000');
        if (feederIdCache.has(key)) return feederIdCache.get(key);
        try {
            const res = await fetch(`${SUPABASE_URL}/rest/v1/feeders?select=id,display_name`,
                { headers: await auth.headers() });
            if (!res.ok) return null;
            const rows = await res.json();
            const wanted = new Set(names);
            const ids = rows.filter(r => wanted.has(r.display_name)).map(r => r.id);
            const out = ids.length ? ids : null;   // renamed or gone: show everything
            feederIdCache.set(key, out);
            return out;
        } catch { return null; }
    }

    // ── One page of detections ─────────────────────────────────
    async function queryDetections({ since, until, feederIds, kinds, limit, offset, order, wantCount }) {
        const build = () => {
            let url = `${SUPABASE_URL}/rest/v1/community_detections` +
                `?select=${currentSelect(kinds)}` +
                `&image_url=not.is.null` + kindFilter(kinds) +
                `&order=detected_at.${order === 'asc' ? 'asc' : 'desc'}` +
                `&limit=${limit || ROW_LIMIT}`;
            if (offset)    url += `&offset=${offset}`;
            if (since)     url += `&detected_at=gte.${encodeURIComponent(since.toISOString())}`;
            if (until)     url += `&detected_at=lt.${encodeURIComponent(until.toISOString())}`;
            if (feederIds) url += `&feeder_id=in.(${feederIds.join(',')})`;
            return url;
        };

        const headers = await auth.headers(wantCount ? { Prefer: 'count=exact' } : undefined);
        let res = await fetch(build(), { headers });

        for (let attempt = 0; attempt < 4 && res.status === 400; attempt++) {
            const body = await res.clone().json().catch(() => null);
            if (!body || body.code !== '42703') break;
            const msg = String(body.message || '');
            const hasPlan = hasPlanCols && hasLogoCol;
            const named = msg.includes('is_heard') ? 'heard'
                        : msg.includes('is_bird')  ? 'bird'
                        : msg.includes('storage_') ? 'plan'
                        : msg.includes('logo_url') ? 'logo' : null;
            const drop = (named === 'heard' && hasHeardCol) || (named === 'bird' && hasBirdCol) ||
                         (named === 'plan' && hasPlan) || (named === 'logo' && hasLogoCol)
                ? named
                : hasHeardCol ? 'heard' : hasBirdCol ? 'bird' : hasPlan ? 'plan'
                : hasLogoCol ? 'logo' : null;
            if (drop === 'heard') hasHeardCol = false;
            else if (drop === 'bird') hasBirdCol = false;
            else if (drop === 'plan') hasPlanCols = false;
            else if (drop === 'logo') hasLogoCol = false;
            else break;
            res = await fetch(build(), { headers });
        }

        if (!res.ok) throw new Error(`Feed query failed (HTTP ${res.status})`);
        const rows = await res.json();
        if (!wantCount) return rows;

        let total = null;
        const cr = res.headers.get('content-range');
        if (cr) {
            const tail = cr.split('/')[1];
            if (tail && tail !== '*') total = parseInt(tail, 10);
        }
        return { rows, total: Number.isFinite(total) ? total : null };
    }

    // ── Spread sampling for "all time" / "this year" ───────────
    function buildBuckets(from, to) {
        const months = [];
        let s = new Date(from.getFullYear(), from.getMonth(), 1);
        while (s < to && months.length < 600) {
            const e = new Date(s.getFullYear(), s.getMonth() + 1, 1);
            months.push({ start: new Date(s), end: e });
            s = e;
        }
        if (months.length <= MAX_BUCKETS) return months;
        const group = Math.ceil(months.length / MAX_BUCKETS);
        const merged = [];
        for (let i = 0; i < months.length; i += group) {
            const chunk = months.slice(i, i + group);
            merged.push({ start: chunk[0].start, end: chunk[chunk.length - 1].end });
        }
        return merged;
    }
    const bucketKey = b => `${b.start.toISOString()}|${b.end.toISOString()}`;

    // The sign-in state is part of the key: a sample taken signed in holds
    // private rows that must not be shown after signing out, and vice versa.
    function sampleKey(period, feederIds, kinds) {
        return `${period}|${feederIds ? [...feederIds].sort().join(',') : 'all'}` +
            `|${kinds && kinds.heard ? 'h' : ''}${!kinds || kinds.visitors ? 'v' : ''}${kinds && kinds.sweeps ? 's' : ''}` +
            `|${auth.isSignedIn() ? auth.email() || 'in' : 'out'}`;
    }

    function readHistory() {
        try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || 'null'); } catch { return null; }
    }
    function writeHistory(data) {
        try { localStorage.setItem(HISTORY_KEY, JSON.stringify(data)); } catch { /* optimisation only */ }
    }

    async function historyRows(period, win, feederIds, kinds) {
        const key = sampleKey(period, feederIds, kinds);
        const saved = readHistory();
        if (saved && saved.key === key && Date.now() - (saved.savedAt || 0) < HISTORY_TTL_MS &&
            Array.isArray(saved.rows)) return saved.rows;

        let from = win ? win.start : null;
        if (!from) {
            if (saved && saved.oldest && saved.key === key) {
                from = new Date(saved.oldest);
            } else {
                const first = await queryDetections({ feederIds, kinds, limit: 1, order: 'asc' });
                if (!first.length) return [];
                from = new Date(first[0].detected_at);
            }
        }

        const to = win ? new Date(Math.min(win.end.getTime(), Date.now())) : new Date();
        const buckets = buildBuckets(from, to);
        if (!buckets.length) return [];

        const perBucket = Math.max(10, Math.ceil(HISTORY_TARGET / buckets.length));
        const counts = (saved && saved.key === key && saved.counts) || {};
        const nextCounts = {};
        const rows = [];

        for (const b of buckets) {
            const bk = bucketKey(b);
            const known = counts[bk];
            const offset = Number.isFinite(known) && known > perBucket
                ? Math.floor(rng() * (known - perBucket + 1)) : 0;
            try {
                const { rows: page, total } = await queryDetections({
                    since: b.start, until: b.end, feederIds, kinds,
                    limit: perBucket, offset, wantCount: true,
                });
                if (Number.isFinite(total)) nextCounts[bk] = total;
                rows.push(...page);
            } catch { /* one bad bucket must not cost the whole sample */ }
        }

        // Signed URLs inside the rows would be stale tomorrow; the rows only
        // hold private:// markers, which are re-signed on every load.
        writeHistory({ savedAt: Date.now(), key, oldest: from.toISOString(),
                       counts: Object.assign({}, counts, nextCounts), rows });
        return rows;
    }

    function dedupeRows(...lists) {
        const byId = new Map();
        for (const list of lists) for (const r of list) {
            if (r && r.id != null && !byId.has(r.id)) byId.set(r.id, r);
        }
        return [...byId.values()];
    }

    // ── Private media ──────────────────────────────────────────
    const isPrivate = u => typeof u === 'string' && u.startsWith(PRIVATE_PREFIX);

    async function signPrivate(rows, wantVideo) {
        const needed = new Map();
        const seen = new Set();
        const want = (marker) => {
            if (!isPrivate(marker) || seen.has(marker)) return;
            seen.add(marker);
            const rest = marker.slice(PRIVATE_PREFIX.length);
            const slash = rest.indexOf('/');
            if (slash < 1) return;
            const bucket = rest.slice(0, slash);
            if (!needed.has(bucket)) needed.set(bucket, []);
            needed.get(bucket).push({ marker, path: rest.slice(slash + 1) });
        };
        for (const r of rows) {
            want(r.image_url);
            if (wantVideo) want(r.video_url);
            const logoKey = logoKeyOf(r);
            if (logoKey) want(logoKey);
        }

        const signed = new Map();
        if (!needed.size || !auth.isSignedIn()) return signed;

        for (const [bucket, items] of needed) {
            try {
                const res = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${encodeURIComponent(bucket)}`, {
                    method: 'POST',
                    headers: await auth.headers({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({ expiresIn: SIGNED_URL_TTL, paths: items.map(i => i.path) }),
                });
                if (!res.ok) continue;
                const out = await res.json();
                if (!Array.isArray(out)) continue;
                out.forEach((r, i) => {
                    if (r && r.signedURL && items[i]) {
                        signed.set(items[i].marker, `${SUPABASE_URL}/storage/v1${r.signedURL}`);
                    }
                });
            } catch { /* the photo is dropped below */ }
        }
        return signed;
    }

    // ── Shaping ────────────────────────────────────────────────
    function toPhotos(rows, signed, wantVideo) {
        const photos = [];
        for (const r of rows) {
            if (!r.species || !r.image_url) continue;
            const url = isPrivate(r.image_url) ? signed.get(r.image_url) : r.image_url;
            if (!url) continue;   // private and unreachable

            let video = null;
            if (wantVideo && r.video_url) {
                video = isPrivate(r.video_url) ? (signed.get(r.video_url) || null) : r.video_url;
            }

            const logoKey = logoKeyOf(r);
            const logo = logoKey ? (isPrivate(logoKey) ? (signed.get(logoKey) || null) : logoKey) : null;

            photos.push({
                id: r.id,
                key: r.image_url,
                url,
                remote: url,
                video,
                logo,
                species: r.species,
                feeder: (r.feeders && r.feeders.display_name) || '',
                date: r.detected_at,
                temp: typeof r.temperature === 'number' ? r.temperature : null,
                rarity: r.rarity || null,
                heard: r.is_heard === true,
                visitor: r.is_bird === false,
                pro: planTier(r.feeders) === 'pro',
            });
        }
        return photos;
    }

    function shuffle(a) {
        for (let i = a.length - 1; i > 0; i--) {
            const j = Math.floor(rng() * (i + 1));
            [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
    }

    function groupAndSort(photos, sortMode) {
        // A stable starting order, so that windows sharing a seed shuffle the
        // same list into the same order however the backend paged it.
        photos.sort((a, b) => String(a.id).localeCompare(String(b.id)));

        const bySpecies = new Map();
        for (const p of photos) {
            if (!bySpecies.has(p.species)) bySpecies.set(p.species, { species: p.species, photos: [], lastSeen: p.date });
            const g = bySpecies.get(p.species);
            g.photos.push(p);
            if (p.date > g.lastSeen) g.lastSeen = p.date;
        }
        const groups = [...bySpecies.values()];
        switch (sortMode) {
            case 'count':  groups.sort((a, b) => b.photos.length - a.photos.length); break;
            case 'alpha':  groups.sort((a, b) => a.species.localeCompare(b.species)); break;
            case 'recent': groups.sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || '')); break;
            default: shuffle(groups); break;
        }
        const out = [];
        for (const g of groups) out.push(...g.photos);
        if (sortMode === 'random' || !sortMode) shuffle(out);
        return out;
    }

    // ── Load ───────────────────────────────────────────────────
    //
    // Returns { photos, fallback, offline }, the shape the renderer expects.
    // `seed` re-seeds the shuffle for this load: windows that share a seed and
    // see the same rows end up with the same order.
    async function load(settings, seed) {
        seedRandom(seed);
        const period = settings.photoAge || 'all';
        const kinds = kindsOf(settings);

        try {
            const feederIds = await resolveFeederIds(settings.feeders);
            let rows = [];
            let fallback = null;
            const current = windowFor(period, new Date());

            if (isSpreadPeriod(period)) {
                const recent = await queryDetections({
                    since: current ? current.start : null, feederIds, kinds, limit: RECENT_LIMIT,
                });
                const history = await historyRows(period, current, feederIds, kinds);
                rows = dedupeRows(recent, history);
            } else if (current) {
                rows = await queryDetections({ since: current.start, feederIds, kinds });
            } else {
                rows = await queryDetections({ feederIds, kinds });
            }

            if (current && !rows.length) {
                const recent = await queryDetections({ feederIds, kinds });
                if (recent.length) {
                    const win = windowFor(period, new Date(recent[0].detected_at));
                    const from = win.start.getTime(), to = win.end.getTime();
                    rows = recent.filter(r => {
                        const t = Date.parse(r.detected_at);
                        return t >= from && t < to;
                    });
                    if (!rows.length) rows = recent;
                    fallback = { period, label: win.label, since: win.start.toISOString() };
                }
            }

            const wantVideo = !!settings.playClips;
            await loadTiersEnforced();
            const signed = await signPrivate(rows, wantVideo);
            const photos = groupAndSort(toPhotos(rows, signed, wantVideo), settings.sortMode);
            return { photos, fallback, offline: false };
        } catch (err) {
            return { photos: [], fallback: null, offline: true, error: err.message };
        }
    }

    // Feeder names for the settings panel: those with photos the viewer can see.
    async function listFeeders(settings) {
        const url = `${SUPABASE_URL}/rest/v1/community_detections` +
            `?select=feeders(display_name)&image_url=not.is.null` +
            kindFilter(kindsOf(settings)) + `&order=detected_at.desc&limit=2000`;
        const res = await fetch(url, { headers: await auth.headers() });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const rows = await res.json();
        return [...new Set(rows.map(r => r.feeders && r.feeders.display_name).filter(Boolean))]
            .sort((a, b) => a.localeCompare(b));
    }

    window.BwSlideshowFeed = { load, listFeeders, playbackSettings, auth };
})();
