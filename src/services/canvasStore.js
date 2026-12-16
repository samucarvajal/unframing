const fs = require('fs/promises');
const path = require('path');

/**
 * Keeps the server's state on disk so it survives restarts and deploys:
 *
 * - the current day's canvas, so a restart puts the same canvas back
 *   instead of wiping it
 * - the queue of finished canvases still to be posted to the museum, with
 *   their images, so a WordPress outage only delays a post
 *
 * On Railway the directory is a volume, a disk that persists between
 * deploys. Files are written to a temporary name and then renamed, so a
 * crash mid-write leaves the previous version intact rather than half a file.
 */
class CanvasStore {
    constructor(dir) {
        this.dir = dir;
        this.stateFile = path.join(dir, 'state.json');
        this.imageDir = path.join(dir, 'images');
    }

    async init() {
        await fs.mkdir(this.imageDir, { recursive: true });
    }

    /** The saved state, or null if there's none yet. */
    async load() {
        try {
            return JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
    }

    async save(state) {
        await writeAtomically(this.stateFile, JSON.stringify(state));
    }

    imagePath(name) {
        return path.join(this.imageDir, name);
    }

    async saveImage(name, buffer) {
        await writeAtomically(this.imagePath(name), buffer);
    }

    async readImage(name) {
        return fs.readFile(this.imagePath(name));
    }

    async deleteImage(name) {
        await fs.rm(this.imagePath(name), { force: true });
    }
}

async function writeAtomically(file, data) {
    const temp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temp, data);
    await fs.rename(temp, file);
}

module.exports = CanvasStore;
