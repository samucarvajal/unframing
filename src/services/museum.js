const { CANVAS_WIDTH, CANVAS_HEIGHT } = require('../config/canvas');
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
 *   2880 × 1800 px
 *
 * with the canvas as the featured image, filed in the category for its month
 * ("Dec 26"; the categories are created by hand in WordPress).
 *
 * Signs in with a WordPress Application Password for a dedicated user. Every
 * canvas has a fixed slug, and publish() checks for it first, so retrying
 * after a failure never creates a duplicate post.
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
     * Publish one canvas. `entry` is a queued canvas: { slug, day, mediaId? }.
     * `loadImage` returns its PNG. `saveProgress` is called once the image is
     * uploaded, so a retry reuses it instead of uploading it twice.
     * Returns { title, link }.
     */
    async function publish(entry, loadImage, saveProgress) {
        const existing = await findPostBySlug(entry.slug);
        if (existing) return { title: decodeEntities(existing.title.rendered), link: existing.link, alreadyPosted: true };

        const number = await nextNumber();
        const title = `Unframing ${String(number).padStart(3, '0')}`;

        if (!entry.mediaId) {
            entry.mediaId = await uploadImage(await loadImage(), `${entry.slug}.png`, title);
            await saveProgress();
        } else {
            await request('POST', `/media/${entry.mediaId}`, { json: { alt_text: title, title } });
        }

        const category = await categoryId(categoryName(entry.day));
        const year = entry.day.slice(0, 4);
        const { data } = await request('POST', '/posts', {
            json: {
                title,
                slug: entry.slug,
                status: 'publish',
                date_gmt: wordpressDate(entry.dateGmt),
                featured_media: entry.mediaId,
                ...(category ? { categories: [category] } : {}),
                content: `<!-- wp:paragraph -->\n<p>Unknown artists (${year})<br>Digital media<br>${CANVAS_WIDTH} × ${CANVAS_HEIGHT} px</p>\n<!-- /wp:paragraph -->`,
            },
        });
        return { title, link: data.link, categoryMissing: !category ? categoryName(entry.day) : null };
    }

    return { enabled, publish, nextNumber };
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
