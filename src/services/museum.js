const { LEGACY_CANVAS_WIDTH, LEGACY_CANVAS_HEIGHT } = require('../config/canvas');
const { TIME_ZONE } = require('../utils/sydneyTime');

const REQUEST_TIMEOUT_MS = 60_000;
const TITLE_PATTERN = /^Unframing (\d+)$/;

/**
 * Posts finished canvases to the WordPress museum through its REST API.
 *
 * Each post looks like a gallery label:
 *
 *   Unframing 009                 (title; numbers count up from 001)
 *   Unknown artists (2026)
 *   Digital media
 *   2400 × 2400 px   (the size that canvas was drawn at)
 *
 * with the canvas as the featured image, filed in the category for its month
 * ("Dec 26"; the categories are created by hand in WordPress).
 *
 * Each post's address is its number: unfram.ing/<category>/unframing-009/
 * (the category part comes from WordPress's permalink setting).
 *
 * Signs in with a WordPress Application Password for a dedicated user.
 * Retrying never creates a duplicate post:
 *
 * - every canvas has a fixed key, and its image is uploaded under that name
 *   ("canvas-day-2026-12-17.png") and attached to its post, so before doing
 *   anything publish() checks whether that image already belongs to a post
 * - the number is chosen once and saved with the queued canvas, so a retry
 *   reuses it, and a post already at that address counts as done
 */
