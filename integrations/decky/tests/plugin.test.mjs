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
async function setup(raw = report(entry), route = "/library/app/-1/tab/0") {
    const document = page();
    const ticks = new Map();
    const timers = new Map();
    const history = {
        location: { pathname: route },
        listen(callback) { this.change = callback; return () => { delete this.change; }; },
    };
    const instance = { BrowserWindow: { document }, m_history: history };
    const api = {
        _version: 3,
        read: async () => raw,
        session: "",
        replies: [],
        answer: async (...args) => { api.replies.push(args); return true; },
        useQuickAccessVisible: () => true,
        callable(name) {
            if (name === "answer_prompt") return (...args) => api.answer(...args);
            assert.ok(["read_status", "read_session"].includes(name));
            return async (...args) => {
                assert.equal(args.length, 0);
                return name === "read_status" ? api.read() : api.session;
            };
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
        DialogButton: "choice", DialogHeader: "header", DialogBodyText: "text",
        Focusable: "focusable", ModalRoot: "modal",
        shown: [],
        showModal(node, parent, options) {
            const modal = { node, parent, options, closed: false };
            DFL.shown.push(modal);
            return { Close() { modal.closed = true; options.fnOnClose(); } };
        },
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
    assert.match(original.textContent, /Cloud StatusUp to date/);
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
    const game = section.props.children[2][0];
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
    assert.doesNotMatch(badge().textContent, /Up to date/);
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

test("Home avoids full status reads and returning to a game reads a fresh report", async () => {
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

const requestId = "6423afcc-e3b2-4a1f-99bc-75f0d5c052eb";
const stampIn = seconds => new Date(Date.now() + seconds * 1000).toISOString();
function request(kind = "lock", prompt = {}, session = {}) {
    return JSON.stringify({
        state: { lock: "pending", conflict: "conflict", syncError: "error" }[kind],
        appId: entry.appId, updatedAt: stampIn(0),
        prompt: {
            id: requestId, kind, beforePlay: true, expiresAt: stampIn(120), device: "Office",
            local: { files: 2, bytes: 500, newest: stamp },
            cloud: { files: 3, bytes: 2300, newest: stamp, device: "Office" },
            ...prompt,
        },
        ...session,
    });
}

function choices(React, element) {
    let selection;
    React.useState = () => [selection, value => { selection = value; }];
    const node = () => element.type(element.props);
    const buttons = () => node().props.children.at(-1).props.children.filter(Boolean);
    const labels = () => Array.from(buttons(), b => b.props.children);
    const click = index => buttons()[index].props.onClick();
    return { node, buttons, labels, click };
}

test("a live session changes the glyph and label without replacing Steam controls", async () => {
    const { api, ticks, plugin, badge } = await setup();
    const indicator = badge();
    const path = indicator.querySelector("path");
    const shape = () => path.getAttribute("d");
    const synced = shape();
    const states = new Set([synced]);
    for (const phase of ["Checking", "Downloading", "Uploading"]) {
        api.session = JSON.stringify({ appId: entry.appId, state: "syncing", detail: phase + " save", updatedAt: stampIn(0) });
        await ticks.get(750)();
        assert.match(indicator.textContent, new RegExp(phase));
        assert.equal(indicator, badge());
        states.add(shape());
    }
    assert.equal(states.size, 4);
    api.session = JSON.stringify({ appId: entry.appId, state: "playing", updatedAt: stampIn(-91) });
    await ticks.get(750)();
    assert.equal(shape(), synced);
    plugin.onDismount();
});

test("Home and launch routes show one device-aware native dialog and Back cancels safely", async () => {
    const { api, ticks, plugin, DFL, document, history, React } = await setup(report(entry), "/library");
    api.session = request();
    await ticks.get(750)();
    history.location.pathname = "/launching/" + entry.appId;
    ticks.get(900)();
    await ticks.get(750)();
    assert.equal(DFL.shown.length, 1);
    const modal = DFL.shown[0];
    assert.equal(modal.node.type, "modal");
    assert.equal(modal.parent, document.defaultView);
    assert.equal(modal.options.bNeverPopOut, true);
    const ui = choices(React, modal.node.props.children);
    assert.match(ui.node().props.children[1].props.children, /Mountain.*Office/);
    assert.deepEqual(ui.labels(), ["Cancel launch", "Play anyway"]);
    assert.equal(ui.buttons()[0].props.preferredFocus, true);
    assert.deepEqual(api.replies, []);
    ui.node().props.onCancelButton({ stopPropagation() {} });
    modal.options.fnOnClose();
    await ui.click(1);
    await ticks.get(750)();
    assert.equal(modal.closed, true);
    assert.equal(DFL.shown.length, 1);
    assert.deepEqual(api.replies, [[entry.appId, requestId, "no"]]);
    plugin.onDismount();
});

test("explicit Play anyway sends yes only once, while dismissing sends no or skip", async () => {
    for (const [kind, expected] of [["syncError", "yes"], ["lock", "no"], ["conflict", "skip"]]) {
        const { api, ticks, plugin, DFL, React } = await setup();
        api.session = request(kind);
        await ticks.get(750)();
        const modal = DFL.shown[0];
        if (expected === "yes") await choices(React, modal.node.props.children).click(1);
        else modal.options.fnOnClose();
        modal.node.props.onCancel();
        assert.deepEqual(api.replies, [[entry.appId, requestId, expected]]);
        plugin.onDismount();
    }
});

test("each conflict choice needs explicit replacement confirmation and resets the default focus", async () => {
    for (const side of ["local", "cloud"]) {
        const { api, ticks, plugin, DFL, React } = await setup();
        api.session = request("conflict", { beforePlay: side === "local" });
        await ticks.get(750)();
        const ui = choices(React, DFL.shown[0].node.props.children);
        const cancel = side === "local" ? "Cancel launch" : "Decide later";
        assert.deepEqual(ui.labels(), [cancel, "Use local save", "Use cloud save"]);
        assert.match(JSON.stringify(ui.node().props.children[2]), /Office/);
        ui.click(side === "local" ? 1 : 2);
        assert.deepEqual(api.replies, []);
        assert.deepEqual(ui.labels(), [cancel, "Replace " + (side === "local" ? "cloud" : "local") + " save"]);
        assert.equal(ui.buttons()[0].props.preferredFocus, true);
        assert.match(ui.node().props.children[1].props.children, /500 B/);
        await ui.click(1);
        assert.deepEqual(api.replies, [[entry.appId, requestId, side]]);
        plugin.onDismount();
    }
});

test("invalid sessions, other titles, stale callbacks, supersession and dismount never answer", async () => {
    const { api, ticks, plugin, DFL, React } = await setup();
    for (const raw of [
        "{", request("lock", { expiresAt: stampIn(-1) }), request("lock", {}, { updatedAt: stampIn(-91) }),
        request("lock", {}, { appId: "87" }), request("syncError", { beforePlay: false }),
        request("lock", { id: "../illegal" }), request("conflict", {}, { state: "pending" }),
    ]) {
        api.session = raw;
        await ticks.get(750)();
    }
    assert.equal(DFL.shown.length, 0);
    api.session = request();
    await ticks.get(750)();
    const old = DFL.shown[0];
    api.session = request("lock", { id: requestId.slice(0, -1) + "c" });
    await ticks.get(750)();
    assert.equal(old.closed, true);
    await choices(React, old.node.props.children).click(1);
    const latest = DFL.shown[1];
    plugin.onDismount();
    assert.equal(latest.closed, true);
    await choices(React, latest.node.props.children).click(1);
    assert.deepEqual(api.replies, []);
});

test("Quick Access can resolve an obscured prompt and a failed answer never automatically retries", async () => {
    const { api, ticks, plugin, DFL, React } = await setup(report(entry), "/launching/4294967295");
    DFL.showModal = () => { throw new Error("unavailable"); };
    api.session = request();
    await ticks.get(750)();
    const original = React.useState;
    const panel = () => { React.useState = original; return plugin.content.type().props.children[0]; };
    const controls = () => choices(React, panel().props.children.at(-1));
    let calls = 0;
    api.answer = async () => { ++calls; return false; };
    await controls().click(1);
    await ticks.get(750)();
    assert.equal(calls, 1);
    assert.equal(panel().props.children[0].props.role, "alert");
    api.answer = async (...args) => { api.replies.push(args); return true; };
    await controls().click(0);
    assert.deepEqual(api.replies, [[entry.appId, requestId, "no"]]);
    assert.equal(panel(), null);
    plugin.onDismount();
});
