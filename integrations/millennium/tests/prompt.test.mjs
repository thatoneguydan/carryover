import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import fengari from "fengari";

const compiled = section => execFileSync(process.execPath, [
    "node_modules/@steambrew/starlight/bin/starlight.js",
    "--if", "dist/io.carryover.status.star", "-q", section,
], { encoding: "utf8" });

const uuid = n => "fcd90986-7217-416e-b4e4-75c43cde1fd" + n;
const iso = ms => new Date(Date.now() + ms).toISOString();

test("packaged Lua answers only an active, approved and unexpired prompt via a single fixed filename", () => {
    const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;
    const L = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(L);
    const code = [
        "local dir = [[C:/Local\\Carryover]]",
        "local id = '" + uuid(1) + "'",
        "local status, session = dir..[[\\steam-status.json]], dir..[[\\steam-session.json]]",
        "local answer = dir..[[\\steam-answer-]]..id..'.txt'",
        "local temp = answer..'.safe.tmp'",
        "local linked, writes, files = '', 0, {[status]='report', [session]='session'}",
        "local report = {version=1, games={{appId='4294967295', gameId='test'}}}",
        // Fengari prints a literal ! for the Lua UTC prefix. Supply fixed UTC
        // timestamps so this test has no dependency on the runner's timezone.
        "local stamps={" + [-200, -90, -1, 0, 5, 120, 122].map(s =>
            "[" + s + "]='" + new Date(1782806400000 + s*1000).toISOString().slice(0, 19) + "'").join(",") + "}",
        "os.time=function() return 0 end",
        "os.date=function(fmt,t) assert(fmt=='!%Y-%m-%dT%H:%M:%S');return assert(stamps[t]) end",
        "local function at(sec) return os.date('!%Y-%m-%dT%H:%M:%S',os.time()+sec)..'.123456789Z' end",
        "local p = {id=id, kind='lock', beforePlay=true, expiresAt=at(120)}",
        "local active = {prompt=p, appId='4294967295',state='pending',updatedAt=at(0)}",
        "package.loaded.millennium = { ready = function() end }",
        "package.loaded.utils = { getenv = function() return 'C:/Local' end, uuid = function() return 'safe' end }",
        "package.loaded.json = { decode = function(s) if s=='report' then return report end; if s=='session' then return active end; error('bad json') end }",
        "package.loaded.fs = { is_directory=function(path) return path==dir end,",
        "  is_file=function(path) return files[path]~=nil end, is_symlink=function(path) return path==linked end,",
        "  exists=function(path) return files[path]~=nil end, remove=function(path) assert(path==temp);files[path]=nil end,",
        "  rename=function(src,dst) assert(src==temp and dst==answer);files[dst]=files[src];files[src]=nil;return true end }",
        "local change = false",
        "io.open=function(path,mode)",
        " if mode=='rb' then assert(path==status or path==session); return {read=function() return files[path] end,close=function() return true end} end",
        " assert(mode=='wb' and path==temp);writes=writes+1",
        " return {write=function(_,s) files[path]=s;return true end,close=function() if change then active.prompt=nil end; return true end}",
        "end",
        "local plugin = (function()",
        compiled("backend:backend/main.lua"),
        "end)()",
        "assert(not answerSteamSession('../bad','yes'))",
        "assert(not answerSteamSession(id,'local') and not answerSteamSession(id,'yes\\n'))",
        "for _,link in ipairs({dir,answer,temp,session,status}) do linked=link;assert(not answerSteamSession(id,'yes')) end",
        "linked='';p.expiresAt=at(-1);assert(not answerSteamSession(id,'yes'));p.expiresAt=at(120)",
        "active.updatedAt=at(-200);assert(not answerSteamSession(id,'yes'));active.updatedAt=at(0)",
        "report.games[2]=report.games[1];assert(not answerSteamSession(id,'yes'));report.games[2]=nil",
        "report.games[1].appId='1';assert(not answerSteamSession(id,'yes'));report.games[1].appId='4294967295'",
        "assert(writes==0 and answerSteamSession(id,'no') and files[answer]=='no')",
        "assert(not answerSteamSession(id,'yes') and files[answer]=='no');files[answer]=nil",
        "p.kind='conflict';active.state='conflict';p.beforePlay=false",
        "assert(not answerSteamSession(id,'yes'));assert(answerSteamSession(id,'cloud') and files[answer]=='cloud');files[answer]=nil",
        "change=true;assert(not answerSteamSession(id,'local') and not files[answer] and not files[temp])",
    ].join("\n");
    if (lauxlib.luaL_dostring(L, to_luastring(code)) !== lua.LUA_OK) assert.fail(to_jsstring(lua.lua_tostring(L, -1)));
    lua.lua_close(L);
});

