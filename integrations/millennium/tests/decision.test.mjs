import test from "node:test";
import assert from "node:assert/strict";
import { decisionFor, decisionCopy, confirmChoice, cancelAnswer } from "../frontend/decision.ts";
import { cloudPath } from "../frontend/cloud.ts";

const now = Date.now();
const iso = ms => new Date(now + ms).toISOString();
const game = { appId: "4294967295", name: "Paired game" };
const prompt = { id: "cbe26c39-5ed1-4188-9830-d0acbdab58fa", kind: "lock", beforePlay: true,
    expiresAt: iso(120_000), device: "steamdeck", since: iso(-180_000) };
const session = { appId: game.appId, state: "pending", updatedAt: iso(0), prompt };
const select = (p = {}, s = {}, games = [game]) => decisionFor(
    JSON.stringify({ ...session, ...s, prompt: { ...prompt, ...p } }), games, now);

test("decisions require a current single binding, a valid ID and consistent phase", () => {
    for (const games of [[], [game, game], [{ ...game, appId: "123" }]]) assert.equal(select({}, {}, games), undefined);
    for (const delta of [
        { id: "bad" }, { id: "00000000-0000-0000-0000-000000000000" }, { id: prompt.id.toUpperCase() },
        { kind: "syncError" }, { kind: "conflict" }, { kind: "other" }, { beforePlay: false },
        { expiresAt: iso(0) }, { expiresAt: iso(123_000) }, { expiresAt: "tomorrow" },
    ]) assert.equal(select(delta), undefined);
    for (const delta of [{ updatedAt: iso(-91_000) }, { updatedAt: iso(6_000) }, { appId: -1 }, { state: "error" }])
        assert.equal(select({}, delta), undefined);
    assert.equal(select({ kind: "syncError" }, { state: "offline" }), undefined);
    assert.equal(select({ kind: "syncError", beforePlay: false }, { state: "error" }), undefined);
});

test("warnings name the device and explain the risk of continuing", () => {
    const lock = select();
    const text = decisionCopy(lock);
    assert.equal(lock.device, "Steam Deck");
    assert.match(text.body, /may still be running on Steam Deck/);
    assert.match(text.body, /hasn’t synced/);
    assert.equal(text.accept, "Play anyway");
    assert.equal(cancelAnswer(lock), "no");
    const error = select({ kind: "syncError" }, { state: "error" });
    assert.match(decisionCopy(error).body, /couldn’t verify/);
    assert.equal(cancelAnswer(error), "no");
});

test("before and after play, conflict confirmation identifies the copy being replaced", () => {
    for (const beforePlay of [true, false]) {
        const conflict = select({ kind: "conflict", beforePlay,
            local: { files: 1, bytes: 64, newest: iso(-500), device: "Desktop" },
            cloud: { files: 3, bytes: 4096, newest: iso(-600), device: "Steam Deck" },
        }, { state: "conflict" });
        assert.equal(cancelAnswer(conflict), "skip");
        const copy = decisionCopy(conflict);
        assert.equal(copy.cancel, beforePlay ? "Cancel launch" : "Decide later");
        assert.match(copy.local, /Desktop.*1 file · 64 B/);
        assert.match(copy.cloud, /Steam Deck.*3 files · 4\.0 KB/);
        assert.equal(confirmChoice(conflict, "cloud").accept, "Replace local save");
        assert.equal(confirmChoice(conflict, "local").accept, "Replace cloud save");
    }
});

test("the filled cloud distinguishes checked, sync, upload, download, warning, offline and stale states", () => {
    const shapes = [
        cloudPath({ state: "synced" }),
        ...["Checking ", "Uploading ", "Downloading "].map(detail => cloudPath({ state: "syncing", detail })),
        cloudPath({ state: "conflict" }), cloudPath({ state: "offline" }), cloudPath({ state: "synced" }, true),
    ];
    assert.equal(new Set(shapes).size, shapes.length);
});
