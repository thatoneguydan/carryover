import { appId, describe, type Game } from "./status.ts";

// The paired watcher is the sole source of game names and eligible IDs.
// The wrapper can temporarily annotate one existing entry, never add a new one.
export type Session = Pick<Game, "appId" | "state" | "detail" | "checked">;
export type DesktopGame = Game & { live?: true };

export function decodeSession(raw: string): Session | undefined {
    if (!raw || raw.length > 16_384) return;
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    const id = appId(data?.appId);
    if (!id || typeof data.updatedAt !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(data.updatedAt)) return;
    const checked = Date.parse(data.updatedAt);
    if (!Number.isFinite(checked)) return;
    const supported = ["syncing", "playing", "synced", "pending", "error", "offline", "conflict"].includes(data.state);
    const detail = supported && typeof data.detail === "string"
        ? data.detail.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 400) : "";
    return { appId: id, checked, state: supported ? data.state : "unknown", detail };
}

export function duringSession(game: Game, session: Session | undefined, now: number): DesktopGame {
    if (!session || session.appId !== game.appId) return game;
    const age = now - session.checked;
    // The wrapper sends a heartbeat every 30 seconds. Never hold a crashed
    // session forever or carry another device's last-upload label into it.
    if (age < -5_000 || age >= 90_000) return game;
    const active = session.state === "syncing" || session.state === "playing";
    // A terminal result wins over a watcher sample taken while the local lock
    // was still held. A subsequent cloud check replaces that result.
    if (!active && game.checked > session.checked && game.state !== "syncing" && game.state !== "playing") return game;
    return { ...game, ...session, device: "", live: true };
}

export function desktopView(game: DesktopGame, now: number) {
    const view = describe(game, now);
    if (game.state === "synced" && !view.stale) return { ...view, label: "Up to date", shortLabel: "Up to date" };
    if (!game.live || view.stale) return view;
    if (game.state === "playing") return { ...view, label: "Playing", shortLabel: "Playing" };
    if (game.state !== "syncing") return view;
    const phase = game.detail.startsWith("Checking ") ? "Checking saves…"
        : game.detail.startsWith("Uploading ") ? "Uploading…"
        : game.detail.startsWith("Downloading ") ? "Downloading…" : "Syncing…";
    return { ...view, label: phase, shortLabel: phase };
}
