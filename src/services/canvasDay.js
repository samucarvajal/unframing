const { renderToPng, backupToCloudinary, listCloudinarySnapshots } = require('./snapshot');
const { sydneyDay, endOfSydneyDay, formatSydneyTime } = require('../utils/sydneyTime');

const AUTOSAVE_MS = 60_000;          // save the canvas this often if it changed
const QUEUE_RETRY_MS = 5 * 60_000;   // retry museum posts that failed this often

/**
 * Runs the canvas's day:
 *
 * - On start, puts back the canvas saved before a restart. If that canvas
 *   belongs to an earlier day (the server was down over midnight), it ends
 *   that day first, exactly as midnight would have.
 * - At midnight, ends the day: wipes the canvas for everyone, renders it to
 *   an image, backs it up to Cloudinary and queues it for the museum.
 * - Saves the canvas every minute while it changes, and on shutdown.
 * - Posts queued canvases to the museum one at a time, retrying failures,
 *   so a WordPress outage only delays a post.
 */
function createCanvasDay({ history, io, store, museum, persistent, backfill }) {
    let pending = [];               // canvases waiting to be posted, oldest first
    let postingStartedAt = null;    // when this queue began; older canvases are only in Cloudinary
    let backfillDone = false;
    let savedFingerprint = null;
    let saveChain = Promise.resolve();
    let posting = false;

    const fingerprint = () => `${history.day}:${history.epoch}:${history.seq}:${pending.length}:${pending.map((e) => `${e.number || ''}/${e.mediaId || ''}`).join(',')}`;

    /** Write the state; saves are queued so two never overlap. */
    function save() {
        saveChain = saveChain.then(async () => {
            const snapshot = fingerprint();
            await store.save({ canvas: history.toSaved(), pending, postingStartedAt, backfillDone });
            savedFingerprint = snapshot;
        }).catch((error) => console.error('Error saving canvas state:', error));
        return saveChain;
    }

    async function start() {
        await store.init();
        let saved = null;
        try {
            saved = await store.load();
        } catch (error) {
            console.error('Saved canvas state is unreadable; starting fresh:', error);
        }

        if (saved) {
            pending = Array.isArray(saved.pending) ? saved.pending : [];
            postingStartedAt = saved.postingStartedAt || new Date().toISOString();
            backfillDone = Boolean(saved.backfillDone);
            try {
                history.restoreFrom(saved.canvas);
                console.log(`Restored the canvas for ${history.day}: ${history.seq} segments`);
            } catch (error) {
                console.error('Could not restore the saved canvas; starting fresh:', error);
            }
        } else {
            postingStartedAt = new Date().toISOString();
            if (!persistent) {
                console.warn('No persistent storage configured: the canvas will not survive a restart. Attach a Railway volume to keep it.');
            }
        }

        // The server was down over midnight: finish the day it was on
        if (history.day !== sydneyDay()) {
            console.log(`Saved canvas is from ${history.day}; ending that day now`);
            await endDay({ postNow: false }); // posting starts below, once earlier snapshots are queued too
        }

        await save();
        if (backfill && !persistent) {
            // Without lasting storage it would forget it had run and post days twice
            console.warn('MUSEUM_BACKFILL is set but there is no persistent storage; skipping it. Attach a Railway volume first.');
        } else if (backfill) {
            await queueBackfill();
        }
        processQueue();

        setInterval(() => {
            if (fingerprint() !== savedFingerprint) save();
        }, AUTOSAVE_MS).unref();
        setInterval(processQueue, QUEUE_RETRY_MS).unref();
    }

    /**
     * End the current day: wipe the canvas for everyone, then render the old
     * one, back it up and queue it for the museum. Empty days are skipped.
     */
    async function endDay({ postNow = true } = {}) {
        const day = history.day;
        const { width, height } = history; // the size this day was drawn at
        const today = sydneyDay();

        history.isResetting = true;
        let segments;
        try {
            segments = history.hasDrawings() ? history.getFullHistory() : null;
            history.clear(today);
            io.emit('force-clear-canvas', { epoch: history.epoch, width: history.width, height: history.height });
        } finally {
            history.isResetting = false;
        }

        if (!segments) {
            console.log(`Canvas for ${day} is empty; nothing to post`);
            await save();
            return;
        }

        console.log(`Ending ${day}: rendering ${segments.length} segments`);
        const png = renderToPng(segments, width, height);
        const image = `${day}.png`;
        await store.saveImage(image, png);
        pending.push({ key: `day-${day}`, day, dateGmt: endOfSydneyDay(day).toISOString(), image, width, height });
        await save();

        backupToCloudinary(png, new Date())
            .then((url) => console.log(`Canvas for ${day} backed up to Cloudinary: ${url}`))
            .catch((error) => console.error(`Cloudinary backup for ${day} failed:`, error.message));

        if (postNow) processQueue();
    }

    /** Turn snapshots saved in Cloudinary before the queue existed into posts. */
    async function queueBackfill() {
        if (backfillDone) return;
        try {
            const before = new Date(postingStartedAt);
            const snapshots = (await listCloudinarySnapshots()).filter((s) => new Date(s.createdAt) < before);
            const entries = snapshots.map((s) => {
                const drawnUntil = new Date(new Date(s.createdAt).getTime() - 60_000);
                const tail = s.publicId.split('/').pop().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
                return { key: `archive-${tail}`, day: sydneyDay(drawnUntil), dateGmt: drawnUntil.toISOString(), imageUrl: s.url };
            });
            // Numbers follow the order canvases were drawn, so sort everything by date
            pending = [...entries, ...pending].sort((a, b) => new Date(a.dateGmt) - new Date(b.dateGmt));
            backfillDone = true;
            await save();
            console.log(`Queued ${entries.length} earlier Cloudinary snapshots for the museum`);
        } catch (error) {
            console.error('Could not list earlier Cloudinary snapshots (will try again on next start):', error.message);
        }
    }

    async function loadImage(entry) {
        if (entry.image) return store.readImage(entry.image);
        const response = await fetch(entry.imageUrl, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw new Error(`downloading ${entry.imageUrl} failed: ${response.status}`);
        return Buffer.from(await response.arrayBuffer());
    }

    /** Post queued canvases in order; stop at the first failure and retry later. */
    async function processQueue() {
        if (posting || !museum.enabled) return;
        posting = true;
        try {
            while (pending.length > 0) {
                const entry = pending[0];
                try {
                    const result = await museum.publish(entry, () => loadImage(entry), save);
                    console.log(`${result.alreadyPosted ? 'Already in the museum' : 'Posted to the museum'}: ${result.title} (${entry.day}) ${result.link}`);
                    if (result.categoryMissing) console.warn(`No category named "${result.categoryMissing}" in WordPress; posted without one`);
                    // Remove this canvas itself: the queue may have been re-sorted meanwhile
                    pending = pending.filter((queued) => queued !== entry);
                    if (entry.image) await store.deleteImage(entry.image);
                    await save();
                } catch (error) {
                    console.error(`Posting ${entry.day} to the museum failed (will retry): ${error.message}`);
                    break;
                }
            }
        } finally {
            posting = false;
        }
    }

    /** On shutdown: keep the canvas so the next start can put it back. */
    async function shutdown() {
        if (persistent) {
            await save();
            console.log(`Canvas for ${history.day} saved (${history.seq} segments)`);
        } else if (history.hasDrawings()) {
            // Nowhere lasting to keep it: at least back up the image, as before
            try {
                await backupToCloudinary(renderToPng(history.getFullHistory(), history.width, history.height), new Date());
                console.log('No persistent storage: canvas image backed up to Cloudinary before shutdown');
            } catch (error) {
                console.error('Backup before shutdown failed:', error.message);
            }
        }
    }

    return {
        start,
        endDay,
        shutdown,
        status: () => ({ day: history.day, segments: history.seq, queued: pending.length, time: formatSydneyTime() }),
    };
}

module.exports = createCanvasDay;
