// BirdWatchAI share card: a branded 1080×1350 picture of a sighting (Instagram's 4:5 portrait), drawn
// in the browser from the photo the page already has.
//
// The photo sits whole in the middle over a blurred, darkened fill of itself, with the species and
// feeder as a title above and the BirdWatchAI name below. Nothing is uploaded: the card is made from a
// Blob and handed back as a JPEG Blob, ready for navigator.share or a download.
//
// The same file is in birdwatchai-server (src/BirdWatch.Web/wwwroot/share-card.js) so a card shared from
// a feeder's own dashboard looks exactly like one shared from the community feed. Change both.
(function () {
    'use strict';
    const W = 1080, H = 1350, TOP = 230, BOTTOM = 170;

    function fitText(ctx, text, weight, size, maxWidth, minSize) {
        let s = size;
        do { ctx.font = `${weight} ${s}px system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`; s -= 2; }
        while (ctx.measureText(text).width > maxWidth && s > minSize);
    }

    function centered(ctx, text, y, color) {
        ctx.fillStyle = 'rgba(0,0,0,.45)';
        ctx.fillText(text, (W - ctx.measureText(text).width) / 2 + 2, y + 2);
        ctx.fillStyle = color;
        ctx.fillText(text, (W - ctx.measureText(text).width) / 2, y);
    }

    async function decode(blob) {
        if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
        // Older Safari: no createImageBitmap for Blobs.
        const url = URL.createObjectURL(blob);
        try {
            const img = new Image();
            img.src = url;
            await img.decode();
            return img;
        } finally {
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    }

    /**
     * @param {{blob: Blob, title: string, subtitle?: string}} o
     * @returns {Promise<Blob>} a JPEG
     */
    async function render(o) {
        const img = await decode(o.blob);
        const iw = img.width, ih = img.height;
        const canvas = document.createElement('canvas');
        canvas.width = W; canvas.height = H;
        const ctx = canvas.getContext('2d');

        // Fill: the photo scaled to cover, blurred and darkened. Where the canvas filter is missing
        // (older Safari) it is just darkened, which still reads as a backdrop.
        const cover = Math.max(W / iw, H / ih);
        ctx.save();
        if ('filter' in ctx) ctx.filter = 'blur(28px) brightness(0.55)';
        ctx.drawImage(img, (W - iw * cover) / 2, (H - ih * cover) / 2, iw * cover, ih * cover);
        ctx.restore();
        if (!('filter' in ctx)) { ctx.fillStyle = 'rgba(0,0,0,.5)'; ctx.fillRect(0, 0, W, H); }

        // The photo itself, whole, between the title and the footer.
        const areaH = H - TOP - BOTTOM, areaW = W - 60;
        const fit = Math.min(areaW / iw, areaH / ih);
        const pw = iw * fit, ph = ih * fit, px = (W - pw) / 2, py = TOP + (areaH - ph) / 2;
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 30; ctx.shadowOffsetY = 8;
        ctx.drawImage(img, px, py, pw, ph);
        ctx.restore();

        fitText(ctx, o.title || 'Bird sighting', 700, 76, W - 80, 36);
        centered(ctx, o.title || 'Bird sighting', 118, '#fff');
        if (o.subtitle) {
            fitText(ctx, o.subtitle, 400, 38, W - 80, 22);
            centered(ctx, o.subtitle, 178, 'rgba(255,255,255,.88)');
        }
        fitText(ctx, 'BirdWatchAI', 700, 46, W - 80, 24);
        centered(ctx, 'BirdWatchAI', H - 88, '#fff');
        fitText(ctx, 'www.birdwatchai.com', 400, 28, W - 80, 18);
        centered(ctx, 'www.birdwatchai.com', H - 44, 'rgba(255,255,255,.8)');

        if (img.close) img.close();
        return new Promise((resolve, reject) =>
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not make the card'))), 'image/jpeg', 0.9));
    }

    window.bwShareCard = { render, width: W, height: H };
})();