function createMuseum({ url, user, appPassword, fetchImpl = fetch }) {
    const enabled = Boolean(url && user && appPassword);
    const base = enabled ? `${url.replace(/\/+$/, '')}/wp-json/wp/v2` : null;
    const auth = enabled ? `Basic ${Buffer.from(`${user}:${appPassword.replace(/\s+/g, '')}`).toString('base64')}` : null;
    const categoryIds = new Map();

    async function request(method, endpoint, { json, body, headers = {} } = {}) {
        const response = await fetchImpl(`${base}${endpoint}`, {
            method,
            headers: {
                Authorization: auth,
                Accept: 'application/json',
                ...(json ? { 'Content-Type': 'application/json' } : {}),
                ...headers,
            },
            body: json ? JSON.stringify(json) : body,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const text = await response.text();
        if (!response.ok) {
            throw new Error(`WordPress ${method} ${endpoint.split('?')[0]} failed: ${response.status} ${text.slice(0, 300)}`);
        }
        return { data: text ? JSON.parse(text) : null, headers: response.headers };
    }

    async function findPostBySlug(slug) {
        const { data } = await request('GET', `/posts?slug=${encodeURIComponent(slug)}&status=publish&_fields=id,link,title`);
        return data && data.length > 0 ? data[0] : null;
    }

    /** The uploaded image with this slug, or null: { id, post } (post is 0 if unattached). */
    async function findMediaBySlug(slug) {
        const { data } = await request('GET', `/media?slug=${encodeURIComponent(slug)}&_fields=id,post`);
        return data && data.length > 0 ? data[0] : null;
    }

    async function findPost(id) {
        try {
            const { data } = await request('GET', `/posts/${id}?_fields=id,link,title,status`);
            return data && data.status === 'publish' ? data : null;
        } catch (error) {
            if (/ 404 /.test(error.message)) return null;
            throw error;
        }
    }

    /** One more than the highest "Unframing NNN" title so far (001 for the first). */
    async function nextNumber() {
        let highest = 0;
        for (let page = 1; ; page++) {
            const { data, headers } = await request('GET', `/posts?search=Unframing&per_page=100&page=${page}&status=publish&_fields=title`);
            for (const post of data) {
                const match = decodeEntities(post.title.rendered).trim().match(TITLE_PATTERN);
                if (match) highest = Math.max(highest, Number(match[1]));
            }
            if (page >= Number(headers.get('x-wp-totalpages') || 1)) break;
        }
        return highest + 1;
    }

    /** The id of the category with exactly this name, or null if there isn't one. */
    async function categoryId(name) {
        if (categoryIds.has(name)) return categoryIds.get(name);
        const { data } = await request('GET', `/categories?search=${encodeURIComponent(name)}&per_page=100&_fields=id,name`);
        const found = data.find((category) => decodeEntities(category.name).trim() === name);
        const id = found ? found.id : null;
        if (id) categoryIds.set(name, id); // remember hits only, so a category created later is found
        return id;
    }

    async function uploadImage(buffer, filename, altText) {
        const { data } = await request('POST', '/media', {
            body: buffer,
            headers: { 'Content-Type': 'image/png', 'Content-Disposition': `attachment; filename="${filename}"` },
        });
        await request('POST', `/media/${data.id}`, { json: { alt_text: altText, title: altText } });
        return data.id;
    }

    /**
     * Publish one canvas. `entry` is a queued canvas: { key, day, dateGmt,
     * number?, mediaId? }. `loadImage` returns its PNG. `saveProgress` is
     * called whenever the entry gains a number or an uploaded image, so a
     * retry picks up where this left off. Returns { title, link }.
     */
    async function publish(entry, loadImage, saveProgress) {
        const mediaSlug = canvasMediaSlug(entry);

        // Already posted? Its image is attached to a published post
        const media = entry.mediaId ? { id: entry.mediaId, post: 0 } : await findMediaBySlug(mediaSlug);
        if (media && media.post) {
            const post = await findPost(media.post);
            if (post) return { title: decodeEntities(post.title.rendered), link: post.link, alreadyPosted: true };
        }

        if (!entry.number) {
            entry.number = await nextNumber();
            await saveProgress();
        }
        const padded = String(entry.number).padStart(3, '0');
        const title = `Unframing ${padded}`;
        const slug = `unframing-${padded}`;

        // Created on an earlier try that stopped before it could finish up
        const existing = await findPostBySlug(slug);
        if (existing) return { title, link: existing.link, alreadyPosted: true };

        if (media) {
            entry.mediaId = media.id;
            await request('POST', `/media/${media.id}`, { json: { alt_text: title, title } });
        } else {
            entry.mediaId = await uploadImage(await loadImage(), `${mediaSlug}.png`, title);
        }
        await saveProgress();

        const category = await categoryId(categoryName(entry.day));
        const year = entry.day.slice(0, 4);
        // Canvases queued before the size was recorded are the old wide ones
        const width = entry.width ?? LEGACY_CANVAS_WIDTH;
        const height = entry.height ?? LEGACY_CANVAS_HEIGHT;
        const { data } = await request('POST', '/posts', {
            json: {
                title,
                slug,
                status: 'publish',
                date_gmt: wordpressDate(entry.dateGmt),
                featured_media: entry.mediaId,
                ...(category ? { categories: [category] } : {}),
                content: `<!-- wp:paragraph -->\n<p>Unknown artists (${year})<br>Digital media<br>${width} × ${height} px</p>\n<!-- /wp:paragraph -->`,
            },
        });

        // Attach the image to its post: this is what marks the canvas as posted
        await request('POST', `/media/${entry.mediaId}`, { json: { post: data.id } });
        return { title, link: data.link, categoryMissing: !category ? categoryName(entry.day) : null };
    }

    return { enabled, publish, nextNumber };
}

/** The fixed name a canvas's image is uploaded under, e.g. "canvas-day-2026-12-17". */
function canvasMediaSlug(entry) {
    const key = entry.key || entry.slug || `day-${entry.day}`;
    return `canvas-${String(key).toLowerCase().replace(/^unframing-/, '').replace(/[^a-z0-9-]+/g, '-')}`;
}

/** The category for a Sydney day "YYYY-MM-DD": "Dec 26" style. */
function categoryName(day) {
    const [year, month] = day.split('-').map(Number);
    const monthName = new Date(Date.UTC(year, month - 1, 15)).toLocaleString('en-AU', { month: 'short', timeZone: TIME_ZONE });
    return `${monthName.slice(0, 3)} ${String(year).slice(2)}`;
}

/** WordPress wants "YYYY-MM-DDTHH:MM:SS" (no zone) for date_gmt. */
function wordpressDate(isoString) {
    return new Date(isoString).toISOString().slice(0, 19);
}

function decodeEntities(text) {
    return String(text)
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

module.exports = { createMuseum, categoryName };
