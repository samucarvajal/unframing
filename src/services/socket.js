const { CANVAS_WIDTH, CANVAS_HEIGHT, PALETTE } = require('../config/canvas');

// Only the palette's colours are accepted. The client sends them either as
// hex (the initial colour) or in the rgb(r, g, b) form browsers normalise
// inline styles to; both are converted to the palette's lowercase hex, so
// each colour has exactly one stored form.
const PALETTE_HEX = new Set(PALETTE.map((hex) => hex.toLowerCase()));
const HEX_PATTERN = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGB_PATTERN = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i;

// Strokes may run slightly off the canvas edge; anything further is clamped
// rather than dropped, so what the drawer sees is what everyone else sees.
const MARGIN = 50;

// --- Abuse limits ---------------------------------------------------------
// A human hand produces at most ~120 segments/s on a phone or an ordinary
// mouse, and the client caps its own sampling at 250/s even with a 1000 Hz
// gaming mouse. These limits sit well above that, so only a script can hit
// them. Over-limit segments are dropped; a client that keeps flooding is
// disconnected.
const SEGMENTS_PER_SECOND = 400;     // sustained
const SEGMENT_BURST = 800;           // short bursts allowed above the sustained rate
const DROPS_BEFORE_DISCONNECT = 5000;
const MAX_CONNECTIONS_PER_IP = 50;   // a lecture theatre behind one NAT still fits

// The per-connection limit alone would let one address with 50 connections
// draw 50 times as fast, enough to fill the day's segment cap in minutes.
// So all connections from one address also share a bucket. It's sized for
// several people drawing at once behind one shared address (a school, an
// office, a mobile network), while a single script is held to a rate that
// would take it the better part of an hour to fill the canvas.
const IP_SEGMENTS_PER_SECOND = 2000;
const IP_SEGMENT_BURST = 4000;

// Sending a client the whole canvas is the most expensive thing the server
// does (tens of megabytes and a noticeable pause on a busy day), and any
// client can ask for it. Replies bigger than this many segments draw on a
// per-address allowance; small catch-ups are always answered.
const LARGE_REPLY_SEGMENTS = 2000;
const LARGE_REPLIES_PER_IP_BURST = 60;      // a room full of people joining at once
const LARGE_REPLY_REFILL_SECONDS = 5;       // then one more every 5 seconds

// Normal clients check in every 3 seconds, plus when a tab regains focus
const SYNCS_PER_SECOND = 1;
const SYNC_BURST = 5;

// Per-address state, shared by all of that address's connections. It's kept
// for a while after the last connection closes, otherwise a script could
// reset its limits just by disconnecting and reconnecting.
const ipState = new Map(); // ip -> { connections, lastSeen, allowSegment, allowLargeReply }
const IP_STATE_IDLE_MS = 10 * 60_000;

setInterval(() => {
    const cutoff = Date.now() - IP_STATE_IDLE_MS;
    for (const [ip, state] of ipState) {
        if (state.connections <= 0 && state.lastSeen < cutoff) ipState.delete(ip);
    }
}, 60_000).unref();

// Log how the forwarding header looks for the first few connections after
// each start, so it's easy to confirm in the logs that the last entry is the
// visitor's public address rather than an internal hop
let forwardingLogged = 0;
const FORWARDING_LOG_LIMIT = 3;

/**
 * The client's address. Proxies such as Railway's append the address they
 * received the request from to X-Forwarded-For, so the last entry is the one
 * to trust; anything before it was supplied by the client and can be forged
 * to dodge the per-address limits.
 */
function clientIp(socket) {
    const forwarded = socket.handshake.headers['x-forwarded-for'];
    if (forwardingLogged < FORWARDING_LOG_LIMIT) {
        forwardingLogged += 1;
        console.log(`Forwarding check ${forwardingLogged}/${FORWARDING_LOG_LIMIT}: x-forwarded-for="${forwarded ?? ''}" socket=${socket.handshake.address}`);
    }
    if (typeof forwarded === 'string' && forwarded.length > 0) {
        const hops = forwarded.split(',').map((hop) => hop.trim()).filter(Boolean);
        if (hops.length > 0) return hops[hops.length - 1];
    }
    return socket.handshake.address;
}

