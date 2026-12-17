/**
 * In-memory store of every line segment drawn on the shared canvas.
 *
 * Consistency model
 * -----------------
 * Every segment gets a sequence number (its 1-based position in the current
 * epoch) and every canvas lifetime - from one reset to the next - gets an
 * epoch id. Clients track (epoch, seq) and periodically ask the server for
 * anything newer, so a dropped event, a throttled background tab, or a
 * server restart all self-correct within a few seconds instead of leaving
 * that device permanently out of step.
 *
 * Storage
 * -------
 * The canvas lives for a whole day, so it can accumulate millions of
 * segments. They're kept in flat typed arrays (four Int16 coordinates and a
 * Uint8 colour index, 9 bytes a segment) rather than one object each, which
 * is roughly eight times smaller and keeps a busy day well within memory.
 */

// Hard cap on stored segments so a runaway day can't exhaust memory.
// At 9 bytes a segment this is ~36 MB.
const MAX_SEGMENTS = 4_000_000;

const { CANVAS_WIDTH, CANVAS_HEIGHT, LEGACY_CANVAS_WIDTH, LEGACY_CANVAS_HEIGHT } = require('../config/canvas');
// Largest canvas side we accept from a save; coordinates are Int16
const MAX_SIDE = 16_000;

const INITIAL_CAPACITY = 65_536;
const SAVE_FORMAT_VERSION = 1;
const DEFAULT_COLOUR = '#1d1d1d';

function newEpoch() {
    // Time-based so a restarted server never reuses an epoch a client has seen
    return Date.now();
}

class DrawingHistory {
    /** @param {string} day the Sydney day ("YYYY-MM-DD") this canvas belongs to */
    constructor(day) {
        this.epoch = newEpoch();
        this.day = day;
        // Each day keeps the size it started with, so a size change in the
        // config only applies from the next midnight
        this.width = CANVAS_WIDTH;
        this.height = CANVAS_HEIGHT;
        this.isResetting = false;

        // colour string -> index, and index -> colour string.
        // Kept across resets so indices stay stable for the life of the process.
        this.colourToIndex = new Map();
        this.indexToColour = [];

        this.allocate(INITIAL_CAPACITY);
    }

    allocate(capacity) {
        this.capacity = capacity;
        this.length = 0;
        this.x0 = new Int16Array(capacity);
        this.y0 = new Int16Array(capacity);
        this.x1 = new Int16Array(capacity);
        this.y1 = new Int16Array(capacity);
        this.colour = new Uint8Array(capacity);
    }

    grow() {
        const capacity = Math.min(MAX_SEGMENTS, this.capacity * 2);
        const copy = (old, Type) => { const next = new Type(capacity); next.set(old.subarray(0, this.length)); return next; };
        this.x0 = copy(this.x0, Int16Array);
        this.y0 = copy(this.y0, Int16Array);
        this.x1 = copy(this.x1, Int16Array);
        this.y1 = copy(this.y1, Int16Array);
        this.colour = copy(this.colour, Uint8Array);
        this.capacity = capacity;
    }

    getColorIndex(colour) {
        let index = this.colourToIndex.get(colour);
        if (index === undefined) {
            index = this.indexToColour.length;
            if (index > 255) return 0; // the palette has 7 colours; this can't happen in practice
            this.colourToIndex.set(colour, index);
            this.indexToColour.push(colour);
        }
        return index;
    }

    getColorFromIndex(index) {
        return this.indexToColour[index] ?? DEFAULT_COLOUR;
    }

    /** Sequence number of the most recent segment (0 when empty). */
    get seq() {
        return this.length;
    }

    /**
     * Record a validated segment. Returns its sequence number, or 0 if it
     * was not stored. Callers are expected to have validated `data` already.
     */
    addSegment(data) {
        if (this.isResetting || data.type !== 'draw') return 0;
        if (this.length >= MAX_SEGMENTS) return 0;
        if (this.length === this.capacity) this.grow();

        const i = this.length;
        this.x0[i] = Math.round(data.x0);
        this.y0[i] = Math.round(data.y0);
        this.x1[i] = Math.round(data.x1);
        this.y1[i] = Math.round(data.y1);
        this.colour[i] = this.getColorIndex(data.color);
        this.length = i + 1;
        return this.length;
    }

