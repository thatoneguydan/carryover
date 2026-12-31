// Both plugins consume the same local report. No device or path comes from Steam.
const labels = {
    synced: "Synced", playing: "In use", pending: "Sync pending", conflict: "Save conflict",
    offline: "Offline", unknown: "Unverified", syncing: "Syncing", error: "Sync error",
} as const;

type State = keyof typeof labels;
export interface Game {
    appId: string;
    name: string;
    state: State;
    checked: number;
    device: string;
    detail: string;
}

export interface Snapshot {
    games: Game[];
    message: string;
}

const maxAge = 120_000;
const text = (input: unknown, max: number) =>
    typeof input === "string" ? input.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, max) : "";

// Steam can report the same shortcut as either a signed or unsigned 32-bit ID.
export function appId(value: unknown): string | undefined {
    if ((typeof value !== "string" && typeof value !== "number") || !/^-?[1-9]\d{0,9}$/.test(String(value))) return;
    const id = Number(value);
    if (id >= -0x80000000 && id <= 0xffffffff) return String(id >>> 0);
}

function timestamp(value: unknown): number {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
    return Date.parse(value);
}

export function decode(raw: string): Snapshot {
    if (!raw) return { games: [], message: "No status available. Open Carryover and check a paired game." };
    let data;
    try {
        data = JSON.parse(raw);
    } catch { /* Malformed or partially written file. */ }
    if (data?.version !== 1 || !Array.isArray(data.games) || !Number.isFinite(timestamp(data.updatedAt))) {
        return { games: [], message: "Could not read this status file. Refresh it from Carryover." };
    }
    const unique = new Map<string, Game>();
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const item of data.games) {
        const id = appId(item?.appId);
        if (!id) continue;
        if (seen.has(id)) {
            duplicates.add(id);
            continue;
        }
        seen.add(id);
        const name = text(item.name, 128);
        if (!name || !text(item.gameId, 128)) continue;
        const state: State = typeof item.state === "string" && Object.hasOwn(labels, item.state) ? item.state : "unknown";
        unique.set(id, {
            appId: id, name, state, checked: timestamp(item.checkedAt),
            device: text(item.device, 80), detail: text(item.detail, 400),
        });
    }
    // A duplicate binding must never show one game's save state for another.
    for (const id of duplicates) unique.delete(id);
    const games = [...unique.values()].sort((a, b) => a.name.localeCompare(b.name));
    const message = games.length !== data.games.length ? "Some games have invalid or duplicate Steam IDs. Check their pairing."
        : games.length ? "" : "No paired Steam games yet.";
    return { games, message };
}

export function deviceName(name: string) {
    return /^steam[ _-]?deck$/i.test(name.trim()) ? "Steam Deck" : name.trim();
}

export function describe(game: Game, now: number) {
    const age = now - game.checked;
    const stale = !Number.isFinite(age) || age < -30_000 || age >= maxAge;
    const device = deviceName(game.device);
    const shortLabel = stale ? "Last known" : labels[game.state];
    const label = (stale ? "Last known · " : "") + labels[game.state] +
        ((game.state === "playing" || game.state === "pending") && device ? " · " + device : "");
    const color = stale ? "#bdc7d2"
        : game.state === "synced" ? "#91c75c"
        : ["pending", "conflict", "error"].includes(game.state) ? "#ffc067"
        : game.state === "unknown" || game.state === "offline" ? "#bdc7d2" : "#67c9ff";
    const when = !Number.isFinite(age) ? "Check time unavailable"
        : age < -30_000 ? "Check time is in the future"
        : "Checked " + new Date(game.checked).toLocaleString();
    const waiting = !stale && game.state === "pending" && game.detail.startsWith("A session started ");
    const hint = stale ? "This report may be out of date. Carryover checks again at launch."
        : waiting ? "Finish the game on " + (device || "the other device") + " and let it finish syncing before you play here."
        : game.state === "offline" ? "Reconnect before switching devices."
        : "";
    const details = [
        device && (game.state === "synced" ? "Last upload · " : "Device · ") + device, when, game.detail, hint,
    ].filter(Boolean).join("\n");
    return { label, color, details, stale, shortLabel };
}