/** Token bucket: refills at `perSecond`, holds at most `burst`. */
function makeRateLimiter(perSecond, burst) {
    let tokens = burst;
    let last = Date.now();
    return () => {
        const now = Date.now();
        tokens = Math.min(burst, tokens + ((now - last) / 1000) * perSecond);
        last = now;
        if (tokens < 1) return false;
        tokens -= 1;
        return true;
    };
}

// Don't flood the logs if a client misbehaves
let rejectionsLogged = 0;
const MAX_REJECTIONS_LOGGED = 50;

function logRejection(socketId, reason, data) {
    if (rejectionsLogged++ < MAX_REJECTIONS_LOGGED) {
        console.warn(`Rejected draw from ${socketId}: ${reason}`, JSON.stringify(data)?.slice(0, 200));
    }
}

function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

/** The palette hex for a colour string, or null if it isn't a palette colour. */
function toPaletteColour(colour) {
    if (typeof colour !== 'string' || colour.length > 40) return null;

    let hex = null;
    const hexMatch = colour.match(HEX_PATTERN);
    const rgbMatch = colour.match(RGB_PATTERN);
    if (hexMatch) {
        const digits = hexMatch[1].length === 3
            ? hexMatch[1].split('').map((d) => d + d).join('')
            : hexMatch[1];
        hex = `#${digits.toLowerCase()}`;
    } else if (rgbMatch) {
        const channels = rgbMatch.slice(1, 4).map(Number);
        if (channels.some((c) => c > 255)) return null;
        hex = `#${channels.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
    }
    return hex && PALETTE_HEX.has(hex) ? hex : null;
}

/**
 * Turn an incoming payload into a clean segment, or return null (with a
 * reason) if it can't be salvaged. Only the fields we validated are kept.
 */
function sanitiseSegment(data) {
    if (!data || typeof data !== 'object') return { error: 'not an object' };
    if (data.type !== 'draw') return { error: `unexpected type ${data.type}` };

    const coords = [data.x0, data.y0, data.x1, data.y1];
    if (!coords.every(isFiniteNumber)) return { error: 'non-numeric coordinate' };
    const colour = toPaletteColour(data.color);
    if (!colour) return { error: `not a palette colour: ${data.color}` };

    return {
        segment: {
            type: 'draw',
            x0: clamp(data.x0, -MARGIN, CANVAS_WIDTH + MARGIN),
            y0: clamp(data.y0, -MARGIN, CANVAS_HEIGHT + MARGIN),
            x1: clamp(data.x1, -MARGIN, CANVAS_WIDTH + MARGIN),
            y1: clamp(data.y1, -MARGIN, CANVAS_HEIGHT + MARGIN),
            color: colour,
        },
    };
}

const initializeSocket = (io, drawingHistory) => {
    io.engine.on('connection_error', (err) => {
        console.error('Connection error:', err.message || err);
    });

    io.on('connection', (socket) => {
        const ip = clientIp(socket);
        let shared = ipState.get(ip);
        if (shared && shared.connections >= MAX_CONNECTIONS_PER_IP) {
            console.warn(`Too many connections from ${ip}; refusing ${socket.id}`);
            socket.disconnect(true);
            return;
        }
        if (!shared) {
            shared = {
                connections: 0,
                lastSeen: Date.now(),
                allowSegment: makeRateLimiter(IP_SEGMENTS_PER_SECOND, IP_SEGMENT_BURST),
                allowLargeReply: makeRateLimiter(1 / LARGE_REPLY_REFILL_SECONDS, LARGE_REPLIES_PER_IP_BURST),
            };
            ipState.set(ip, shared);
        }
        shared.connections += 1;
        shared.lastSeen = Date.now();
        console.log('A user connected:', socket.id);

        const allowSegment = makeRateLimiter(SEGMENTS_PER_SECOND, SEGMENT_BURST);
        const allowSync = makeRateLimiter(SYNCS_PER_SECOND, SYNC_BURST);
        let dropped = 0;
        let largeRepliesRefused = 0;

        /**
         * Send the canvas from `afterSeq` on. A large reply is skipped when
         * this address has used up its allowance; the client keeps checking
         * in every few seconds, so it gets the canvas once the allowance
         * refills rather than never.
         */
        const sendState = (event, afterSeq = 0) => {
            const size = drawingHistory.seq - Math.max(0, Math.min(afterSeq, drawingHistory.seq));
            if (size > LARGE_REPLY_SEGMENTS && !shared.allowLargeReply()) {
                if (++largeRepliesRefused === 1) {
                    console.warn(`Large-reply allowance used up for ${ip}; deferring ${event} to ${socket.id}`);
                }
                return;
            }
            try {
                socket.emit(event, drawingHistory.toWireFormat(afterSeq));
            } catch (error) {
                console.error(`Error sending ${event}:`, error);
            }
        };

        // Catch the newly connected user up with everything drawn so far
        sendState('drawing-history');

        // Legacy full re-sync (kept for any client still on the old script)
        socket.on('request-state', () => {
            if (allowSync()) sendState('current-state');
        });

        /**
         * Consistency check. The client says where it thinks it is; we reply
         * only if it's behind. A different epoch means the canvas was reset
         * (or the server restarted) and it missed the news, so it gets the
         * whole canvas; otherwise just the segments it hasn't seen.
         */
        socket.on('sync', (client) => {
            if (!allowSync()) return; // faster than any real client checks in
            const epoch = client && Number(client.epoch);
            const seq = client && Number(client.seq);

            if (epoch !== drawingHistory.epoch || !Number.isFinite(seq)) {
                sendState('sync-state', 0);
            } else if (seq < drawingHistory.seq) {
                sendState('sync-state', seq);
            }
            // else: fully in sync, nothing to send
        });

        /**
         * A new segment. The ack carries the segment's sequence number (or 0
         * if it was rejected) so the drawer can track its own position in the
         * stream without being sent its own strokes back.
         */
        socket.on('draw', (data, ack) => {
            const reply = typeof ack === 'function' ? ack : () => {};

            if (!allowSegment() || !shared.allowSegment()) {
                // A script, or an unusually busy shared address: drop it, and cut
                // off a connection that keeps flooding
                reply({ epoch: drawingHistory.epoch, seq: 0 });
                if (++dropped === 1) console.warn(`Rate limit hit by ${socket.id} (${ip})`);
                if (dropped >= DROPS_BEFORE_DISCONNECT) {
                    console.warn(`Disconnecting ${socket.id} (${ip}) after ${dropped} dropped segments`);
                    socket.disconnect(true);
                }
                return;
            }

            const { segment, error } = sanitiseSegment(data);

            if (!segment) {
                logRejection(socket.id, error, data);
                reply({ epoch: drawingHistory.epoch, seq: 0 });
                return;
            }

            const seq = drawingHistory.addSegment(segment);
            if (seq === 0) {
                // Mid-reset or history full; the drawer will catch up on the next sync
                reply({ epoch: drawingHistory.epoch, seq: 0 });
                return;
            }

            reply({ epoch: drawingHistory.epoch, seq });
            socket.broadcast.emit('draw', { ...segment, epoch: drawingHistory.epoch, seq });
        });

        socket.on('error', (error) => {
            console.error('Socket error for client', socket.id, ':', error);
        });

        socket.on('disconnect', (reason) => {
            shared.connections -= 1;
            shared.lastSeen = Date.now();
            console.log(`User disconnected (${reason}):`, socket.id);
        });
    });
};

module.exports = initializeSocket;
