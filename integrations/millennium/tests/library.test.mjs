import test from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { decode, describe } from "../frontend/status.ts";
import { findPlayStats, mountBadge } from "../frontend/library.ts";

const now = Date.now();
const stamp = new Date(now).toISOString();
const entry = { appId: "4294967295", gameId: "test", name: "Mountain", device: "Desk", state: "synced", checkedAt: stamp };
const report = (...games) => JSON.stringify({ version: 1, updatedAt: stamp, games });

test("remote warnings name the handheld and distinguish saves ready for download", () => {
    assert.deepEqual(decode(report({ appId: -1 }, entry)).games, []);
    const [game] = decode(report({ ...entry, device: "steamdeck", state: "pending",
        detail: "A session started yesterday and has not finished syncing." })).games;
    const view = describe(game, now);
    assert.equal(view.label, "Sync pending · Steam Deck");
    assert.match(view.details, /Finish the game on Steam Deck/);
    assert.equal(view.stale, false);
    assert.doesNotMatch(describe({ ...game, detail: "A save is ready to download." }, now).details, /Finish the game/);
    assert.equal(describe(game, now + 120001).shortLabel, "Last known");
});

test("classless Play row needs matching action and status props and a visible stats block", () => {
    const { document } = parseHTML('<html><body><div id="row"><div></div><div><div>' +
        '<div id="stats"></div><div></div></div></div><div><div aria-label="Verwalten"></div></div></div></body></html>');
    const stats = document.getElementById("stats");
    const row = document.getElementById("row");
    stats.getClientRects = () => [{ width: 240 }];
    const action = { props: { overview: { appid: -1 }, bShowingPlayBar: false } };
    const status = { props: { overview: { appid: -1 }, details: { unAppID: 4294967295 } } };
    const inspect = node => ({ memoizedProps: node === row ? { children: [action, status, {}] } : status.props });
    assert.equal(findPlayStats(document, inspect), stats);
    status.props.details.unAppID = 123;
    assert.equal(findPlayStats(document, inspect), undefined);
    status.props.details.unAppID = 4294967295;
    action.props.bShowingPlayBar = true;
    assert.equal(findPlayStats(document, inspect), undefined);
    action.props.bShowingPlayBar = false;
    stats.setAttribute("aria-hidden", "true");
    assert.equal(findPlayStats(document, inspect), undefined);
});

test("compact indicator remains accessible and supports hover, pin and dismissal", async () => {
    const { document } = parseHTML('<html><body><div></div></body></html>');
    const stats = document.querySelector("div");
    Object.defineProperty(stats, "clientWidth", { value: 100 });
    const b = mountBadge(stats, entry.appId);
    const [game] = decode(report(entry)).games;
    b.update(game, now);
    assert.equal(b.button.lastElementChild.style.display, "none");
    assert.match(b.button.getAttribute("aria-label"), /Up to date/);
    b.button.getBoundingClientRect = () => ({ left: 4, top: 18, bottom: 54 });
    b.button.onmouseenter();
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.ok(document.querySelector('[role="tooltip"]'));
    b.button.click();
    b.button.onmouseleave();
    assert.ok(document.querySelector('[role="tooltip"]'));
    b.button.click();
    assert.equal(document.querySelector('[role="tooltip"]'), null);
    b.remove();
    assert.equal(b.button.isConnected, false);
});
