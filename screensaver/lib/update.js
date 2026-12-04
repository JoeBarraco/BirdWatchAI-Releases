// BirdWatchAI Community Feed — update check
//
// The published build went stale for seven months without anything surfacing
// it, which is the problem this closes. The screensaver asks GitHub for the
// newest *-screensaver release and, when that is newer than the running build,
// says so quietly on screen and offers a download link in Settings.
//
// The GitHub API allows 60 unauthenticated requests an hour per IP, and a
// screensaver can start many times a day, so the answer is cached on disk and
// only re-checked once a day.

const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const elevate = require('./elevate');

const RELEASES_URL = 'https://api.github.com/repos/JoeBarraco/BirdWatchAI-Releases/releases?per_page=30';
const RELEASES_PAGE = 'https://github.com/JoeBarraco/BirdWatchAI-Releases/releases/latest';
const TAG_SUFFIX   = '-screensaver';
const CHECK_EVERY  = 24 * 60 * 60 * 1000;

let CACHE_PATH = null;
let currentVersion = '0.0.0';

function init(userDataDir, version) {
    CACHE_PATH = path.join(userDataDir, 'update-check.json');
    if (version) currentVersion = version;
}

// "v1.2.0-screensaver" -> [1, 2, 0]. Returns null for anything else, which is
// how non-screensaver releases in this repo (the server app, the Finder) are
// filtered out — they share the repo but not the version line.
function parseTag(tag) {
    if (typeof tag !== 'string' || !tag.endsWith(TAG_SUFFIX)) return null;
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(tag.slice(0, -TAG_SUFFIX.length));
    return m ? [+m[1], +m[2], +m[3]] : null;
}

function parseVersion(v) {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
    return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0];
}

function isNewer(a, b) {
    for (let i = 0; i < 3; i++) {
        if (a[i] > b[i]) return true;
        if (a[i] < b[i]) return false;
    }
    return false;
}

function readCache() {
    try {
        const c = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf-8'));
        if (c && typeof c.checkedAt === 'number') return c;
    } catch { /* never checked */ }
    return null;
}

function writeCache(c) {
    try { fs.writeFileSync(CACHE_PATH, JSON.stringify(c, null, 2)); }
    catch { /* the cache is an optimisation */ }
}

