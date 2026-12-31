import { deviceName, type Game } from "./status.ts";
import { decodeSession } from "./session.ts";

export type Answer = "yes" | "no" | "local" | "cloud" | "skip";
export type SaveInfo = { files: number; bytes: number; newest: string; device: string };
export type Decision = {
    appId: string; name: string; id: string; kind: "lock" | "conflict" | "syncError"; expiresAt: number;
    beforePlay: boolean; device: string; since: string; local?: SaveInfo; cloud?: SaveInfo;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cleanDevice = (value: unknown) => typeof value === "string"
    ? deviceName(value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 80)) : "";

function timestamp(value: unknown): string {
    return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
        Number.isFinite(Date.parse(value)) && !value.startsWith("0001-") ? value : "";
}

function saveInfo(value?: Partial<SaveInfo>): SaveInfo | undefined {
    if (!value || typeof value.files !== "number" || !Number.isSafeInteger(value.files) || value.files < 0 ||
        typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes) || value.bytes < 0) return;
    return { files: value.files, bytes: value.bytes, newest: timestamp(value.newest), device: cleanDevice(value.device) };
}

// Both clients use the *paired report* to authorize and name the game. Never
// trust the name or a path supplied by an incoming launch request.
export function decisionFor(raw: string, games: Game[], now: number): Decision | undefined {
    const session = decodeSession(raw);
    if (!session || !Number.isFinite(now) || now - session.checked >= 90_000 || session.checked > now + 5_000) return;
    const data = JSON.parse(raw);
    const prompt = data.prompt;
    if (!prompt || typeof prompt.id !== "string" || !uuid.test(prompt.id) || prompt.id === "00000000-0000-0000-0000-000000000000" ||
        typeof prompt.beforePlay !== "boolean" || data.appId !== session.appId) return;
    const matching = games.filter(game => game.appId === session.appId);
    if (matching.length !== 1) return;
    const expiresAt = Date.parse(timestamp(prompt.expiresAt));
    if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 122_000) return;
    const kind = prompt.kind;
    if (!(kind === "lock" && prompt.beforePlay && session.state === "pending") &&
        !(kind === "conflict" && session.state === "conflict") &&
        !(kind === "syncError" && prompt.beforePlay && session.state === "error")) return;
    return {
        appId: session.appId, name: matching[0].name, id: prompt.id, kind, expiresAt,
        beforePlay: prompt.beforePlay, device: cleanDevice(prompt.device), since: timestamp(prompt.since),
        local: saveInfo(prompt.local), cloud: saveInfo(prompt.cloud),
    };
}

export function cancelAnswer(d: Decision): Answer {
    return d.kind === "conflict" ? "skip" : "no";
}

function summary(info?: SaveInfo) {
    if (!info) return "Save details unavailable";
    const size = info.bytes < 1024 ? info.bytes + " B" : info.bytes < 1048576
        ? (info.bytes / 1024).toFixed(1) + " KB" : (info.bytes / 1048576).toFixed(1) + " MB";
    return [info.device, info.newest && new Date(info.newest).toLocaleString(),
        info.files + (info.files === 1 ? " file" : " files") + " · " + size].filter(Boolean).join(" · ");
}

export function decisionCopy(d: Decision) {
    const cancel = d.beforePlay ? "Cancel launch" : "Decide later";
    const common = { cancel, local: summary(d.local), cloud: summary(d.cloud) };
    if (d.kind === "conflict") return {
        ...common, title: "Save conflict", accept: "Choose save",
        body: "The local and cloud saves for " + d.name + " have both changed. Choose which one to keep." +
            (d.beforePlay ? " Cancel to leave both saves unchanged." : " You can leave both copies pending and decide later."),
    };
    if (d.kind === "lock") {
        const device = d.device || "another device";
        return {
            ...common, title: "Game may still be running",
            body: d.name + " may still be running on " + device + ". Its latest save hasn’t synced yet." +
                (d.since ? "\nSession started " + new Date(d.since).toLocaleString() + "." : "") +
                "\n\nClose the game on " + device + " and let it sync first. Playing now uses this device’s local save and may cause a conflict.",
            accept: "Play anyway",
        };
    }
    return {
        ...common, title: "Unable to sync saves",
        body: "Carryover couldn’t verify the latest save for " + d.name +
            ". Check your connection and try again. Playing now uses this device’s local save and may cause a conflict.",
        accept: "Play anyway",
    };
}

export function confirmChoice(d: Decision, answer: "local" | "cloud") {
    const target = answer === "local" ? "cloud" : "local";
    return {
        title: "Replace the " + target + " save?",
        body: "The " + answer + " save for " + d.name + " will replace the " + target + " save.\n\n" +
            "Keep · " + summary(d[answer]) + "\nReplace · " + summary(d[target]),
        accept: "Replace " + target + " save", cancel: d.beforePlay ? "Cancel launch" : "Decide later",
    };
}
