const { createCanvas } = require('canvas');
const cloudinary = require('../config/cloudinary');
const { CANVAS_WIDTH, CANVAS_HEIGHT, BACKGROUND_COLOUR, LINE_WIDTH, PALETTE } = require('../config/canvas');

const CLOUDINARY_FOLDER = 'unframing';
const UPLOAD_TIMEOUT_MS = 120_000;

// Social-media preview size: the 1.91:1 shape LinkedIn, Facebook and X use,
// at twice their 1200x630 minimum so lines stay crisp
const PREVIEW_WIDTH = 2400;
const PREVIEW_HEIGHT = 1260;
// Previews are shown small (about 550px wide in a LinkedIn feed), where a
// 3px line would shrink to half a pixel, so draw lines thicker there
const PREVIEW_LINE_SCALE = 2;
// The colour palette is drawn in the preview's corner, at this many image
// pixels per CSS pixel of the real toolbar. True scale would be about 0.7,
// too small to make out in a feed.
const PREVIEW_PALETTE_SCALE = 2;

/**
 * Retry an async operation with exponential backoff and jitter.
 */
async function withRetry(operation, { maxRetries = 3, initialDelay = 1000 } = {}) {
    let lastError = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await operation();
        } catch (error) {
            lastError = error;
            if (attempt === maxRetries) break;

            const delay = initialDelay * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5);
            console.log(`Attempt ${attempt} failed (${error.message}); retrying in ${Math.round(delay)}ms`);
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }

    throw lastError;
}

/** Draw the segment list onto a context in canvas coordinates. */
function drawHistory(ctx, history, lineWidth = LINE_WIDTH) {
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';

    for (const segment of history) {
        if (segment.type !== 'draw') continue;
        ctx.beginPath();
        if (segment.x0 === segment.x1 && segment.y0 === segment.y1) {
            // A tap: drawn as a filled circle, exactly as the clients do
            ctx.arc(segment.x0, segment.y0, lineWidth / 2, 0, Math.PI * 2);
            ctx.fillStyle = segment.color;
            ctx.fill();
        } else {
            ctx.moveTo(segment.x0, segment.y0);
            ctx.lineTo(segment.x1, segment.y1);
            ctx.strokeStyle = segment.color;
            ctx.stroke();
        }
    }
}

/** Render the segment list to a full-size PNG buffer. */
function renderToPng(history, width = CANVAS_WIDTH, height = CANVAS_HEIGHT) {
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = BACKGROUND_COLOUR;
    ctx.fillRect(0, 0, width, height);
    drawHistory(ctx, history);

    return canvas.toBuffer('image/png');
}

/** Path a rounded rectangle (node-canvas has no roundRect). */
function roundedRect(ctx, x, y, width, height, radius) {
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + width, y, x + width, y + height, radius);
    ctx.arcTo(x + width, y + height, x, y + height, radius);
    ctx.arcTo(x, y + height, x, y, radius);
    ctx.arcTo(x, y, x + width, y, radius);
    ctx.closePath();
}

/**
 * Draw the colour palette as it looks in the app (see #colors and
 * .color-dot in public/styles.css): a translucent white pill in the
 * bottom-right corner, seven dots with white borders, the first selected.
 * Sizes are the CSS ones multiplied by `scale`.
 */
