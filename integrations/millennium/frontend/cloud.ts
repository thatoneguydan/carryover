import type { Game } from "./status.ts";

// Filled silhouette. Use an even-odd fill so each state cuts through to the
// actual Steam background, including tinted game artwork and custom themes.
const outline = "M8 26a7.8 7.8 0 0 1-.8-15.55A9.3 9.3 0 0 1 25 13a6.5 6.5 0 0 1 .5 13Z";
const glyphs = {
    check: "M8.9 17.2l1.95-1.95 3.5 3.5 6.9-7 2 2-8.9 9Z",
    alert: "M14.4 10h3.2l-.35 8h-2.5zM14.5 20h3v3h-3z",
    clock: "M14.7 10h2.6v6.1l4 2.8-1.5 2.2-5.1-3.6z",
    upload: "M9.4 16.1L16 9.5l6.6 6.6h-4.9v6.3h-3.4v-6.3Z",
    download: "M9.4 16.1L16 22.7l6.6-6.6h-4.9V9.8h-3.4v6.3Z",
    offline: "M9 9l1.8-1.8 13.5 15-1.8 1.8z",
    sync: "M9.3 14.8a7 7 0 0 1 11.5-3.9l1.9-1.9v6.4h-6.4l2.4-2.4a4.1 4.1 0 0 0-6.5 1.8zM22.7 17.2a7 7 0 0 1-11.5 3.9L9.3 23v-6.4h6.4L13.3 19a4.1 4.1 0 0 0 6.5-1.8z",
};
export function cloudPath(game?: Game, stale = false) {
    const mark = stale || !game || game.state === "unknown" ? glyphs.clock
        : game.state === "synced" ? glyphs.check
        : game.state === "offline" ? glyphs.offline
        : game.state === "playing" ? glyphs.clock
        : game.state !== "syncing" ? glyphs.alert
        : game.detail.startsWith("Uploading ") ? glyphs.upload
        : game.detail.startsWith("Downloading ") ? glyphs.download : glyphs.sync;
    return outline + mark;
}
