/* source-tag.js — remembers where a visitor came from and passes it on to Gumroad.

   Why: TikTok, Printables and other places send people to this site first, and they
   buy on Gumroad afterwards. Gumroad only sees the last hop (this site), so every sale
   looked the same. This script:

   1. On arrival, notes the source: the link's ?utm_source= / ?ref= if it has one
      (tag your outside links, e.g. https://www.birdwatchai.com/?utm_source=tiktok),
      otherwise the referring website's host (printables.com, google.com, ...).
      Internal navigation, direct visits and the return from a checkout page
      (Stripe, Gumroad) leave the stored source alone.
   2. Keeps it for 30 days in localStorage under "bwa_src" (no cookie, nothing personal).
   3. When a Gumroad link is clicked, rewrites its utm_source to that source, so the
      sale in Gumroad shows "tiktok", "printables.com", etc. utm_medium / utm_campaign
      on the link stay as they are (they say which page and product it was bought from).
   4. Counts each click on a buy button (data-shop-item, or a Gumroad link) in
      GoatCounter as a "buy-<product>" event, so the visit stats show which buy
      buttons get used (see privacy.html).

   Loaded on every page with a plain <script src="/js/source-tag.js" defer>. No build step. */
(function () {
    'use strict';
    var KEY = 'bwa_src';
    var TTL_MS = 30 * 24 * 60 * 60 * 1000;
    var OWN_HOSTS = /(^|\.)birdwatchai\.com$|(^|\.)github\.io$|^localhost$|^127\.0\.0\.1$/i;
    // Coming back from paying is not a new arrival: without this, the return from Stripe
    // Checkout replaced the stored source with "checkout.stripe.com".
    var PAY_HOSTS = /(^|\.)stripe\.com$|(^|\.)gumroad\.com$/i;

    function clean(s) {
        return String(s || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40);
    }

    function read() {
        try {
            var v = JSON.parse(localStorage.getItem(KEY) || 'null');
            if (v && v.source && Date.now() - v.at < TTL_MS) return v;
        } catch (e) { /* storage blocked or bad JSON */ }
        return null;
    }

    function save(source, medium) {
        try {
            localStorage.setItem(KEY, JSON.stringify({ source: source, medium: medium || '', at: Date.now() }));
        } catch (e) { /* storage blocked: tagging just won't carry over */ }
    }

    // 1. Note the source of this visit, if it has one.
    try {
        var params = new URLSearchParams(location.search);
        var tagged = clean(params.get('utm_source') || params.get('ref'));
        if (tagged) {
            save(tagged, clean(params.get('utm_medium')));
        } else if (document.referrer) {
            var host = new URL(document.referrer).hostname.replace(/^www\./i, '');
            if (host && !OWN_HOSTS.test(host) && !PAY_HOSTS.test(host)) save(clean(host), 'referral');
        }
    } catch (e) { /* old browser: skip */ }

    // 2. Rewrite Gumroad links at the moment they're used (covers links added later by scripts).
    function retag(ev) {
        var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
        if (!a) return;
        var url;
        try { url = new URL(a.href, location.href); } catch (e) { return; }
        if (!/(^|\.)gumroad\.com$/i.test(url.hostname)) return;
        var src = read();
        if (!src) return;
        url.searchParams.set('utm_source', src.source);
        a.href = url.toString();
    }
    ['mousedown', 'touchstart', 'keydown', 'click'].forEach(function (t) {
        document.addEventListener(t, retag, { capture: true, passive: true });
    });

    // 3. Count the buy click in GoatCounter as an event named after the product:
    //    "buy-<permalink>" for /l/<permalink> and checkout?product=<permalink>,
    //    "buy-checkout" for the bare cart checkout. Done here rather than with
    //    data-goatcounter-click on each link because many buy links are built
    //    by scripts (shop configurator, classroom and school plans). Only real
    //    clicks count: left click / Enter ('click') and middle click ('auxclick').
    //    A data-shop-item button opens Stripe and links to our own shop page, so it
    //    is counted by its item, under the name its Gumroad link used to have: the
    //    stats read the same before and after. Its middle click only opens the shop
    //    page, which is not a buy click.
    var SHOP_ITEM_NAMES = { 'community-small': 'zrrzco', 'community-medium': 'ppbud', 'community-large': 'vdhkakw' };
    function shopItemName(key) {
        if (SHOP_ITEM_NAMES[key]) return SHOP_ITEM_NAMES[key];
        return /^(school|classroom|home)-/.test(key) ? 'bwa-' + key : key;
    }
    function count(product) {
        var gc = window.goatcounter;
        if (!gc || typeof gc.count !== 'function') return;  // blocked or not loaded yet
        try {
            gc.count({ path: 'buy-' + product, title: 'Buy: ' + product, event: true });
        } catch (e) { /* counting must never get in the way of buying */ }
    }
    function countBuy(ev) {
        if (ev.type === 'auxclick' && ev.button !== 1) return;
        var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
        if (!a) return;
        if (a.dataset.shopItem) {
            if (ev.type === 'click') count(shopItemName(clean(a.dataset.shopItem)));
            return;
        }
        var url;
        try { url = new URL(a.href, location.href); } catch (e) { return; }
        if (!/(^|\.)gumroad\.com$/i.test(url.hostname)) return;
        var m = url.pathname.match(/^\/l\/([^/]+)/);
        var product = clean(m ? m[1] : url.searchParams.get('product')) || 'checkout';
        count(product);
    }
    document.addEventListener('click', countBuy, { capture: true, passive: true });
    document.addEventListener('auxclick', countBuy, { capture: true, passive: true });
})();
