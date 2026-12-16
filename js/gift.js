/* gift.js: the gift page (gift.html). Two modes, chosen by the #fragment:

     gift.html#c=GIFT-XXXX-XXXX-XXXX            redeem form, code filled in
     gift.html#card=1&c=…&from=…&msg=…           printable gift card

   Everything rides in the fragment, which browsers never send to a server, so a gift code
   never lands in an access log or analytics. Redeeming POSTs to the gift-redeem edge
   function (BirdWatchAI repo, supabase/functions/gift-redeem), which mints a key made out to
   the name and email entered here and emails it; the key is also shown on the page. */
(function () {
    'use strict';
    var FUNCTIONS_URL = 'https://lsamggztfizmkyljdgwq.supabase.co/functions/v1';
    var ANON_KEY = 'sb_publishable_-80LQjkx2s82XnURj2DfQQ_d7ARz3js'; // public, same as shop-stripe.js
    var REDEEM_URL = 'https://www.birdwatchai.com/gift.html';

    function params() {
        try { return new URLSearchParams((location.hash || '').replace(/^#/, '')); }
        catch (e) { return { get: function () { return null; } }; }
    }

    function tidyCode(v) {
        var c = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (c.length === 16 && c.indexOf('GIFT') === 0) {
            return 'GIFT-' + c.slice(4, 8) + '-' + c.slice(8, 12) + '-' + c.slice(12, 16);
        }
        return String(v || '').toUpperCase().trim();
    }

    // ── Printable card ──
    function showCard(p) {
        var code = tidyCode(p.get('c'));
        document.getElementById('redeem').hidden = true;
        document.getElementById('card').hidden = false;
        document.title = 'BirdWatchAI gift card';
        document.getElementById('gc-code').textContent = code || 'GIFT-XXXX-XXXX-XXXX';
        var from = (p.get('from') || '').slice(0, 60);
        var msg = (p.get('msg') || '').slice(0, 300);
        if (from) { var f = document.getElementById('gc-from'); f.textContent = 'From ' + from; f.hidden = false; }
        if (msg) { var m = document.getElementById('gc-msg'); m.textContent = '“' + msg + '”'; m.hidden = false; }
        var link = REDEEM_URL + (code ? '#c=' + encodeURIComponent(code) : '');
        document.getElementById('gc-redeem-link').href = 'gift.html' + (code ? '#c=' + encodeURIComponent(code) : '');
        try {
            var qr = window.qrcode(0, 'M');
            qr.addData(link);
            qr.make();
            document.getElementById('gc-qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
        } catch (e) { /* no QR: the printed address still works */ }
    }

    // ── Redeem ──
    function showMessage(kind, html) {
        var box = document.getElementById('g-result');
        box.innerHTML = '<div class="gift-msg ' + kind + '">' + html + '</div>';
        box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (ch) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
        });
    }

    function setupRedeem(p) {
        var form = document.getElementById('g-form');
        var codeEl = document.getElementById('g-code');
        var btn = document.getElementById('g-submit');
        if (p.get('c')) codeEl.value = tidyCode(p.get('c'));
        codeEl.addEventListener('blur', function () { codeEl.value = tidyCode(codeEl.value); });

        form.addEventListener('submit', function (e) {
            e.preventDefault();
            if (btn.disabled) return;
            var body = {
                code: tidyCode(codeEl.value),
                name: document.getElementById('g-name').value.trim(),
                email: document.getElementById('g-email').value.trim()
            };
            if (!body.code || !body.name || !body.email) {
                showMessage('err', 'Please fill in the gift code, your name and your email.');
                return;
            }
            btn.disabled = true;
            btn.textContent = 'Redeeming…';
            fetch(FUNCTIONS_URL + '/gift-redeem', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', apikey: ANON_KEY, Authorization: 'Bearer ' + ANON_KEY },
                body: JSON.stringify(body)
            }).then(function (res) {
                return res.json().catch(function () { return {}; }).then(function (data) { return { res: res, data: data }; });
            }).then(function (r) {
                if (!r.res.ok || !r.data.ok) {
                    showMessage('err', esc(r.data.error || 'Something went wrong. Please try again in a minute; your code is still good.'));
                    return;
                }
                form.hidden = true;
                showMessage('ok',
                    '<p style="margin:0 0 .5rem"><strong>🎉 Your gift is redeemed!</strong> ' +
                    (r.data.emailed ? 'Your license key is on its way to <strong>' + esc(body.email) + '</strong>.'
                                    : 'We couldn’t email it just now, so copy it from here and keep it safe.') +
                    '</p><p style="margin:0 0 .35rem">License ID: <strong>' + esc(r.data.licenseId) + '</strong></p>' +
                    '<p style="margin:0 0 .35rem">License key (copy the whole block):</p>' +
                    '<textarea class="gift-key" readonly id="g-key">' + esc(r.data.licenseKey) + '</textarea>' +
                    '<p style="margin:.5rem 0 0"><button type="button" class="btn btn-secondary" id="g-copy">Copy key</button></p>');
                var copy = document.getElementById('g-copy');
                copy.addEventListener('click', function () {
                    var ta = document.getElementById('g-key');
                    ta.select();
                    var done = function () { copy.textContent = 'Copied ✓'; };
                    if (navigator.clipboard) navigator.clipboard.writeText(ta.value).then(done, function () { document.execCommand('copy'); done(); });
                    else { document.execCommand('copy'); done(); }
                });
                try { if (window.goatcounter && window.goatcounter.count) window.goatcounter.count({ path: 'gift-redeemed', title: 'Gift redeemed', event: true }); } catch (e2) {}
            }).catch(function () {
                showMessage('err', 'Couldn’t reach BirdWatchAI. Check your connection and try again; your code is still good.');
            }).then(function () {
                btn.disabled = false;
                btn.textContent = 'Redeem my gift';
            });
        });
    }

    function route() {
        var p = params();
        if (p.get('card') === '1') showCard(p);
        else setupRedeem(p);
    }

    // Switching between card and redeem links on an open page: start fresh.
    window.addEventListener('hashchange', function () { location.reload(); });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', route);
    else route();
})();