// { available, version, url, current }. Never throws — an update check is the
// least important thing the screensaver does, and a rate-limited or offline
// GitHub must not stop the slideshow.
async function check(force) {
    const cached = readCache();
    if (!force && cached && Date.now() - cached.checkedAt < CHECK_EVERY) {
        return { ...cached.result, current: currentVersion };
    }

    const none = { available: false, version: null, url: RELEASES_PAGE };

    try {
        const res = await fetch(RELEASES_URL, {
            headers: {
                Accept: 'application/vnd.github+json',
                // GitHub asks API clients to identify themselves. This names
                // the app, not the person running it.
                'User-Agent': 'BirdWatchAI-Community-Feed',
            },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const releases = await res.json();
        if (!Array.isArray(releases)) throw new Error('unexpected response');

        let best = null;
        for (const r of releases) {
            if (r.draft) continue;
            const v = parseTag(r.tag_name);
            if (!v) continue;
            if (!best || isNewer(v, best.v)) {
                best = { v, tag: r.tag_name, url: r.html_url, zip: packageAsset(r) };
            }
        }

        const result = best && isNewer(best.v, parseVersion(currentVersion))
            ? { available: true, version: best.v.join('.'), url: best.url, zip: best.zip }
            : none;

        writeCache({ checkedAt: Date.now(), result });
        return { ...result, current: currentVersion };

    } catch {
        // Keep whatever we last knew rather than claiming "up to date" on a
        // failed check, but do not keep retrying on every launch either.
        writeCache({ checkedAt: Date.now(), result: cached ? cached.result : none });
        return { ...(cached ? cached.result : none), current: currentVersion };
    }
}

// ── Installing an update from Settings ──────────────────────
//
// Updating used to mean: notice the link, open GitHub, download a 110 MB zip, unpack it,
// find install.bat, right-click it, Run as administrator. Now Settings has an Update now
// button that does the same steps itself. The only thing left to the person is the Windows
// administrator prompt, which installing into Program Files and System32 needs.

// The release's package zip: { url, size, sha256 } or null. Only GitHub's own download URLs
// for this repository are accepted, so a renamed or foreign asset can't be fetched and run.
function packageAsset(release) {
    for (const a of (release && release.assets) || []) {
        if (!/^BirdWatchAI_Community_Feed_[\d.]+\.zip$/.test(a.name || '')) continue;
        const url = a.browser_download_url || '';
        if (!url.startsWith('https://github.com/JoeBarraco/BirdWatchAI-Releases/releases/download/')) continue;
        const digest = /^sha256:([0-9a-f]{64})$/i.exec(a.digest || '');
        return { url, size: a.size || 0, sha256: digest ? digest[1].toLowerCase() : null };
    }
    return null;
}

// Download `zip` to `dest`, reporting progress (0..1). Checks the size and, when GitHub
// published one, the SHA-256: this file is about to be run as administrator.
async function download(zip, dest, onProgress) {
    const res = await fetch(zip.url, { headers: { 'User-Agent': 'BirdWatchAI-Community-Feed' } });
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
    const total = zip.size || Number(res.headers.get('content-length')) || 0;
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(dest);
    let got = 0, lastReport = 0;
    try {
        for await (const chunk of res.body) {
            hash.update(chunk);
            got += chunk.length;
            if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
            if (total && onProgress && got - lastReport > total / 100) {
                lastReport = got;
                onProgress(Math.min(1, got / total));
            }
        }
    } finally {
        await new Promise(r => out.end(r));
    }
    if (zip.size && got !== zip.size) throw new Error('The download was incomplete. Try again.');
    if (zip.sha256 && hash.digest('hex') !== zip.sha256) {
        throw new Error('The download did not match the release\'s checksum, so it was not installed.');
    }
}

// The package zip is made by PowerShell 5.1's Compress-Archive, which stores paths with
// backslashes ("BirdWatchAI Community Feed\\install.bat"). Expand-Archive, its other half, reads
// those correctly, so it goes first. tar (Windows 10 and later) is the fallback, and the result is
// only trusted if the installer can actually be found in it.
function extract(zipPath, dir) {
    const q = (p) => `'${p.replace(/'/g, "''")}'`;
    const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath ${q(zipPath)} -DestinationPath ${q(dir)} -Force`],
        { windowsHide: true });
    if (ps.status === 0 && findInstaller(dir)) return;
    const tar = spawnSync('tar.exe', ['-xf', zipPath, '-C', dir], { windowsHide: true });
    if (tar.status === 0 && findInstaller(dir)) return;
    throw new Error('Could not unpack the update.');
}

// install.bat sits in "<dir>\BirdWatchAI Community Feed\" in every package so far; look one
// level down in case that folder is ever renamed.
function findInstaller(dir) {
    if (fs.existsSync(path.join(dir, 'install.bat'))) return path.join(dir, 'install.bat');
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name, 'install.bat');
        if (e.isDirectory() && fs.existsSync(p)) return p;
    }
    return null;
}

// Run the installer elevated. Resolves true once it has started (the person approved the
// Windows prompt), false if they said no. The installer closes every copy of the
// screensaver, this one included, so the caller should quit.
//
// `ownerHwnd` is the Settings window. The prompt is requested from that window through
// ShellExecuteExW (lib/elevate.js) so Windows shows it in front; a request from a hidden
// background process only flashes in the taskbar, which looked like "nothing happens".
// PowerShell's Start-Process is kept as the fallback for when the FFI layer is missing.
function runElevated(bat, ownerHwnd) {
    if (elevate.available()) {
        return elevate.runAs(bat, '/quiet', path.dirname(bat), ownerHwnd);
    }
    return new Promise((resolve) => {
        const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            `Start-Process -FilePath '${bat.replace(/'/g, "''")}' -ArgumentList '/quiet' -Verb RunAs`],
            { windowsHide: true, detached: true, stdio: 'ignore' });
        ps.on('exit', code => resolve(code === 0));
        ps.on('error', () => resolve(false));
        ps.unref();
    });
}

// Download, verify, unpack and start installing the newest release. `onStatus` gets
// { stage: 'download' | 'unpack' | 'install', progress? }. Resolves { started: true } or
// throws with a message for Settings to show.
async function install(onStatus, ownerHwnd) {
    if (process.platform !== 'win32') throw new Error('Updating from Settings works on Windows only.');
    const info = await check(true);
    if (!info.available) throw new Error('You already have the latest version.');
    if (!info.zip) throw new Error('This release has no download attached yet. Try again later, or use the release page.');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `BirdWatchAI-Update-${info.version}-`));
    const zipPath = path.join(dir, 'package.zip');
    const report = (stage, progress) => { try { onStatus && onStatus({ stage, progress }); } catch { /* window gone */ } };

    report('download', 0);
    await download(info.zip, zipPath, p => report('download', p));
    report('unpack');
    extract(zipPath, dir);
    const bat = findInstaller(dir);
    if (!bat) throw new Error('The update package has no installer in it.');
    report('install');
    if (!(await runElevated(bat, ownerHwnd))) throw new Error('The update was cancelled at the Windows prompt.');
    return { started: true, version: info.version };
}

module.exports = { init, check, install, parseTag, isNewer, parseVersion, RELEASES_PAGE,
    _internal: { packageAsset, download, findInstaller } };
