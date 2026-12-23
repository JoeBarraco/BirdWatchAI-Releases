// BirdWatchAI Community Feed - frame number on paused clips
//
// Any <video data-frame-number> shows "Frame 87 / 210" while it's paused, and can be stepped one
// frame at a time with bwFrames.step(). The same feature on the feeder's own dashboard lives in
// clips.js in birdwatchai-server.
//
// A <video> doesn't say which frame it's on, and clips aren't all one rate (older ones aren't even
// evenly spaced), so each frame's time is read from the MP4's own index. Clips are written with the
// index first, so that is one small ranged request, made only when a clip is first paused.
(function () {
    'use strict';

    const FIRST_READ = 256 * 1024;
    const state = new WeakMap();    // video -> { src, times, label }

    function info(v) {
        let s = state.get(v);
        if (!s) { s = { src: null, times: null, label: null }; state.set(v, s); }
        return s;
    }

    // ── Reading the index ──
    async function fetchBytes(url, length) {
        const r = await fetch(url, { headers: { Range: `bytes=0-${length - 1}` } });
        if (!r.ok) throw new Error('clip index: ' + r.status);
        return r.arrayBuffer();
    }

    function boxes(dv, start, end) {
        const out = [];
        for (let p = start; p + 8 <= end;) {
            const size = dv.getUint32(p);
            if (size < 8) break;
            const type = String.fromCharCode(dv.getUint8(p + 4), dv.getUint8(p + 5), dv.getUint8(p + 6), dv.getUint8(p + 7));
            out.push({ type, body: p + 8, end: p + size });
            p += size;
        }
        return out;
    }

    function findBox(dv, start, end, ...path) {
        let box = null;
        for (const type of path) {
            box = boxes(dv, start, end).find(b => b.type === type) || null;
            if (!box) return null;
            start = box.body;
            end = box.end;
        }
        return box;
    }

    // Start time of every video frame, in seconds; null when it can't be told.
    function readFrameTimes(dv, moov) {
        const timescale = b => dv.getUint32(b.body + (dv.getUint8(b.body) === 1 ? 20 : 12));
        const mvhd = findBox(dv, moov.body, moov.end, 'mvhd');
        for (const trak of boxes(dv, moov.body, moov.end).filter(b => b.type === 'trak')) {
            const hdlr = findBox(dv, trak.body, trak.end, 'mdia', 'hdlr');
            if (!hdlr || dv.getUint32(hdlr.body + 8) !== 0x76696465) continue;   // 'vide'
            const mdhd = findBox(dv, trak.body, trak.end, 'mdia', 'mdhd');
            const stts = findBox(dv, trak.body, trak.end, 'mdia', 'minf', 'stbl', 'stts');
            if (!mdhd || !stts || !mvhd) return null;
            const scale = timescale(mdhd);

            // An edit list delays a video that starts after the sound, or trims its first ticks.
            let t = 0;
            const elst = findBox(dv, trak.body, trak.end, 'edts', 'elst');
            if (elst && dv.getUint8(elst.body) === 0) {
                for (let i = 0, n = dv.getUint32(elst.body + 4); i < n; i++) {
                    const media = dv.getInt32(elst.body + 12 + i * 12);
                    if (media >= 0) { t -= media / scale; break; }
                    t += dv.getUint32(elst.body + 8 + i * 12) / timescale(mvhd);
                }
            }

            const times = [];
            for (let i = 0, n = dv.getUint32(stts.body + 4); i < n; i++) {
                const count = dv.getUint32(stts.body + 8 + i * 8);
                const delta = dv.getUint32(stts.body + 12 + i * 8) / scale;
                for (let k = 0; k < count; k++) { times.push(t); t += delta; }
            }
            return times.length ? times : null;
        }
        return null;
    }

    async function load(v, s) {
        const src = v.getAttribute('src');
        s.src = src;
        s.times = null;
        try {
            let buf = await fetchBytes(src, FIRST_READ);
            let moov = findBox(new DataView(buf), 0, buf.byteLength, 'moov');
            if (moov && moov.end > buf.byteLength) {
                buf = await fetchBytes(src, moov.end);
                moov = findBox(new DataView(buf), 0, buf.byteLength, 'moov');
            }
            if (s.src !== src) return;          // another clip is up by now
            s.times = moov && moov.end <= buf.byteLength ? readFrameTimes(new DataView(buf), moov) : null;
        } catch (_) { /* no number is better than a wrong one */ }
        if (s.src === src) sync(v);
    }

    // ── Showing it ──
    // Index of the frame on screen at a time: the last one that has started.
    function frameAt(times, time) {
        let lo = 0, hi = times.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (times[mid] <= time + 0.001) lo = mid; else hi = mid - 1;
        }
        return lo;
    }

    // The Clips player stacks two videos and preloads into the hidden one, which is always paused.
    function onScreen(v) {
        return !v.classList.contains('clip-slide') || v.classList.contains('active');
    }

    function sync(v) {
        const s = info(v);
        const show = v.paused && !!v.getAttribute('src') && v.readyState > 0 && onScreen(v);
        if (show && s.src !== v.getAttribute('src')) load(v, s);
        if (!show || !s.times) { if (s.label) s.label.hidden = true; return; }

        if (!s.label) {
            s.label = document.createElement('div');
            s.label.className = 'frame-number';
            v.parentElement.appendChild(s.label);
        }
        s.label.hidden = false;
        s.label.textContent = `Frame ${frameAt(s.times, v.currentTime) + 1} / ${s.times.length}`;
        // The browser's own controls sit along the bottom, so there the number goes at the top.
        if (v.controls) {
            s.label.style.bottom = 'auto';
            s.label.style.top = (v.offsetTop + 12) + 'px';
        }
    }

    function step(v, delta) {
        if (!v.paused) v.pause();
        const { times } = info(v);
        if (!times) { sync(v); return; }
        const i = Math.min(times.length - 1, Math.max(0, frameAt(times, v.currentTime) + delta));
        // Aim for the middle of the frame, so rounding can't land on its neighbor.
        const next = i + 1 < times.length ? times[i + 1] : v.duration;
        try { v.currentTime = Math.max(0, (times[i] + Math.max(times[i], next)) / 2); } catch (_) { return; }
        sync(v);
    }

    const all = () => document.querySelectorAll('video[data-frame-number]');

    // Media events don't bubble but do pass through capture, so this covers every player at once.
    ['pause', 'play', 'seeking', 'seeked', 'timeupdate', 'loadeddata', 'emptied'].forEach(type =>
        document.addEventListener(type, e => {
            const v = e.target;
            if (!(v instanceof HTMLVideoElement) || !v.hasAttribute('data-frame-number')) return;
            // The picture can be a frame ahead of the clock at the moment of pausing; seeking to
            // where the clock already is makes the picture and the number agree.
            if (type === 'pause' && !v.ended && !v.seeking && v.readyState > 0 && onScreen(v)) {
                try { v.currentTime = v.currentTime; } catch (_) { /* not seekable yet */ }
            }
            all().forEach(sync);
        }, true));
    window.addEventListener('resize', () => all().forEach(sync));

    window.bwFrames = { step };
})();
