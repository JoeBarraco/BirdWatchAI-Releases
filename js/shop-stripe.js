/* shop-stripe.js — the switch between Gumroad and Stripe checkout, and the Stripe checkout call.

   SHOP_STRIPE decides who pays through Stripe:
     'off'      nobody; every buy button goes to Gumroad as before
     'preview'  only a visitor who opened a page with ?stripe=1 (real Stripe checkout) or
                ?stripe=test (Stripe sandbox, site admin only, signed in on the community site).
                Everyone else still gets Gumroad. ?stripe=0 turns it back off for that tab.
     'on'       everyone pays through Stripe (the flip). ?stripe=gumroad keeps one tab on Gumroad.

   How pages use it:
     * Any <a data-shop-item="<shop_items key>"> links to our own shop page (for new tabs). When Stripe is on for
       this visitor, a click starts Stripe checkout for that item instead. If Stripe checkout
       can't be started, the buyer sees the reason and the support address. (Gumroad was the
       backup until 2026-12-29; its products are unpublished, so rolling back to 'off' or
       'preview' means publishing them on Gumroad again first.)
     * The shop builder (js/main.js) calls BWShop.checkout() with its whole build.
     * Coming back from Stripe (?order=success / cancel) shows a short note.

   Prices, shipping and discounts are decided by the shop-checkout edge function, never here.
   Plan: birdwatchai-server docs/PRICING-AND-LICENSING.md, "Moving the shop from Gumroad to Stripe". */