async function start(native = true) {
    const { document, window: desktop } = parseHTML('<html><body><div id="home"></div></body></html>');
    desktop.name = "SP Desktop_uid0";
    const timers = new Map(), modals = [], answers = [];
    const jsx = (type, props) => ({ type, props });
    const game = { appId: "4294967295", gameId: "test", name: "Paired game", checkedAt: iso(0), state: "synced" };
    let raw = "";
    const registry = {
        definePlugin: fn => fn, findSP: () => desktop,
        ffi: (_, name) => ({
            // The v3.10.0 IPC bridge returns parsed objects for JSON strings.
            readCarryoverStatus: async () => ({ version: 1, games: [game], updatedAt: iso(0) }),
            readSteamSession: async () => raw && JSON.parse(raw),
            answerSteamSession: async (...args) => { answers.push(args); return true; },
        })[name],
        ...native && {
            ConfirmModal: () => {}, DialogButton: () => {},
            showModal(element, parent, options) {
                const modal = { element, parent, options, closed: false,
                    Close() { modal.closed = true; options.fnOnClose(); },
                    Update(next) { modal.element = next; },
                };
                modals.push(modal);
                return modal;
            },
        },
    };
    const window = { MILLENNIUM_API: registry, SP_JSX_FACTORY: { jsx, jsxs: jsx },
        SP_REACT: { useEffect() {}, useState: v => {
            const current = modals.at(-1);
            return [current?.choice ?? v, value => { current.choice = value; }];
        } } };
    const runtime = { window, MILLENNIUM_BACKEND_IPC: { postMessage() {} }, setTimeout, clearTimeout, console,
        setInterval(fn, delay) { timers.set(delay, fn); return delay; }, clearInterval(handle) { timers.delete(handle); },
    };
    await runInNewContext(compiled("frontend:bundle.js"), runtime);
    await new Promise(resolve => setImmediate(resolve));
    const plugin = window.MILLENNIUM_SIDEBAR_NAVIGATION_PANELS["io.carryover.status"];
    const show = async (n, kind = "lock", beforePlay = true, appId = game.appId) => {
        raw = n ? JSON.stringify({ appId, state: kind === "lock" ? "pending" : kind === "conflict" ? "conflict" : "error",
            updatedAt: iso(0), prompt: { id: uuid(n), kind, beforePlay, expiresAt: iso(119_000), device:"steamdeck" } }) : "";
        await timers.get(750)();
        return modals.at(-1);
    };
    return { show, document, modals, answers, desktop, plugin, timers, game };
}

function view(modal) {
    const panel = modal.element.props.children.props.children;
    return panel.type(panel.props).props.children;
}
const buttons = modal => [view(modal)[2].props.children].flat();
test("Steam decisions work off the Library route, never pop out, close safely and confirm replacements", async t => {
    const { show, modals, answers, desktop, plugin } = await start();
    t.after(() => plugin.onDismount());
    await show(1, "lock", true, "110");
    assert.equal(modals.length, 0);
    const lock = await show(1);
    assert.equal(lock.parent, desktop);
    assert.equal(lock.options.bNeverPopOut, true);
    assert.equal(lock.options.bForcePopOut, false);
    assert.match(view(lock)[1].props.children, /still be running on Steam Deck/);
    await show(1);
    assert.equal(modals.length, 1);
    lock.element.props.onEscKeypress();
    assert.deepEqual(answers, [[uuid(1), "no"]]);
    await show(1);
    assert.equal(modals.length, 1);
    const conflict = await show(2, "conflict", false);
    const choice = buttons(conflict)[1];
    choice.props.onClick();
    assert.equal(answers.length, 1);
    assert.equal(buttons(conflict)[0].props.children, "Replace local save");
    buttons(conflict)[0].props.onClick();
    assert.deepEqual(answers.at(-1), [uuid(2), "cloud"]);
    const error = await show(3, "syncError");
    error.options.fnOnClose();
    assert.deepEqual(answers.at(-1), [uuid(3), "no"]);
    const prior = await show(4);
    await show(0);
    buttons(prior)[0].props.onClick();
    assert.equal(answers.length, 3);
    const launch = await show(5);
    buttons(launch)[0].props.onClick();
    assert.deepEqual(answers.at(-1), [uuid(5), "yes"]);
    const silent = await show(6);
    const ref = silent.element.props.children.props.ref;
    ref({});
    ref(null);
    await new Promise(resolve => setTimeout(resolve, 8));
    assert.deepEqual(answers.at(-1), [uuid(6), "no"]);
    silent.options.fnOnClose();
    assert.equal(answers.filter(([id]) => id === uuid(6)).length, 1);
    const confirmation = await show(7, "conflict");
    const oldRef = confirmation.element.props.children.props.ref;
    oldRef({});
    buttons(confirmation)[0].props.onClick();
    assert.equal(buttons(confirmation)[0].props.children, "Replace cloud save");
    await new Promise(resolve => setTimeout(resolve, 8));
    assert.equal(answers.at(-1)[0], uuid(6));
    confirmation.element.props.closeModal();
    assert.deepEqual(answers.at(-1), [uuid(7), "skip"]);
});

test("an older Steam layout still gets an in-document decision, with a safe default", async t => {
    const { show, document, answers, plugin } = await start(false);
    t.after(() => plugin.onDismount());
    await show(1, "conflict");
    const dialog = document.querySelector("dialog");
    assert.equal(dialog.querySelector("button").textContent, "Cancel launch");
    dialog.querySelector("button").click();
    assert.deepEqual(answers, [[uuid(1), "skip"]]);
    assert.equal(dialog.isConnected, false);
});
