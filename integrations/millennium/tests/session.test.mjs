import test from "node:test";
import assert from "node:assert/strict";
import { decodeSession, desktopView, duringSession } from "../frontend/session.ts";

const now = Date.now();
const game = {
    name: "Paired game", appId: "4294967295", state: "synced",
    device: "Handheld", checked: now - 5_000, detail: "Previous report",
};
const entry = { appId: game.appId, state: "syncing", detail: "Checking cloud saves…", updatedAt: new Date(now).toISOString() };
const sample = (fields = {}) => decodeSession(JSON.stringify({ ...entry, ...fields }));

test("a session cannot add games, follow navigation, or attach to an invalid ID", () => {
    for (const raw of ["", "?", "null", "{}", JSON.stringify(entry).repeat(256)]) {
        assert.equal(decodeSession(raw), undefined);
    }
    for (const appId of ["22", 0, -2147483649, "4294967296", "1e2", {}, null]) {
        assert.equal(duringSession(game, sample({ appId }), now), game);
    }
    for (const updatedAt of ["now", "1/1/2000", "bad time", null]) assert.equal(sample({ updatedAt }), undefined);
    const t = new Date(now).toISOString().replace("Z", "123456Z");
    const active = duringSession(game, sample({ appId: -1, updatedAt: t }), now);
    assert.equal(active.state, "syncing");
    assert.equal(active.checked, now);
    assert.equal(active.device, "");
    assert.equal(game.device, "Handheld");
});

test("only fresh heartbeats annotate the report and terminal results yield to newer checks", () => {
    assert.equal(duringSession(game, sample(), now + 89_999).state, "syncing");
    for (const at of [now + 90_000, now - 5_001]) assert.equal(duringSession(game, sample(), at), game);
    const newer = { ...game, checked: now + 1_000, state: "conflict" };
    assert.equal(duringSession(newer, sample({state: "synced"}), now + 2_000), newer);
    assert.equal(duringSession(newer, sample({state: "playing"}), now + 2_000).state, "playing");
    const handover = { ...newer, state: "syncing" };
    assert.equal(duringSession(handover, sample({state: "error"}), now + 2_000).state, "error");
    const unsupported = duringSession(game, sample({ state: "constructor", detail: "Synced" }), now);
    assert.equal(desktopView(unsupported, now).label, "Unverified");
    assert.doesNotMatch(desktopView(unsupported, now).details, /Synced/);
});

test("inline live labels distinguish checking, transfers, local play and warning states", () => {
    const view = (state, detail) => desktopView(duringSession(game, sample({ state, detail }), now), now);
    for (const [detail, inline] of [["Checking cloud saves…", "Checking saves…"], ["Downloading saves…", "Downloading…"],
        ["Uploading saves…", "Uploading…"], ["", "Syncing…"]]) {
        const status = view("syncing", detail);
        assert.equal(status.label, inline);
        assert.equal(status.shortLabel, inline);
    }
    assert.equal(view("playing").label, "Playing");
    for (const state of ["pending", "error", "offline", "conflict"]) {
        assert.doesNotMatch(view(state, "Check the save").label, /Synced/);
    }
    assert.equal(view("synced").label, "Up to date");
    assert.equal(desktopView({ ...game, state: "playing" }, now).label, "In use · Handheld");
});
