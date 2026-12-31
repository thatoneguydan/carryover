import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import fengari from "fengari";
import { appId, decode, describe } from "../frontend/status.ts";
import { currentApp, findAnchor } from "../frontend/library.ts";

const now = Date.now();
const stamp = new Date(now).toISOString();
const entry = { appId: "4294967295", gameId: "party", name: "Mario Party", device: "Deck", state: "synced", checkedAt: stamp };
const report = (...games) => JSON.stringify({ version: 1, updatedAt: stamp, games });
const compiled = section => execFileSync(process.execPath, [
    "node_modules/@steambrew/starlight/bin/starlight.js",
    "--if", "dist/io.carryover.status.star", "-q", section,
], { encoding: "utf8" });

test("a signed Steam shortcut ID resolves to the same uint32 and never wraps invalid values", () => {
    assert.equal(appId(-1), "4294967295");
    assert.equal(appId("-2147483648"), "2147483648");
    for (const id of ["0", "", "12e3", -2147483649, 4294967296, 1.2, " 123", [], null]) assert.equal(appId(id), undefined);
});

test("broken reports and ambiguous shortcut IDs never result in a badge", () => {
    for (const raw of ["", "{", "null", "{}", report(entry).replace('"version":1', '"version":2'), report(null)]) {
        assert.equal(decode(raw).games.length, 0);
        assert.ok(decode(raw).message);
    }
    assert.deepEqual(decode(report(entry, { ...entry, appId: -1, name: "Other" })).games, []);
    assert.equal(decode(report({ ...entry, state: "constructor" })).games[0].state, "unknown");
});

test("staleness follows each game check, independently of the document update", () => {
    const [game] = decode(report(entry)).games;
    const fresh = describe(game, now);
    assert.equal(fresh.label, "Synced");
    for (const when of [now + 120000, now - 31000, NaN]) {
        const stale = describe(game, when);
        assert.match(stale.label, /^Last known/);
        assert.notEqual(stale.color, fresh.color);
    }
    const [missing] = decode(report({ ...entry, checkedAt: "" })).games;
    assert.match(describe(missing, now).details, /unavailable/);
    for (const state of ["playing", "pending", "conflict", "offline", "unknown", "syncing", "error"]) {
        const other = describe({ ...game, state }, now);
        assert.notEqual(other.color, fresh.color);
        assert.match(other.details, /Deck/);
    }
});

function steamPage() {
    const { window, document } = parseHTML('<html><body><section id="hero"></section><button id="play">Play</button><div class="stats"></div></body></html>');
    window.name = "SP Desktop_uid0";
    const stats = document.querySelector(".stats");
    stats.getClientRects = () => [{ width: 300 }];
    return { window, document, stats };
}

test("require one visible play-bar host and one unambiguous ID", () => {
    const { document, stats } = steamPage();
    const classes = { GameStatsSection: "stats" };
    assert.equal(findAnchor(document, classes), stats);
    assert.equal(currentApp(stats, () => undefined), undefined);
    const inspect = () => ({ return: { memoizedProps: { overview: { appid: -1 } } } });
    assert.equal(currentApp(stats, inspect), entry.appId);
    stats.dataset.appid = "123";
    assert.equal(currentApp(stats, inspect), undefined);
    assert.equal(currentApp(stats, () => { throw Error("no fiber"); }), "123");
    const other = stats.cloneNode(true);
    other.getClientRects = stats.getClientRects;
    document.body.append(other);
    assert.equal(findAnchor(document, classes), undefined);
});

test("packaged Lua reads only the two fixed files, rejects large files and links, and closes handles", () => {
    const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;
    const state = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(state);
    const code = [
        "local base, ready, result, linked, closed = 'C:/Local', false, 'snapshot', '', 0",
        "package.loaded.millennium = { ready = function() ready = true end }",
        "package.loaded.utils = { getenv = function(name) assert(name == 'LOCALAPPDATA'); return base end }",
        "package.loaded.fs = { is_directory = function() return true end, is_file = function() return true end, is_symlink = function(p) return p==linked end }",
        'local dir = [[C:/Local\\Carryover]]',
        'local status, session = dir..[[\\steam-status.json]], dir..[[\\steam-session.json]]',
        "io.open = function(path, mode)",
        '    assert((path == status or path == session) and mode == "rb")',
        "    return {read = function(self,n) assert(n==(path==session and 16385 or 524289)); return result end, close = function() closed = closed+1 end}",
        "end",
        "local plugin = (function()",
        compiled("backend:backend/main.lua"),
        "end)()",
        "plugin.on_load(); assert(ready)",
        "assert(readCarryoverStatus('other') == 'snapshot' and closed == 1)",
        "linked = status; assert(readCarryoverStatus() == '' and closed == 1)",
        "linked = ''; result = string.rep('a',524289); assert(readCarryoverStatus() == '' and closed == 2)",
        "result = 'progress'; assert(readSteamSession('other') == 'progress' and closed == 3)",
        "linked = session; assert(readSteamSession() == '' and closed == 3)",
        "linked = dir; assert(readSteamSession() == '' and readCarryoverStatus() == '' and closed == 3)",
        "linked = ''; result = string.rep('a',16385); assert(readSteamSession() == '' and closed == 4)",
        "base = nil; assert(readCarryoverStatus() == '' and readSteamSession() == '' and closed == 4)",
    ].join("\n");
    if (lauxlib.luaL_dostring(state, to_luastring(code)) !== lua.LUA_OK) assert.fail(to_jsstring(lua.lua_tostring(state, -1)));
    lua.lua_close(state);
});

