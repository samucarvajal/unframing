// Load environment variables before anything reads process.env
require('dotenv').config();

const path = require('path');
const express = require('express');
const { Server } = require('socket.io');

const DrawingHistory = require('./services/drawingHistory');
const initializeSocket = require('./services/socket');
const { renderPreviewJpeg } = require('./services/snapshot');
const CanvasStore = require('./services/canvasStore');
const createCanvasDay = require('./services/canvasDay');
const { createMuseum } = require('./services/museum');
const { formatSydneyTime, sydneyDay, getNextSydneyMidnight } = require('./utils/sydneyTime');

const PORT = process.env.PORT || 3000;
const SHUTDOWN_GRACE_MS = 10_000;

// Where the canvas and the museum queue are kept between restarts. On
// Railway this is a volume (Railway sets RAILWAY_VOLUME_MOUNT_PATH when one
// is attached); locally it's ./data.
const STATE_DIR = process.env.STATE_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, '..', 'data');
const PERSISTENT = Boolean(process.env.STATE_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || !process.env.RAILWAY_ENVIRONMENT);
// Re-render the link-preview image at most this often. Rendering a busy
// canvas takes a moment and blocks the server, so crawlers (or anyone
// hammering the URL) can't make it happen more than once per interval.
const PREVIEW_MAX_AGE_S = 300;

// Keep the process alive through non-critical errors, but make sure they're logged
process.on('uncaughtException', (error) => {
    console.error('Uncaught exception:', error);
});

process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection:', reason);
});

const app = express();
const http = require('http').createServer(app);

const io = new Server(http, {
    // No CORS config: the page is served from this same origin, so only it
    // can connect. Another website can't embed a client that draws here.
    transports: ['websocket', 'polling'],
    pingTimeout: 60_000,
    pingInterval: 25_000,
    connectTimeout: 45_000,
    maxHttpBufferSize: 4096, // a segment is ~100 bytes; nothing legitimate is bigger than this
});

// Railway terminates TLS at its proxy; trust it for client addresses
app.set('trust proxy', 1);

// Always serve fresh HTML/JS so clients pick up deploys immediately
app.use((req, res, next) => {
    res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'Surrogate-Control': 'no-store',
    });
    next();
});

const drawingHistory = new DrawingHistory(sydneyDay());

app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// Live picture of the canvas for link previews (og:image in index.html)
let preview = null; // { key, jpeg, renderedAt }

app.get('/og-image.jpg', (req, res) => {
    const key = `${drawingHistory.epoch}:${drawingHistory.seq}`;
    const stale = !preview ||
        (preview.key !== key && Date.now() - preview.renderedAt > PREVIEW_MAX_AGE_S * 1000);
    if (stale) {
        preview = { key, jpeg: renderPreviewJpeg(drawingHistory.getFullHistory(), drawingHistory.width, drawingHistory.height), renderedAt: Date.now() };
    }

    // Unlike the page itself, this can be cached for a while
    res.removeHeader('Pragma');
    res.removeHeader('Expires');
    res.removeHeader('Surrogate-Control');
    res.set({
        'Content-Type': 'image/jpeg',
        'Cache-Control': `public, max-age=${PREVIEW_MAX_AGE_S}`,
    });
    res.send(preview.jpeg);
});

// Resolve relative to this file so the server works from any working directory
app.use(express.static(path.join(__dirname, '..', 'public')));

app.use((err, req, res, next) => {
    console.error('Express error:', err);
    res.status(500).send('Something went wrong');
});

initializeSocket(io, drawingHistory);

// --- The canvas's day: restore, midnight, museum ---------------------------

const museum = createMuseum({
    url: process.env.WORDPRESS_URL,
    user: process.env.WORDPRESS_USER,
    appPassword: process.env.WORDPRESS_APP_PASSWORD,
});
console.log(museum.enabled
    ? `Museum posting is on (${process.env.WORDPRESS_URL})`
    : 'Museum posting is off: set WORDPRESS_URL, WORDPRESS_USER and WORDPRESS_APP_PASSWORD to turn it on');

const canvasDay = createCanvasDay({
    history: drawingHistory,
    io,
    store: new CanvasStore(STATE_DIR),
    museum,
    persistent: PERSISTENT,
    backfill: process.env.MUSEUM_BACKFILL === 'true',
});

let midnightTimeout = null;

function scheduleMidnight() {
    clearTimeout(midnightTimeout);

    const next = getNextSydneyMidnight();
    const delay = Math.max(1000, next.getTime() - Date.now());
    const hours = Math.floor(delay / 3_600_000);
    const minutes = Math.round((delay % 3_600_000) / 60_000);
    console.log(`Next reset at ${formatSydneyTime(next)} Sydney time (in ${hours}h ${minutes}m)`);

    midnightTimeout = setTimeout(async () => {
        // Timers can fire a touch early; only end the day once Sydney's date has changed
        if (sydneyDay() === canvasDay.status().day) {
            scheduleMidnight();
            return;
        }
        try {
            console.log(`Midnight: ending the day at ${formatSydneyTime()} Sydney time`);
            await canvasDay.endDay();
        } catch (error) {
            console.error('Error ending the day:', error);
        }
        scheduleMidnight();
    }, delay);
}

// --- Startup / shutdown ---------------------------------------------------

// A failure to bind is fatal; don't let the global handler swallow it and
// leave a process running that serves nothing
http.on('error', (error) => {
    console.error(`Failed to start server on port ${PORT}:`, error.message);
    process.exit(1);
});

// Restore (or roll over) the canvas before accepting anyone, so nobody sees
// an empty canvas that's about to be replaced
canvasDay.start()
    .catch((error) => console.error('Error starting the canvas day:', error))
    .finally(() => {
        scheduleMidnight();
        http.listen(PORT, '0.0.0.0', () => {
            console.log(`Server is running on port ${PORT}`);
            console.log(`Current Sydney time: ${formatSydneyTime()}`);
        });
    });

let shuttingDown = false;

async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);

    clearTimeout(midnightTimeout);

    // Don't let a slow snapshot or lingering connection keep the process alive
    const forceExit = setTimeout(() => {
        console.error('Forceful shutdown after timeout');
        process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    forceExit.unref();

    try {
        await canvasDay.shutdown();
    } catch (error) {
        console.error('Error saving the canvas on shutdown:', error);
    }

    // Closing Socket.IO also closes the underlying HTTP server
    io.close((err) => {
        if (err) {
            console.error('Error closing server:', err);
            process.exit(1);
        }
        console.log('Server closed');
        process.exit(0);
    });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
