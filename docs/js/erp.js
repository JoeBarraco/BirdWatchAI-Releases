// Stock and orders (erp.html): the screens for the ERP in Supabase schema "erp".
//
// This file holds no data and no secrets. Every read and write goes through one function,
// public.erp_api(action, args), which checks the signed-in account against erp.staff on the
// server. Sign-in is the community page's: its session lives in localStorage, and is refreshed
// here the same way community-auth.js does it. Helpers ("pickers") only get Pick and Find.
// Admins also need an authenticator code every 12 hours; the database refuses them without it.

(function () {
    'use strict';

    const SUPABASE_URL = 'https://lsamggztfizmkyljdgwq.supabase.co';
    const ANON_KEY     = 'sb_publishable_-80LQjkx2s82XnURj2DfQQ_d7ARz3js';

    const $ = id => document.getElementById(id);
    const main = $('er-main'), dialog = $('er-dialog');
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const num = n => Number(n ?? 0).toLocaleString([], { maximumFractionDigits: 2 });
    const qty = (n, uom) => num(n) + (uom && uom !== 'ea' ? ' ' + esc(uom) : '');
    const usd = n => n == null ? '' : Number(n).toLocaleString([], { style: 'currency', currency: 'USD', maximumFractionDigits: Math.abs(n) < 0.1 && n ? 4 : 2 });
    const day = s => s ? new Date(s.length === 10 ? s + 'T12:00' : s).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '';
    const tag = (text, kind = '') => `<span class="er-tag ${kind}">${esc(text)}</span>`;
    const empty = text => `<p class="er-empty">${text}</p>`;
    const enc = encodeURIComponent;

    // ── Sign-in and calls ──────────────────────────────────
    const store = k => { try { return localStorage.getItem(k); } catch { return null; } };
    class SignedOut extends Error {}
    class CodeNeeded extends Error {}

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

    async function api(action, args = {}, retried = false) {
        const token = store('bwai-auth-token');
        if (!token) throw new SignedOut();
        let res;
        try {
            res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/erp_api`, {
                method: 'POST',
                headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ p_action: action, p_args: args }),
            });
        } catch { throw new Error('No connection. Nothing was saved.'); }
        // Offline, the site's service worker answers Supabase calls with an empty list and no URL.
        // Taking that as success would mark a pick as done when it was never saved.
        if (!res.url) throw new Error('No connection. Nothing was saved.');
        if (res.status === 401) {
            if (!retried && await refreshSession(token)) return api(action, args, true);
            throw new SignedOut();
        }
        const body = await res.json().catch(() => null);
        if (body?.message === 'Code needed') throw new CodeNeeded(body.message);
        if (!res.ok) throw new Error(body?.message || `Something went wrong (${res.status})`);
        return body;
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
        <img class="er-qr" alt="QR code for your authenticator app" src="${f.totp.qr_code.startsWith('data:') ? esc(f.totp.qr_code) : 'data:image/svg+xml,' + enc(f.totp.qr_code)}">
        <p class="er-small er-muted" style="margin-bottom:0.8rem;overflow-wrap:anywhere">Cannot scan it? Type this key into the app: <strong>${esc(f.totp.secret)}</strong></p>`;
    const codeOf = f => f.elements.code.value.replace(/\D/g, '');

    async function askCode() {
        $('er-nav').hidden = true;
        const ready = (await factors()).filter(f => f.status === 'verified').map(f => f.id);
        const made = ready.length ? null : await newFactor();
        main.innerHTML = `<form class="er-card" style="max-width:460px"><h2>${made ? 'Set up your security code' : 'Enter your security code'}</h2>
            ${made ? '<p style="margin-bottom:0.6rem">Admins need a code from their phone as well as their sign-in.</p>' + qrHtml(made) : '<p style="margin-bottom:0.8rem">Open your authenticator app and type the 6-digit code for BirdWatchAI.</p>'}
            ${field('6-digit code', CODE)}<p class="er-err" role="alert" hidden></p><button type="submit" class="er-btn main">Continue</button></form>`;
        const form = main.querySelector('form'), err = form.querySelector('.er-err'), btn = form.querySelector('button');
        if (!made) form.elements.code.focus();
        form.onsubmit = async e => {
            e.preventDefault(); btn.disabled = true; err.hidden = true;
            try { await useCode(made ? [made.id] : ready, codeOf(form)); role = ''; await render(); if (made) toast('Code set up. Add a second device in Setup.'); }
            catch (x) { if (x instanceof SignedOut) return signIn(); err.textContent = x.message; err.hidden = false; form.elements.code.select(); btn.disabled = false; }
        };
    }

    let toastTimer;
    function toast(msg) {
        const t = $('er-toast');
        t.textContent = msg; t.classList.add('show');
        clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
    }

    // ── Form dialog ────────────────────────────────────────
    // fields: html. onSave(form) returns a promise; an error stays in the dialog with the input kept.
    function openForm(title, html, saveLabel, onSave) {
        dialog.innerHTML = `<form><h2>${esc(title)}</h2>${html}<p class="er-err" role="alert" hidden></p>
            <div class="er-foot"><button type="button" class="er-btn" data-act="close">Cancel</button>
            <button type="submit" class="er-btn main">${esc(saveLabel)}</button></div></form>`;
        const form = dialog.querySelector('form'), err = form.querySelector('.er-err'), btn = form.querySelector('[type=submit]');
        form.onsubmit = async e => {
            e.preventDefault(); btn.disabled = true; err.hidden = true;
            try { const msg = await onSave(form); dialog.close(); if (msg) toast(msg); await render(); }
            catch (x) { if (x instanceof SignedOut) { dialog.close(); return signIn(); } if (x instanceof CodeNeeded) { dialog.close(); role = ''; return render(); } err.textContent = x.message; err.hidden = false; }
            finally { btn.disabled = false; }
        };
        dialog.showModal();
        form.querySelector('input,select')?.focus();
    }
    const field = (label, control) => `<label class="er-field"><span>${esc(label)}</span>${control}</label>`;
    const val = (f, n) => f.elements[n].value.trim();

    let items = [], bins = [], recipes = [], role = '';
    const binSelect = (name, selected = '') => `<select name="${name}" required><option value="">Choose a bin</option>${bins.map(b =>
        `<option ${b.code === selected ? 'selected' : ''} value="${esc(b.code)}">${esc(binName(b.code))}${b.notes && !/^Your current/.test(b.notes) ? ' · ' + esc(b.notes) : ''}</option>`).join('')}</select>`;
    const binName = c => c === 'NOBIN' ? 'No bin yet' : c === 'HOLD' ? 'Hold' : c.replace(/^BOX-0?(\d+)$/, 'Box $1');
    const binsText = s => (s || '').replace(/(NOBIN|HOLD|BOX-\d+)/g, binName);
    const homeBin = sku => { const m = /^([^(]+) \(/.exec(items.find(i => i.sku === sku)?.bins || ''); return m && m[1] !== 'NOBIN' ? m[1] : ''; };

    function skuOptions(filter = () => true) {
        $('er-skus').innerHTML = items.filter(filter).map(i => `<option value="${esc(i.sku)}">${esc(i.name)}</option>`).join('');
    }
    const lineRow = (cost, l = {}) => `<div class="er-row"><input class="grow" name="sku" list="er-skus" placeholder="Part" aria-label="Part" value="${esc(l.sku || '')}" autocomplete="off">
        <input class="qty" type="number" name="qty" min="0.01" step="any" placeholder="Qty" aria-label="Quantity" value="${l.qty ?? ''}">
        ${cost ? '<input class="qty" type="number" name="cost" min="0" step="any" placeholder="Each $" aria-label="Cost each">' : ''}</div>`;
    const linesEditor = (cost, lines = []) => `<div class="er-lines" data-cost="${cost ? 1 : ''}"><p style="font-weight:500">Parts</p>${(lines.length ? lines : [{}]).map(l => lineRow(cost, l)).join('')}</div>
        <button type="button" class="er-btn" data-act="add-line">Add another part</button>`;
    function readLines(form) {
        return [...form.querySelectorAll('.er-lines .er-row')].map(r => {
            const g = n => r.querySelector(`[name=${n}]`)?.value.trim();
            return { sku: g('sku')?.toUpperCase(), qty: g('qty'), cost: g('cost') };
        }).filter(l => l.sku).map(l => {
            if (!(Number(l.qty) > 0)) throw new Error(`Enter a quantity for ${l.sku}`);
            return { sku: l.sku, qty: Number(l.qty), ...(l.cost ? { unit_cost: Number(l.cost) } : {}) };
        });
    }

    // ── Screens ────────────────────────────────────────────
    const ORDER_STATE = { choose: ['Needs a choice', 'warn'], short: ['Missing parts', 'bad'], pick: ['Ready to pick', 'ok'], picking: ['Being picked', ''], ready: ['Ready to ship', 'ok'] };
    const JOB_STATE = { print: ['To print', ''], short: ['Missing parts', 'bad'], pick: ['Ready to pick', 'ok'], picking: ['Being picked', ''], ready: ['Ready to finish', 'ok'] };
    const stateTag = (map, s) => map[s] ? tag(...map[s]) : tag(s);
    const ADMIN_NAV = [['today', 'Today'], ['orders', 'Orders'], ['pick', 'Pick'], ['stock', 'Stock'], ['buying', 'Buying'], ['building', 'Building'], ['setup', 'Setup']];
    const PICKER_NAV = [['pick', 'Pick'], ['find', 'Find a part']];

    const screens = {
        async today() {
            const [states, jobs, plan, buys, problems, picks] = await Promise.all(
                ['open_orders', 'open_jobs', 'plan', 'purchases', 'problems', 'picks'].map(a => api(a)));
            const todo = [
                ...states.map(o => `<li><a class="er-link" href="#order/${enc(o.order_no)}"><div class="er-row"><span class="grow er-title">Order ${esc(o.order_no)}</span>${stateTag(ORDER_STATE, o.state)}</div></a></li>`),
                ...jobs.map(j => `<li><a class="er-link" href="#building"><div class="er-row"><span class="grow er-title">Build ${esc(j.job_no)}</span>${stateTag(JOB_STATE, j.state)}</div></a></li>`),
            ];
            const buy = plan.filter(p => p.action === 'buy'), build = plan.filter(p => p.action === 'build');
            const due = buys.filter(b => b.status === 'open');
            const short = (list, act, label) => `<ul class="er-list">${list.map(p => `<li><div class="er-row"><div class="grow"><div class="er-title">${esc(p.name)}</div>
                <div class="er-small er-muted">Need ${qty(p.demand, p.uom)}, have ${qty(p.have, p.uom)}${Number(p.incoming) ? `, coming ${qty(p.incoming, p.uom)}` : ''}</div></div>
                <button type="button" class="er-btn" data-act="${act}" data-sku="${esc(p.sku)}" data-qty="${p.short}">${label} ${qty(p.short, p.uom)}</button></div></li>`).join('')}</ul>`;
            return `${problems.length ? `<h2>Orders that did not come in</h2><div class="er-card">${problems.map(p => `<p>${esc(p.message)}</p>`).join('')}
                    <p class="er-small er-muted">The customer still got their license. Fix the cause, then try again.</p><button type="button" class="er-btn" data-act="resync">Try again</button></div>` : ''}
                <h2>To do</h2>${todo.length ? `<ul class="er-list">${todo.join('')}</ul>` : empty('No open orders or builds.')}
                ${build.length ? `<h2>To build</h2>${short(build, 'build', 'Build')}` : ''}
                <h2>To buy</h2>${buy.length ? short(buy, 'buy', 'Buy') : empty('Nothing is short. Set a minimum on a part to be told before it runs out.')}
                <h2>On the way</h2>${due.length ? `<ul class="er-list">${due.map(b => `<li><a class="er-link" href="#buying"><div class="er-title">${esc(b.vendor)}</div>
                    <div class="er-small er-muted">${b.lines.filter(l => l.received < l.qty).map(l => `${num(l.qty - l.received)} × ${esc(l.name)}`).join('; ')}</div></a></li>`).join('')}</ul>` : empty('No open purchases.')}`;
        },

        async orders() {
            const [orders, states] = await Promise.all([api('orders'), api('open_orders')]);
            const st = Object.fromEntries(states.map(s => [s.order_no, s.state]));
            const row = o => `<li><a class="er-link" href="#order/${enc(o.order_no)}"><div class="er-row"><div class="grow"><div class="er-title">${esc(o.order_no)} · ${esc(o.customer || 'No name')}</div>
                <div class="er-small er-muted">${day(o.ordered_at)} · ${(o.lines || []).map(l => `${num(l.qty)} × ${esc(l.name)}`).join(', ')}</div></div>
                ${o.status === 'open' ? stateTag(ORDER_STATE, st[o.order_no]) : tag(o.status === 'closed' ? 'Done' : o.status[0].toUpperCase() + o.status.slice(1))}</div></a></li>`;
            const open = orders.filter(o => o.status === 'open'), past = orders.filter(o => o.status !== 'open');
            return `<div class="er-bar"><h2>Open orders</h2><button type="button" class="er-btn main" data-act="new-order">New order</button></div>
                ${open.length ? `<ul class="er-list">${open.map(row).join('')}</ul>` : empty('No open orders. Paid shop orders appear here by themselves.')}
                <h2>Past orders</h2>${past.length ? `<ul class="er-list">${past.map(row).join('')}</ul>` : empty('None yet.')}`;
        },

        async order(no) {
            const [orders, states, needs] = await Promise.all([api('orders'), api('open_orders'), api('needs', { ref: no })]);
            const o = orders.find(x => x.order_no === no);
            if (!o) return empty('That order was not found.');
            const state = states.find(s => s.order_no === no)?.state;
            const a = o.ship_to?.address || {};
            const addr = [o.ship_to?.name, a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(' '), o.ship_to?.text].filter(Boolean);
            const act = {
                short: '<p>Some parts are not in stock yet. You can pick the rest now and pick the missing ones later.</p><button type="button" class="er-btn main" data-act="order-pick">Pick what is here</button>',
                pick: '<button type="button" class="er-btn main" data-act="order-pick">Make a pick list</button>',
                picking: '<a class="er-btn main" style="text-decoration:none;display:inline-flex;align-items:center" href="#pick">Open the pick list</a>',
                ready: '<button type="button" class="er-btn main" data-act="order-ship">Ship it</button>',
            }[state] || '';
            return `<p><a href="#orders">&larr; All orders</a></p><div class="er-bar"><h2>${esc(o.order_no)} · ${esc(o.customer || 'No name')}</h2>${o.status === 'open' ? stateTag(ORDER_STATE, state) : tag(o.status === 'closed' ? 'Done' : o.status)}</div>
                <div class="er-card" data-order="${esc(no)}"><p>${(o.lines || []).map(l => `${num(l.qty)} × ${esc(l.name)}`).join('<br>')}</p>
                <p class="er-muted er-small" style="margin:0.5rem 0">${day(o.ordered_at)} · ${esc(o.channel)} · ${usd(o.total_cents / 100)}${o.email ? ' · ' + esc(o.email) : ''}</p>
                ${addr.length ? `<p style="margin-bottom:0.75rem">${addr.map(esc).join('<br>')}</p>` : ''}
                ${o.tracking ? `<p>Sent ${day(o.shipped_at)} by ${esc(o.carrier || '')}, tracking ${esc(o.tracking)}</p>` : ''}
                ${o.parts_cost != null ? `<p class="er-small er-muted">Parts cost ${usd(o.parts_cost)}${o.postage_cents ? `, postage ${usd(o.postage_cents / 100)}` : ''}</p>` : ''}
                ${o.choices.map(c => `<div class="er-row" style="margin:0.5rem 0"><strong class="grow">${esc(c.name)} × ${num(c.qty)}</strong><select class="grow" aria-label="${esc(c.name)}" data-choice="${esc(c.choice)}"><option value="">Choose one</option>${c.options.map(x => `<option value="${esc(x.sku)}">${esc(x.name)}</option>`).join('')}</select>
                    ${c.qty > 1 ? `<input class="qty" type="number" min="1" max="${c.qty}" value="${c.qty}" aria-label="How many">` : ''}<button type="button" class="er-btn main" data-act="choose">Use this</button></div>`).join('')}
                ${o.status === 'open' ? `<div class="er-row" style="margin-top:0.75rem">${act}<button type="button" class="er-btn danger" data-act="order-cancel">Cancel order</button></div>` : ''}</div>
                ${needs.length ? `<h2>Parts</h2>${needsTable(needs, o.status === 'open')}` : ''}`;
        },

        async pick(id) {
            const picks = await api('picks');
            if (!id) {
                if (!picks.length) return `<h2>Pick lists</h2>${empty(role === 'admin' ? 'Nothing to pick. Make a pick list from an order or a build.' : 'Nothing to pick right now.')}`;
                if (picks.length > 1) return `<h2>Pick lists</h2><ul class="er-list">${picks.map(p => { const left = p.lines.filter(l => l.picked == null).length;
                    return `<li><a class="er-link" href="#pick/${p.id}"><div class="er-row"><span class="grow er-title">${p.purpose === 'ship' ? 'Ship' : 'Build'} ${esc(p.ref)}${p.build_item ? ': ' + esc(p.build_item) : ''}</span>${left ? tag(`${left} to pick`, 'warn') : tag('Picked', 'ok')}</div></a></li>`; }).join('')}</ul>`;
                id = picks[0].id;
            }
            const p = picks.find(x => String(x.id) === String(id));
            if (!p) return `<h2>All picked</h2>${empty(role === 'admin' ? 'That list is finished. <a href="#orders">Go to orders</a> to ship it.' : 'That list is finished. <a href="#pick">See what is next</a>')}`;
            const done = p.lines.filter(l => l.picked != null).length;
            return `${picks.length > 1 ? '<p><a href="#pick">&larr; All pick lists</a></p>' : ''}<h2>${p.purpose === 'ship' ? 'Pick to ship' : 'Pick to build'} ${esc(p.ref)}</h2>
                ${p.build_item ? `<p>${num(p.build_qty)} × ${esc(p.build_item)}</p>` : ''}<p class="er-muted">${done} of ${p.lines.length} picked</p><div class="er-progress"><i style="width:${100 * done / p.lines.length}%"></i></div>
                <ul class="er-list er-pick">${p.lines.map(l => `<li class="${l.picked != null ? 'done' : ''}"><div class="er-row"><span class="er-bin">${l.bin ? esc(binName(l.bin)) : '—'}</span>
                    <div class="grow"><div class="er-title">${esc(l.name)}</div><div class="er-small er-muted">${esc(l.sku)}${l.bin ? '' : ' · not counted, just add it'}</div></div><span class="er-qty">${qty(l.qty, l.uom)}</span>
                    ${l.picked == null ? `<button type="button" class="er-btn main" data-act="got" data-line="${l.line}" data-qty="${l.qty}">Got it</button>${l.bin ? `<button type="button" class="er-btn" data-act="fewer" data-line="${l.line}" data-qty="${l.qty}" data-name="${esc(l.name)}">Not enough</button>` : ''}`
                        : Number(l.picked) < Number(l.qty) ? tag(`Got ${num(l.picked)}`, 'warn') : tag('Picked', 'ok')}</div></li>`).join('')}</ul>
                ${p.purpose === 'build' && done === p.lines.length ? `<div style="margin-top:1rem"><button type="button" class="er-btn main" data-act="finish" data-job="${esc(p.ref)}" data-qty="${p.build_qty}">Finish this build</button></div>` : ''}`;
        },

        async find() {
            const list = await api('bins');
            return `<h2>Find a part</h2><input class="er-search" type="search" data-filter placeholder="Part or bin" aria-label="Find a part or bin">
                <ul class="er-list" style="margin-top:0.75rem">${list.filter(b => !['STAGE', 'WIP'].includes(b.bin)).map(b => `<li data-text="${esc((b.name + ' ' + b.sku + ' ' + binName(b.bin)).toLowerCase())}"><div class="er-row"><span class="er-bin">${esc(binName(b.bin))}</span><span class="grow er-title">${esc(b.name)}</span><span class="er-num">${qty(b.qty, b.uom)}</span></div></li>`).join('')}</ul>`;
        },

        async stock() {
            const list = items.filter(i => i.type !== 'kit');
            return `<div class="er-bar"><h2>Stock</h2><button type="button" class="er-btn" data-act="new-item">New part</button></div>
                <input class="er-search" type="search" data-filter placeholder="Search parts or bins" aria-label="Search parts or bins">
                <div class="er-tablewrap" style="margin-top:0.75rem"><table><thead><tr><th>Part</th><th class="er-num">On hand</th><th class="er-num er-hide-s">Reserved</th><th class="er-num er-hide-s">On order</th><th>Where</th></tr></thead><tbody>
                ${list.sort((a, b) => a.name.localeCompare(b.name)).map(i => `<tr data-text="${esc((i.name + ' ' + i.sku + ' ' + binsText(i.bins)).toLowerCase())}"><td><a href="#item/${enc(i.sku)}">${esc(i.name)}</a>${Number(i.available) < 0 ? ' ' + tag('Short', 'bad') : ''}</td>
                    <td class="er-num">${qty(i.on_hand, i.uom)}</td><td class="er-num er-hide-s">${Number(i.reserved) ? qty(i.reserved, i.uom) : ''}</td><td class="er-num er-hide-s">${Number(i.on_order) + Number(i.being_built) ? qty(Number(i.on_order) + Number(i.being_built), i.uom) : ''}</td><td class="er-small">${esc(binsText(i.bins).replace(/ \([^)]*\)$/, m => (i.bins || '').includes(',') ? m : ''))}</td></tr>`).join('')}</tbody></table></div>`;
        },

        async item(sku) {
            const i = items.find(x => x.sku === sku);
            if (!i) return empty('That part was not found.');
            const log = await api('ledger', { sku });
            const mine = recipes.filter(r => r.sku === sku), can = ['assembly', 'printed'].includes(i.type);
            const WHAT = { opening: 'Starting count', receive: 'Received', adjust: 'Count corrected', move: 'Moved', pick: 'Picked', unpick: 'Put back', consume: 'Used in a build', build: 'Built', ship: 'Shipped', return: 'Returned' };
            return `<p><a href="#stock">&larr; All stock</a></p><h2>${esc(i.name)}</h2><p class="er-muted er-small">${esc(i.sku)}${i.unit_cost != null ? ` · ${usd(i.unit_cost)} ${i.uom === 'g' ? 'a gram' : 'each'}` : ''} · minimum ${qty(i.reorder_point, i.uom)}</p>
                <div class="er-card" data-sku="${esc(sku)}" style="margin-top:0.75rem"><p><strong>${qty(i.on_hand, i.uom)}</strong> on hand, ${qty(i.reserved, i.uom)} reserved, ${qty(i.on_order, i.uom)} on order${Number(i.on_hold) ? `, ${qty(i.on_hold, i.uom)} on hold` : ''}</p><p>${esc(binsText(i.bins)) || 'Not in any bin'}</p>
                <div class="er-row" style="margin-top:0.75rem"><button type="button" class="er-btn main" data-act="count">Count</button><button type="button" class="er-btn" data-act="move">Move</button>${can && mine.length ? '<button type="button" class="er-btn" data-act="build" data-sku="' + esc(sku) + '">Build</button>' : ''}<button type="button" class="er-btn" data-act="edit-item">Edit</button></div></div>
                ${can ? `<h2>Parts list</h2>${mine.length ? mine.map(r => `<div class="er-card" style="margin-bottom:0.6rem"><div class="er-bar"><h3>${esc(r.name)}${r.is_default ? ' (usual)' : ''}</h3><button type="button" class="er-btn" data-act="edit-recipe" data-sku="${esc(sku)}" data-recipe="${esc(r.name)}">Edit</button></div>${r.lines.map(l => `<p>${qty(l.qty, l.uom)} × ${esc(l.name)}</p>`).join('')}</div>`).join('') : empty('No parts list yet, so this cannot be built.')}
                    ${mine.length ? '' : `<p style="margin-top:0.6rem"><button type="button" class="er-btn" data-act="edit-recipe" data-sku="${esc(sku)}" data-recipe="${i.type === 'printed' ? 'White PETG' : 'Standard'}">Add a parts list</button></p>`}` : ''}
                <h2>History</h2>${log.length ? `<div class="er-tablewrap"><table><thead><tr><th>When</th><th>What</th><th>Bin</th><th class="er-num">Change</th></tr></thead><tbody>${log.map(t => `<tr><td class="er-small">${day(t.at)}</td><td>${WHAT[t.type] || esc(t.type)}${t.ref ? ' · ' + esc(t.ref) : ''}${t.by_email ? `<div class="er-small er-muted">${esc(t.by_email)}</div>` : ''}</td><td>${esc({ STAGE: 'Packing', WIP: 'In a build' }[t.bin] || binName(t.bin))}</td><td class="er-num">${Number(t.qty) > 0 ? '+' : ''}${qty(t.qty, t.uom)}</td></tr>`).join('')}</tbody></table></div>` : empty('Nothing has happened to this part yet.')}`;
        },

        async buying() {
            const all = await api('purchases'), open = all.filter(p => p.status === 'open'), past = all.filter(p => p.status !== 'open');
            return `<div class="er-bar"><h2>On order</h2><button type="button" class="er-btn main" data-act="buy">New purchase</button></div>
                ${open.length ? open.map(p => `<div class="er-card" style="margin-bottom:0.75rem"><div class="er-bar"><h3>${esc(p.vendor)}</h3><button type="button" class="er-btn danger" data-act="close-po" data-id="${p.id}" data-name="${esc(p.vendor)}">Close</button></div>
                    <p class="er-small er-muted">${esc([p.vendor_ref, p.due_at ? 'due ' + day(p.due_at) : p.notes].filter(Boolean).join(' · '))}</p>
                    ${p.lines.map(l => `<div class="er-row" style="margin-top:0.6rem"><div class="grow"><div class="er-title">${esc(l.name)}</div><div class="er-small er-muted">${num(l.received)} of ${num(l.qty)} received${l.unit_cost != null ? ` · ${usd(l.unit_cost)} each` : ''}</div></div>
                        ${Number(l.received) < Number(l.qty) ? `<button type="button" class="er-btn main" data-act="receive" data-line="${l.line}" data-sku="${esc(l.sku)}" data-name="${esc(l.name)}" data-qty="${l.qty - l.received}">Receive</button>` : tag('Received', 'ok')}</div>`).join('')}</div>`).join('') : empty('No open purchases.')}
                ${past.length ? `<h2>Past purchases</h2><ul class="er-list">${past.map(p => `<li><div class="er-row"><div class="grow"><div class="er-title">${esc(p.vendor)}</div><div class="er-small er-muted">${p.lines.map(l => `${num(l.received)} × ${esc(l.name)}`).join('; ')}</div></div>${tag(p.status === 'received' ? 'Received' : 'Cancelled')}</div></li>`).join('')}</ul>` : ''}`;
        },

        async building() {
            const [jobs, states] = await Promise.all([api('jobs'), api('open_jobs')]);
            const st = Object.fromEntries(states.map(s => [s.job_no, s.state]));
            const open = jobs.filter(j => j.status === 'open'), past = jobs.filter(j => j.status !== 'open');
            return `<div class="er-bar"><h2>Open builds</h2><button type="button" class="er-btn main" data-act="build">New build</button></div>
                ${open.length ? `<ul class="er-list">${open.map(j => { const s = st[j.job_no]; return `<li><div class="er-row"><div class="grow"><div class="er-title">${num(j.qty)} × ${esc(j.name)}</div><div class="er-small er-muted">${esc(j.job_no)}</div></div>${stateTag(JOB_STATE, s)}
                    ${s === 'pick' || s === 'short' ? `<button type="button" class="er-btn main" data-act="job-pick" data-job="${esc(j.job_no)}">Make a pick list</button>` : ''}${s === 'picking' ? '<a href="#pick">Open the pick list</a>' : ''}
                    ${s === 'ready' || s === 'print' ? `<button type="button" class="er-btn main" data-act="finish" data-job="${esc(j.job_no)}" data-qty="${j.qty}" data-sku="${esc(j.sku)}">Finish</button>` : ''}
                    <button type="button" class="er-btn danger" data-act="job-cancel" data-job="${esc(j.job_no)}">Cancel</button></div></li>`; }).join('')}</ul>` : empty('No open builds.')}
                ${past.length ? `<h2>Past builds</h2><ul class="er-list">${past.slice(0, 50).map(j => `<li><div class="er-row"><span class="grow">${num(j.qty_good ?? j.qty)} × ${esc(j.name)}</span><span class="er-small er-muted">${esc(j.job_no)}</span>${tag(j.status === 'done' ? 'Done' : 'Cancelled')}</div></li>`).join('')}</ul>` : ''}`;
        },

        async setup() {
            const [staff, mine] = await Promise.all([api('staff'), factors()]);
            const devices = mine.filter(f => f.status === 'verified');
            return `<div class="er-bar"><h2>Bins</h2><div class="er-row"><button type="button" class="er-btn" data-act="new-bin">Add a bin</button><button type="button" class="er-btn" data-act="new-rack">Add a rack</button></div></div>
                <div class="er-tablewrap"><table><thead><tr><th>Bin</th><th class="er-num">Kinds of part</th><th>Note</th></tr></thead><tbody>${bins.map(b => `<tr><td>${esc(binName(b.code))}</td><td class="er-num">${b.items || ''}</td><td class="er-small">${esc(/^Your current/.test(b.notes || '') ? '' : b.notes)}</td></tr>`).join('')}</tbody></table></div>
                <div class="er-bar" style="margin-top:1.5rem"><h2>People</h2><button type="button" class="er-btn" data-act="new-staff">Add a person</button></div>
                <ul class="er-list">${staff.map(s => `<li><div class="er-row"><span class="grow er-title">${esc(s.email)}</span>${tag(!s.active ? 'Off' : s.role === 'admin' ? 'Full access' : 'Picks only', s.active ? 'ok' : '')}${s.email === me ? '' : `<button type="button" class="er-btn" data-act="toggle-staff" data-email="${esc(s.email)}" data-role="${esc(s.role)}" data-active="${s.active ? '' : 1}">${s.active ? 'Turn off' : 'Turn on'}</button>`}</div></li>`).join('')}</ul>
                <p class="er-small er-muted" style="margin-top:0.6rem">A person who picks only sees pick lists and bins: no customers, prices or purchases. They sign in on the community page with this email. People with full access also set up a security code the first time.</p>
                <div class="er-bar" style="margin-top:1.5rem"><h2>Your security codes</h2><button type="button" class="er-btn" data-act="new-device">Add a device</button></div>
                <ul class="er-list">${devices.map(f => `<li><div class="er-row"><span class="grow er-title">Added ${day(f.created_at)}</span>${devices.length > 1 ? `<button type="button" class="er-btn danger" data-act="drop-device" data-id="${esc(f.id)}" data-when="${esc(day(f.created_at))}">Remove</button>` : tag('Your only device', 'warn')}</div></li>`).join('')}</ul>
                <p class="er-small er-muted" style="margin-top:0.6rem">${devices.length > 1 ? 'Any of these devices can make your code.' : 'Add a second device, or a password manager that syncs, in case you lose your phone.'}</p>`;
        },
    };

    function needsTable(needs, open) {
        return `<div class="er-tablewrap"><table><thead><tr><th>Part</th><th class="er-num">Needed</th>${open ? '<th class="er-num">Picked</th><th class="er-hide-s">Where</th>' : ''}</tr></thead><tbody>${needs.map(n => {
            const miss = open && n.stocked && n.qty - n.picked > Number(n.on_hand);
            return `<tr><td>${esc(n.name)} ${miss ? tag('Missing', 'bad') : ''}</td><td class="er-num">${qty(n.qty, n.uom)}</td>${open ? `<td class="er-num">${qty(n.picked, n.uom)}</td><td class="er-small er-hide-s">${n.stocked ? esc(binsText(n.bins)) || 'None in stock' : 'Not counted'}</td>` : ''}</tr>`; }).join('')}</tbody></table></div>`;
    }

    // ── Buttons ────────────────────────────────────────────
    const orderNo = el => el.closest('[data-order]').dataset.order;
    const actions = {
        refresh: async () => { await render(); toast('Up to date'); },
        close: () => dialog.close(),
        'add-line': () => { const box = dialog.querySelector('.er-lines'); box.insertAdjacentHTML('beforeend', lineRow(box.dataset.cost)); box.lastElementChild.querySelector('input').focus(); },
        resync: async () => { await api('resync'); await render(); },
        got: async d => { await api('pick_confirm', { line: Number(d.line), qty: Number(d.qty) }); await render(); },
        fewer: d => openForm('How many did you find?', `<p style="margin-bottom:0.75rem">${esc(d.name)}: the list asks for ${num(d.qty)}.</p>${field('Number found', `<input type="number" name="qty" min="0" max="${d.qty}" step="any" value="0" required>`)}`, 'Save',
            async f => { await api('pick_confirm', { line: Number(d.line), qty: Number(val(f, 'qty')) }); return 'Saved. The rest stays on the order.'; }),
        finish: d => openForm('Finish this build', field('How many came out good?', `<input type="number" name="qty" min="0" max="${d.qty}" step="any" value="${d.qty}" required>`) + field('Where did you put them?', binSelect('bin', homeBin(d.sku))), 'Finish',
            async f => { await api('job_complete', { job_no: d.job, qty: Number(val(f, 'qty')), location: val(f, 'bin') }); return 'Build finished and added to stock'; }),
        choose: async (d, el) => {
            const row = el.closest('.er-row'), s = row.querySelector('select');
            if (!s.value) return toast('Choose one first');
            await api('order_choose', { order_no: orderNo(el), choice: s.dataset.choice, sku: s.value, qty: Number(row.querySelector('input')?.value || 1) }); await render();
        },
        'order-pick': async (d, el) => { const r = await api('order_pick', { order_no: orderNo(el) }); location.hash = `pick/${r.pick}`; },
        'job-pick': async d => { const r = await api('job_pick', { job_no: d.job }); location.hash = `pick/${r.pick}`; },
        'order-ship': (d, el) => { const no = orderNo(el); openForm(`Ship ${no}`, field('Carrier', '<input name="carrier" value="USPS Ground Advantage">') + field('Tracking number', '<input name="tracking" autocomplete="off">') + field('Postage paid ($)', '<input type="number" name="postage" min="0" step="0.01">'), 'Mark as shipped',
            async f => { await api('order_ship', { order_no: no, carrier: val(f, 'carrier'), tracking: val(f, 'tracking') || null, postage_cents: val(f, 'postage') ? Math.round(Number(val(f, 'postage')) * 100) : null }); return `${no} is shipped`; }); },
        'order-cancel': (d, el) => { const no = orderNo(el); openForm(`Cancel ${no}?`, '<p>Anything already picked goes back to its bin in the count, so put the parts back too. This does not refund the customer.</p>', 'Cancel the order', async () => { await api('order_cancel', { order_no: no }); return `${no} is cancelled`; }); },
        'job-cancel': d => openForm(`Cancel ${d.job}?`, '<p>Anything already picked goes back to its bin in the count, so put the parts back too.</p>', 'Cancel the build', async () => { await api('job_cancel', { job_no: d.job }); return `${d.job} is cancelled`; }),
        receive: d => openForm(`Receive ${d.name}`, field('How many arrived?', `<input type="number" name="qty" min="0.01" step="any" value="${d.qty}" required>`) + field('Where are you putting them?', binSelect('bin', homeBin(d.sku))), 'Add to stock',
            async f => { await api('receive', { line: Number(d.line), qty: Number(val(f, 'qty')), location: val(f, 'bin') }); return 'Added to stock'; }),
        'close-po': d => openForm(`Close this purchase from ${d.name}?`, '<p>Use this when the rest is not coming. Anything already received stays in stock.</p>', 'Close it', async () => { await api('purchase_close', { id: Number(d.id) }); return 'Purchase closed'; }),
        buy: d => { skuOptions(i => !['kit', 'assembly'].includes(i.type)); openForm('New purchase', field('Supplier', '<input name="vendor" required>') + field('Their order number', '<input name="ref" autocomplete="off">') + field('Due', '<input type="date" name="due">') + linesEditor(true, d.sku ? [{ sku: d.sku, qty: d.qty }] : []) + '<p class="er-small er-muted" style="margin-top:0.5rem">This records a purchase you have made. It does not order anything. Filament is in grams: a 1.1 kg roll is 1100.</p>', 'Save purchase',
            async f => { await api('purchase_save', { vendor: val(f, 'vendor'), ref: val(f, 'ref'), due: val(f, 'due'), lines: readLines(f) }); return 'Purchase saved'; }); },
        build: d => {
            const can = items.filter(i => recipes.some(r => r.sku === i.sku) && i.type !== 'kit').sort((a, b) => a.name.localeCompare(b.name));
            const opts = sku => recipes.filter(r => r.sku === sku).map(r => `<option>${esc(r.name)}</option>`).join('');
            if (d.sku && !can.some(i => i.sku === d.sku)) { location.hash = `item/${enc(d.sku)}`; return toast('Add a parts list first'); }
            const first = d.sku || can[0]?.sku;
            openForm('New build', field('What are you building?', `<select name="sku">${can.map(i => `<option ${i.sku === first ? 'selected' : ''} value="${esc(i.sku)}">${esc(i.name)}</option>`).join('')}</select>`) + field('Parts list', `<select name="recipe">${opts(first)}</select>`) + field('How many?', `<input type="number" name="qty" min="1" step="1" value="${Math.ceil(d.qty || 1)}" required>`), 'Start build',
                async f => { const r = await api('job_create', { sku: val(f, 'sku'), recipe: val(f, 'recipe'), qty: Number(val(f, 'qty')) }); location.hash = 'building'; return `${r.job_no} started`; });
            dialog.querySelector('[name=sku]').onchange = e => { dialog.querySelector('[name=recipe]').innerHTML = opts(e.target.value); };
        },
        count: (d, el) => { const sku = el.closest('[data-sku]').dataset.sku, i = items.find(x => x.sku === sku); openForm(`Count ${i.name}`, field('Which bin?', binSelect('bin', homeBin(sku) || (/NOBIN/.test(i.bins) ? 'NOBIN' : ''))) + field(`How many are in that bin now?${i.uom === 'g' ? ' (grams)' : ''}`, '<input type="number" name="qty" min="0" step="any" required>'), 'Save count',
            async f => { await api('count', { sku, location: val(f, 'bin'), qty: Number(val(f, 'qty')) }); return 'Count saved'; }); },
        move: (d, el) => { const sku = el.closest('[data-sku]').dataset.sku, i = items.find(x => x.sku === sku); const first = /^([^(]+) \(([\d.]+)\)/.exec(i.bins || ''); openForm(`Move ${i.name}`, field('From', binSelect('from', first?.[1])) + field('To', binSelect('to')) + field('How many?', `<input type="number" name="qty" min="0.01" step="any" value="${first?.[2] || ''}" required>`), 'Move',
            async f => { await api('move', { sku, location: val(f, 'from'), to: val(f, 'to'), qty: Number(val(f, 'qty')) }); return 'Moved'; }); },
        'edit-item': (d, el) => { const sku = el.closest('[data-sku]').dataset.sku, i = items.find(x => x.sku === sku); openForm('Edit part', field('Name', `<input name="name" value="${esc(i.name)}" required>`) + field(`Minimum to keep${i.uom === 'g' ? ' (grams)' : ''}`, `<input type="number" name="min" min="0" step="any" value="${Number(i.reorder_point)}">`), 'Save',
            async f => { await api('item_save', { sku, name: val(f, 'name'), reorder_point: Number(val(f, 'min') || 0) }); return 'Saved'; }); },
        'new-item': () => openForm('New part', field('Name', '<input name="name" required>') + field('Part number (short, like CAM-C113)', '<input name="sku" required autocapitalize="characters" autocomplete="off">') + field('Type', '<select name="type"><option value="part">Part you buy</option><option value="printed">Part you print</option><option value="assembly">Something you assemble</option><option value="raw">Filament (grams)</option><option value="packaging">Packaging</option></select>') + field('Cost each ($, optional)', '<input type="number" name="cost" min="0" step="any">') + field('Minimum to keep', '<input type="number" name="min" min="0" step="any" value="0">'), 'Add part',
            async f => { const sku = val(f, 'sku').toUpperCase(); await api('item_save', { new: true, new_sku: sku, name: val(f, 'name'), type: val(f, 'type'), unit_cost: val(f, 'cost') || null, reorder_point: Number(val(f, 'min') || 0) }); location.hash = `item/${enc(sku)}`; return 'Part added'; }),
        'edit-recipe': d => { const r = recipes.find(x => x.sku === d.sku && x.name === d.recipe); skuOptions(i => i.type !== 'kit' && i.sku !== d.sku); openForm(`Parts list: ${d.recipe}`, '<p class="er-small er-muted" style="margin-bottom:0.75rem">Parts for one piece. Filament is in grams. Builds already started keep their old list. To remove a part, clear its box.</p>' + linesEditor(false, r ? r.lines.map(l => ({ sku: l.sku, qty: Number(l.qty) })) : d.recipe.endsWith(' PETG') ? [{ sku: 'PETG-' + d.recipe.split(' ')[0].toUpperCase() }] : []), 'Save parts list',
            async f => { await api('recipe_save', { sku: d.sku, recipe: d.recipe, lines: readLines(f) }); return 'Parts list saved'; }); },
        'new-order': () => { skuOptions(i => i.type !== 'raw'); openForm('New order', field('Kind', '<select name="kind"><option value="sale">Sale</option><option value="gift">Gift</option><option value="promo">Promotion</option><option value="loan">Loan</option></select>') + field('Order number', `<input name="no" required value="M-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${String(Date.now() % 1000).padStart(3, '0')}">`) + field('Name', '<input name="name" required>') + field('Email (optional)', '<input type="email" name="email">') + field('Ship to', '<textarea name="addr" rows="2"></textarea>') + field('Total paid ($)', '<input type="number" name="total" min="0" step="0.01" value="0">') + linesEditor(false), 'Create order',
            async f => { const no = val(f, 'no'); await api('order_create', { order_no: no, kind: val(f, 'kind'), name: val(f, 'name'), email: val(f, 'email'), ship_to: val(f, 'addr') ? { text: val(f, 'addr') } : null, total_cents: Math.round(Number(val(f, 'total') || 0) * 100), lines: readLines(f) }); location.hash = `order/${enc(no)}`; return 'Order created'; }); },
        'new-bin': () => openForm('Add a bin', field('Name, like Box 16 or Filament shelf', '<input name="code" required maxlength="24">') + field('Use', '<select name="kind"><option value="bin">Normal stock</option><option value="hold">Hold: not for sale</option></select>') + field('Note (optional)', '<input name="notes">'), 'Add bin',
            async f => { const m = /^box[ -]?0*(\d+)$/i.exec(val(f, 'code')); await api('location_save', { code: m ? 'BOX-' + m[1].padStart(2, '0') : val(f, 'code'), kind: val(f, 'kind'), notes: val(f, 'notes') || null }); return 'Bin added'; }),
        'new-rack': () => openForm('Add a rack', '<p class="er-small er-muted" style="margin-bottom:0.75rem">Makes one bin for every spot, named rack, shelf, bin: A-3-02 is rack A, shelf 3, bin 2. Count shelves from the top or the bottom, but always the same way.</p>' + field('Rack letter', '<input name="rack" maxlength="1" required value="A">') + field('Shelves', '<input type="number" name="shelves" min="1" max="12" value="7" required>') + field('Bins on each shelf', '<input type="number" name="bins" min="1" max="19" value="3" required>'), 'Add rack',
            async f => { const r = await api('rack_add', { rack: val(f, 'rack'), shelves: Number(val(f, 'shelves')), bins: Number(val(f, 'bins')) }); return `${r.added} bins added`; }),
        'new-staff': () => openForm('Add a person', field('Their email', '<input type="email" name="email" required>') + field('Access', '<select name="role"><option value="picker">Picks only</option><option value="admin">Full access</option></select>'), 'Add',
            async f => { await api('staff_set', { email: val(f, 'email'), role: val(f, 'role') }); return 'Added. They can sign in on the community page with that email.'; }),
        'new-device': async () => { const made = await newFactor(); openForm('Add a device', qrHtml(made) + field('6-digit code from the new device', CODE), 'Add device', async f => { await useCode([made.id], codeOf(f)); return 'Device added'; }); },
        'drop-device': d => openForm('Remove this device?', `<p>The device added ${esc(d.when)} will stop making codes that work here.</p>`, 'Remove', async () => { await auth('DELETE', `factors/${d.id}`); return 'Device removed'; }),
        'toggle-staff': async d => { await api('staff_set', { email: d.email, role: d.role, active: !!d.active }); await render(); },
    };

    document.addEventListener('click', async e => {
        const el = e.target.closest('[data-act]');
        if (!el) return;
        const fn = actions[el.dataset.act];
        el.disabled = true;
        try { await fn(el.dataset, el); }
        catch (x) { if (x instanceof SignedOut) signIn(); else if (x instanceof CodeNeeded) { role = ''; render(); } else toast(x.message); }
        finally { el.disabled = false; }
    });
    document.addEventListener('input', e => {
        if (!e.target.matches('[data-filter]')) return;
        const words = e.target.value.toLowerCase().split(/\s+/).filter(Boolean);
        main.querySelectorAll('[data-text]').forEach(r => { r.hidden = !words.every(w => r.dataset.text.includes(w)); });
    });

    // ── Start and routing ──────────────────────────────────
    let me = '', turn = 0;
    function signIn() {
        role = ''; $('er-nav').hidden = true;
        main.innerHTML = '<div class="er-card"><h2>Sign in first</h2><p>This page uses your BirdWatchAI account. <a href="community.html">Sign in on the community page</a>, then come back here.</p></div>';
    }
    async function render() {
        const mine = ++turn;
        try {
            if (!role) { const w = await api('whoami'); me = w.email; if (!w.code_ok) return await askCode(); role = w.role; }
            const nav = role === 'admin' ? ADMIN_NAV : PICKER_NAV;
            let [name, ...rest] = location.hash.slice(1).split('/');
            const arg = decodeURIComponent(rest.join('/'));
            const allowed = role === 'admin' ? n => !!screens[n] : n => n === 'pick' || n === 'find';
            if (!allowed(name)) name = nav[0][0];
            [bins, items, recipes] = await Promise.all([api('locations'), role === 'admin' ? api('items') : [], role === 'admin' ? api('recipes') : []]);
            const html = await screens[name](arg);
            if (mine !== turn) return;   // a newer screen was opened meanwhile
            const at = { order: 'orders', item: 'stock' }[name] || name;
            $('er-nav').innerHTML = nav.map(([k, t]) => `<a href="#${k}" ${k === at ? 'aria-current="page"' : ''}>${t}</a>`).join('');
            $('er-nav').hidden = false;
            $('er-nav').querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
            const keep = main.querySelector('[data-filter]')?.value;
            main.innerHTML = html;
            const f = main.querySelector('[data-filter]');
            if (f && keep) { f.value = keep; f.dispatchEvent(new Event('input', { bubbles: true })); }
        } catch (x) {
            if (mine !== turn) return;
            if (x instanceof SignedOut) return signIn();
            if (x instanceof CodeNeeded) { role = ''; return render(); }
            main.innerHTML = `<div class="er-card"><h2>${x.message === 'Not authorized' ? 'No access' : 'That did not load'}</h2><p>${x.message === 'Not authorized' ? 'This account is not set up for stock and orders.' : esc(x.message)}</p></div>`;
        }
    }
    window.addEventListener('hashchange', () => { window.scrollTo(0, 0); render(); });
    render();
})();