test("the compiled Starlight frontend mounts only on matching games, preserves Steam controls and cleans up", async () => {
    const { document, stats, window: desktop } = steamPage();
    const intervals = new Map();
    const jsx = (type, props) => ({ type, props });
    let raw = report({ ...entry, detail: "<b>local text</b>" });
    let live = "";
    let reads = 0;
    const registry = {
        definePlugin: fn => fn, findSP: () => desktop, playSectionClasses: { GameStatsSection: "stats" },
        ffi: (plugin, name) => {
            assert.equal(plugin, "io.carryover.status");
            if (name === "readSteamSession") return async () => { reads++; return live; };
            if (name === "answerSteamSession") return async () => { assert.fail("unexpected answer"); };
            assert.equal(name, "readCarryoverStatus");
            return async () => raw;
        },
    };
    const window = { MILLENNIUM_API: registry, SP_JSX_FACTORY: { jsx, jsxs: jsx }, SP_REACT: {
        useEffect() {}, useState: value => [value, () => {}],
    }};
    const runtime = {
        window, MILLENNIUM_BACKEND_IPC: { postMessage() {} },
        setInterval(fn, delay) { intervals.set(delay, fn); return delay; },
        clearInterval(handle) { intervals.delete(handle); },
        setTimeout, clearTimeout, console,
    };
    stats.dataset.appid = "123";
    await runInNewContext(compiled("frontend:bundle.js"), runtime);
    await new Promise(resolve => setImmediate(resolve));
    const plugin = window.MILLENNIUM_SIDEBAR_NAVIGATION_PANELS["io.carryover.status"];
    const badge = () => document.querySelector("[data-carryover]");
    assert.ok(plugin.content);
    assert.equal(plugin.content.type().type, "section");
    assert.equal(badge(), null);
    await intervals.get(750)();
    assert.equal(reads, 1, "launch decisions must work independently of the visible page");
    stats.dataset.appid = "-1";
    await intervals.get(750)();
    const button = badge();
    assert.match(button.textContent, /CLOUD STATUSUp to date/);
    const path = button.querySelector("svg path");
    const syncedIcon = path.getAttribute("d");
    assert.equal(button.querySelector("svg").getAttribute("fill-rule"), "evenodd");
    assert.equal(document.getElementById("hero").childNodes.length, 0);
    assert.equal(document.getElementById("play").outerHTML, '<button id="play">Play</button>');
    button.getBoundingClientRect = () => ({ left: 100, bottom: 140 });
    button.click();
    const panel = document.querySelector('[role="tooltip"]');
    assert.ok(panel);
    assert.equal(panel.querySelector("b"), null);
    assert.match(panel.textContent, /<b>local text<\/b>/);
    const session = (state, detail) => JSON.stringify({ state, detail, updatedAt: stamp, appId: entry.appId });
    live = session("syncing", "Checking cloud saves…");
    await intervals.get(750)();
    assert.match(button.textContent, /Checking saves…/);
    assert.notEqual(path.getAttribute("d"), syncedIcon);
    assert.match(panel.textContent, /Checking cloud saves…/);
    assert.doesNotMatch(panel.textContent, /Last upload/);
    live = session("playing", "Saves will sync when the game closes.");
    await intervals.get(750)();
    assert.match(button.textContent, /Playing/);
    live = session("syncing", "Uploading saves…");
    await intervals.get(750)();
    assert.match(button.textContent, /Uploading…/);
    live = session("error", "Could not sync.");
    await intervals.get(750)();
    assert.match(button.textContent, /Sync error/);
    assert.equal(document.getElementById("play").outerHTML, '<button id="play">Play</button>');
    live = "";
    await intervals.get(750)();
    assert.match(button.textContent, /Up to date/);
    assert.equal(path.getAttribute("d"), syncedIcon);
    button.onkeydown({ key: "Escape", stopPropagation() {} });
    assert.equal(panel.isConnected, false);
    raw = JSON.parse(report({ ...entry, state: "conflict" })); // Millennium v3.10.0
    await intervals.get(5000)();
    assert.equal(badge(), button);
    assert.match(button.textContent, /Save conflict/);
    stats.dataset.appid = "234";
    intervals.get(750)();
    assert.equal(badge(), null);
    stats.dataset.appid = "-1";
    intervals.get(750)();
    badge().click();
    plugin.onDismount();
    assert.equal(badge(), null);
    assert.equal(document.querySelector('[role="tooltip"]'), null);
    assert.equal(intervals.size, 0);
});
