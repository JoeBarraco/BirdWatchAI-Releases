// FlightDeck (erp.html): the screens for the ERP in Supabase schema "erp".
//
// This file holds no data and no secrets. Every read and write goes through one function,
// public.erp_api(action, args), which checks the signed-in account against erp.staff on the
// server. Sign-in is the community page's: its session lives in localStorage, and is refreshed
// here the same way community-auth.js does it. Helpers ("pickers") only get Pick and Find.
// Admins also need an authenticator code every 12 hours; the database refuses them without it.

(function () {
    'use strict';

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

    // ── Sign-in and calls (session and codes: admin-code.js) ─
    const { SUPABASE_URL, ANON_KEY, SignedOut, store, refreshSession, verified, newFactor, removeFactor, useCode, qrHtml, codeOf, CODE } = window.AdminCode;
    class CodeNeeded extends Error {}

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

    async function askCode() {
        $('er-nav').hidden = true;
        const ready = (await verified()).map(f => f.id);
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
        ${cost ? '<input class="qty" type="number" name="cost" min="0" step="any" placeholder="Each $" aria-label="Cost each"><input class="er-wide" type="url" name="url" placeholder="Product link (optional)" aria-label="Product link" autocomplete="off">' : ''}</div>`;
    const linesEditor = (cost, lines = []) => `<div class="er-lines" data-cost="${cost ? 1 : ''}"><p style="font-weight:500">Parts</p>${(lines.length ? lines : [{}]).map(l => lineRow(cost, l)).join('')}</div>
        <button type="button" class="er-btn" data-act="add-line">Add another part</button>`;
    function readLines(form) {
        return [...form.querySelectorAll('.er-lines .er-row')].map(r => {
            const g = n => r.querySelector(`[name=${n}]`)?.value.trim();
            return { sku: g('sku')?.toUpperCase(), qty: g('qty'), cost: g('cost'), url: g('url') };
        }).filter(l => l.sku).map(l => {
            if (!(Number(l.qty) > 0)) throw new Error(`Enter a quantity for ${l.sku}`);
            return { sku: l.sku, qty: Number(l.qty), ...(l.cost ? { unit_cost: Number(l.cost) } : {}), ...(l.url ? { url: l.url } : {}) };
        });
    }

    // ── Screens ────────────────────────────────────────────
    const ORDER_STATE = { choose: ['Needs a choice', 'warn'], short: ['Short of parts', 'bad'], pick: ['Ready to pick', 'ok'], picking: ['Being picked', ''], ready: ['Ready to ship', 'ok'] };
    const JOB_STATE = { print: ['To print', ''], short: ['Short of parts', 'bad'], pick: ['Ready to pick', 'ok'], picking: ['Being picked', ''], ready: ['Ready to complete', 'ok'] };
    const stateTag = (map, s) => map[s] ? tag(...map[s]) : tag(s);
    const ADMIN_NAV = [['today', 'Today'], ['orders', 'Orders'], ['pick', 'Pick'], ['products', 'Products'], ['stock', 'Inventory'], ['buying', 'Purchasing'], ['building', 'Jobs'], ['projects', 'Projects'], ['reports', 'Reports'], ['setup', 'Setup']];
    const PICKER_NAV = [['pick', 'Pick'], ['find', 'Find a part']];

    // ── Where to buy a part again ─
    const AMAZON_NO = /\b\d{3}-\d{7}-\d{7}\b/;
    function buyLink(s) {
        const no = AMAZON_NO.exec(s.last_ref || '')?.[0], url = /^https?:\/\//.test(s.url || '') ? s.url : s.supplier === 'Amazon' && no ? `https://www.amazon.com/your-orders/order-details?orderID=${no}` : '';
        return url ? `<a class="er-buy" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${s.url ? 'Buy again' : 'Last order'} &#8599;</a>` : '';
    }
    // No purchase on file: search Amazon for the part's name, without notes in brackets such as (new).
    const searchLink = name => `<a class="er-buy" href="https://www.amazon.com/s?k=${enc(String(name || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim())}" target="_blank" rel="noopener noreferrer">Search Amazon &#8599;</a>`;
    const supplierName = s => esc(s.supplier) + (s.seller && s.seller !== s.supplier ? `<span class="er-muted">, ${esc(s.seller)}</span>` : '');
    const supplierForm = s => field('Supplier, like Amazon', `<input name="supplier" value="${esc(s.supplier || '')}" required>`) + field('Seller, if the supplier is a marketplace', `<input name="seller" value="${esc(s.seller || '')}">`)
        + field('Product link', `<input type="url" name="url" value="${esc(s.url || '')}" placeholder="https://" autocomplete="off">`) + field('Supplier part number (Amazon links fill this in)', `<input name="ssku" value="${esc(s.supplier_sku || '')}" autocomplete="off">`)
        + field('Pieces in a pack', `<input type="number" name="pack" min="0.001" step="any" value="${s.pack_qty ?? ''}">`) + field('Price of a pack ($)', `<input type="number" name="price" min="0" step="any" value="${s.pack_cost ?? ''}">`)
        + field('Last order number', `<input name="ref" value="${esc(s.last_ref || '')}" autocomplete="off">`) + field('Last ordered', `<input type="date" name="on" value="${esc(s.last_ordered || '')}">`);
    const readSupplier = f => ({ supplier: val(f, 'supplier'), seller: val(f, 'seller'), url: val(f, 'url'), supplier_sku: val(f, 'ssku'), pack_qty: num0(f, 'pack'), pack_cost: num0(f, 'price'), ref: val(f, 'ref'), on: val(f, 'on') });
    let suppliers = [];

    // Open purchases, one row a part, soonest first. Today shows what is still to come (brief).
    function onOrder(open, brief = false) {
        const stock = Object.fromEntries(items.map(i => [i.sku, i]));
        const lines = open.flatMap(p => p.lines.map((l, n) => ({ ...l, p, first: !n }))).filter(l => !brief || Number(l.received) < Number(l.qty)).sort((x, y) => (x.p.due_at || '9999').localeCompare(y.p.due_at || '9999') || x.p.id - y.p.id || (x.first ? -1 : 1));
        const late = d => d && d.slice(0, 10) < new Date().toLocaleDateString('en-CA');
        return lines.length ? `<div class="er-tablewrap"><table class="er-dense"><thead><tr><th>Due</th><th class="er-hide-s">Supplier</th><th class="er-hide-m">Their order number</th><th>Part</th><th class="er-num er-hide-s">Ordered</th><th class="er-num er-hide-s">Received</th><th class="er-num er-show-only">Left</th><th class="er-num er-hide-s">Cost each</th><th class="er-num er-hide-s">Total</th><th></th></tr></thead><tbody>
                    ${lines.map(l => { const p = l.p, left = Number(l.qty) - Number(l.received), uom = stock[l.sku]?.uom; return `<tr><td class="er-small" style="white-space:nowrap">${p.due_at ? `<span class="${left > 0 && late(p.due_at) ? 'er-low' : ''}">${day(p.due_at).replace(/, \d{4}$/, '')}</span>` : '<span class="er-muted">Not set</span>'}</td><td class="er-hide-s">${esc(p.vendor)}</td><td class="er-small er-hide-m">${esc(p.vendor_ref || '')}</td><td><a href="#item/${enc(l.sku)}">${esc(l.name)}</a><div class="er-show-s er-small er-muted">${esc(p.vendor)}</div></td><td class="er-num er-hide-s">${qty(l.qty, uom)}</td><td class="er-num er-hide-s">${qty(l.received, uom)}</td><td class="er-num er-show-only">${qty(left, uom)}</td><td class="er-num er-hide-s">${l.unit_cost == null ? '' : usd(l.unit_cost)}</td><td class="er-num er-hide-s">${l.unit_cost == null ? '' : usd(l.unit_cost * l.qty)}</td>
                        <td class="er-num">${left > 0 ? `<button type="button" class="er-btn main er-slim" data-act="receive" data-line="${l.line}" data-sku="${esc(l.sku)}" data-name="${esc(l.name)}" data-qty="${left}">Receive</button>` : tag('Received', 'ok')}${l.first && !brief ? ` <button type="button" class="er-btn er-slim" data-act="edit-po" data-id="${p.id}">Edit</button>` : ''}</td></tr>`; }).join('')}</tbody></table></div>` : empty('No open purchases.');
    }

    // The bill of materials as a tree, for a product or for a part that is made.
    function bomTree(b, data, key) {
        if (tree.key !== key) tree = { key, open: new Set(b.bom.length === 1 ? ['0'] : []) };
        tree.data = data; tree.nodes = {};
        const TYPE = { part: 'Purchased', printed: 'Printed', raw: 'Raw material', assembly: 'Assembly', kit: 'Kit', packaging: 'Packaging' };
        const pad = level => `style="padding-left:${0.5 + level * 1.25}rem"`;
        const rows = (list, level, up) => list.flatMap((n, x) => {
            const path = up + (n.up?.line || x), c = b.each(n), link = n.sku && !['kit', 'choice'].includes(n.type) && n.stocked, holds = ['kit', 'assembly', 'printed'].includes(n.type);
            tree.nodes[path] = n;
            const have = n.digital || n.unmapped ? null : n.type === 'choice' ? b.anyOf(n) : n.type === 'kit' ? b.sets(n) : n.stocked ? b.avail(n.sku) : null;
            return [`<tr data-path="${path}" data-level="${level}"${n.children.length ? ' data-full' : ''}><td ${pad(level)}><div class="er-node">${n.children.length ? `<button type="button" class="er-twist" data-act="twist" data-path="${path}" aria-label="What is in ${esc(n.name)}"></button>` : '<span class="er-twist"></span>'}<div>${link ? `<a href="#item/${enc(n.sku)}">${esc(n.name)}</a>` : esc(n.name)}${n.type === 'choice' ? `<div class="er-small er-muted">Depends on the order: ${n.options.map(esc).join(', or ')}</div>` : ''}${holds && !n.children.length ? `<button type="button" class="er-btn er-slim" data-act="add-node" data-path="${path}" aria-label="Add a bill of materials to ${esc(n.name)}">+ Add a bill of materials</button>` : ''}</div></div></td>
                <td class="er-small er-hide-s">${n.digital ? 'Digital' : n.type === 'choice' ? 'Choice' : TYPE[n.type] || ''}</td><td class="er-num">${qty(n.qty, n.uom)}</td>
                <td class="er-num">${have != null ? `<span class="${have < n.qty ? 'er-low' : ''}">${qty(have, n.uom)}</span>` : n.sku && n.type !== 'choice' ? '<span class="er-small er-muted">Not counted</span>' : ''}</td>
                <td class="er-num er-hide-s">${c == null ? '' : usd(c * n.qty) + (b.partial(n) ? '+' : '')}</td>
                <td class="er-num">${n.sku ? `<button type="button" class="er-btn er-slim" data-act="${n.type === 'choice' ? 'choice' : 'edit-node'}" data-path="${path}" aria-label="Edit ${esc(n.name)}">Edit</button>` : ''}</td></tr>`,
                ...rows(n.children, level + 1, path + '.'),
                ...(n.children.length ? [`<tr data-path="${path}.add" data-level="${level + 1}"><td ${pad(level + 1)} colspan="6"><button type="button" class="er-btn er-slim" data-act="add-node" data-path="${path}">+ Add a part to ${esc(n.name)}</button>${n.type === 'kit' ? ` <button type="button" class="er-btn er-slim" data-act="choice" data-path="${path}" data-new="1">+ Add a choice</button>` : ''}</td></tr>`] : [])];
        });
        setTimeout(paintTree);
        return `<div class="er-bar" style="margin-top:1.5rem"><h2>Bill of materials</h2><div class="er-row"><button type="button" class="er-btn er-slim" data-act="tree-less">Close a level</button><button type="button" class="er-btn er-slim" data-act="tree-more">Open a level</button></div></div><div class="er-tablewrap"><table class="er-bom"><thead><tr><th>Component</th><th class="er-hide-s">Type</th><th class="er-num">Qty for 1</th><th class="er-num">Available</th><th class="er-num er-hide-s">Cost</th><th></th></tr></thead><tbody>${rows(b.bom, 0, '').join('')}</tbody></table></div>`;
    }

    // ── Reports: each returns columns and rows, drawn once for the screen, paper and CSV ─
    // A cell is text, a number, or { v: value for the file, t: what is shown }.
    const $$ = n => n == null ? { v: '', t: '<span class="er-muted">Not known</span>' } : { v: Math.round(n * 10000) / 10000, t: usd(n) };
    const q$ = (n, uom) => ({ v: Number(n), t: qty(n, uom) });
    const isoDay = d => d.toLocaleDateString('en-CA');
    const TYPE_NAME = { part: 'Purchased parts', printed: 'Printed parts', raw: 'Filament', assembly: 'Assemblies', packaging: 'Packaging' };
    const REPORTS = {
        value: ['Inventory value', 'What you own and what it is worth, by kind of part.', async () => {
            const book = costBook(await api('products')), rows = [], sums = [];
            for (const [type, name] of Object.entries(TYPE_NAME)) {
                const list = items.filter(i => i.type === type).map(i => ({ i, n: Number(i.on_hand) + Number(i.on_hold) + Number(i.picked), c: book.of(i.sku) })).filter(x => x.n > 0).sort((a, b) => b.n * b.c.v - a.n * a.c.v);
                if (!list.length) continue;
                const sum = list.reduce((t, x) => t + x.n * x.c.v, 0); sums.push(sum);
                rows.push(...list.map(({ i, n, c }) => [name, i.sku, i.name, q$(n, i.uom), $$(c.v || null), $$(c.v ? n * c.v : null)]), { sum: [`${name}, total`, '', '', '', '', $$(sum)] });
            }
            return { cols: ['Kind', 'BW part #', 'Name', '#On hand', '#Avg cost', '#Value'], rows, foot: ['Everything', '', '', '', '', $$(sums.reduce((a, b) => a + b, 0))], note: 'Includes stock on hold and picked. Parts with no cost count as zero.' };
        }],
        count: ['Count sheet', 'What should be in each bin, with a blank column to write in. Print it and walk the shelves.', async () => {
            const list = await api('bins');
            return { cols: ['Bin', 'BW part #', 'Name', '#Should be', '#Counted'], rows: list.filter(b => Number(b.qty)).map(b => [binName(b.bin), b.sku, b.name, q$(b.qty, b.uom), '']), note: 'Enter differences with Adjust Count on the part.' };
        }],
        margin: ['Product margins', 'Price, parts and Stripe fee for everything you sell, and how many sold.', async () => {
            const [data, sold] = await Promise.all([api('products'), api('sold')]), R = sold.rates, by = Object.fromEntries(sold.lines.map(x => [x.key, x])); rates = R;
            const fee = (pr, yearly) => pr > 0 ? Math.round(pr * (Number(R.pct) + (yearly ? Number(R.billing) : 0)) + Number(R.cents)) / 100 : 0;
            const all = [...sellable(data), ...data.shop.filter(x => x.active && !x.ships).map(x => ({ ...x, digital: true }))].filter(p => p.price > 0)
                .map(p => { const x = by[p.key] || {}; return { no: productNo(p), name: p.name, price: p.price / 100, c: bomOf(p.key, data).avg, digital: p.digital, paid: Number(x.paid || 0), free: Number(x.free || 0), took: Number(x.cents || 0) / 100 }; });
            all.push(...sold.plans.map(x => ({ no: 'PLAN-' + x.tier.toUpperCase(), name: x.name, price: x.price / 100, c: { v: 0, part: false }, digital: true, yearly: true, paid: x.sold, free: x.free, took: null, now: x.active })));
            const t = all.reduce((q, x) => ({ paid: q.paid + x.paid, free: q.free + x.free, took: q.took + (x.took || 0) }), { paid: 0, free: 0, took: 0 });
            return { top: `<div class="er-row er-noprint" style="margin-bottom:0.75rem"><span class="er-small er-muted">Stripe: ${num(R.pct)}% + ${R.cents}¢ a sale, and ${num(R.billing)}% more on yearly plans.</span><button type="button" class="er-btn er-slim" data-act="rates">Change</button></div>`,
                cols: ['BW part #', 'Product', '#Price', '#Parts', '#Stripe fee', '#Left', '#Left %', '#Sold', '#Given free', '#Taken in', 'Notes'],
                rows: all.map(x => { const f = fee(x.price, x.yearly), left = x.price - x.c.v - f; return [x.no, x.name, $$(x.price), $$(x.c.v), $$(f), $$(left), { v: Math.round(left / x.price * 1000) / 10, t: `${Math.round(left / x.price * 100)}%` }, x.paid, x.free || '', x.took == null ? { v: '', t: '' } : $$(x.took), x.yearly ? `Yearly, ${x.now} paying now` : x.digital ? 'Digital, no parts' : x.c.part ? 'Some parts have no cost yet' : '']; }),
                foot: ['All', '', '', '', '', '', '', t.paid, t.free || '', $$(t.took), ''],
                note: 'The Stripe fee is for one item bought alone with a US card. On a bigger order the fixed part is paid only once; cards from other countries cost more. Your time, packing and postage are not included. Sold counts what was bought by itself: a license inside a bundle counts as the bundle. Taken in is after discounts, before the fee. For plans, given free counts the feeders you gave one to; your own feeders, your own purchases and test feeders are left out. Plans do not show what they took in, and renewals are not counted.' };
        }],
        sales: ['Sales by month', 'Orders and what came in.', async () => {
            const by = {}; for (const o of (await api('orders')).filter(o => o.status !== 'cancelled')) { const m = by[isoDay(new Date(o.ordered_at)).slice(0, 7)] ??= { n: 0, free: 0, paid: 0, parts: 0, post: 0, gaps: 0 }; m.n++; if (!o.total_cents) m.free++; m.paid += o.total_cents / 100; m.parts += Number(o.parts_cost || 0); m.post += (o.postage_cents || 0) / 100; if (o.parts_cost == null) m.gaps++; }
            const row = (k, m) => [k, m.n, m.free, $$(m.paid), m.gaps === m.n ? $$(null) : $$(m.parts), m.gaps === m.n ? $$(null) : $$(m.post), m.gaps], keys = Object.keys(by).sort().reverse(), all = keys.reduce((t, k) => { for (const f in t) t[f] += by[k][f]; return t; }, { n: 0, free: 0, paid: 0, parts: 0, post: 0, gaps: 0 });
            return { cols: ['Month', '#Orders', '#Paid nothing', '#Customers paid', '#Parts cost', '#Postage', '#Cost not recorded'], rows: keys.map(k => row(k, by[k])), foot: keys.length ? row('All', all) : null, note: 'Customers paid includes shipping and tax. Parts cost and postage are recorded when an order is shipped from FlightDeck, so earlier orders show under Cost not recorded.' };
        }],
        spend: ['Purchases by supplier', 'What you have on order and what has arrived, before tax and shipping.', async () => {
            const by = {}; for (const p of (await api('purchases')).filter(p => p.status !== 'cancelled')) { const m = by[p.vendor] ??= { n: 0, got: 0, due: 0 }; m.n++; for (const l of p.lines) { m.got += Number(l.received) * Number(l.unit_cost || 0); if (p.status === 'open') m.due += Math.max(0, l.qty - l.received) * Number(l.unit_cost || 0); } }
            const list = Object.entries(by).sort((a, b) => b[1].got + b[1].due - a[1].got - a[1].due), t = list.reduce((x, [, m]) => ({ n: x.n + m.n, got: x.got + m.got, due: x.due + m.due }), { n: 0, got: 0, due: 0 });
            return { cols: ['Supplier', '#Purchases', '#Received', '#Still to come', '#Total'], rows: list.map(([k, m]) => [k, m.n, $$(m.got), $$(m.due), $$(m.got + m.due)]), foot: list.length ? ['All', t.n, $$(t.got), $$(t.due), $$(t.got + t.due)] : null, note: 'Only purchases recorded in FlightDeck. Stock you already had on January 2, 2027 came in as a starting count.' };
        }],
        moves: ['Stock movements', 'Every change to stock: what, when, where and who.', async (since, until) => {
            const now = new Date(), ok = d => /^\d{4}-\d\d-\d\d$/.test(d || ''); since = ok(since) ? since : isoDay(new Date(now.getTime() - 30 * 864e5)); until = ok(until) ? until : isoDay(now);
            const WHAT = { opening: 'Starting count', receive: 'Received', adjust: 'Count adjusted', move: 'Moved', pick: 'Picked', unpick: 'Put back', consume: 'Issued to a job', build: 'Completed by a job', ship: 'Shipped', return: 'Returned' }, list = await api('movements', { since, until });
            return { top: `<div class="er-row er-noprint" style="margin-bottom:0.75rem"><label>From <input type="date" data-since value="${since}" style="width:auto"></label><label>To <input type="date" data-until value="${until}" style="width:auto"></label></div>`, cols: ['When', 'What', 'BW part #', 'Name', 'Bin', '#Change', 'For', 'By'],
                rows: list.map(t => [{ v: t.at, t: new Date(t.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) }, WHAT[t.type] || t.type, t.sku, t.name, { STAGE: 'Staging', WIP: 'In process' }[t.bin] || binName(t.bin), { v: Number(t.qty), t: (t.qty > 0 ? '+' : '') + qty(t.qty, t.uom) }, t.ref || '', t.by_email || '']), note: list.length === 5000 ? 'Showing the newest 5,000. Choose a shorter period to see the rest.' : '' };
        }],
    };
    let shown = null, rates = null;
    const cellText = c => c && typeof c === 'object' ? c.t : esc(c ?? ''), cellFile = c => c && typeof c === 'object' ? c.v : c ?? '';
    function saveCsv() {
        // Text that a spreadsheet would run as a formula is made plain text.
        const one = c => { let v = cellFile(c); if (typeof v === 'string' && /^[=+\-@\t\r]/.test(v)) v = "'" + v; v = String(v); return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
        const lines = [shown.cols.map(c => c.replace(/^#/, '')), ...shown.rows.filter(r => !r.sum), ...(shown.foot ? [shown.foot] : [])].map(r => r.map(one).join(','));
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv' })); a.download = `FlightDeck ${shown.name} ${isoDay(new Date())}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }

    const projectForm = x => field('Name, like Squirrel Sweep', `<input name="name" maxlength="80" value="${esc(x.name || '')}" required>`) + field('Notes (optional)', `<textarea name="notes" rows="3">${esc(x.notes || '')}</textarea>`);
    let projects = [];

    const screens = {
        async projects() {
            projects = await api('projects'); const book = costBook(await api('products')), by = Object.fromEntries(items.map(i => [i.sku, i]));
            return `<div class="er-bar"><h2>Projects</h2><button type="button" class="er-btn main" data-act="project">New project</button></div>
                ${projects.length ? `<div class="er-tablewrap"><table><thead><tr><th>Project</th><th class="er-num">Parts</th><th class="er-num">Value on hand</th><th></th></tr></thead><tbody>${projects.map(x => `<tr><td><a href="#project/${x.id}">${esc(x.name)}</a>${x.notes ? `<div class="er-small er-muted er-desc">${esc(x.notes)}</div>` : ''}</td><td class="er-num">${x.skus.length}</td><td class="er-num">${usd(x.skus.reduce((t, k) => t + Number(by[k]?.on_hand || 0) * book.of(k).v, 0))}</td><td class="er-num">${x.active ? '' : tag('Finished')}</td></tr>`).join('')}</tbody></table></div>` : empty('No projects yet. Make one to keep the parts for something you are developing together.')}`;
        },

        async project(id) {
            const [list, data] = await Promise.all([api('projects'), api('products')]), x = (projects = list).find(y => y.id === Number(id));
            if (!x) return empty('That project was not found.');
            const book = costBook(data), by = Object.fromEntries(items.map(i => [i.sku, i])), info = Object.fromEntries(data.items.map(i => [i.sku, i])), rows = x.skus.map(k => ({ sku: k, name: info[k].name, uom: info[k].uom, type: info[k].type, c: book.of(k), ...(by[k] || {}) })).sort((a, b) => a.name.localeCompare(b.name)), worth = i => Number(i.on_hand || 0) * i.c.v;
            return `<p><a href="#projects">&larr; All projects</a></p><div class="er-bar"><h2>${esc(x.name)}</h2><div class="er-row">${x.active ? '' : tag('Finished')}<button type="button" class="er-btn" data-act="project" data-id="${x.id}">Edit</button></div></div>${x.notes ? `<p class="er-desc" style="white-space:pre-line">${esc(x.notes)}</p>` : ''}
                ${projectBoms(x, data)}
                <div class="er-bar" style="margin-top:1.5rem"><h2>Parts</h2><button type="button" class="er-btn main" data-act="project-add" data-id="${x.id}">Add parts</button></div>
                ${rows.length ? `<div class="er-tablewrap"><table class="er-dense"><thead><tr><th class="er-hide-m">BW part #</th><th>Name</th><th class="er-num">On hand</th><th class="er-num er-hide-s">On order</th><th class="er-num er-hide-s">Avg cost</th><th class="er-num er-hide-s">Value</th><th class="er-hide-s">Where</th><th></th></tr></thead><tbody>${rows.map(i => `<tr><td class="er-small er-hide-m er-sku">${esc(i.sku)}</td><td>${by[i.sku] ? `<a href="#item/${enc(i.sku)}">${esc(i.name)}</a>` : esc(i.name)}</td><td class="er-num">${by[i.sku] ? qty(i.on_hand, i.uom) : '<span class="er-small er-muted">Not counted</span>'}</td><td class="er-num er-hide-s">${Number(i.on_order) + Number(i.being_built) ? qty(Number(i.on_order) + Number(i.being_built), i.uom) : ''}</td><td class="er-num er-hide-s">${money(i.c)}</td><td class="er-num er-hide-s">${worth(i) ? usd(worth(i)) : ''}</td><td class="er-small er-hide-s">${esc(binsText(i.bins))}</td><td class="er-num"><button type="button" class="er-btn er-slim" data-act="project-drop" data-id="${x.id}" data-sku="${esc(i.sku)}" aria-label="Take ${esc(i.name)} out of this project">Remove</button></td></tr>`).join('')}</tbody><tfoot><tr><td class="er-hide-m"></td><td>${rows.length} parts</td><td></td><td class="er-hide-s"></td><td class="er-hide-s"></td><td class="er-num er-hide-s">${usd(rows.reduce((t, i) => t + worth(i), 0))}</td><td class="er-hide-s"></td><td></td></tr></tfoot></table></div>` : empty('No parts yet.')}
                <p class="er-small er-muted" style="margin-top:0.6rem">A project keeps parts together so you can find them. It does not reserve them, and a part can be in more than one.</p>`;
        },

        async reports() {
            return `<h2>Reports</h2><ul class="er-list">${Object.entries(REPORTS).map(([k, [name, what]]) => `<li><a class="er-link" href="#report/${k}"><div class="er-title">${name}</div><div class="er-small er-muted">${what}</div></a></li>`).join('')}</ul>`;
        },

        async report(arg) {
            const [key, ...rest] = arg.split('/'), rep = Object.hasOwn(REPORTS, key) && REPORTS[key];
            if (!rep) return empty('That report was not found.');
            const out = await rep[2](...rest); shown = { ...out, name: rep[0] };
            const num_ = out.cols.map(c => c[0] === '#'), tr = (r, tag_ = 'td') => `<tr>${r.map((c, n) => `<${tag_}${num_[n] ? ' class="er-num"' : ''}>${cellText(c)}</${tag_}>`).join('')}</tr>`;
            return `<p class="er-noprint"><a href="#reports">&larr; All reports</a></p><div class="er-bar"><div><h2>${rep[0]}</h2><p class="er-small er-muted">${day(isoDay(new Date()))}</p></div><div class="er-row er-noprint"><button type="button" class="er-btn er-slim" data-act="print">Print</button><button type="button" class="er-btn er-slim" data-act="csv">Download for Excel</button></div></div>${out.top || ''}
                ${out.rows.length ? `<div class="er-tablewrap"><table class="er-dense er-report"><thead><tr>${out.cols.map((c, n) => `<th${num_[n] ? ' class="er-num"' : ''}>${esc(c.replace(/^#/, ''))}</th>`).join('')}</tr></thead><tbody>${out.rows.map(r => r.sum ? tr(r.sum).replace('<tr>', '<tr class="er-sum">') : tr(r)).join('')}</tbody>${out.foot ? `<tfoot>${tr(out.foot)}</tfoot>` : ''}</table></div>` : empty('Nothing to show yet.')}
                ${out.note ? `<p class="er-small er-muted" style="margin-top:0.6rem">${out.note}</p>` : ''}`;
        },

        async today() {
            const [states, jobs, plan, buys, problems, picks, sup] = await Promise.all(
                ['open_orders', 'open_jobs', 'plan', 'purchases', 'problems', 'picks', 'suppliers'].map(a => api(a)));
            const todo = [
                ...states.map(o => `<li><a class="er-link" href="#order/${enc(o.order_no)}"><div class="er-row"><span class="grow er-title">Order ${esc(o.order_no)}</span>${stateTag(ORDER_STATE, o.state)}</div></a></li>`),
                ...jobs.map(j => `<li><a class="er-link" href="#building"><div class="er-row"><div class="grow"><div class="er-title">${num(j.qty)} × ${esc(j.name)}</div><div class="er-small er-muted">Job ${esc(j.job_no)}${j.auto ? ' · opened by a minimum' : ''}</div></div>${stateTag(JOB_STATE, j.state)}</div></a></li>`),
            ];
            const buy = plan.filter(p => p.action === 'buy'), build = plan.filter(p => p.action === 'build');
            const due = buys.filter(b => b.status === 'open');
            suppliers = sup;
            const lastFrom = (sku, name) => { const x = suppliers.find(y => y.sku === sku); return x ? `<div class="er-small">${x.last_ordered ? 'Last bought from' : 'Supplier:'} ${supplierName(x)}${x.last_ordered ? `, ${day(x.last_ordered)}` : ''} ${buyLink(x) || searchLink(name)}</div>` : `<div class="er-small">No purchase on file. ${searchLink(name)} <a href="#item/${enc(sku)}" style="margin-left:0.6rem">Add where to buy it</a></div>`; };
            const short = (list, act, label) => `<ul class="er-list">${list.map(p => `<li><div class="er-row"><div class="grow"><div class="er-title">${esc(p.name)}</div>
                <div class="er-small er-muted">Need ${qty(p.demand, p.uom)}, have ${qty(p.have, p.uom)}${Number(p.incoming) ? `, coming ${qty(p.incoming, p.uom)}` : ''}</div>${act === 'buy' ? lastFrom(p.sku, p.name) : ''}</div>
                <button type="button" class="er-btn" data-act="${act}" data-sku="${esc(p.sku)}" data-qty="${p.short}">${label} ${qty(p.short, p.uom)}</button></div></li>`).join('')}</ul>`;
            return `${problems.length ? `<h2>Orders that did not come in</h2><div class="er-card">${problems.map(p => `<p>${esc(p.message)}</p>`).join('')}
                    <p class="er-small er-muted">The customer still got their license. Fix the cause, then try again.</p><button type="button" class="er-btn" data-act="resync">Try again</button></div>` : ''}
                <h2>To do</h2>${todo.length ? `<ul class="er-list">${todo.join('')}</ul>` : empty('No open orders or jobs.')}
                ${build.length ? `<h2>To make</h2>${short(build, 'build', 'Create job:')}` : ''}
                <h2>To buy</h2>${buy.length ? short(buy, 'buy', 'Buy') : empty('Nothing is short. Set a minimum on a product, or a reorder point on a part, to be told before it runs out.')}
                <h2>On the way</h2>${onOrder(due, true)}`;
        },

        async orders() {
            const [orders, states] = await Promise.all([api('orders'), api('open_orders')]);
            const st = Object.fromEntries(states.map(s => [s.order_no, s.state]));
            const lines = (o, f) => (o.lines || []).map(l => `<div>${f(l)}</div>`).join('');
            const sent = o => o.shipped_at ? `${day(o.shipped_at).replace(/, \d{4}$/, '')}${o.tracking ? `<div class="er-muted er-date">${esc([o.carrier, o.tracking].filter(Boolean).join(' '))}</div>` : ''}` : '';
            const row = o => `<tr><td class="er-nowrap"><a href="#order/${enc(o.order_no)}">${esc(o.order_no)}</a><div class="er-show-s er-small er-muted">${day(o.ordered_at).replace(/, \d{4}$/, '')}</div></td><td class="er-small er-hide-s er-nowrap">${day(o.ordered_at)}</td><td>${esc(o.customer || 'No name')}<div class="er-show-s er-small er-muted">${lines(o, l => `${num(l.qty)} × ${esc(l.name)}`)}</div></td>
                <td class="er-hide-s">${lines(o, l => esc(l.name))}</td><td class="er-num er-hide-s">${lines(o, l => num(l.qty))}</td><td class="er-num er-hide-s">${usd(o.total_cents / 100)}</td><td class="er-small er-hide-m">${esc(o.channel)}</td><td class="er-small er-hide-m">${sent(o)}</td>
                <td class="er-num">${o.status === 'open' ? stateTag(ORDER_STATE, st[o.order_no]) : tag(o.status === 'closed' ? 'Done' : o.status[0].toUpperCase() + o.status.slice(1))}</td></tr>`;
            const table = list => `<div class="er-tablewrap"><table class="er-dense er-orders"><thead><tr><th>Order #</th><th class="er-hide-s">Ordered</th><th>Customer</th><th class="er-hide-s">Item</th><th class="er-num er-hide-s">Qty</th><th class="er-num er-hide-s">Total</th><th class="er-hide-m">From</th><th class="er-hide-m">Sent</th><th class="er-num">Status</th></tr></thead><tbody>${list.map(row).join('')}</tbody></table></div>`;
            const open = orders.filter(o => o.status === 'open'), past = orders.filter(o => o.status !== 'open');
            return `<div class="er-bar"><h2>Open orders</h2><button type="button" class="er-btn main" data-act="new-order">New order</button></div>
                ${open.length ? table(open) : empty('No open orders. Paid shop orders appear here by themselves.')}
                <h2>Past orders</h2>${past.length ? table(past) : empty('None yet.')}`;
        },

        async order(no) {
            const [orders, states, needs] = await Promise.all([api('orders'), api('open_orders'), api('needs', { ref: no })]);
            const o = orders.find(x => x.order_no === no);
            if (!o) return empty('That order was not found.');
            const state = states.find(s => s.order_no === no)?.state;
            const a = o.ship_to?.address || {};
            const addr = [o.ship_to?.name, a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(' '), o.ship_to?.text].filter(Boolean);
            const act = {
                short: '<p>Some parts are not in stock yet. You can pick the rest now and pick the short ones later.</p><button type="button" class="er-btn main" data-act="order-pick">Pick what is here</button>',
                pick: '<button type="button" class="er-btn main" data-act="order-pick">Make a pick list</button>',
                picking: '<a class="er-btn main" style="text-decoration:none;display:inline-flex;align-items:center" href="#pick">Open the pick list</a>',
                ready: '<button type="button" class="er-btn main" data-act="order-ship">Ship it</button>',
            }[state] || '';
            const facts = [['Ordered', day(o.ordered_at)], ['From', esc(o.channel)], ['Customer', esc(o.customer || '')], ['Email', esc(o.email || '')], ['Ship to', addr.map(esc).join('<br>')],
                ['Sent', o.shipped_at || o.tracking ? [day(o.shipped_at), esc([o.carrier, o.tracking].filter(Boolean).join(' '))].filter(Boolean).join(', ') : ''], ['Parts cost', o.parts_cost != null ? usd(o.parts_cost) : ''], ['Postage', o.postage_cents ? usd(o.postage_cents / 100) : '']];
            return `<p><a href="#orders">&larr; All orders</a></p><div class="er-bar"><h2>${esc(o.order_no)} · ${esc(o.customer || 'No name')}</h2>${o.status === 'open' ? stateTag(ORDER_STATE, state) : tag(o.status === 'closed' ? 'Done' : o.status)}</div>
                <div class="er-tablewrap"><table class="er-dense er-facts"><tbody>${facts.filter(f => f[1]).map(f => `<tr><th scope="row">${f[0]}</th><td>${f[1]}</td></tr>`).join('')}</tbody></table></div>
                <h2>Items</h2><div class="er-tablewrap"><table class="er-dense"><thead><tr><th>Item</th><th class="er-num">Qty</th></tr></thead><tbody>${(o.lines || []).map(l => `<tr><td>${esc(l.name)}</td><td class="er-num">${num(l.qty)}</td></tr>`).join('')}</tbody><tfoot><tr><td>Order total</td><td class="er-num">${usd(o.total_cents / 100)}</td></tr></tfoot></table></div>
                <div${o.choices.length || o.status === 'open' ? ' class="er-card" style="margin-top:0.75rem"' : ''} data-order="${esc(no)}">
                ${o.choices.map(c => `<div class="er-row" style="margin:0.5rem 0"><strong class="grow">${esc(c.name)} × ${num(c.qty)}</strong><select class="grow" aria-label="${esc(c.name)}" data-choice="${esc(c.choice)}"><option value="">Choose one</option>${c.options.map(x => `<option value="${esc(x.sku)}">${esc(x.name)}</option>`).join('')}</select>
                    ${c.qty > 1 ? `<input class="qty" type="number" min="1" max="${c.qty}" value="${c.qty}" aria-label="How many">` : ''}<button type="button" class="er-btn main" data-act="choose">Use this</button></div>`).join('')}
                ${o.status === 'open' ? `<div class="er-row" style="margin-top:0.75rem">${act}<button type="button" class="er-btn danger" data-act="order-cancel">Cancel order</button></div>` : ''}</div>
                ${needs.length ? `<h2>Components</h2>${needsTable(needs, o.status === 'open')}` : ''}`;
        },

        async pick(id) {
            const picks = await api('picks');
            if (!id) {
                if (!picks.length) return `<h2>Pick lists</h2>${empty(role === 'admin' ? 'Nothing to pick. Make a pick list from an order or a job.' : 'Nothing to pick right now.')}`;
                if (picks.length > 1) return `<h2>Pick lists</h2><ul class="er-list">${picks.map(p => { const left = p.lines.filter(l => l.picked == null).length;
                    return `<li><a class="er-link" href="#pick/${p.id}"><div class="er-row"><span class="grow er-title">${p.purpose === 'ship' ? 'Ship' : 'Job'} ${esc(p.ref)}${p.build_item ? ': ' + esc(p.build_item) : ''}</span>${left ? tag(`${left} to pick`, 'warn') : tag('Picked', 'ok')}</div></a></li>`; }).join('')}</ul>`;
                id = picks[0].id;
            }
            const p = picks.find(x => String(x.id) === String(id));
            if (!p) return `<h2>All picked</h2>${empty(role === 'admin' ? 'That list is finished. <a href="#orders">Go to orders</a> to ship it.' : 'That list is finished. <a href="#pick">See what is next</a>')}`;
            const done = p.lines.filter(l => l.picked != null).length;
            return `${picks.length > 1 ? '<p><a href="#pick">&larr; All pick lists</a></p>' : ''}<h2>${p.purpose === 'ship' ? 'Pick for order' : 'Pick for job'} ${esc(p.ref)}</h2>
                ${p.build_item ? `<p>${num(p.build_qty)} × ${esc(p.build_item)}</p>` : ''}<p class="er-muted">${done} of ${p.lines.length} picked</p><div class="er-progress"><i style="width:${100 * done / p.lines.length}%"></i></div>
                <ul class="er-list er-pick">${p.lines.map(l => `<li class="${l.picked != null ? 'done' : ''}"><div class="er-row"><span class="er-bin">${l.bin ? esc(binName(l.bin)) : '—'}</span>
                    <div class="grow"><div class="er-title">${esc(l.name)}</div><div class="er-small er-muted">${esc(l.sku)}${l.bin ? '' : ' · not counted, just add it'}</div></div><span class="er-qty">${qty(l.qty, l.uom)}</span>
                    ${l.picked == null ? `<button type="button" class="er-btn main" data-act="got" data-line="${l.line}" data-qty="${l.qty}">Got it</button>${l.bin ? `<button type="button" class="er-btn" data-act="fewer" data-line="${l.line}" data-qty="${l.qty}" data-name="${esc(l.name)}">Not enough</button>` : ''}`
                        : Number(l.picked) < Number(l.qty) ? tag(`Got ${num(l.picked)}`, 'warn') : tag('Picked', 'ok')}</div></li>`).join('')}</ul>
                ${p.purpose === 'build' && done === p.lines.length ? `<div style="margin-top:1rem"><button type="button" class="er-btn main" data-act="finish" data-job="${esc(p.ref)}" data-qty="${p.build_qty}">Complete this job</button></div>` : ''}`;
        },

        async find() {
            const list = await api('bins');
            return `<h2>Find a part</h2><input class="er-search" type="search" data-filter placeholder="Part or bin" aria-label="Find a part or bin">
                <ul class="er-list" style="margin-top:0.75rem">${list.filter(b => !['STAGE', 'WIP'].includes(b.bin)).map(b => `<li data-text="${esc((b.name + ' ' + b.sku + ' ' + binName(b.bin)).toLowerCase())}"><div class="er-row"><span class="er-bin">${esc(binName(b.bin))}</span><span class="grow er-title">${esc(b.name)}</span><span class="er-num">${qty(b.qty, b.uom)}</span></div></li>`).join('')}</ul>`;
        },

        async products() {
            const [data, buys] = await Promise.all([api('products'), api('purchases')]); data.arrivals = arrivals(buys);
            return `<div class="er-bar"><h2>Products</h2><button type="button" class="er-btn main" data-act="product">New product</button></div><p class="er-muted" style="margin-bottom:0.75rem">What you sell and ship. Open one to see its bill of materials.</p>
                <div class="er-tablewrap"><table class="er-dense er-products"><thead><tr><th class="er-hide-s">BW part #</th><th>Name</th><th class="er-hide-m">Description</th><th class="er-num">Price</th><th class="er-num er-hide-s">Avg cost</th><th class="er-num er-hide-s">Last cost</th><th class="er-num">Minimum</th><th class="er-hide-s">Status</th><th class="er-hide-s">Parts needed</th></tr></thead><tbody>
                ${sellable(data).map(p => { const b = bomOf(p.key, data), no = productNo(p), gaps = gapLine(b, data); return `<tr><td class="er-hide-s er-sku">${esc(no)}</td><td><a href="#product/${enc(p.key)}">${esc(p.name)}</a><div class="er-show-s er-muted">${esc(no)}</div><div class="er-show-s">${canShip(b)}${under(p, b, data)}${gaps}</div></td><td class="er-muted er-hide-m er-about" title="${esc(data.texts[p.key] || '')}"><div>${esc(data.texts[p.key] || '')}</div></td>
                    <td class="er-num">${p.price == null ? '<span class="er-muted">Not in shop</span>' : usd(p.price / 100) + (p.here ? '<div class="er-muted er-date">Planned</div>' : '')}</td><td class="er-num er-hide-s">${money(b.avg)}</td><td class="er-num er-hide-s">${lastCell(b.last)}</td><td class="er-num">${minButton(p, data)}</td><td class="er-hide-s er-state">${canShip(b)}${under(p, b, data)}</td><td class="er-hide-s">${gaps}</td></tr>`; }).join('')}</tbody></table></div>
                <p class="er-small er-muted" style="margin-top:0.6rem">Avg cost is the average paid for what you have. Last cost is the newest price of each part, with the date of the newest one. A + means some parts have no cost yet.</p>
                <p class="er-small er-muted"><strong>Can make</strong>: you have the materials, but it has to be built or printed first. <strong>When parts arrive</strong>: everything else it needs is on order. <strong>Missing parts</strong>: something it needs is not on hand or on order. Each count is for that product alone.</p>
                <p class="er-small er-muted"><strong>Minimum</strong>: how many you always want to be able to ship. Press the number to change it. FlightDeck then keeps enough of every part: it opens jobs for what you print or build, and lists the rest under To purchase. Products that share parts are added together.</p>${minWaits(data)}`;
        },

        async product(key) {
            const [data, buys] = await Promise.all([api('products'), api('purchases')]); data.arrivals = arrivals(buys); const p = sellable(data).find(x => x.key === key);
            if (!p) return empty('That product was not found.');
            const b = bomOf(key, data);
            return `<p><a href="#products">&larr; All products</a></p><div class="er-bar"><h2>${esc(p.name)}</h2><div class="er-row">${canShip(b)}${p.here ? `<button type="button" class="er-btn er-slim" data-act="product" data-sku="${esc(p.here)}">Edit</button><button type="button" class="er-btn er-slim danger" data-act="delete-part" data-sku="${esc(p.here)}">Delete</button>` : ''}</div></div><p class="er-small er-muted" style="margin:-0.5rem 0 0.75rem">BW part # ${esc(productNo(p))}</p><div class="er-row" style="margin-bottom:0.9rem;align-items:flex-start"><p class="grow er-desc" style="white-space:pre-line">${data.texts[key] ? esc(data.texts[key]) : '<span class="er-muted">No description yet.</span>'}</p><button type="button" class="er-btn er-slim" data-act="edit-text" data-key="${esc(key)}" data-name="${esc(p.name)}">Edit description</button></div>
                <div class="er-card"><p><strong>${num(b.now)}</strong> can ship from finished stock.${b.now < 999 && b.limits.length ? ' Limited by:' : ''}</p>${b.now < 999 && b.limits.length ? partList(b.limits.slice(0, 6), data) : ''}
                <p><strong>${b.made >= 999 ? '999 or more' : num(b.made)}</strong> can ship if you first make what you have the materials for.${b.made < 999 && b.block.length ? ' To ship more, you still need:' : ''}</p>${b.made < 999 && b.block.length ? partList(b.block, data) : ''}
                ${b.soon > b.made ? `<p><strong>${b.soon >= 999 ? '999 or more' : num(b.soon)}</strong> can ship once what is on order arrives.${b.due ? ` The next one can go after ${day(b.due)}.` : ' Not every part has a due date.'}</p>` : ''}
                <p style="margin-top:0.5rem">Minimum ready to ship: ${minButton(p, data)}${under(p, b, data)}</p>${minWaits(data, key)}
                <p style="margin-top:0.5rem">${p.here ? 'Not in the shop' + (p.price == null ? '' : ` · planned price ${usd(p.price / 100)}`) : 'Price ' + usd(p.price / 100)} · avg cost <strong>${money(b.avg)}</strong> · last cost <strong>${money(b.last)}</strong>${b.last.on ? ` as of ${day(b.last.on)}` : ''}</p>
                ${b.unknown.size ? `<p class="er-small er-muted">Cost not known yet, so not included: ${[...b.unknown].map(esc).join('; ')}.</p>` : ''}
                ${b.waits.length ? `<p class="er-small er-muted">The order decides: ${b.waits.map(esc).join('; ')}. The cost uses the dearest option.</p>` : ''}</div>
                ${bomTree(b, data, key)}
                <p class="er-small er-muted" style="margin-top:0.6rem">Press the arrow to see what a line is made of. ${p.contains?.length ? 'The top lines come from the shop, so they are changed there. ' : ''}Changes apply to new orders and jobs; open ones keep the parts they started with. Available means on hand and not allocated to an order or job. Red means fewer than one product needs. A + after a cost means part of it is not known yet.</p>`;
        },

        async stock(view) {
            const list = items.filter(i => i.type !== 'kit'), data = await api('products'), book = costBook(data), unused = unusedParts(data).sort((a, b) => a.name.localeCompare(b.name)), only = view === 'unused', old = new Set(data.items.filter(i => i.label === 'obsolete').map(i => i.sku)), products = sellable(data), within = /^product(?:\/(.+))?$/.exec(view || ''), one = products.find(x => x.key === within?.[1]), holds = products.map(x => ({ ...x, has: skusIn(x.key, data) })), inAny = new Set(holds.flatMap(x => [...x.has])), inOne = one ? skusIn(one.key, data) : inAny, rows = within ? list.filter(i => inOne.has(i.sku)) : list;
            const inProducts = sku => { const l = holds.filter(x => x.has.has(sku)); return l.length === products.length ? '<div class="er-small er-muted">In every product</div>' : `<div class="er-small er-in">In ${l.slice(0, 4).map(productLink).join(', ')}${l.length > 4 ? `, <a href="#item/${enc(sku)}">and ${l.length - 4} more</a>` : ''}</div>`; };
            return `<div class="er-bar"><h2>Inventory</h2><div class="er-row"><button type="button" class="er-btn" data-act="move-many">Move material</button><button type="button" class="er-btn" data-act="new-item">New part</button></div></div>
                <input class="er-search" type="search" data-filter placeholder="Search parts or bins" aria-label="Search parts or bins">
                <div class="er-seg"><a href="#stock"${only || within ? '' : ' aria-current="page"'}>All parts</a><a href="#stock/product"${within ? ' aria-current="page"' : ''}>In a product (${list.filter(i => inAny.has(i.sku)).length})</a><a href="#stock/unused"${only ? ' aria-current="page"' : ''}>Not used in any product (${unused.filter(i => i.have).length})</a></div>
                ${within ? `<label class="er-row" style="margin-bottom:0.75rem"><span>Show parts in</span><select data-inproduct style="width:auto;max-width:100%"><option value="">Any product</option>${products.map(x => `<option value="${esc(x.key)}"${x === one ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>${one ? `<span class="er-muted">${rows.length} parts</span>` : ''}</label>` : ''}
                ${only ? unusedView(unused) : `<div class="er-tablewrap" style="margin-top:0.75rem"><table><thead><tr><th class="er-hide-m">BW part #</th><th>Name</th><th class="er-num">On hand</th><th class="er-num er-hide-s">Reorder point</th><th class="er-num er-hide-m">Allocated</th><th class="er-num er-hide-s">On order</th><th class="er-num er-hide-s">Avg cost</th><th class="er-num er-hide-s">Last cost</th><th>Where</th><th></th></tr></thead><tbody>
                ${rows.sort((a, b) => a.name.localeCompare(b.name)).map(i => `<tr data-text="${esc((i.name + ' ' + i.sku + ' ' + binsText(i.bins)).toLowerCase())}"><td class="er-small er-hide-m er-sku">${esc(i.sku)}</td><td><a href="#item/${enc(i.sku)}">${esc(i.name)}</a>${old.has(i.sku) ? ' ' + tag('Obsolete') : ''}${Number(i.available) < 0 ? ' ' + tag('Short', 'bad') : ''}${low(i) && !old.has(i.sku) ? ' ' + tag(['printed', 'assembly'].includes(i.type) ? 'Make more' : 'Reorder', 'warn') : ''}${Number(i.min_qty) ? `<div class="er-show-s er-small er-muted">Reorder point ${qty(i.min_qty, i.uom)}</div>` : ''}${within ? inProducts(i.sku) : ''}</td>
                    <td class="er-num" data-sku="${esc(i.sku)}"><button type="button" class="er-numlink" data-act="count" title="Adjust count" aria-label="Adjust count of ${esc(i.name)}, now ${esc(num(i.on_hand))}">${qty(i.on_hand, i.uom)}</button></td><td class="er-num er-hide-s">${minCell(i)}</td><td class="er-num er-hide-m">${Number(i.reserved) ? qty(i.reserved, i.uom) : ''}</td><td class="er-num er-hide-s">${Number(i.on_order) + Number(i.being_built) ? qty(Number(i.on_order) + Number(i.being_built), i.uom) : ''}</td><td class="er-num er-hide-s">${money(book.of(i.sku))}</td><td class="er-num er-hide-s">${lastCell(book.of(i.sku, true))}</td><td class="er-small">${esc(binsText(i.bins).replace(/ \([^)]*\)$/, m => (i.bins || '').includes(',') ? m : ''))}</td><td class="er-num" data-sku="${esc(i.sku)}"><button type="button" class="er-btn er-slim" data-act="edit-item" aria-label="Edit ${esc(i.name)}">Edit</button></td></tr>`).join('')}</tbody></table></div><p class="er-small er-muted" style="margin-top:0.6rem">Reorder point is the least you want to have. When stock that is free, plus what is on order, falls below it, the part is marked here and listed on Today. Press Edit to set it. A product minimum can ask for more; then that number is used.</p>`}`;
        },

        async item(sku) {
            const i = items.find(x => x.sku === sku);
            if (!i) return empty('That part was not found.');
            const [log, data, sup] = await Promise.all([api('ledger', { sku }), api('products'), api('suppliers')]), from = (suppliers = sup).filter(x => x.sku === sku), inProjects = data.projects.filter(x => x.sku === sku), products_ = sellable(data), soldIn = products_.filter(x => skusIn(x.key, data).has(sku)), idle = unusedParts(data).find(x => x.sku === sku), known = data.items.find(x => x.sku === sku), label = known?.label;
            const mine = recipes.filter(r => r.sku === sku), can = ['assembly', 'printed'].includes(i.type);
            const used = recipes.filter(x => x.is_default).flatMap(x => x.lines.filter(l => l.sku === sku).map(l => ({ sku: x.sku, qty: l.qty, name: items.find(y => y.sku === x.sku)?.name || x.sku })));
            const WHAT = { opening: 'Starting count', receive: 'Received', adjust: 'Count adjusted', move: 'Moved', pick: 'Picked', unpick: 'Put back', consume: 'Issued to a job', build: 'Completed by a job', ship: 'Shipped', return: 'Returned' };
            return `<p><a href="#stock">&larr; All inventory</a></p><h2>${esc(i.name)}</h2><p class="er-muted er-small">${esc(i.sku)}${i.unit_cost != null ? ` · average cost ${usd(i.unit_cost)} ${i.uom === 'g' ? 'a gram' : 'each'}` : ''}${known?.last_cost != null ? ` · last cost ${usd(known.last_cost)} (${day(known.last_cost_on)})` : ''} · reorder point ${qty(i.min_qty, i.uom)}${Number(i.product_min) ? ` (own ${qty(i.reorder_point, i.uom)}, products need ${qty(i.product_min, i.uom)}: ${data.min_parts.filter(x => x.sku === sku).map(x => `${qty(x.n, i.uom)} for ${esc(products_.find(y => y.key === x.key)?.name || partNo(x.key))}`).join(', ')})` : ''}</p>${idle || label || inProjects.length ? `<p>${inProjects.map(x => `<a href="#project/${x.id}">${tag(x.name + ' project', 'ok')}</a>`).join(' ')} ${idle && !inProjects.length ? tag('Not used in any product', label ? '' : 'warn') : ''} ${label ? tag(LABELS[label]) : ''}</p>` : ''}
                <div class="er-card" data-sku="${esc(sku)}" style="margin-top:0.75rem"><p><strong>${qty(i.on_hand, i.uom)}</strong> on hand, ${qty(i.reserved, i.uom)} allocated, ${qty(i.on_order, i.uom)} on order${Number(i.on_hold) ? `, ${qty(i.on_hold, i.uom)} on hold` : ''}</p><p>${esc(binsText(i.bins)) || 'Not in any bin'}</p>
                <div class="er-row" style="margin-top:0.75rem"><button type="button" class="er-btn main" data-act="count">Adjust Count</button><button type="button" class="er-btn" data-act="move">Move</button>${can && mine.length ? '<button type="button" class="er-btn" data-act="build" data-sku="' + esc(sku) + '">Create job</button>' : ''}<button type="button" class="er-btn" data-act="edit-item">Edit</button><button type="button" class="er-btn" data-act="to-project" data-sku="${esc(sku)}">Add to a project</button><button type="button" class="er-btn danger" data-act="delete-part" data-sku="${esc(sku)}">Delete</button></div></div>
                ${can ? bomTree(bomOf('sku:' + sku, data), data, 'sku:' + sku) + `<p class="er-small er-muted" style="margin-top:0.6rem">${mine.length ? 'Press the arrow to see what a part is made of.' : `Nothing in it yet, so a job cannot make it. Add its first part${i.type === 'assembly' ? ', which can be another assembly' : ''}.`}</p>` : ''}
                ${can && mine.length > 1 ? `<h2>Other ways to make it</h2>${mine.filter(r => !r.is_default).map(r => `<div class="er-card" style="margin-bottom:0.6rem"><div class="er-bar"><h3>${esc(r.name)}</h3><button type="button" class="er-btn er-slim" data-act="edit-recipe" data-sku="${esc(sku)}" data-recipe="${esc(r.name)}">Edit</button></div>${r.lines.map(l => `<p>${qty(l.qty, l.uom)} × ${esc(l.name)}</p>`).join('')}</div>`).join('')}` : ''}
                ${from.length || !can ? `<div class="er-bar" style="margin-top:1.5rem"><h2>Suppliers</h2><button type="button" class="er-btn er-slim" data-act="supplier" data-sku="${esc(sku)}">Add a supplier</button></div>${from.length ? `<div class="er-tablewrap"><table class="er-dense"><thead><tr><th>Supplier</th><th class="er-hide-s">Their part #</th><th class="er-num er-hide-s">Pack</th><th class="er-num">Price</th><th class="er-hide-s">Last ordered</th><th></th></tr></thead><tbody>${from.map(x => `<tr><td>${supplierName(x)}<div class="er-show-s er-small er-muted">${esc(x.supplier_sku || '')}</div></td><td class="er-small er-hide-s">${esc(x.supplier_sku || '')}</td><td class="er-num er-hide-s">${x.pack_qty ? qty(x.pack_qty, i.uom) : ''}</td><td class="er-num">${x.pack_cost == null ? '' : usd(x.pack_cost)}</td><td class="er-small er-hide-s">${day(x.last_ordered)}<div class="er-muted">${esc(x.last_ref || '')}</div></td><td class="er-num">${buyLink(x)} <button type="button" class="er-btn er-slim" data-act="supplier" data-sku="${esc(sku)}" data-id="${x.id}">Edit</button></td></tr>`).join('')}</tbody></table></div>` : empty('No supplier yet. One is added when you record a purchase.')}` : ''}
                ${soldIn.length ? `<h2>In products</h2><div class="er-card"><p class="er-in">${soldIn.map(productLink).join(', ')}</p></div>` : ''}
                ${used.length ? `<h2>Where used</h2><ul class="er-list">${used.map(u => `<li><div class="er-row"><span class="grow">${items.find(x => x.sku === u.sku && x.type !== 'kit') ? `<a href="#item/${enc(u.sku)}">${esc(u.name)}</a>` : esc(u.name)}</span><span class="er-num">${qty(u.qty, i.uom)} each</span></div></li>`).join('')}</ul>` : ''}
                <h2>History</h2>${log.length ? `<div class="er-tablewrap"><table><thead><tr><th>When</th><th>What</th><th>Bin</th><th class="er-num">Change</th></tr></thead><tbody>${log.map(t => `<tr><td class="er-small">${day(t.at)}</td><td>${WHAT[t.type] || esc(t.type)}${t.ref ? ' · ' + esc(t.ref) : ''}${t.by_email ? `<div class="er-small er-muted">${esc(t.by_email)}</div>` : ''}</td><td>${esc({ STAGE: 'Staging', WIP: 'In process' }[t.bin] || binName(t.bin))}</td><td class="er-num">${Number(t.qty) > 0 ? '+' : ''}${qty(t.qty, t.uom)}</td></tr>`).join('')}</tbody></table></div>` : empty('Nothing has happened to this part yet.')}`;
        },

        async buying() {
            const [all, plan, data, sup] = await Promise.all([api('purchases'), api('plan'), api('products'), api('suppliers')]); suppliers = sup;
            const open = all.filter(p => p.status === 'open'), past = all.filter(p => p.status !== 'open'), need = plan.filter(p => p.action === 'buy'), book = costBook(data);
            const stock = Object.fromEntries(items.map(i => [i.sku, i])), from = sku => suppliers.find(x => x.sku === sku), buyAt = sku => { const x = from(sku); return x ? `${supplierName(x)}${x.supplier_sku ? `<div class="er-small er-muted">${esc(x.supplier_sku)}</div>` : ''}` : ''; }, again = (sku, name) => { const x = from(sku); return (x && buyLink(x)) || searchLink(name); };
            const why = p => { const i = stock[p.sku], r = []; if (Number(i.reserved)) r.push('Orders and jobs'); if (Number(i.min_qty)) r.push(Number(i.product_min) > Number(i.reorder_point) ? 'Product minimum' : 'Reorder point'); if (Number(p.demand) > Number(i.reserved) + Number(i.min_qty)) r.push('To make other parts'); return r.join(', '); };
            const cost = p => { const c = book.of(p.sku, true); return c.part ? null : c.v; }, known = need.map(cost).filter(c => c != null).length, total = need.reduce((t, p) => t + (cost(p) ?? 0) * Number(p.short), 0);
            return `<div class="er-bar"><h2>To purchase</h2>${need.length ? '<button type="button" class="er-btn main" data-act="buy-picked">Record purchase of checked</button>' : ''}</div>
                ${need.length ? `<div class="er-tablewrap"><table class="er-dense"><thead><tr><th><span class="er-sr">Choose</span></th><th class="er-hide-m">BW part #</th><th>Name</th><th class="er-num er-hide-s">On hand</th><th class="er-num er-hide-s">On order</th><th class="er-num er-hide-s">Required</th><th class="er-num">Buy</th><th class="er-num er-hide-s">Last cost</th><th class="er-num er-hide-s">Est. total</th><th class="er-hide-m">Supplier</th><th class="er-hide-s">Needed for</th><th></th></tr></thead><tbody>
                    ${need.map(p => { const c = cost(p); return `<tr><td><input type="checkbox" class="er-pickbox" value="${esc(p.sku)}" data-qty="${p.short}" aria-label="Choose ${esc(p.name)}"></td><td class="er-small er-hide-m er-sku">${esc(p.sku)}</td><td><a href="#item/${enc(p.sku)}">${esc(p.name)}</a><div class="er-show-s er-small er-muted">${esc(why(p))}</div></td><td class="er-num er-hide-s">${qty(p.have, p.uom)}</td><td class="er-num er-hide-s">${Number(p.incoming) ? qty(p.incoming, p.uom) : ''}</td><td class="er-num er-hide-s">${qty(p.demand, p.uom)}</td><td class="er-num">${qty(p.short, p.uom)}</td><td class="er-num er-hide-s">${c == null ? '<span class="er-muted">None</span>' : usd(c)}</td><td class="er-num er-hide-s">${c == null ? '' : usd(c * Number(p.short))}</td><td class="er-small er-hide-m">${buyAt(p.sku)}</td><td class="er-small er-hide-s">${esc(why(p))}</td><td class="er-num">${again(p.sku, p.name)}</td></tr>`; }).join('')}</tbody></table></div>
                    <p class="er-small er-muted" style="margin-top:0.6rem">Estimated total <strong>${usd(total)}</strong> before tax and shipping${known < need.length ? ', not counting parts with no cost yet' : ''}. Packs may hold more than you need.</p>` : empty('Nothing to purchase. Parts appear here when an order or job needs more than you have, or stock falls below its minimum. Set minimums on the Products page, or a reorder point on a part.')}
                <div class="er-bar" style="margin-top:1.75rem"><h2>On order</h2><button type="button" class="er-btn" data-act="buy">New purchase</button></div>
                ${onOrder(open)}
                ${past.length ? `<h2>Past purchases</h2><div class="er-tablewrap"><table class="er-dense"><thead><tr><th>Supplier</th><th>Parts</th><th></th></tr></thead><tbody>${past.map(p => `<tr><td>${esc(p.vendor)}</td><td>${p.lines.map(l => `${num(l.received)} × ${esc(l.name)}`).join('; ')}</td><td class="er-num">${tag(p.status === 'received' ? 'Received' : 'Cancelled')}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
        },

        async building() {
            const [jobs, states] = await Promise.all([api('jobs'), api('open_jobs')]);
            const st = Object.fromEntries(states.map(s => [s.job_no, s.state]));
            const open = jobs.filter(j => j.status === 'open'), past = jobs.filter(j => j.status !== 'open');
            return `<div class="er-bar"><h2>Open jobs</h2><button type="button" class="er-btn main" data-act="build">New job</button></div>
                ${open.length ? `<ul class="er-list">${open.map(j => { const s = st[j.job_no]; return `<li><div class="er-row"><div class="grow"><div class="er-title">${num(j.qty)} × ${esc(j.name)}</div><div class="er-small er-muted">${esc(j.job_no)}${j.auto ? ' · opened by a minimum' : ''}</div></div>${stateTag(JOB_STATE, s)}
                    ${j.auto ? `<button type="button" class="er-btn main" data-act="job-start" data-job="${esc(j.job_no)}" data-qty="${j.qty}">Start</button></div></li>` : `${s === 'pick' || s === 'short' ? `<button type="button" class="er-btn main" data-act="job-pick" data-job="${esc(j.job_no)}">Make a pick list</button>` : ''}${s === 'picking' ? '<a href="#pick">Open the pick list</a>' : ''}
                    ${s === 'ready' || s === 'print' ? `<button type="button" class="er-btn main" data-act="finish" data-job="${esc(j.job_no)}" data-qty="${j.qty}" data-sku="${esc(j.sku)}">Complete</button>` : ''}
                    <button type="button" class="er-btn danger" data-act="job-cancel" data-job="${esc(j.job_no)}">Cancel</button></div></li>`}`; }).join('')}</ul>` : empty('No open jobs.')}
                ${past.length ? `<h2>Past jobs</h2><ul class="er-list">${past.slice(0, 50).map(j => `<li><div class="er-row"><span class="grow">${num(j.qty_good ?? j.qty)} × ${esc(j.name)}</span><span class="er-small er-muted">${esc(j.job_no)}</span>${tag(j.status === 'done' ? 'Done' : 'Cancelled')}</div></li>`).join('')}</ul>` : ''}`;
        },

        async setup() {
            const [staff, devices, names] = await Promise.all([api('staff'), verified(), api('devices')]);
            const when = f => new Date(f.created_at).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
            const gone = (await api('products')).gone;
            return `<div class="er-bar"><h2>Bins</h2><div class="er-row"><button type="button" class="er-btn" data-act="new-bin">Add a bin</button><button type="button" class="er-btn" data-act="new-rack">Add a rack</button></div></div>
                <div class="er-tablewrap"><table><thead><tr><th>Bin</th><th class="er-num">Kinds of part</th><th>Note</th></tr></thead><tbody>${bins.map(b => `<tr><td>${esc(binName(b.code))}</td><td class="er-num">${b.items || ''}</td><td class="er-small">${esc(/^Your current/.test(b.notes || '') ? '' : b.notes)}</td></tr>`).join('')}</tbody></table></div>
                <div class="er-bar" style="margin-top:1.5rem"><h2>People</h2><button type="button" class="er-btn" data-act="new-staff">Add a person</button></div>
                <ul class="er-list">${staff.map(s => `<li><div class="er-row"><span class="grow er-title">${esc(s.email)}</span>${tag(!s.active ? 'Off' : s.role === 'admin' ? 'Full access' : 'Picks only', s.active ? 'ok' : '')}${s.email === me ? '' : `<button type="button" class="er-btn" data-act="toggle-staff" data-email="${esc(s.email)}" data-role="${esc(s.role)}" data-active="${s.active ? '' : 1}">${s.active ? 'Turn off' : 'Turn on'}</button>`}</div></li>`).join('')}</ul>
                <p class="er-small er-muted" style="margin-top:0.6rem">A person who picks only sees pick lists and bins: no customers, prices or purchases. They sign in on the community page with this email. People with full access also set up a security code the first time.</p>
                <div class="er-bar" style="margin-top:1.5rem"><h2>Your security codes</h2><button type="button" class="er-btn" data-act="new-device">Add a device</button></div>
                <ul class="er-list">${devices.map(f => `<li><div class="er-row"><div class="grow"><div class="er-title">${esc(names[f.id] || 'No name yet')}</div><div class="er-small er-muted">Added ${esc(when(f))}</div></div>${devices.length > 1 ? '' : tag('Your only device', 'warn')}
                    <button type="button" class="er-btn" data-act="name-device" data-id="${esc(f.id)}" data-name="${esc(names[f.id] || '')}">${names[f.id] ? 'Rename' : 'Name it'}</button>${devices.length > 1 ? `<button type="button" class="er-btn danger" data-act="drop-device" data-id="${esc(f.id)}" data-when="${esc(names[f.id] || 'The device added ' + when(f))}">Remove</button>` : ''}</div></li>`).join('')}</ul>
                <p class="er-small er-muted" style="margin-top:0.6rem">${devices.length > 1 ? 'Any of these devices can make your code.' : 'Add a second device, or a password manager that syncs, in case you lose your phone.'}</p>
                ${gone.length ? `<h2>Deleted parts</h2><ul class="er-list">${gone.map(x => `<li><div class="er-row"><span class="grow">${esc(x.name)} <span class="er-small er-muted">${esc(x.sku)}</span></span><button type="button" class="er-btn er-slim" data-act="restore" data-sku="${esc(x.sku)}">Restore</button></div></li>`).join('')}</ul>` : ''}`;
        },
    };

    // Cost of one piece: its own average or last cost, or else what its bill of materials adds up to.
    // part = some of it is not known; on = the date of the newest cost in it.
    function costBook(data) {
        const info = Object.fromEntries(data.items.map(i => [i.sku, i])), usual = Object.fromEntries(recipes.filter(x => x.is_default).map(x => [x.sku, x.lines]));
        const of = (sku, last, seen = []) => {
            const i = info[sku], own = last ? i.last_cost ?? i.unit_cost : i.unit_cost;
            if (own != null) return { v: Number(own), part: false, on: i.last_cost_on || '' };
            if (!usual[sku] || seen.includes(sku)) return { v: 0, part: true, on: '' };
            return sum(usual[sku].map(l => [Number(l.qty), of(l.sku, last, [...seen, sku])]));
        };
        const sum = list => list.reduce((t, [q, c]) => ({ v: t.v + q * c.v, part: t.part || c.part, on: c.on > t.on ? c.on : t.on }), { v: 0, part: false, on: '' });
        return { of, sum };
    }
    // Same rule as erp.plan(): what is free plus what is coming has fallen below the reorder point.
    const low = i => Number(i.min_qty) > 0 && Number(i.available) + Number(i.on_order) + Number(i.being_built) < Number(i.min_qty);
    // The higher of the part's own reorder point and what product minimums ask for.
    const minCell = i => Number(i.min_qty) ? qty(i.min_qty, i.uom) + (Number(i.product_min) > Number(i.reorder_point) ? '<div class="er-small er-muted">From products</div>' : '') : '<span class="er-small er-muted">Not set</span>';
    const money = c => c.v ? usd(c.v) + (c.part ? '+' : '') : '<span class="er-muted">None</span>';
    const lastCell = c => money(c) + (c.v && c.on ? `<div class="er-small er-muted er-date">${day(c.on)}</div>` : '');
    const partNo = key => key.startsWith('sku:') ? key.slice(4) : key.toUpperCase();

    // ── Products: bills of materials of what the shop sells ─
    // Mirrors the server: erp.add_shop_key opens bundles, erp.add_need opens kits, and
    // erp.resolve_choices settles the camera insert and cup from the camera and lens sold with it.
    function bomOf(key, data) {
        const info = Object.fromEntries(data.items.map(i => [i.sku, i])), stock = Object.fromEntries(items.map(i => [i.sku, i]));
        const usual = Object.fromEntries(recipes.filter(x => x.is_default).map(x => [x.sku, x.lines]));
        const avail = sku => Math.max(0, Number(stock[sku]?.on_hand ?? 0) - Number(stock[sku]?.reserved ?? 0));
        const node = (sku, q, up = null) => ({ sku, qty: q, up, name: info[sku].name, type: info[sku].type, stocked: info[sku].stocked, uom: info[sku].uom,
            children: (usual[sku] || []).map(l => node(l.sku, q * Number(l.qty), { sku, line: l.sku, qty: Number(l.qty) })) });
        const open = (k, q) => {
            const s = data.shop.find(x => x.key === k);
            if (!s.ships) return [{ name: s.name, qty: q, digital: true, children: [] }];
            if (s.contains?.length) return s.contains.flatMap(c => open(c, q));
            return s.sku ? [node(s.sku, q * Number(s.qty))] : [{ name: s.name, qty: q, unmapped: true, children: [] }];
        };
        const tree = key.startsWith('sku:') ? [node(key.slice(4), 1)] : open(key, 1);
        // What gets picked: kits are opened, jobs' products are not.
        const picks = list => list.flatMap(n => n.type === 'kit' ? picks(n.children) : [n]);
        const first = picks(tree), cams = [...new Set(first.map(n => info[n.sku]?.camera).filter(Boolean))], lens = first.some(n => info[n.sku]?.is_lens);
        const settle = list => list.map(n => {
            if (n.type !== 'choice') return { ...n, children: settle(n.children) };
            const fit = data.rules.filter(x => x.choice === n.sku && (!x.camera || cams.length !== 1 || x.camera === cams[0]) && (x.lens == null || x.lens === lens));
            return fit.length === 1 ? node(fit[0].sku, n.qty, n.up) : { ...n, options: fit.map(x => info[x.sku].name), from: fit.map(x => x.sku), children: [] };
        });
        const bom = settle(tree), need = {}, leaves = picks(bom).filter(n => !n.digital);
        leaves.filter(n => n.stocked).forEach(n => { need[n.sku] = (need[n.sku] || 0) + n.qty; });
        const unmapped = bom.some(n => n.unmapped);
        const open_ = leaves.filter(n => n.type === 'choice'), anyOf = n => n.from.reduce((t, k) => t + avail(k), 0);
        const now = unmapped || !leaves.some(n => n.stocked || n.type === 'choice') ? 0 : Math.min(...Object.entries(need).map(([k, q]) => Math.floor(avail(k) / q)), ...open_.map(n => Math.floor(anyOf(n) / n.qty)));
        const limits = [...Object.keys(need).filter(k => Math.floor(avail(k) / need[k]) === now).map(k => info[k].name), ...open_.filter(n => Math.floor(anyOf(n) / n.qty) === now).map(n => n.name)];
        const block = new Set(), possible = (n, has = avail) => {
            const left = {};
            const take = (sku, q) => {
                left[sku] ??= has(sku);
                const use = Math.min(left[sku], q); left[sku] -= use; q -= use;
                if (q <= 1e-9) return true;
                if (!['assembly', 'printed'].includes(info[sku].type)) { block.add(info[sku].name); return false; }
                if (!usual[sku]) { block.add(`${info[sku].name}: no bill of materials yet`); return false; }
                return usual[sku].map(l => !info[l.sku].stocked || take(l.sku, q * Number(l.qty))).every(Boolean);
            };
            block.clear();
            // For a choice, use what is finished first, then whichever option can still be made.
            const pick = c => { let q = c.qty * n; for (const k of c.from) { left[k] ??= has(k); const use = Math.min(left[k], q); left[k] -= use; q -= use; } return q <= 1e-9 || c.from.some(k => { const keep = { ...left }, was = new Set(block); if (take(k, q)) return true; Object.keys(left).forEach(x => delete left[x]); Object.assign(left, keep); if (c.from.indexOf(k) < c.from.length - 1) { block.clear(); was.forEach(x => block.add(x)); } return false; }); };
            return [...Object.entries(need).map(([k, q]) => take(k, q * n)), ...open_.map(pick)].every(Boolean);
        };
        let made = now; while (!unmapped && Number.isFinite(made) && made < 999 && possible(made + 1)) made++;
        // With what is on order and being made as well; and the day the last of it is due for one to ship.
        const needs_ = [...block], incoming = (sku, by) => Number(stock[sku]?.being_built || 0) + (data.arrivals || []).filter(x => x.sku === sku && (by === undefined || (x.due || '9999') <= by)).reduce((t, x) => t + x.n, 0), after = by => sku => Math.max(0, Number(stock[sku]?.on_hand ?? 0) + incoming(sku, by) - Number(stock[sku]?.reserved ?? 0));
        let soon = made; while (!unmapped && Number.isFinite(soon) && soon < 999 && possible(soon + 1, after())) soon++;
        const day_ = soon > made ? [...new Set((data.arrivals || []).map(x => x.due || '9999'))].sort().find(d => possible(made + 1, after(d))) : '', due = day_ === '9999' ? '' : day_;
        // What one more is short of: not even on order, or only waiting to arrive.
        if (!unmapped && !soon) possible(1, after());
        const gaps = soon ? needs_ : [...block];
        const unknown = new Set();
        const cost = (sku, seen = []) => {
            const c = info[sku].unit_cost;
            if (c != null) return Number(c);
            if (!usual[sku] || seen.includes(sku)) { unknown.add(info[sku].name); return 0; }
            return usual[sku].reduce((t, l) => t + Number(l.qty) * cost(l.sku, [...seen, sku]), 0);
        };
        const total = leaves.reduce((t, n) => n.unmapped ? t : t + n.qty * (n.type === 'choice' ? Math.max(0, ...n.from.map(k => cost(k))) : cost(n.sku)), 0);
        const partial = n => n.children.length ? info[n.sku].unit_cost == null && n.children.some(partial) : n.type === 'choice' || (!n.digital && info[n.sku]?.unit_cost == null);
        const each = n => n.digital || n.unmapped || n.type === 'choice' || (info[n.sku].unit_cost == null && !usual[n.sku]) ? null : cost(n.sku);
        const book = costBook(data), total_ = last => book.sum(leaves.map(n => [n.qty, n.unmapped ? { v: 0, part: true, on: '' } : n.type === 'choice' ? n.from.map(k => book.of(k, last)).reduce((a, b) => b.v > a.v ? b : a, { v: 0, part: true, on: '' }) : book.of(n.sku, last)]));
        // How many of a kit its parts would make, so a closed row still shows a shortage inside it.
        const sets = n => { const q = {}; picks([n]).filter(x => x.stocked && x.type !== 'choice').forEach(x => { q[x.sku] = (q[x.sku] || 0) + x.qty; }); const l = Object.entries(q).map(([k, v]) => Math.floor(avail(k) * n.qty / v + 1e-9)); return l.length ? Math.min(...l) : null; };
        return { sets, anyOf, bom, leaves, now, made, limits, total, unknown, avg: total_(false), last: total_(true), block: needs_, soon, due, gaps, waits: leaves.filter(n => n.type === 'choice').map(n => n.name), unmapped, avail, each, partial };
    }
    const minOf = (key, data) => Number(data.mins[key] || 0);
    const minButton = (p, data) => `<button type="button" class="er-numlink" data-act="product-min" data-key="${esc(p.key)}" data-name="${esc(p.name)}" data-min="${minOf(p.key, data)}" title="Change the minimum" aria-label="Change the minimum of ${esc(p.name)}, now ${minOf(p.key, data)}">${minOf(p.key, data) || '<span class="er-muted">Not set</span>'}</button>`;
    const under = (p, b, data) => b.now < minOf(p.key, data) ? ` ${tag('Below minimum', 'warn')}` : '';
    const minWaits = (data, key) => { const w = data.min_waits.filter(x => !key || x.key === key); return w.length ? `<p class="er-small er-muted">Not planned for yet, because the order decides which part: ${[...new Set(w.map(x => esc(x.name)))].join('; ')}. Set a reorder point on the ones you want to keep.</p>` : ''; };
    const productNo = p => p.sku || partNo(p.key);
    const sellable = data => {
        const inKits = new Set(recipes.filter(x => x.is_default).flatMap(x => x.lines.map(l => l.sku))), sold = new Set(data.shop.map(s => s.sku));
        return [...data.shop.filter(s => s.active && s.ships), ...data.items.filter(i => i.type === 'kit' && !sold.has(i.sku) && !inKits.has(i.sku)).map(i => ({ key: 'sku:' + i.sku, name: i.name, price: i.list_price == null ? null : Math.round(i.list_price * 100), here: i.sku }))];
    };
    // ── The bill of materials tree: what is open, and editing in place ─
    let tree = { key: '', open: new Set(), nodes: {}, data: null };
    function paintTree() {
        const trs = [...main.querySelectorAll('.er-bom tr[data-path]')];
        trs.forEach(t => {
            const parts = t.dataset.path.split('.');
            t.hidden = !parts.slice(1).every((_, x) => tree.open.has(parts.slice(0, x + 1).join('.')));
            t.querySelector('button.er-twist')?.setAttribute('aria-expanded', tree.open.has(t.dataset.path));
        });
        const more = main.querySelector('[data-act=tree-more]'), less = main.querySelector('[data-act=tree-less]');
        if (more) { more.disabled = !trs.some(t => !t.hidden && 'full' in t.dataset && !tree.open.has(t.dataset.path)); less.disabled = !trs.some(t => !t.hidden && tree.open.has(t.dataset.path)); }
    }
    const TYPES = { part: 'Purchased part', printed: 'Printed part', assembly: 'Assembly', packaging: 'Packaging', raw: 'Raw material: filament (grams)' };
    const typeSelect = (now, list) => `<select name="type">${list.map(k => `<option value="${k}"${k === now ? ' selected' : ''}>${TYPES[k]}</option>`).join('')}</select>`;
    const AUTO = { part: 'P', printed: 'PR', assembly: 'ASM', packaging: 'PKG', raw: 'RAW', kit: 'KIT' };
    const autoNo = (type, all) => { const p = AUTO[type] + '-', used = all.filter(i => new RegExp(`^${p}\\d+$`).test(i.sku)).map(i => Number(i.sku.slice(p.length))); return p + (Math.max(1000, ...used) + 1); };
    const noField = (name, type = '') => `<div class="er-field-div"><label for="er-no">Part number</label><div class="er-auto"><input id="er-no" name="${name}" required autocapitalize="characters" autocomplete="off" placeholder="Type one, like CAM-C113"><button type="button" class="er-btn" data-act="auto-no" data-type="${type}">Auto-generate</button></div></div>`;
    const costField = i => field(i?.uom === 'g' ? 'Average cost a gram ($)' : ['printed', 'assembly'].includes(i?.type) ? 'Average cost each ($). Leave empty to add up its parts' : i ? 'Average cost each ($)' : 'Cost each ($)', `<input type="number" name="cost" min="0" step="any" value="${i?.unit_cost ?? ''}">`);
    const countField = on => `<label class="er-check"><input type="checkbox" name="stocked"${on ? ' checked' : ''}> Keep a count of this part</label>`;
    const num0 = (f, n) => val(f, n) === '' ? null : Number(val(f, n));
    // Everything about a part that can be changed by hand. A kit has only a name.
    const partFields = (i, data) => field('Name', `<input name="name" value="${esc(i.name)}" required>`) + countFields(i) + (['kit', 'choice'].includes(i.type) ? '' :
        (i.type === 'raw' ? '' : field('Type', typeSelect(i.type, recipes.some(x => x.sku === i.sku) ? ['printed', 'assembly'] : ['part', 'printed', 'assembly', 'packaging']))) + costField(i)
        + field(`Reorder point: tell me when stock falls below this${i.uom === 'g' ? ' (grams)' : ''}`, `<input type="number" name="min" min="0" step="any" value="${Number(i.reorder_point)}">`) + labelField({ ...i, idle: !usedSkus(data).has(i.sku) }) + countField(i.stocked));
    const readPart = f => ({ name: val(f, 'name'), ...(f.elements.cost ? { unit_cost: num0(f, 'cost'), reorder_point: num0(f, 'min') || 0, label: val(f, 'label'), stocked: f.elements.stocked.checked, ...(f.elements.type ? { type: val(f, 'type') } : {}) } : {}) });
    const binCounts = sku => [...(items.find(x => x.sku === sku)?.bins || '').matchAll(/([^,(]+) \(([\d.]+)\)/g)].map(m => ({ bin: m[1].trim(), n: Number(m[2]) }));
    function countFields(i) {
        if (!items.some(x => x.sku === i.sku && x.type !== 'kit')) return '';
        const at = binCounts(i.sku), g = i.uom === 'g' ? ' (grams)' : '';
        return at.length ? at.map(b => field(`On hand in ${binName(b.bin)}${g}`, `<input type="number" min="0" step="any" value="${b.n}" data-bin="${esc(b.bin)}" data-was="${b.n}" required>`)).join('')
            : field(`On hand${g}`, '<input type="number" min="0" step="any" value="0" data-bin="" data-was="0" required>') + field('Which bin? Needed only if you have some', binSelect('newbin').replace(' required', ''));
    }
    // Counts go first: a part can stop being counted only once it is at zero.
    async function saveCounts(f, sku) {
        for (const x of f.querySelectorAll('[data-was]')) {
            if (Number(x.value) === Number(x.dataset.was)) continue;
            const location = x.dataset.bin || val(f, 'newbin'); if (!location) throw new Error('Choose the bin it is in');
            await api('count', { sku, location, qty: Number(x.value) }); x.dataset.was = x.value;
        }
    }
    // ── Deleting: what has to come out of where, and what would be left over ─
    // The server checks all of this again (erp.parts_delete).
    function deletePlan(root, picked, data) {
        const info = Object.fromEntries(data.items.map(i => [i.sku, i])), stock = Object.fromEntries(items.map(i => [i.sku, i]));
        const parents = sku => [...new Set(recipes.filter(x => x.lines.some(l => l.sku === sku)).map(x => x.sku))], inside = sku => [...new Set(recipes.filter(x => x.sku === sku).flatMap(x => x.lines.map(l => l.sku)))], isPart = k => info[k]?.type !== 'choice';
        const stop = sku => {
            const i = stock[sku] || {}, own = Number(i.on_hand || 0) + Number(i.on_hold || 0) + Number(i.picked || 0), sold = data.shop.find(x => x.sku === sku);
            return sold ? `It is sold in the shop as ${sold.name}.` : data.rules.some(x => x.sku === sku) ? `It is an option in "${info[data.rules.find(x => x.sku === sku).choice]?.name}". Take it out of that choice first.`
                : own ? `There are ${qty(own, info[sku].uom)} in stock. Adjust the count to zero first.` : Number(i.reserved) ? 'An open order or job needs it.' : Number(i.being_built) ? 'An open job is making it.' : Number(i.on_order) ? 'It is on order. Receive it or close that purchase first.' : '';
        };
        let gone = new Set([root]), offer = [];
        // Offers depend on what is already chosen, so walk outwards until nothing changes.
        for (;;) {
            const down = [...gone].flatMap(inside).filter(k => isPart(k) && !gone.has(k) && parents(k).every(p => gone.has(p)));
            const up = [...gone].flatMap(parents).filter(k => !gone.has(k) && inside(k).every(c => gone.has(c)));
            const fresh = [...new Set([...down.map(k => 'd' + k), ...up.map(k => 'u' + k)])].map(x => ({ sku: x.slice(1), up: x[0] === 'u' })).filter(x => !offer.some(o => o.sku === x.sku));
            if (!fresh.length) break;
            offer.push(...fresh.map(x => ({ ...x, name: info[x.sku].name, type: info[x.sku].type, stop: stop(x.sku) })));
            const next = offer.filter(x => picked.has(x.sku) && !x.stop && !gone.has(x.sku)); if (!next.length) break; next.forEach(x => gone.add(x.sku));
        }
        const from = [...new Set([...gone].flatMap(parents))].filter(k => !gone.has(k)).map(k => ({ sku: k, name: info[k].name, empty: inside(k).every(c => gone.has(c)), kit: info[k].type === 'kit' }));
        return { gone, offer, from, stop: stop(root), stuck: from.find(x => x.empty && x.kit) };
    }
    function drawDelete(root, picked, data) {
        const p = deletePlan(root, picked, data), box = $('er-del'), name = nameIn(data, root), pickRow = x => `<label class="er-check er-delrow"><input type="checkbox" data-also="${esc(x.sku)}"${p.gone.has(x.sku) ? ' checked' : ''}${x.stop ? ' disabled' : ''}><span>${esc(x.name)}${x.stop ? `<span class="er-small er-muted" style="display:block;font-weight:400">${esc(x.stop)}</span>` : ''}</span></label>`;
        const up = p.offer.filter(x => x.up), down = p.offer.filter(x => !x.up);
        box.innerHTML = p.stop ? `<p><strong>${esc(name)}</strong> cannot be deleted yet.</p><p>${esc(p.stop)}</p>` : `
            ${p.from.length ? `<p>It will be taken out of:</p><ul style="margin:0.3rem 0 0.9rem 1.2rem">${p.from.map(x => `<li>${esc(x.name)}</li>`).join('')}</ul>` : ''}
            ${up.length ? `<p style="font-weight:600">Nothing would be left in ${up.length === 1 ? 'this one' : 'these'}. Delete ${up.length === 1 ? 'it' : 'them'} too?</p>${up.map(pickRow).join('')}` : ''}
            ${down.length ? `<p style="font-weight:600">Used only here. Delete ${down.length === 1 ? 'this' : 'these'} too?</p>${down.map(pickRow).join('')}` : ''}
            ${p.stuck ? `<p class="er-low">${esc(p.stuck.name)} would have nothing in it. ${up.find(x => x.sku === p.stuck.sku)?.stop ? 'Add another part to it first.' : 'Check it above, or add another part to it first.'}</p>` : ''}
            <p class="er-small er-muted">A part that was never used is deleted for good. One with history is hidden, and you can restore it in Setup.</p>`;
        const go = dialog.querySelector('[type=submit]'); go.disabled = !!(p.stop || p.stuck); go.hidden = !!p.stop; go.textContent = p.gone.size > 1 ? `Delete ${p.gone.size} items` : 'Delete';
        return p;
    }
    const optionRow = (x = {}) => { const o = (v, t, now) => `<option value="${v}"${v === now ? ' selected' : ''}>${t}</option>`, lens = x.lens === true ? 'yes' : x.lens === false ? 'no' : '';
        return `<div class="er-row" style="margin-bottom:0.5rem"><input class="grow" name="sku" list="er-skus" placeholder="Part" aria-label="Option" value="${esc(x.sku || '')}" autocomplete="off"><select name="camera" aria-label="For which camera" style="width:auto">${o('', 'Any camera', x.camera || '')}${o('C113', 'Only C113', x.camera)}${o('C120', 'Only C120', x.camera)}</select><select name="lens" aria-label="With a lens?" style="width:auto">${o('', 'Lens or not', lens)}${o('yes', 'Only with lens', lens)}${o('no', 'Only without', lens)}</select></div>`; };
    const nameIn = (data, sku) => data.items.find(x => x.sku === sku)?.name || sku;
    const nameOf = sku => tree.data.items.find(x => x.sku === sku).name;

    // ── Parts that no product and no bill of materials uses ─
    const LABELS = { project: 'Project', accessory: 'Accessory', used: 'Used or spare', supplies: 'Supplies', obsolete: 'Obsolete' };
    const LABEL_HELP = { project: 'for something you are still developing', accessory: 'an add-on you do not sell yet', used: 'second-hand or a backup, not to ship as new', supplies: 'used up in packing and shipping', obsolete: 'an old version or replaced, do not use' };
    const labelSelect = now => `<select name="label"><option value="">None: a product uses it, or not decided</option>${Object.entries(LABELS).map(([k, v]) => `<option value="${k}"${k === now ? ' selected' : ''}>${v}: ${LABEL_HELP[k]}</option>`).join('')}</select>`;
    const labelField = i => `${field('Label', labelSelect(i.label))}<p class="er-small er-muted" style="margin:-0.5rem 0 0.8rem">${i.idle ? 'No product uses this part. The label says why you keep it.' : i.label === 'obsolete' ? 'This part is marked obsolete, but a product or bill of materials still uses it.' : 'A product or bill of materials uses this part. Label it only if it is obsolete.'}</p>`;
    // Everything inside a product, at every level: bundles, kits, all ways to make a part, all options of a choice.
    function skusIn(key, data) {
        const seen = new Set(), add = sku => { if (seen.has(sku)) return; seen.add(sku); recipes.filter(x => x.sku === sku).forEach(x => x.lines.forEach(l => add(l.sku))); data.rules.filter(x => x.choice === sku).forEach(x => add(x.sku)); };
        const shop = k => { const x = data.shop.find(y => y.key === k); if (x?.contains?.length) x.contains.forEach(shop); else if (x?.sku) add(x.sku); };
        key.startsWith('sku:') ? add(key.slice(4)) : shop(key);
        return seen;
    }
    const productLink = x => `<a href="#product/${enc(x.key)}">${esc(x.name)}</a>`;
    const usedSkus = data => new Set([...data.shop.filter(s => s.active && s.ships).map(s => s.sku), ...recipes.filter(x => data.items.find(i => i.sku === x.sku)?.label !== 'project').flatMap(x => x.lines.map(l => l.sku)), ...data.rules.map(x => x.sku)]);
    // A project's revisions: each bill of materials is an assembly, opened on its own page.
    function projectBoms(x, data) {
        const info = Object.fromEntries(data.items.map(i => [i.sku, i])), list = x.skus.filter(k => info[k]?.type === 'assembly').map(k => ({ sku: k, name: info[k].name, old: info[k].label === 'obsolete', lines: recipes.find(r => r.sku === k && r.is_default)?.lines || [], b: bomOf('sku:' + k, data) })).sort((a, b) => a.name.localeCompare(b.name));
        const make = r => { const have = k => Math.max(0, Number(items.find(i => i.sku === k)?.available || 0)), l = r.lines.filter(y => info[y.sku].stocked); return l.length ? Math.min(...l.map(y => Math.floor(have(y.sku) / Number(y.qty)))) : 0; };
        const all = [...new Set(list.flatMap(r => r.lines.map(l => l.sku)))].sort((a, b) => info[a].name.localeCompare(info[b].name)), of = (r, k) => Number(r.lines.find(l => l.sku === k)?.qty || 0);
        return `<div class="er-bar" style="margin-top:1.25rem"><h2>Bills of materials</h2><button type="button" class="er-btn main" data-act="project-bom" data-id="${x.id}">New bill of materials</button></div>
            ${list.length ? `<div class="er-tablewrap"><table class="er-dense er-boms"><thead><tr><th class="er-hide-m">BW part #</th><th>Name</th><th class="er-num">Parts</th><th class="er-num">Can build</th><th class="er-num er-hide-s">Parts cost</th><th></th></tr></thead><tbody>${list.map(r => { const c = costBook(data).sum(r.lines.map(l => [Number(l.qty), costBook(data).of(l.sku)])); return `<tr><td class="er-small er-hide-m er-sku">${esc(r.sku)}</td><td><a href="#item/${enc(r.sku)}">${esc(r.name)}</a>${r.old ? ' ' + tag('Obsolete') : ''}</td><td class="er-num">${r.lines.length}</td><td class="er-num">${num(make(r))}</td><td class="er-num er-hide-s">${money(c)}</td><td class="er-num"><button type="button" class="er-btn er-slim" data-act="project-bom" data-id="${x.id}" data-from="${esc(r.sku)}" aria-label="Copy ${esc(r.name)} to a new revision">Copy to new revision</button></td></tr>`; }).join('')}</tbody></table></div>` : empty('None yet. Make one for each revision, like REV1 and REV2.')}
            ${list.length > 1 ? `<h3 style="margin:1.1rem 0 0.5rem">Compare</h3><div class="er-tablewrap"><table class="er-dense er-compare"><thead><tr><th>Part</th>${list.map(r => `<th class="er-num">${esc(r.name)}</th>`).join('')}<th class="er-num er-hide-s">Available</th></tr></thead><tbody>${all.map(k => { const q = list.map(r => of(r, k)), same = q.every(v => v === q[0]); return `<tr${same ? '' : ' class="er-differs"'}><td>${items.some(i => i.sku === k) ? `<a href="#item/${enc(k)}">${esc(info[k].name)}</a>` : esc(info[k].name)}</td>${q.map(v => `<td class="er-num">${v ? qty(v, info[k].uom) : '<span class="er-muted">None</span>'}</td>`).join('')}<td class="er-num er-hide-s">${info[k].stocked ? qty(items.find(i => i.sku === k)?.available || 0, info[k].uom) : ''}</td></tr>`; }).join('')}</tbody></table></div><p class="er-small er-muted" style="margin-top:0.5rem">Shaded rows differ between revisions.</p>` : ''}`;
    }
    function unusedParts(data) {
        const inUse = usedSkus(data);
        const label = Object.fromEntries(data.items.map(i => [i.sku, i.label]));
        return items.filter(i => i.type !== 'kit' && !inUse.has(i.sku)).map(i => ({ ...i, label: label[i.sku] || '', projects: data.projects.filter(x => x.sku === i.sku).map(x => x.name), coming: Number(i.on_order) + Number(i.being_built), have: Number(i.on_hand) > 0 || Number(i.on_order) + Number(i.being_built) > 0 }));
    }
    function unusedView(list) {
        const worth = l => l.reduce((t, i) => t + Number(i.on_hand) * Number(i.unit_cost || 0), 0);
        const group = (title, l, note = '') => !l.length ? '' : `<h2>${title}</h2>${note ? `<p class="er-small er-muted" style="margin-bottom:0.5rem">${note}</p>` : ''}<div class="er-tablewrap"><table><thead><tr><th>Part</th><th class="er-num">On hand</th><th class="er-num er-hide-s">Value</th><th></th></tr></thead><tbody>${l.map(i => `<tr data-text="${esc((i.name + ' ' + i.sku + ' ' + binsText(i.bins)).toLowerCase())}"><td><a href="#item/${enc(i.sku)}">${esc(i.name)}</a><div class="er-small er-muted">${[esc(binsText(i.bins)), i.coming ? qty(i.coming, i.uom) + ' on order' : ''].filter(Boolean).join(' · ')}</div></td><td class="er-num">${qty(i.on_hand, i.uom)}</td><td class="er-num er-hide-s">${!Number(i.on_hand) ? '' : i.unit_cost == null ? '<span class="er-small er-muted">No cost</span>' : usd(Number(i.on_hand) * Number(i.unit_cost))}</td><td class="er-num" data-sku="${esc(i.sku)}"><button type="button" class="er-btn er-slim" data-act="edit-item" aria-label="Edit ${esc(i.name)}">Edit</button> <button type="button" class="er-btn er-slim" data-act="label-item" data-sku="${esc(i.sku)}" data-label="${i.label}" aria-label="Label ${esc(i.name)}">Label</button></td></tr>`).join('')}</tbody></table></div>`;
        const have = list.filter(i => i.have), none = have.filter(i => !i.label && !i.projects.length), names = [...new Set(have.flatMap(i => i.projects))].sort();
        return `<p class="er-muted">No product and no bill of materials uses these. Value on hand: <strong>${usd(worth(have))}</strong>.</p>
            ${none.length ? group('No label: decide what to do', none, 'Use it, label it with the reason you keep it, or clear it out.') : '<h2>No label</h2>' + empty('Every unused part has a reason.')}
            ${names.map(n => { const l = have.filter(i => i.projects.includes(n)); return group(`${esc(n)} project · ${usd(worth(l))}`, l); }).join('')}
            ${Object.entries(LABELS).map(([k, v]) => { const l = have.filter(i => i.label === k && !i.projects.length); return group(`${v} · ${usd(worth(l))}`, l); }).join('')}
            ${group('None on hand or on order', list.filter(i => !i.have))}`;
    }
    const canShip = b => !b.leaves.length ? tag('No parts yet', 'warn') : b.unmapped ? tag('No bill of materials', 'bad') : b.now ? tag(`Can ship ${num(b.now)} now`, 'ok') : b.made ? tag(`Can make ${b.made >= 999 ? 'plenty' : num(b.made)}`, 'info')
        : b.soon ? tag(`${num(b.soon)} when parts arrive`, 'info') + (b.due ? `<div class="er-small er-muted er-date">Due ${day(b.due).replace(/, \d{4}$/, '')}</div>` : '') : tag('Missing parts', 'warn');
    // Parts named in a product's sums, as bullets: BW part #, name, then any note.
    function partList(list, data) {
        return `<ul class="er-bullets">${list.map(t => { const i = data.items.filter(x => t === x.name || t.startsWith(x.name + ': ')).sort((x, y) => y.name.length - x.name.length)[0], note = i && t !== i.name ? t.slice(i.name.length + 2) : '';
            return i ? `<li><a href="#item/${enc(i.sku)}">${esc(i.sku)}</a> ${esc(i.name)}${note ? ` <span class="er-muted">(${esc(note)})</span>` : ''}</li>` : `<li>${esc(t)}</li>`; }).join('')}</ul>`;
    }
    const gapLine = (b, data) => b.now || b.made || b.unmapped || !b.leaves.length || !b.gaps.length ? '' : `<div class="er-gaphead">${b.soon ? 'Waiting for' : 'Missing'}</div>${partList(b.gaps, data)}`;
    // What is still to come on open purchases, for the dates above.
    const arrivals = buys => buys.filter(p => p.status === 'open').flatMap(p => p.lines.map(l => ({ sku: l.sku, n: Math.max(0, l.qty - l.received), due: (p.due_at || '').slice(0, 10) })));

    function needsTable(needs, open) {
        return `<div class="er-tablewrap"><table><thead><tr><th>Component</th><th class="er-num">Required</th>${open ? '<th class="er-num">Picked</th><th class="er-hide-s">Where</th>' : ''}</tr></thead><tbody>${needs.map(n => {
            const miss = open && n.stocked && n.qty - n.picked > Number(n.on_hand);
            return `<tr><td>${esc(n.name)} ${miss ? tag('Short', 'bad') : ''}</td><td class="er-num">${qty(n.qty, n.uom)}</td>${open ? `<td class="er-num">${qty(n.picked, n.uom)}</td><td class="er-small er-hide-s">${n.stocked ? esc(binsText(n.bins)) || 'None in stock' : 'Not counted'}</td>` : ''}</tr>`; }).join('')}</tbody></table></div>`;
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
        finish: d => openForm('Complete this job', field('How many came out good?', `<input type="number" name="qty" min="0" max="${d.qty}" step="any" value="${d.qty}" required>`) + field('Where did you put them?', binSelect('bin', homeBin(d.sku))), 'Complete',
            async f => { await api('job_complete', { job_no: d.job, qty: Number(val(f, 'qty')), location: val(f, 'bin') }); return 'Job completed and added to inventory'; }),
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
        'job-cancel': d => openForm(`Cancel ${d.job}?`, '<p>Anything already picked goes back to its bin in the count, so put the parts back too.</p>', 'Cancel the job', async () => { await api('job_cancel', { job_no: d.job }); return `${d.job} is cancelled`; }),
        receive: d => openForm(`Receive ${d.name}`, field('How many arrived?', `<input type="number" name="qty" min="0.01" step="any" value="${d.qty}" required>`) + field('Where are you putting them?', binSelect('bin', homeBin(d.sku))), 'Add to inventory',
            async f => { await api('receive', { line: Number(d.line), qty: Number(val(f, 'qty')), location: val(f, 'bin') }); return 'Added to inventory'; }),
        'close-po': d => dialog.close() || openForm(`Close this purchase from ${d.name}?`, '<p>Use this when the rest is not coming. Anything already received stays in stock.</p>', 'Close it', async () => { await api('purchase_close', { id: Number(d.id) }); return 'Purchase closed'; }),
        'buy-picked': () => { const lines = [...main.querySelectorAll('.er-pickbox:checked')].map(x => ({ sku: x.value, qty: Number(x.dataset.qty) })); if (!lines.length) return toast('Check the parts you bought first'); actions.buy({ lines }); },
        'edit-po': async d => { const p = (await api('purchases')).find(x => x.id === Number(d.id)); openForm(`Purchase from ${p.vendor}`, field('Supplier', `<input name="vendor" value="${esc(p.vendor)}" required>`) + field('Their order number', `<input name="ref" value="${esc(p.vendor_ref || '')}" autocomplete="off">`) + field('Due', `<input type="date" name="due" value="${esc((p.due_at || '').slice(0, 10))}">`) + (p.notes ? `<p class="er-small er-muted">${esc(p.notes)}</p>` : '') + `<p style="margin-top:0.9rem"><button type="button" class="er-btn danger" data-act="close-po" data-id="${p.id}" data-name="${esc(p.vendor)}">The rest is not coming</button></p>`, 'Save',
            async f => { await api('purchase_edit', { id: p.id, vendor: val(f, 'vendor'), ref: val(f, 'ref'), due: val(f, 'due') }); return 'Saved'; }); },
        buy: d => { skuOptions(i => !['kit', 'assembly'].includes(i.type)); openForm('New purchase', field('Supplier', '<input name="vendor" required>') + field('Their order number', '<input name="ref" autocomplete="off">') + field('Due', '<input type="date" name="due">') + linesEditor(true, d.lines || (d.sku ? [{ sku: d.sku, qty: d.qty }] : [])) + '<p class="er-small er-muted" style="margin-top:0.5rem">This records a purchase you have made. It does not order anything. Filament is in grams: a 1.1 kg roll is 1100.</p>', 'Save purchase',
            async f => { await api('purchase_save', { vendor: val(f, 'vendor'), ref: val(f, 'ref'), due: val(f, 'due'), lines: readLines(f) }); return 'Purchase saved'; }); },
        build: d => {
            const can = items.filter(i => recipes.some(r => r.sku === i.sku) && i.type !== 'kit').sort((a, b) => a.name.localeCompare(b.name));
            const opts = sku => recipes.filter(r => r.sku === sku).map(r => `<option>${esc(r.name)}</option>`).join('');
            if (d.sku && !can.some(i => i.sku === d.sku)) { location.hash = `item/${enc(d.sku)}`; return toast('Add a bill of materials first'); }
            const first = d.sku || can[0]?.sku;
            openForm('New job', field('What are you making?', `<select name="sku">${can.map(i => `<option ${i.sku === first ? 'selected' : ''} value="${esc(i.sku)}">${esc(i.name)}</option>`).join('')}</select>`) + field('Bill of materials', `<select name="recipe">${opts(first)}</select>`) + field('How many?', `<input type="number" name="qty" min="1" step="1" value="${Math.ceil(d.qty || 1)}" required>`), 'Create job',
                async f => { const r = await api('job_create', { sku: val(f, 'sku'), recipe: val(f, 'recipe'), qty: Number(val(f, 'qty')) }); location.hash = 'building'; return `${r.job_no} created`; });
            dialog.querySelector('[name=sku]').onchange = e => { dialog.querySelector('[name=recipe]').innerHTML = opts(e.target.value); };
        },
        count: (d, el) => { const sku = el.closest('[data-sku]').dataset.sku, i = items.find(x => x.sku === sku); openForm(`Adjust count: ${i.name}`, field('Which bin?', binSelect('bin', homeBin(sku) || (/NOBIN/.test(i.bins) ? 'NOBIN' : ''))) + field(`How many are in that bin now?${i.uom === 'g' ? ' (grams)' : ''}`, '<input type="number" name="qty" min="0" step="any" required>'), 'Save new count',
            async f => { await api('count', { sku, location: val(f, 'bin'), qty: Number(val(f, 'qty')) }); return 'Count saved'; }); },
        move: (d, el) => { const sku = el.closest('[data-sku]').dataset.sku, i = items.find(x => x.sku === sku); const first = /^([^(]+) \(([\d.]+)\)/.exec(i.bins || ''); openForm(`Move ${i.name}`, field('From', binSelect('from', first?.[1])) + field('To', binSelect('to')) + field('How many?', `<input type="number" name="qty" min="0.01" step="any" value="${first?.[2] || ''}" required>`), 'Move',
            async f => { await api('move', { sku, location: val(f, 'from'), to: val(f, 'to'), qty: Number(val(f, 'qty')) }); return 'Moved'; }); },
        'edit-item': async (d, el) => { const sku = el.closest('[data-sku]').dataset.sku, data = await api('products'), i = data.items.find(x => x.sku === sku); openForm('Edit part', partFields(i, data) + `<p style="margin-top:0.9rem"><button type="button" class="er-btn danger" data-act="delete-part" data-sku="${esc(sku)}">Delete this part</button></p>`, 'Save',
            async f => { await saveCounts(f, sku); await api('part_save', { sku, item: readPart(f) }); return 'Saved'; }); },
        twist: d => { tree.open.has(d.path) ? tree.open.delete(d.path) : tree.open.add(d.path); paintTree(); },
        'tree-more': () => { const shut = [...main.querySelectorAll('.er-bom tr[data-full]:not([hidden])')].filter(t => !tree.open.has(t.dataset.path)), at = Math.min(...shut.map(t => +t.dataset.level)); shut.filter(t => +t.dataset.level === at).forEach(t => tree.open.add(t.dataset.path)); setTimeout(paintTree); },
        'tree-less': () => { const open = [...main.querySelectorAll('.er-bom tr[data-path]:not([hidden])')].filter(t => tree.open.has(t.dataset.path)), at = Math.max(...open.map(t => +t.dataset.level)); open.filter(t => +t.dataset.level === at).forEach(t => tree.open.delete(t.dataset.path)); setTimeout(paintTree); },
        'product-min': d => openForm(`Minimum: ${d.name}`, field('How many should always be ready to ship?', `<input type="number" name="qty" min="0" max="999" step="1" value="${d.min}" required>`) + '<p class="er-small er-muted">0 turns it off. Jobs and things to purchase follow by themselves.</p>', 'Save',
            async f => { await api('product_min', { key: d.key, qty: Number(val(f, 'qty')) }); const j = (await api('open_jobs')).filter(x => x.auto).length, n = (await api('plan')).filter(x => x.action === 'buy').length; return `Saved. ${j} ${j === 1 ? 'job' : 'jobs'} to start, ${n} ${n === 1 ? 'part' : 'parts'} to purchase`; }),
        'job-start': d => openForm(`Start ${d.job}`, field(`How many are you making now? The job asks for ${d.qty}`, `<input type="number" name="qty" min="1" max="${d.qty}" step="1" value="${d.qty}" required>`) + '<p class="er-small er-muted">Any you leave stay open as a separate job.</p>', 'Start',
            async f => { await api('job_start', { job_no: d.job, qty: Number(val(f, 'qty')) }); return `${d.job} started`; }),
        'edit-text': d => openForm(`Description: ${d.name}`, field('For your own records. Customers do not see it', `<textarea name="text" rows="6" maxlength="1000">${esc(tree.data.texts[d.key] || '')}</textarea>`), 'Save',
            async f => { await api('product_text', { key: d.key, description: val(f, 'text') }); return 'Description saved'; }),
        'edit-node': d => {
            const n = tree.nodes[d.path], i = tree.data.items.find(x => x.sku === n.sku), up = n.up, others = up ? recipes.filter(x => x.sku === up.sku && !x.is_default) : [];
            openForm('Edit part', `<p class="er-small er-muted" style="margin-bottom:0.75rem">${esc(i.sku)}${up && up.line !== n.sku ? `. The order's camera and lens choose this part for "${esc(nameOf(up.line))}"; the quantity applies to that line` : ''}</p>${up && up.line !== n.sku ? `<p style="margin-bottom:0.9rem"><button type="button" class="er-btn er-slim" data-act="choice" data-path="${d.path}">Edit the choice</button></p>` : ''}`
                + (up ? field(`Quantity in one ${nameOf(up.sku)}${i.uom === 'g' ? ' (grams)' : ''}`, `<input type="number" name="qty" min="0.001" step="any" value="${up.qty}" required>`) : '')
                + (others.length ? `<p class="er-small er-muted" style="margin-bottom:0.75rem">The quantity changes only the usual version. ${esc(others.map(x => x.name).join(', '))} is changed on the page for ${esc(nameOf(up.sku))}.</p>` : '')
                + partFields(i, tree.data) + (up && up.line === n.sku ? `<p style="margin-top:0.9rem"><button type="button" class="er-btn danger" data-act="remove-node" data-path="${d.path}">Remove from ${esc(nameOf(up.sku))}</button></p>` : '') + `<p style="margin-top:0.9rem"><button type="button" class="er-btn danger" data-act="delete-part" data-sku="${esc(n.sku)}">Delete this part</button></p>`, 'Save',
            async f => { await saveCounts(f, n.sku); await api('part_save', { sku: n.sku, item: readPart(f), ...(up && Number(val(f, 'qty')) !== up.qty ? { parent: up.sku, line: up.line, qty: Number(val(f, 'qty')) } : {}) }); return 'Saved'; });
        },
        'remove-node': d => { const n = tree.nodes[d.path]; dialog.close(); openForm(`Remove this part?`, `<p><strong>${esc(n.name)}</strong> will no longer be part of ${esc(nameOf(n.up.sku))}, in every product that uses it. The part itself stays in your inventory.</p>`, 'Remove',
            async () => { await api('part_save', { sku: n.sku, parent: n.up.sku, line: n.up.line, remove: true }); return 'Removed'; }); },
        'add-node': d => {
            const n = tree.nodes[d.path], kit = n.type === 'kit';
            $('er-skus').innerHTML = tree.data.items.filter(i => i.sku !== n.sku && i.label !== 'obsolete' && (kit ? i.type !== 'raw' : !['kit', 'choice'].includes(i.type))).map(i => `<option value="${esc(i.sku)}">${esc(i.name)}</option>`).join('');
            openForm(`Add a part to ${n.name}`, field('Which part?', '<select name="mode" data-mode><option value="old">One already in the system</option><option value="new">A new part</option></select>')
                + `<fieldset data-for="old">${field('Part: type a name or part number', `<input name="sku" list="er-skus" required autocomplete="off"${n.type === 'printed' && !n.children.length ? ' value="PETG-WHITE"' : ''}>`)}</fieldset>`
                + `<fieldset data-for="new" hidden disabled>${field('Name', '<input name="name" required>')}${field('Type', typeSelect('part', ['part', 'printed', 'assembly', 'packaging', ...(kit ? [] : ['raw'])]))}${noField('newsku')}${costField()}${field('Reorder point (optional)', '<input type="number" name="min" min="0" step="any" value="0">')}${countField(true)}</fieldset>`
                + field(`Quantity in one ${n.name} (filament in grams)`, `<input type="number" name="qty" min="0.001" step="any" required${n.type === 'printed' ? '' : ' value="1"'}>`), 'Add part',
            async f => { const fresh = val(f, 'mode') === 'new', line = { parent: n.sku, qty: Number(val(f, 'qty')), add: true };
                await api('part_save', fresh ? { ...line, new: true, new_sku: val(f, 'newsku').toUpperCase(), item: { name: val(f, 'name'), type: val(f, 'type'), unit_cost: num0(f, 'cost'), reorder_point: num0(f, 'min') || 0, stocked: f.elements.stocked.checked } } : { ...line, sku: val(f, 'sku').toUpperCase() });
                tree.open.add(d.path); return 'Part added'; });
        },
        'delete-part': async d => {
            const data = await api('products'), picked = new Set(); let plan; dialog.close();
            openForm(`Delete ${nameIn(data, d.sku)}?`, '<div id="er-del"></div>', 'Delete', async () => {
                const res = await api('parts_delete', { skus: [...plan.gone] }), here = decodeURIComponent(location.hash);
                if ([...plan.gone].some(k => here === `#item/${k}` || here === `#product/sku:${k}`)) location.hash = here.startsWith('#product') ? 'products' : 'stock';
                return `${plan.gone.size === 1 ? 'Deleted' : plan.gone.size + ' items deleted'}${res.hidden.length ? '. Restore is in Setup' : ''}`; });
            plan = drawDelete(d.sku, picked, data);
            $('er-del').addEventListener('change', e => { const k = e.target.dataset.also; e.target.checked ? picked.add(k) : picked.delete(k); plan = drawDelete(d.sku, picked, data); dialog.querySelector(`[data-also="${CSS.escape(k)}"]`)?.focus(); });
        },
        restore: async d => { await api('part_restore', { gone: d.sku }); toast('Restored'); await render(); },
        product: d => { const i = d.sku ? tree.data.items.find(x => x.sku === d.sku) : {}; openForm(d.sku ? 'Edit product' : 'New product', field('Name', `<input name="name" value="${esc(i.name || '')}" required>`) + (d.sku ? '' : noField('newsku', 'kit')) + field('Planned price ($, optional)', `<input type="number" name="price" min="0" step="0.01" value="${i.list_price ?? ''}">`) + (d.sku ? '' : field('Description (optional)', '<textarea name="text" rows="3" maxlength="1000"></textarea>')) + (d.sku ? '' : '<p class="er-small er-muted">This makes the product in FlightDeck. It does not put it in the shop.</p>'), d.sku ? 'Save' : 'Create product',
            async f => { const sku = d.sku || val(f, 'newsku').toUpperCase(); await api('product_save', { ...(d.sku ? { sku } : { new_sku: sku, description: val(f, 'text') }), name: val(f, 'name'), price: num0(f, 'price') }); if (!d.sku) location.hash = `product/${enc('sku:' + sku)}`; return d.sku ? 'Saved' : 'Product created. Now add its parts'; }); },
        choice: d => {
            const n = tree.nodes[d.path], fresh = !!d.new, parent = fresh ? n.sku : n.up.sku, sku = fresh ? null : n.up.line, rules = fresh ? [] : tree.data.rules.filter(x => x.choice === sku);
            skuOptions(); $('er-skus').innerHTML = tree.data.items.filter(i => !['kit', 'choice', 'raw'].includes(i.type) && i.label !== 'obsolete').map(i => `<option value="${esc(i.sku)}">${esc(i.name)}</option>`).join('');
            if (dialog.open) dialog.close();
            openForm(fresh ? `Add a choice to ${n.name}` : 'Edit choice', field('What is being chosen? Like Cup color', `<input name="name" value="${fresh ? '' : esc(nameOf(sku))}" required>`) + field(`Quantity in one ${nameOf(parent)}`, `<input type="number" name="qty" min="0.001" step="any" value="${fresh ? 1 : n.up.qty}" required>`)
                + `<p style="font-weight:500">Options</p><div id="er-opts">${(rules.length ? rules : [{}, {}]).map(optionRow).join('')}</div><button type="button" class="er-btn er-slim" data-act="add-option">Add another option</button>
                <p class="er-small er-muted" style="margin-top:0.7rem">If only one option fits the camera and lens on an order, it is used. Otherwise the order says Needs a choice, and you pick. To take an option out, clear its box.</p>${fresh ? '' : `<p style="margin-top:0.9rem"><button type="button" class="er-btn danger" data-act="choice-drop" data-sku="${esc(sku)}" data-parent="${esc(parent)}">Remove this choice</button></p>`}`, fresh ? 'Add choice' : 'Save',
                async f => { const options = [...f.querySelectorAll('#er-opts > div')].map(x => ({ sku: x.querySelector('[name=sku]').value.trim().toUpperCase(), camera: x.querySelector('[name=camera]').value || null, lens: { yes: true, no: false }[x.querySelector('[name=lens]').value] ?? null })).filter(x => x.sku);
                    await api('choice_save', { ...(fresh ? {} : { sku }), parent, name: val(f, 'name'), qty: Number(val(f, 'qty')), options }); if (fresh) tree.open.add(d.path); return fresh ? 'Choice added' : 'Saved'; });
        },
        'add-option': () => { $('er-opts').insertAdjacentHTML('beforeend', optionRow()); $('er-opts').lastElementChild.querySelector('input').focus(); },
        'choice-drop': d => { dialog.close(); openForm(`Remove ${nameOf(d.sku)}?`, '<p>New orders will not include any of its options. The parts stay in your inventory.</p>', 'Remove', async () => { await api('choice_remove', { sku: d.sku, parent: d.parent }); return 'Choice removed'; }); },
        project: d => { const x = projects.find(y => y.id === Number(d.id)) || {}; openForm(x.id ? 'Edit project' : 'New project', projectForm(x) + (x.id ? `<label class="er-check"><input type="checkbox" name="done"${x.active ? '' : ' checked'}> This project is finished</label><p><button type="button" class="er-btn danger" data-act="project-delete" data-id="${x.id}" data-name="${esc(x.name)}">Delete this project</button></p>` : ''), x.id ? 'Save' : 'Create project',
            async f => { const res = await api('project_save', { ...(x.id ? { id: x.id, active: !f.elements.done.checked } : {}), name: val(f, 'name'), notes: val(f, 'notes') }); location.hash = `project/${res.id}`; return x.id ? 'Saved' : 'Project created. Now add its parts'; }); },
        'project-delete': d => { dialog.close(); openForm(`Delete ${d.name}?`, '<p>The parts stay in your inventory. Only the project goes away.</p>', 'Delete', async () => { await api('project_remove', { id: Number(d.id) }); location.hash = 'projects'; return 'Project deleted'; }); },
        'project-bom': async d => { const from = d.from && items.find(i => i.sku === d.from), x = projects.find(y => y.id === Number(d.id)), n = from ? from.name.replace(/(REV ?)(\d+).*$/i, (_, a, b) => a + (Number(b) + 1)) : ''; openForm(from ? `Copy ${from.name}` : 'New bill of materials', field('Name, like Squirrel Sweep REV2', `<input name="name" maxlength="120" value="${esc(from ? (n === from.name ? n + ' copy' : n) : x.name + ' REV')}" required>`) + noField('sku', 'assembly') + `<p class="er-small er-muted">${from ? 'It starts with the same parts. Change them on the next page; the old one stays as it is.' : 'Add its parts on the next page.'}</p>`, 'Create',
            async f => { const sku = val(f, 'sku').toUpperCase(); await api('project_bom', { id: x.id, new_sku: sku, name: val(f, 'name'), from: d.from || null }); location.hash = `item/${enc(sku)}`; return 'Created. Add or change its parts here'; }); },
        'project-drop': async d => { await api('project_parts', { id: Number(d.id), skus: [d.sku], remove: true }); toast('Taken out of the project'); await render(); },
        'project-add': async d => { const x = projects.find(y => y.id === Number(d.id)), all = (await api('products')).items.filter(i => !['kit', 'choice'].includes(i.type) && !x.skus.includes(i.sku)).sort((a, b) => a.name.localeCompare(b.name));
            openForm(`Add parts to ${x.name}`, `<input type="search" data-pickfilter placeholder="Search" aria-label="Search parts" style="margin-bottom:0.6rem"><div class="er-tablewrap er-picklist"><table class="er-dense"><tbody>${all.map(i => `<tr data-text="${esc((i.name + ' ' + i.sku).toLowerCase())}"><td><input type="checkbox" class="er-pickbox" value="${esc(i.sku)}" aria-label="Choose ${esc(i.name)}"></td><td>${esc(i.name)}<div class="er-small er-muted">${esc(i.sku)}</div></td></tr>`).join('')}</tbody></table></div>`, 'Add parts',
                async f => { const skus = [...f.querySelectorAll('.er-pickbox:checked')].map(b => b.value); if (!skus.length) throw new Error('Check the parts to add'); await api('project_parts', { id: x.id, skus }); return skus.length === 1 ? '1 part added' : `${skus.length} parts added`; }); },
        'to-project': async d => { projects = (await api('projects')).filter(x => !x.skus.includes(d.sku)); openForm('Add to a project', field('Project', `<select name="project" data-mode required><option value="">Choose a project</option>${projects.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}<option value="new">A new project</option></select>`) + `<fieldset data-for="new" hidden disabled>${field('Name, like Squirrel Sweep', '<input name="name" maxlength="80" required>')}</fieldset>`, 'Add',
            async f => { let id = val(f, 'project'); if (id === 'new') id = (await api('project_save', { name: val(f, 'name') })).id; await api('project_parts', { id: Number(id), skus: [d.sku] }); return 'Added to the project'; }); },
        supplier: d => { const x = suppliers.find(y => y.id === Number(d.id)) || {}; openForm(x.id ? 'Edit supplier' : 'Add a supplier', supplierForm(x) + (x.id ? `<p><button type="button" class="er-btn danger" data-act="supplier-drop" data-id="${x.id}" data-name="${esc(x.supplier)}">Remove this supplier</button></p>` : ''), 'Save',
            async f => { await api('supplier_save', { ...(x.id ? { id: x.id } : {}), sku: d.sku, ...readSupplier(f) }); return 'Supplier saved'; }); },
        'supplier-drop': d => { dialog.close(); openForm(`Remove ${d.name}?`, '<p>This forgets where the part was bought. Purchases and stock do not change.</p>', 'Remove', async () => { await api('supplier_remove', { id: Number(d.id) }); return 'Supplier removed'; }); },
        'move-many': async () => { inBins = await api('bins'); openForm('Move material', field('From', binSelect('from')) + '<div id="er-moving"></div>' + field('To', binSelect('to')), 'Move',
            async f => { const lines = [...f.querySelectorAll('#er-moving tbody tr')].filter(t => t.querySelector('[type=checkbox]')?.checked).map(t => ({ sku: t.dataset.sku, qty: Number(t.querySelector('[type=number]').value) }));
                if (!lines.length) throw new Error('Check the parts to move'); await api('move_many', { from: val(f, 'from'), to: val(f, 'to'), lines }); return `${lines.length === 1 ? '1 part' : lines.length + ' parts'} moved`; }); },
        rates: () => openForm('Stripe fees', '<p class="er-small er-muted" style="margin-bottom:0.75rem">Used only for the margins report. Your real rates are in Stripe, under Settings.</p>' + field('Percent of each sale', `<input type="number" name="pct" min="0" max="100" step="any" value="${Number(rates.pct)}" required>`) + field('Cents on each sale', `<input type="number" name="cents" min="0" step="1" value="${rates.cents}" required>`) + field('Extra percent on yearly plans', `<input type="number" name="billing" min="0" max="100" step="any" value="${Number(rates.billing)}" required>`), 'Save',
            async f => { await api('rates_save', { pct: Number(val(f, 'pct')), cents: Number(val(f, 'cents')), billing: Number(val(f, 'billing')) }); return 'Saved'; }),
        csv: () => saveCsv(), print: () => window.print(),
        'auto-no': async (d, el) => { const f = el.closest('form'), box = f.querySelector('#er-no'); { const all = await api('products'); autoParts = [...all.items, ...all.gone]; } box.value = box.dataset.auto = autoNo(d.type || f.elements.type.value, autoParts); },
        'label-item': d => openForm('Why do you keep this part?', field(items.find(x => x.sku === d.sku).name, labelSelect(d.label)), 'Save', async f => { await api('item_save', { sku: d.sku, label: val(f, 'label') }); return 'Label saved'; }),
        'new-item': () => openForm('New part', field('Name', '<input name="name" required>') + field('Type', typeSelect('part', ['part', 'printed', 'assembly', 'packaging', 'raw'])) + noField('sku') + field('Cost each ($, optional)', '<input type="number" name="cost" min="0" step="any">') + field('Reorder point (optional)', '<input type="number" name="min" min="0" step="any" value="0">'), 'Add part',
            async f => { const sku = val(f, 'sku').toUpperCase(); await api('item_save', { new: true, new_sku: sku, name: val(f, 'name'), type: val(f, 'type'), unit_cost: val(f, 'cost') || null, reorder_point: Number(val(f, 'min') || 0) }); location.hash = `item/${enc(sku)}`; return val(f, 'type') === 'assembly' ? 'Assembly added. Now add its parts' : 'Part added'; }),
        'edit-recipe': d => { const r = recipes.find(x => x.sku === d.sku && x.name === d.recipe); skuOptions(i => i.type !== 'kit' && i.sku !== d.sku); openForm(`Bill of materials: ${d.recipe}`, '<p class="er-small er-muted" style="margin-bottom:0.75rem">Parts for one piece. Filament is in grams. Jobs already created keep their old one. To remove a part, clear its box.</p>' + linesEditor(false, r ? r.lines.map(l => ({ sku: l.sku, qty: Number(l.qty) })) : d.recipe.endsWith(' PETG') ? [{ sku: 'PETG-' + d.recipe.split(' ')[0].toUpperCase() }] : []), 'Save',
            async f => { await api('recipe_save', { sku: d.sku, recipe: d.recipe, lines: readLines(f) }); return 'Bill of materials saved'; }); },
        'new-order': () => { skuOptions(i => i.type !== 'raw'); openForm('New order', field('Kind', '<select name="kind"><option value="sale">Sale</option><option value="gift">Gift</option><option value="promo">Promotion</option><option value="loan">Loan</option></select>') + field('Order number', `<input name="no" required value="M-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${String(Date.now() % 1000).padStart(3, '0')}">`) + field('Name', '<input name="name" required>') + field('Email (optional)', '<input type="email" name="email">') + field('Ship to', '<textarea name="addr" rows="2"></textarea>') + field('Total paid ($)', '<input type="number" name="total" min="0" step="0.01" value="0">') + linesEditor(false), 'Create order',
            async f => { const no = val(f, 'no'); await api('order_create', { order_no: no, kind: val(f, 'kind'), name: val(f, 'name'), email: val(f, 'email'), ship_to: val(f, 'addr') ? { text: val(f, 'addr') } : null, total_cents: Math.round(Number(val(f, 'total') || 0) * 100), lines: readLines(f) }); location.hash = `order/${enc(no)}`; return 'Order created'; }); },
        'new-bin': () => openForm('Add a bin', field('Name, like Box 16 or Filament shelf', '<input name="code" required maxlength="24">') + field('Use', '<select name="kind"><option value="bin">Normal stock</option><option value="hold">Hold: not for sale</option></select>') + field('Note (optional)', '<input name="notes">'), 'Add bin',
            async f => { const m = /^box[ -]?0*(\d+)$/i.exec(val(f, 'code')); await api('location_save', { code: m ? 'BOX-' + m[1].padStart(2, '0') : val(f, 'code'), kind: val(f, 'kind'), notes: val(f, 'notes') || null }); return 'Bin added'; }),
        'new-rack': () => openForm('Add a rack', '<p class="er-small er-muted" style="margin-bottom:0.75rem">Makes one bin for every spot, named rack, shelf, bin: A-3-02 is rack A, shelf 3, bin 2. Count shelves from the top or the bottom, but always the same way.</p>' + field('Rack letter', '<input name="rack" maxlength="1" required value="A">') + field('Shelves', '<input type="number" name="shelves" min="1" max="12" value="7" required>') + field('Bins on each shelf', '<input type="number" name="bins" min="1" max="19" value="3" required>'), 'Add rack',
            async f => { const r = await api('rack_add', { rack: val(f, 'rack'), shelves: Number(val(f, 'shelves')), bins: Number(val(f, 'bins')) }); return `${r.added} bins added`; }),
        'new-staff': () => openForm('Add a person', field('Their email', '<input type="email" name="email" required>') + field('Access', '<select name="role"><option value="picker">Picks only</option><option value="admin">Full access</option></select>'), 'Add',
            async f => { await api('staff_set', { email: val(f, 'email'), role: val(f, 'role') }); return 'Added. They can sign in on the community page with that email.'; }),
        'new-device': async () => { const made = await newFactor(); openForm('Add a device', field('Name, like iPhone or 1Password', '<input name="name" maxlength="40" required>') + qrHtml(made) + field('6-digit code from the new device', CODE), 'Add device', async f => { await useCode([made.id], codeOf(f)); await api('device_name', { id: made.id, name: val(f, 'name') }); return 'Device added'; }); },
        'name-device': d => openForm('Name this device', field('Name, like iPhone or 1Password', `<input name="name" maxlength="40" value="${esc(d.name)}" required>`), 'Save', async f => { await api('device_name', { id: d.id, name: val(f, 'name') }); return 'Name saved'; }),
        'drop-device': d => openForm('Remove this device?', `<p>${esc(d.when)} will stop making codes that work here.</p>`, 'Remove', async () => { await removeFactor(d.id); return 'Device removed'; }),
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
    let autoParts = [], inBins = [];
    function movingTable(from) {
        const list = inBins.filter(b => b.bin === from && Number(b.qty) > 0);
        return !from ? '' : !list.length ? '<p class="er-muted" style="margin-bottom:0.8rem">Nothing is in there.</p>' : `<div class="er-tablewrap" style="margin-bottom:0.8rem"><table class="er-dense"><thead><tr><th><input type="checkbox" class="er-pickbox" data-all aria-label="Choose everything"></th><th>Everything</th><th class="er-num">Move</th></tr></thead><tbody>${list.map(b => `<tr data-sku="${esc(b.sku)}"><td><input type="checkbox" class="er-pickbox" aria-label="Choose ${esc(b.name)}"></td><td>${esc(b.name)}<div class="er-small er-muted">${qty(b.qty, b.uom)} there</div></td><td class="er-num"><input type="number" class="qty" min="0.001" max="${Number(b.qty)}" step="any" value="${Number(b.qty)}" aria-label="How many ${esc(b.name)}"></td></tr>`).join('')}</tbody></table></div>`;
    }
    document.addEventListener('change', e => {
        // A generated number follows the type; one typed by hand is left alone.
        if (e.target.name === 'type') { const box = e.target.form?.querySelector('#er-no'); if (box?.dataset.auto && box.value === box.dataset.auto) box.value = box.dataset.auto = autoNo(e.target.value, autoParts); }
        if (e.target.name === 'from' && $('er-moving')) $('er-moving').innerHTML = movingTable(e.target.value);
        if (e.target.matches('[data-all]')) $('er-moving').querySelectorAll('tbody [type=checkbox]').forEach(x => { x.checked = e.target.checked; });
        if (e.target.matches('#er-moving [type=number]')) e.target.closest('tr').querySelector('[type=checkbox]').checked = true;
        if (e.target.matches('[data-inproduct]')) location.hash = e.target.value ? `stock/product/${enc(e.target.value)}` : 'stock/product';
        if (e.target.matches('[data-since],[data-until]')) location.hash = `report/moves/${main.querySelector('[data-since]').value}/${main.querySelector('[data-until]').value}`;
        if (!e.target.matches('[data-mode]')) return;
        dialog.querySelectorAll('fieldset[data-for]').forEach(x => { x.hidden = x.disabled = x.dataset.for !== e.target.value; });
    });
    document.addEventListener('input', e => {
        if (e.target.matches('[data-pickfilter]')) { const w = e.target.value.toLowerCase().split(/\s+/).filter(Boolean); dialog.querySelectorAll('[data-text]').forEach(x => { x.hidden = !w.every(y => x.dataset.text.includes(y)); }); return; }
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
            const at = { order: 'orders', item: 'stock', product: 'products', report: 'reports', project: 'projects' }[name] || name;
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