function drawPalette(ctx, width, height, scale) {
    const dot = 16 * scale;       // colour swatch
    const border = 2 * scale;     // white border around each dot
    const gap = 10 * scale;
    const padding = 10 * scale;
    const margin = 20 * scale;    // distance from the corner
    const outer = dot + 2 * border;

    const pillWidth = PALETTE.length * outer + (PALETTE.length - 1) * gap + 2 * padding;
    const pillHeight = outer + 2 * padding;
    const pillX = width - margin - pillWidth;
    const pillY = height - margin - pillHeight;

    ctx.save();
    roundedRect(ctx, pillX, pillY, pillWidth, pillHeight, pillHeight / 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
    ctx.fill();

    PALETTE.forEach((colour, i) => {
        const cx = pillX + padding + i * (outer + gap) + outer / 2;
        const cy = pillY + padding + outer / 2;

        if (i === 0) {
            // Selected: a grey ring just outside the white border
            ctx.beginPath();
            ctx.arc(cx, cy, outer / 2 + 2 * scale, 0, Math.PI * 2);
            ctx.fillStyle = '#c9c9c9';
            ctx.fill();
        } else {
            ctx.shadowColor = 'rgba(0, 0, 0, 0.15)';
            ctx.shadowBlur = 3 * scale;
        }
        ctx.beginPath();
        ctx.arc(cx, cy, outer / 2, 0, Math.PI * 2);
        ctx.fillStyle = '#fff';
        ctx.fill();
        ctx.shadowColor = 'transparent';

        ctx.beginPath();
        ctx.arc(cx, cy, dot / 2, 0, Math.PI * 2);
        ctx.fillStyle = colour;
        ctx.fill();
    });
    ctx.restore();
}

/**
 * Render the segment list as a social-media preview image: the whole canvas,
 * scaled to fit and centred. The canvas is narrower than the 1.91:1 preview,
 * so there's a margin either side, filled with the same background colour.
 * The colour palette sits in the bottom-right corner, as it does in the app.
 */
function renderPreviewJpeg(history, width = CANVAS_WIDTH, height = CANVAS_HEIGHT) {
    const canvas = createCanvas(PREVIEW_WIDTH, PREVIEW_HEIGHT);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = BACKGROUND_COLOUR;
    ctx.fillRect(0, 0, PREVIEW_WIDTH, PREVIEW_HEIGHT);

    const scale = Math.min(PREVIEW_WIDTH / width, PREVIEW_HEIGHT / height);
    ctx.save();
    ctx.translate((PREVIEW_WIDTH - width * scale) / 2, (PREVIEW_HEIGHT - height * scale) / 2);
    ctx.scale(scale, scale);
    drawHistory(ctx, history, LINE_WIDTH * PREVIEW_LINE_SCALE);
    ctx.restore();

    drawPalette(ctx, PREVIEW_WIDTH, PREVIEW_HEIGHT, PREVIEW_PALETTE_SCALE);

    // JPEG rather than PNG: a busy canvas as PNG can pass LinkedIn's 5 MB limit
    return canvas.toBuffer('image/jpeg', { quality: 0.9 });
}

/** Upload a PNG buffer straight to Cloudinary without touching the disk. */
function uploadPng(buffer, publicId) {
    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
            {
                folder: CLOUDINARY_FOLDER,
                public_id: publicId,
                resource_type: 'image',
                timeout: UPLOAD_TIMEOUT_MS,
            },
            (error, result) => (error ? reject(error) : resolve(result)),
        );
        stream.end(buffer);
    });
}

/** Upload a canvas image to Cloudinary as a backup copy, retrying briefly. */
async function backupToCloudinary(png, takenAt = new Date()) {
    const publicId = `unframing_${takenAt.toISOString().replace(/[:.]/g, '-')}`;
    const result = await withRetry(() => uploadPng(png, publicId));
    return result.secure_url;
}

/**
 * Every canvas snapshot already in the Cloudinary folder, oldest first:
 * [{ publicId, url, createdAt }]. Used once, to turn the snapshots saved
 * before the museum existed into its first posts.
 */
async function listCloudinarySnapshots() {
    const fetchAll = async (call) => {
        const all = [];
        let cursor;
        do {
            const page = await call(cursor);
            all.push(...page.resources);
            cursor = page.next_cursor;
        } while (cursor);
        return all;
    };

    // Accounts with fixed folders put the folder in the public id; newer
    // accounts keep it separately as an "asset folder"
    let resources = await fetchAll((cursor) => cloudinary.api.resources({
        type: 'upload', resource_type: 'image', prefix: `${CLOUDINARY_FOLDER}/`, max_results: 500, next_cursor: cursor,
    }));
    if (resources.length === 0 && typeof cloudinary.api.resources_by_asset_folder === 'function') {
        resources = await fetchAll((cursor) => cloudinary.api.resources_by_asset_folder(CLOUDINARY_FOLDER, {
            max_results: 500, next_cursor: cursor,
        }));
    }

    return resources
        .filter((r) => /(^|\/)unframing_[^/]*$/.test(r.public_id))
        .map((r) => ({ publicId: r.public_id, url: r.secure_url, createdAt: r.created_at }))
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}

module.exports = { renderToPng, renderPreviewJpeg, backupToCloudinary, listCloudinarySnapshots };