(function () {
    'use strict';

    // 'on' since 2026-12-04 (the flip). Roll back by setting 'preview' and pushing.
    var SHOP_STRIPE = 'on';

    var FUNCTIONS_URL = 'https://lsamggztfizmkyljdgwq.supabase.co/functions/v1';
    var ANON_KEY = 'sb_publishable_-80LQjkx2s82XnURj2DfQQ_d7ARz3js'; // public, same as community-core.js
    var MODE_KEY = 'bwai-shop-mode';

    function readMode() {
        var forced = null;
        try {
            var q = new URLSearchParams(location.search).get('stripe');
            if (q !== null) {
                forced = q === 'test' ? 'test'
                    : (q === '1' || q === 'live') ? 'stripe'
                    : (q === '0' || q === 'gumroad') ? 'gumroad' : null;
                if (forced) sessionStorage.setItem(MODE_KEY, forced);
            } else {
                forced = sessionStorage.getItem(MODE_KEY);
            }
        } catch (e) { /* storage blocked: fall back to the default below */ }

        if (forced === 'test') return 'test';
        if (forced === 'gumroad') return 'gumroad';
        if (forced === 'stripe') return 'stripe';
        return SHOP_STRIPE === 'on' ? 'stripe' : 'gumroad';
    }

    var mode = SHOP_STRIPE === 'off' ? 'gumroad' : readMode();

    /* ?promo=CODE carries a discount code to buy buttons that have no code box of their own
       (community, school, Home Classroom). Kept for the tab, like the mode. shop-checkout
       validates every code with Stripe, so this grants nothing by itself. */
    var PROMO_KEY = 'bwai-shop-promo';
    var urlPromo = '';
    try {
        var p = new URLSearchParams(location.search).get('promo');
        if (p !== null) {
            urlPromo = p.trim().slice(0, 64);
            if (urlPromo) sessionStorage.setItem(PROMO_KEY, urlPromo);
            else sessionStorage.removeItem(PROMO_KEY);
        } else {
            urlPromo = sessionStorage.getItem(PROMO_KEY) || '';
        }
    } catch (e) { /* storage blocked: no carried code */ }

    /* Where the visitor came from (tiktok, printables.com, ...), as noted by source-tag.js
       in localStorage "bwa_src". Sent with the order so Stripe records it, the way the
       utm_source on a Gumroad link did. Empty when unknown or expired. */
    function visitSource() {
        try {
            var v = JSON.parse(localStorage.getItem('bwa_src') || 'null');
            if (v && v.source && Date.now() - v.at < 30 * 24 * 60 * 60 * 1000) return String(v.source).slice(0, 40);
        } catch (e) { /* storage blocked or bad JSON */ }
        return '';
    }

    function authToken() {
        try { return localStorage.getItem('bwai-auth-token') || ''; } catch (e) { return ''; }
    }

    /* items: [{ key, quantity }]. opts: { promo, returnPath, gift }.
       Resolves after navigating away; rejects with an Error whose message is fit to show. */
    function checkout(items, opts) {
        opts = opts || {};
        var test = mode === 'test';
        var headers = { 'Content-Type': 'application/json', apikey: ANON_KEY };
        var token = test ? authToken() : '';
        headers.Authorization = 'Bearer ' + (token || ANON_KEY);
        return fetch(FUNCTIONS_URL + '/shop-checkout', {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({
                items: items,
                promo_code: opts.promo || undefined,
                gift: opts.gift || undefined,
                return_path: opts.returnPath || location.pathname,
                source: visitSource() || undefined,
                test: test || undefined
            })
        }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (body) {
                if (res.ok && body && body.url) {
                    location.href = body.url;
                    return;
                }
                var err = new Error((body && body.error) || 'Checkout could not be started.');
                err.status = res.status;
                throw err;
            });
        }, function () {
            throw new Error('Could not reach the payment service. Check your connection and try again.');
        });
    }

    /* A small notice near the clicked element when Stripe checkout can't be opened. It used to
       offer the Gumroad link instead; the Gumroad products are unpublished now, so it points
       to support. */
    function showProblem(anchorEl, message) {
        var box = document.createElement('div');
        box.className = 'shop-stripe-note shop-stripe-note-error';
        box.setAttribute('role', 'alert');
        box.style.cssText = 'margin:.5rem 0;padding:.6rem .8rem;border-radius:8px;font-size:.95rem;' +
            'background:#fff4e5;color:#5a3a00;border:1px solid #f0c27b;';
        box.textContent = message + ' If it keeps happening, email ';
        var a = document.createElement('a');
        a.href = 'mailto:support@birdwatchai.com?subject=' + encodeURIComponent('Trouble checking out');
        a.textContent = 'support@birdwatchai.com';
        a.style.fontWeight = '600';
        box.appendChild(a);
        box.appendChild(document.createTextNode(' and we’ll help you order.'));
        var old = anchorEl && anchorEl.parentNode && anchorEl.parentNode.querySelector('.shop-stripe-note-error');
        if (old) old.remove();
        if (anchorEl && anchorEl.parentNode) anchorEl.parentNode.insertBefore(box, anchorEl.nextSibling);
        else alert(message);
        return box;
    }

    function active() { return mode === 'stripe' || mode === 'test'; }

    // Delegated, so links rendered later by the community scripts are covered too.
    document.addEventListener('click', function (e) {
        if (!active()) return;
        var a = e.target && e.target.closest ? e.target.closest('a[data-shop-item]') : null;
        if (!a) return;
        e.preventDefault();
        if (a.dataset.shopBusy) return;
        a.dataset.shopBusy = '1';
        a.setAttribute('aria-busy', 'true');
        checkout([{ key: a.dataset.shopItem, quantity: 1 }], { promo: urlPromo })
            .catch(function (err) { showProblem(a, err.message); })
            .then(function () { delete a.dataset.shopBusy; a.removeAttribute('aria-busy'); });
    });

    // Back from Stripe.
    document.addEventListener('DOMContentLoaded', function () {
        var order = null;
        try { order = new URLSearchParams(location.search).get('order'); } catch (e) {}
        if (order !== 'success' && order !== 'cancel') return;
        var box = document.createElement('div');
        box.setAttribute('role', 'status');
        box.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:16px;z-index:9999;' +
            'max-width:min(560px,calc(100vw - 32px));padding:.9rem 1.1rem;border-radius:10px;' +
            'box-shadow:0 6px 24px rgba(0,0,0,.18);font-size:1rem;line-height:1.4;' +
            (order === 'success'
                ? 'background:#e9f7ee;color:#14401f;border:1px solid #9fd5b0;'
                : 'background:#f4f4f4;color:#333;border:1px solid #ccc;');
        box.textContent = order === 'success'
            ? 'Thank you, your order is confirmed. Any license key or code is on its way by email within a few minutes (check spam if it hasn’t arrived). Hardware orders ship from Bird Brain Solutions; we’ll be in touch.'
            : 'Checkout cancelled. Nothing was charged.';
        var close = document.createElement('button');
        close.type = 'button';
        close.textContent = '×';
        close.setAttribute('aria-label', 'Close');
        close.style.cssText = 'margin-left:.8rem;background:none;border:0;font-size:1.3rem;cursor:pointer;color:inherit;';
        close.onclick = function () { box.remove(); };
        box.appendChild(close);
        document.body.appendChild(box);
        // Drop ?order=… so a reload doesn't show it again.
        try {
            var u = new URL(location.href);
            u.searchParams.delete('order');
            u.searchParams.delete('session_id');
            history.replaceState(null, '', u.toString());
        } catch (e) {}
    });

    window.BWShop = {
        active: active,
        test: function () { return mode === 'test'; },
        promo: function () { return urlPromo; },
        checkout: checkout,
        showProblem: showProblem
    };
})();
