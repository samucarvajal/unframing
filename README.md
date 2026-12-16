# Unframing

A shared drawing canvas for strangers. Everyone who opens the page draws on the same canvas, live, in seven colours. Every night at midnight (Sydney time) the canvas is saved as an image and wiped clean, ready for a new day.

**Draw:** [draw.unfram.ing](https://draw.unfram.ing)
**The daily archive:** [unfram.ing](https://unfram.ing) (coming soon)

## How it works

- **Drawing is live.** Strokes travel between browsers over [Socket.IO](https://socket.io) and are drawn as they happen.
- **Everyone sees the same canvas.** The server keeps every line segment drawn that day. A browser that joins late, misses a message or loses its connection catches up with exactly what it missed, so all screens end up identical.
- **The day ends at midnight.** At 00:00 in Sydney (daylight saving included) the server renders the canvas to a PNG, uploads it to [Cloudinary](https://cloudinary.com) and clears the canvas for everyone.
- **Sharing shows today's canvas.** `/og-image.jpg` is a live picture of the canvas, used as the link preview on LinkedIn, Facebook, WhatsApp and similar.
- **It stays human.** Incoming strokes are validated and rate-limited, so scripts can't flood the canvas, while normal drawing is never interrupted.

## Running it locally

You'll need [Node.js](https://nodejs.org) 22 or later (24 is what production uses).

```sh
npm install
npm run dev
```

Then open <http://localhost:3000>. Open it in two windows to see drawing sync between them.

The midnight snapshots upload to Cloudinary. Without Cloudinary details the app still runs; the canvas still resets at midnight, but the image isn't saved. To save snapshots, copy `.env.example` to `.env` and fill in your Cloudinary details:

| Setting | What it is |
| --- | --- |
| `CLOUDINARY_CLOUD_NAME` | Your Cloudinary cloud name |
| `CLOUDINARY_API_KEY` | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | Cloudinary API secret |
| `PORT` | Port to listen on (default `3000`) |

## Project layout

```
public/                    The page people draw on
  index.html, styles.css
  script.js                Drawing, colour palette, syncing with the server
src/
  server.js                Web server, link-preview image, midnight scheduling
  config/canvas.js         Canvas size, background, line width, palette
  config/cloudinary.js     Cloudinary connection
  services/socket.js       Live drawing: validation and rate limits
  services/drawingHistory.js   The day's line segments, stored compactly
  services/snapshot.js     Rendering the canvas to images, uploading snapshots
```

## Contributing

Ideas, bug reports and pull requests are welcome; please open an [issue](../../issues) to discuss anything bigger first.

If you find a security problem, please report it privately through the repository's **Security** tab ("Report a vulnerability") rather than in a public issue.

## Licence

The code is released under the [MIT Licence](LICENSE).
