# Unframing

A shared drawing canvas for strangers. Everyone who opens the page draws on the same canvas, live, in seven colours. Every night at midnight (Sydney time) the canvas is saved as an image and wiped clean, ready for a new day.

**Draw:** [draw.unfram.ing](https://draw.unfram.ing)
**The daily archive:** [unfram.ing](https://unfram.ing), a museum of every finished canvas

## How it works

- **Drawing is live.** Strokes travel between browsers over [Socket.IO](https://socket.io) and are drawn as they happen.
- **Everyone sees the same canvas.** The server keeps every line segment drawn that day. A browser that joins late, misses a message or loses its connection catches up with exactly what it missed, so all screens end up identical.
- **The day ends at midnight.** At 00:00 in Sydney (daylight saving included) the server clears the canvas for everyone, renders the finished one to a PNG and backs it up to [Cloudinary](https://cloudinary.com).
- **Each day goes into the museum.** The finished canvas is posted to the WordPress museum at [unfram.ing](https://unfram.ing) as *Unframing 001*, *002* and so on, through WordPress's REST API. If WordPress is unreachable the post waits in a queue and is retried, and posting is safe to repeat: a canvas is never posted twice.
- **Restarts don't wipe the canvas.** The canvas is saved to disk every minute and on shutdown, and put back when the server starts, so deploys don't cut a day short. If the server was down over midnight, it finishes the previous day as soon as it's back.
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
| `STATE_DIR` | Where the canvas and museum queue are kept between restarts (default `./data`; on Railway, attach a volume instead) |
| `WORDPRESS_URL` | The museum's address, e.g. `https://unfram.ing` (posting is off if unset) |
| `WORDPRESS_USER` | A WordPress user with the Author role, just for posting |
| `WORDPRESS_APP_PASSWORD` | An [Application Password](https://make.wordpress.org/core/2020/11/05/application-passwords-integration-guide/) for that user |
| `MUSEUM_BACKFILL` | `true` to post the snapshots already in Cloudinary as the museum's first entries (runs once) |

## Project layout

```
public/                    The page people draw on
  index.html, styles.css
  script.js                Drawing, colour palette, syncing with the server
src/
  server.js                Web server, link-preview image, midnight scheduling
  utils/sydneyTime.js      Sydney dates, midnight and daylight saving
  config/canvas.js         Canvas size, background, line width, palette
  config/cloudinary.js     Cloudinary connection
  services/socket.js       Live drawing: validation and rate limits
  services/drawingHistory.js   The day's line segments, stored compactly
  services/snapshot.js     Rendering the canvas to images, Cloudinary backups
  services/canvasDay.js    The day's lifecycle: restore, midnight, museum queue
  services/canvasStore.js  Saving the canvas and queue to disk
  services/museum.js       Posting finished canvases to WordPress
```

## Contributing

Ideas, bug reports and pull requests are welcome; please open an [issue](../../issues) to discuss anything bigger first.

If you find a security problem, please report it privately through the repository's **Security** tab ("Report a vulnerability") rather than in a public issue.

## Licence

The code is released under the [MIT Licence](LICENSE).
