// Authenticator codes for admins, shared by erp.html and the community page.
//
// Admin access needs a 6-digit code from the last 12 hours as well as a sign-in. The database
// enforces that (erp.code_ok in erp_api and moderator_login_from_auth); this file only sets up
// devices and trades a code for a stronger session through Supabase Auth. The session is the
// community page's, in localStorage.

window.AdminCode = (function () {
    'use strict';

    const SUPABASE_URL = 'https://lsamggztfizmkyljdgwq.supabase.co';
    const ANON_KEY     = 'sb_publishable_-80LQjkx2s82XnURj2DfQQ_d7ARz3js';
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const store = k => { try { return localStorage.getItem(k); } catch { return null; } };
    class SignedOut extends Error {}

    async function refreshSession(stale) {
        const run = async () => {
            // Another tab may have refreshed already; refresh tokens work once.
            if (store('bwai-auth-token') && store('bwai-auth-token') !== stale) return true;
            const r = store('bwai-auth-refresh');
            if (!r) return false;
            const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
                method: 'POST', headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
                body: JSON.stringify({ refresh_token: r }),
            });
            const d = await res.json().catch(() => null);
            if (!res.ok || !d?.access_token) return false;
            localStorage.setItem('bwai-auth-token', d.access_token);
            localStorage.setItem('bwai-auth-refresh', d.refresh_token);
            return true;
        };
        return navigator.locks ? navigator.locks.request('bwai-auth-refresh', run) : run();
    }

    // ── Authenticator codes (Supabase Auth, second step) ───
    async function auth(method, path, data, retried = false) {
        const token = store('bwai-auth-token');
        if (!token) throw new SignedOut();
        let res;
        try {
            res = await fetch(`${SUPABASE_URL}/auth/v1/${path}`, {
                method, headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                ...(data ? { body: JSON.stringify(data) } : {}),
            });
        } catch { throw new Error('No connection. Try again.'); }
        if (!res.url) throw new Error('No connection. Try again.');
        const body = await res.json().catch(() => null);
        if (res.status === 401 || body?.error_code === 'bad_jwt' || body?.error_code === 'session_not_found') {
            if (!retried && await refreshSession(token)) return auth(method, path, data, true);
            throw new SignedOut();
        }
        if (!res.ok) throw new Error(body?.error_code === 'mfa_verification_failed' ? 'That code is not right. Wait for the next one and try again.' : body?.msg || body?.message || `Something went wrong (${res.status})`);
        return body;
    }
    const factors = async () => ((await auth('GET', 'user')).factors || []).filter(f => f.factor_type === 'totp');
    async function useCode(ids, code) {
        // Any of the person's devices may have made the code, so try each.
        let last;
        for (const id of ids) {
            try {
                const ch = await auth('POST', `factors/${id}/challenge`, {});
                const d = await auth('POST', `factors/${id}/verify`, { challenge_id: ch.id, code });
                localStorage.setItem('bwai-auth-token', d.access_token);
                localStorage.setItem('bwai-auth-refresh', d.refresh_token);
                return;
            } catch (x) { if (x instanceof SignedOut) throw x; last = x; }
        }
        throw last;
    }
    async function newFactor() {
        const all = await factors();
        for (const f of all.filter(f => f.status !== 'verified')) await auth('DELETE', `factors/${f.id}`);   // half-finished set-ups
        return auth('POST', 'factors', { factor_type: 'totp', issuer: 'BirdWatchAI', friendly_name: `Device ${new Date().toISOString().slice(0, 16).replace('T', ' ')}` });
    }
    const CODE = '<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required>';
    const qrHtml = f => `<p>Scan this with an authenticator app, such as Google Authenticator or 1Password.</p>
        <img class="ac-qr" alt="QR code for your authenticator app" src="${f.totp.qr_code.startsWith('data:') ? esc(f.totp.qr_code) : 'data:image/svg+xml,' + encodeURIComponent(f.totp.qr_code)}">
        <p class="ac-key">Cannot scan it? Type this key into the app: <strong>${esc(f.totp.secret)}</strong></p>`;
    const codeOf = f => f.elements.code.value.replace(/\D/g, '');

    const verified = async () => (await factors()).filter(f => f.status === 'verified');
    const removeFactor = id => auth('DELETE', `factors/${id}`);

    // For pages without their own code screen: resolves true once a code was accepted.
    function ask() {
        return new Promise(async resolve => {
            const box = document.createElement('dialog');
            box.className = 'ac-dialog';
            let done = false;
            box.addEventListener('close', () => { box.remove(); resolve(done); });
            document.body.append(box);
            box.innerHTML = '<p>Loading…</p>';
            box.showModal();
            try {
                const ready = (await verified()).map(f => f.id);
                const made = ready.length ? null : await newFactor();
                if (!box.open) return;
                box.innerHTML = `<form><h3>${made ? 'Set up your security code' : 'Enter your security code'}</h3>
                    ${made ? '<p>Admins need a code from their phone as well as their sign-in.</p>' + qrHtml(made) : '<p>Open your authenticator app and type the 6-digit code for BirdWatchAI.</p>'}
                    <label>6-digit code ${CODE}</label><p class="ac-err" role="alert" hidden></p>
                    <div class="ac-row"><button type="button" class="ac-btn" data-cancel>Not now</button><button type="submit" class="ac-btn main">Continue</button></div></form>`;
                const form = box.querySelector('form'), err = box.querySelector('.ac-err'), go = box.querySelector('[type=submit]');
                box.querySelector('[data-cancel]').onclick = () => box.close();
                form.elements.code.focus();
                form.onsubmit = async e => {
                    e.preventDefault(); go.disabled = true; err.hidden = true;
                    try { await useCode(made ? [made.id] : ready, codeOf(form)); done = true; box.close(); }
                    catch (x) { err.textContent = x instanceof SignedOut ? 'Your sign-in has ended. Sign in again first.' : x.message; err.hidden = false; form.elements.code.select(); go.disabled = false; }
                };
            } catch (x) {
                box.innerHTML = `<h3>That did not work</h3><p>${esc(x instanceof SignedOut ? 'Your sign-in has ended. Sign in again first.' : x.message)}</p><div class="ac-row"><button type="button" class="ac-btn">Close</button></div>`;
                box.querySelector('button').onclick = () => box.close();
            }
        });
    }

    return { SUPABASE_URL, ANON_KEY, SignedOut, store, refreshSession, factors, verified, newFactor, removeFactor, useCode, qrHtml, codeOf, CODE, ask };
})();
