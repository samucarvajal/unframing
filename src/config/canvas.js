// Shared canvas geometry. New days start at this size; the client takes the
// size of the current day from the server (public/index.html only sets the
// size shown before the first update arrives).
module.exports = {
    CANVAS_WIDTH: 2400,
    CANVAS_HEIGHT: 2400,
    // The size before the canvas went square (17 December 2026). Saves and
    // museum queue entries from then don't record a size, so they're this.
    LEGACY_CANVAS_WIDTH: 2880,
    LEGACY_CANVAS_HEIGHT: 1800,
    BACKGROUND_COLOUR: '#efefef',
    LINE_WIDTH: 3,
    // Palette order and colours. Must match the colour dots in public/index.html.
    PALETTE: ['#1d1d1d', '#61bb46', '#fdb827', '#f5821f', '#e03a3e', '#963d97', '#009ddc'],
};