    /** Start a new epoch with an empty canvas, at the configured size, for the given day. */
    clear(day = this.day) {
        this.allocate(INITIAL_CAPACITY);
        this.epoch = newEpoch();
        this.day = day;
        this.width = CANVAS_WIDTH;
        this.height = CANVAS_HEIGHT;
    }

    /**
     * Everything needed to restore this canvas after a restart, as a plain
     * object that survives JSON. The segment arrays are packed as base64.
     */
    toSaved() {
        const pack = (array) => Buffer.from(array.buffer, array.byteOffset, this.length * array.BYTES_PER_ELEMENT).toString('base64');
        return {
            version: SAVE_FORMAT_VERSION,
            day: this.day,
            epoch: this.epoch,
            width: this.width,
            height: this.height,
            colours: this.indexToColour,
            length: this.length,
            x0: pack(this.x0),
            y0: pack(this.y0),
            x1: pack(this.x1),
            y1: pack(this.y1),
            colour: pack(this.colour),
        };
    }

    /**
     * Replace this canvas with one saved by toSaved(). Done in place, because
     * the rest of the server holds on to this object. Throws, leaving the
     * canvas untouched, if the save is unusable.
     */
    restoreFrom(saved) {
        if (!saved || saved.version !== SAVE_FORMAT_VERSION) throw new Error('unknown save format');
        const length = Number(saved.length);
        if (!Number.isInteger(length) || length < 0 || length > MAX_SEGMENTS) throw new Error('bad segment count');
        if (typeof saved.day !== 'string' || !Array.isArray(saved.colours)) throw new Error('missing day or colours');
        // Saves from before the size was recorded are the old wide canvas
        const width = saved.width ?? LEGACY_CANVAS_WIDTH;
        const height = saved.height ?? LEGACY_CANVAS_HEIGHT;
        const validSide = (n) => Number.isInteger(n) && n > 0 && n <= MAX_SIDE;
        if (!validSide(width) || !validSide(height)) throw new Error('bad canvas size');

        let capacity = INITIAL_CAPACITY;
        while (capacity < length) capacity = Math.min(MAX_SEGMENTS, capacity * 2);
        const unpack = (base64, Type) => {
            const bytes = Buffer.from(base64 || '', 'base64');
            if (bytes.length !== length * Type.BYTES_PER_ELEMENT) throw new Error('segment data is the wrong size');
            const target = new Type(capacity);
            target.set(new Type(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)));
            return target;
        };
        // Unpack everything before changing anything, so a bad save can't leave a half-restored canvas
        const arrays = {
            x0: unpack(saved.x0, Int16Array),
            y0: unpack(saved.y0, Int16Array),
            x1: unpack(saved.x1, Int16Array),
            y1: unpack(saved.y1, Int16Array),
            colour: unpack(saved.colour, Uint8Array),
        };

        this.colourToIndex = new Map();
        this.indexToColour = [];
        for (const colour of saved.colours) this.getColorIndex(colour);
        Object.assign(this, arrays);
        this.capacity = capacity;
        this.length = length;
        this.epoch = saved.epoch;
        this.day = saved.day;
        this.width = width;
        this.height = height;
    }

    expandSegment(i) {
        return {
            type: 'draw',
            x0: this.x0[i],
            y0: this.y0[i],
            x1: this.x1[i],
            y1: this.y1[i],
            color: this.getColorFromIndex(this.colour[i]),
        };
    }

    /** Full history, expanded, for the snapshot renderer. */
    getFullHistory() {
        const out = new Array(this.length);
        for (let i = 0; i < this.length; i++) out[i] = this.expandSegment(i);
        return out;
    }

    /**
     * Compact state for clients: colour palette plus one
     * [x0, y0, x1, y1, colourIndex] tuple per segment after `afterSeq`.
     * With afterSeq = 0 this is the whole canvas.
     */
    toWireFormat(afterSeq = 0) {
        const from = Math.max(0, Math.min(afterSeq, this.length));
        const segments = new Array(this.length - from);
        for (let i = from; i < this.length; i++) {
            segments[i - from] = [this.x0[i], this.y0[i], this.x1[i], this.y1[i], this.colour[i]];
        }
        return {
            epoch: this.epoch,
            width: this.width,
            height: this.height,
            from,
            seq: this.length,
            colours: this.indexToColour,
            segments,
        };
    }

    hasDrawings() {
        return this.length > 0;
    }

    get size() {
        return this.length;
    }
}

module.exports = DrawingHistory;
