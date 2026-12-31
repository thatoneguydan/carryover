import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { unzipSync, strFromU8 } from "fflate";
import { routeId, anchorFor } from "../src/library.ts";

const files = unzipSync(readFileSync("dist/Carryover.zip"));
const source = strFromU8(files["Carryover/dist/index.js"]);
const entry = { appId: "4294967295", gameId: "example", name: "Mountain", state: "synced", device: "Workshop" };
const stamp = new Date().toISOString();
const report = (...games) => JSON.stringify({ version: 1, updatedAt: stamp, games: games.map(g => ({ checkedAt: stamp, ...g })) });
const classes = { AppButtons: "xy", AppActionButton: "mm", ActionRow: "row" };
function page() {
    const { document } = parseHTML('<html><body><section class="hero"></section><div class="row">' +
        '<div><button class="mm">Play</button></div><div class="xy"><button>Options</button></div></div></body></html>');
    document.querySelector(".row").getClientRects = () => [{ width: 720 }];
    return document;
}

test("the ZIP contains only the Decky package and requests no privileges", () => {
    const expected = ["dist/index.js", "main.py", "package.json", "plugin.json"].map(f => "Carryover/" + f);
    assert.deepEqual(Object.keys(files).sort(), expected);
    for (const path of expected) assert.deepEqual(Buffer.from(files[path]), readFileSync(path.slice("Carryover/".length)));
    const manifest = JSON.parse(strFromU8(files["Carryover/plugin.json"]));
    assert.equal(manifest.name, "Carryover");
    assert.equal(manifest.api_version, 1);
    assert.deepEqual(manifest.flags, []);
    assert.doesNotMatch(source, /fetch\(|executeInTab|innerHTML|addEventListener\("key/);
});

test("route matching rejects unrelated screens and normalizes shortcut IDs", () => {
    for (const path of ["/library/app/-1", "/library/app/4294967295/tab/1", "/games/details/-1?mode=games"]) {
        assert.equal(routeId(path), entry.appId);
    }
    for (const path of ["/library", "/library/app/0", "/library/app/4294967296", "/store/app/-1", "/library/app/-1other"]) {
        assert.equal(routeId(path), undefined);
    }
});

test("when a CSS mapping changes, require a unique visible group and stay out of the controls", () => {
    const doc = page();
    const row = doc.querySelector(".row");
    row.className = "renamed";
    assert.equal(anchorFor(doc, [classes]).anchor, row);
    assert.equal(anchorFor(doc, [classes]).before, doc.querySelector(".xy"));
    const duplicate = row.cloneNode(true);
    duplicate.getClientRects = row.getClientRects;
    doc.body.append(duplicate);
    assert.equal(anchorFor(doc, [classes]), undefined);
    duplicate.setAttribute("aria-hidden", "true");
    assert.equal(anchorFor(doc, [classes]).anchor, row);
    doc.querySelector(".mm").remove();
    assert.equal(anchorFor(doc, [classes]), undefined);
});

// Exercise the real loader entry and packaged code with fake timers and a Steam page.
async function setup(raw = report(entry)) {
    const document = page();
    const ticks = new Map();
    const timers = new Map();
    const history = {
        location: { pathname: "/library/app/-1/tab/0" },
        listen(callback) { this.change = callback; return () => { delete this.change; }; },
    };
    const instance = { BrowserWindow: { document }, m_history: history };
    const api = {
        _version: 3,
        read: async () => raw,
        useQuickAccessVisible: () => true,
        callable(name) {
            assert.equal(name, "read_status");
            return (...args) => { assert.equal(args.length, 0); return api.read(); };
        },
    };
    const window = {
        SteamUIStore: { WindowStore: { GamepadUIMainWindowInstance: instance } },
        __DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit: { connect: () => api },
    };
    const jsx = (type, props) => ({ type, props });
    const React = { useEffect() {}, useState: v => [v, () => {}] };
    const DFL = {
        findClassModule: fn => fn(classes) ? classes : undefined,
        getReactInstance: () => ({ return: { memoizedProps: { overview: { appid: -1 } } } }),
        PanelSection: "section", PanelSectionRow: "row", ButtonItem: "button",
    };
    const start = runInNewContext(source.replace(/export \{ (\w+) as default \};/, "$1;"), {
        window, DFL, SP_REACT: React, SP_JSX: { jsx, jsxs: jsx },
        setInterval(fn, ms) { ticks.set(ms, fn); return ms; },
        clearInterval(ms) { ticks.delete(ms); },
        setTimeout(fn, ms) { timers.set(ms, fn); return ms; },
        clearTimeout(ms) { timers.delete(ms); },
    });
    const plugin = start();
    await new Promise(resolve => setImmediate(resolve));
    return { plugin, document, DFL, api, history, timers, ticks, React, badge: () => document.querySelector("[data-carryover]") };
}

test("packed plugin mounts once between controls, preserves focus targets and fails closed during navigation", async () => {
    const { plugin, document, history, ticks, timers, badge, DFL } = await setup();
    const original = badge();
    assert.ok(original);
    assert.equal(original.dataset.carryover, entry.appId);
    assert.equal(original.nextElementSibling.className, "xy");
    assert.match(original.textContent, /Synced/);
    assert.equal(original.hasAttribute("tabindex"), false);
    assert.equal(original.style.pointerEvents, "none");
    assert.equal(document.querySelectorAll("button").length, 2);
    assert.equal(document.querySelector(".hero").childElementCount, 0);
    ticks.get(900)();
    assert.equal(badge(), original);
    history.location.pathname = "/library/app/34";
    history.change();
    assert.equal(badge(), null);
    ticks.get(900)();
    assert.equal(badge(), null);
    history.location.pathname = "/library/app/-1";
    DFL.getReactInstance = () => ({ memoizedProps: { appid: 34 } });
    ticks.get(900)();
    assert.equal(badge(), null);
    DFL.getReactInstance = () => ({ memoizedProps: { appid: -1 } });
    ticks.get(900)();
    assert.ok(badge());
    plugin.onDismount();
    assert.equal(badge(), null);
    assert.equal(ticks.size + timers.size, 0);
    assert.equal(history.change, undefined);
});

test("remote pending sessions name the device and the Quick Access button expands to explain", async () => {
    const { plugin, badge, React, api, ticks } = await setup(report({
        ...entry, state: "pending", device: "Office", detail: "A session started earlier and has not finished syncing.",
    }));
    assert.match(badge().textContent, /Office/);
    const section = plugin.content.type();
    const game = section.props.children[1][0];
    let open = false;
    React.useState = () => [open, value => { open = value; }];
    const row = () => game.type(game.props).props.children;
    assert.equal(row().type, "button");
    assert.equal(row().props.description, undefined);
    row().props.onClick();
    assert.match(row().props.description.props.children.join(""), /Finish the game on Office/);
    row().props.onClick();
    assert.equal(row().props.description, undefined);
    api.read = async () => report({ ...entry, checkedAt: "2000-01-01T00:00:00Z" });
    await ticks.get(5000)();
    assert.match(badge().textContent, /Check status/);
    assert.doesNotMatch(badge().textContent, /Synced/);
    api.read = async () => report(entry, { ...entry, appId: -1 });
    await ticks.get(5000)();
    assert.equal(badge(), null);
    plugin.onDismount();
});

test("a stalled backend clears stale success, retries and cannot attach after dismount", async () => {
    const { api, badge, ticks, timers, plugin } = await setup();
    let resolveRead;
    api.read = () => new Promise(resolve => { resolveRead = resolve; });
    const pending = ticks.get(5000)();
    timers.get(8000)();
    await pending;
    assert.equal(badge(), null);
    api.read = async () => report({ ...entry, state: "error" });
    await ticks.get(5000)();
    resolveRead(report(entry));
    await new Promise(resolve => setImmediate(resolve));
    assert.match(badge().textContent, /Sync error/);
    api.read = () => new Promise(resolve => { resolveRead = resolve; });
    const late = ticks.get(5000)();
    plugin.onDismount();
    resolveRead(report(entry));
    await late;
    assert.equal(badge(), null);
});

test("Home idles without IPC and returning to a game reads a fresh report", async () => {
    const { history, ticks, api, badge, plugin } = await setup();
    let reads = 0;
    api.read = async () => { ++reads; return report({ ...entry, state: "conflict" }); };
    history.location.pathname = "/library";
    history.change();
    ticks.get(900)();
    await ticks.get(5000)();
    assert.equal(reads, 0);
    assert.equal(badge(), null);
    history.location.pathname = "/library/app/-1";
    ticks.get(900)();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1);
    assert.match(badge().textContent, /Save conflict/);
    plugin.onDismount();
});
