import { definePlugin, findClassModule, findSP, getReactInstance, playSectionClasses, Router } from "millennium";
import { useEffect, useState } from "react";
import { currentApp, findAnchor, findPlayStats, mountBadge, type PlayClasses } from "./library.ts";
import { decisionFor } from "./decision.ts";
import { decisionHost } from "./dialog.tsx";
import { cloudPath } from "./cloud.ts";
import type { DesktopGame } from "./session.ts";
import { decode, type Game, type Snapshot } from "./status.ts";
import { decodeSession, desktopView, duringSession, type Session } from "./session.ts";

const Icon = ({ game, stale }: { game?: DesktopGame; stale?: boolean }) => (
    <svg width="20" height="20" viewBox="0 0 32 32" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d={cloudPath(game, stale)} />
    </svg>
);

// Some Millennium versions parse JSON-looking Lua strings in lua_evaluate,
// even for a string-typed FFI. Keep the shared decoders strict in either case.
function reportText(value: unknown): string {
    if (typeof value === "string") return value;
    return value && typeof value === "object" ? JSON.stringify(value) : "";
}

function desktop() {
    const store = (window.SteamUIStore as { WindowStore?: typeof Router.WindowStore } | undefined)?.WindowStore
        ?? Router?.WindowStore;
    const windows = store?.SteamUIWindows?.map(item => item.BrowserWindow) ?? [];
    try { windows.push(findSP()); } catch { /* Steam may still be starting. */ }
    return windows.find(win => win && !win.closed && /^SP Desktop(?:_uid\d+)?$/.test(win.name))
        ?? windows.find(win => win && !win.closed && !/gamepad|BPM|overlay|LoginWindow|Friends/i.test(win.name)
            && win.document?.body && !win.document.body.matches(".GamepadUI, .BasicUI"));
}

function inspect(node: HTMLElement): unknown {
    try {
        const fiber = getReactInstance?.(node);
        if (fiber?.memoizedProps) return fiber;
    } catch { /* A Steam update can temporarily remove Millennium's mapping. */ }
    // Current React builds also keep the committed props on the host element.
    // Only read the Play row. Never replace Steam's React children or handlers.
    const keys = Object.keys(node);
    const key = keys.find(k => k.startsWith("__reactFiber$"));
    if (key) return Reflect.get(node, key);
    const props = keys.find(k => k.startsWith("__reactProps$"));
    if (props) return { memoizedProps: Reflect.get(node, props) };
}

type ActiveSession = Session & { decisionUntil?: number };
function shownGame(game: Game, session: ActiveSession | undefined, now: number) {
    // A background check can't dismiss an outstanding launch decision.
    const waiting = session?.appId === game.appId && (session.decisionUntil ?? 0) > now;
    return duringSession(waiting ? { ...game, checked: session.checked } : game, session, now);
}

export default definePlugin(() => {
    let snapshot: Snapshot = { games: [], message: "Reading Carryover status…" };
    let session: ActiveSession | undefined;
    let badge: ReturnType<typeof mountBadge> | undefined;
    let disposed = false;
    let reading = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let readingSession = false;
    let sessionTimeout: ReturnType<typeof setTimeout> | undefined;
    const listeners = new Set<() => void>();
    const decisions = decisionHost(async (id, answer) => backend.answerSteamSession(id, answer));
    let mapped: PlayClasses | undefined;
    let retryMapping = 0;
    let retryFallback = 0;
    let diagnostic = "";

    function refreshBadge() {
        if (disposed) return;
        let hasDesktop = false, found = false, resolved = false, matched = false, mounted = false;
        let issue = "";
        try {
            const doc = snapshot.games.length ? desktop()?.document : undefined;
            hasDesktop = !!doc;
            if (doc) {
                const now = Date.now();
                if (!mapped && now >= retryMapping) {
                    retryMapping = now + 30_000;
                    try {
                        mapped = playSectionClasses?.GameStatsSection ? playSectionClasses
                            : findClassModule?.(m => !!(m?.GameStatsSection && m?.PlayBar)) || undefined;
                    } catch { /* The semantic fallback below also works without class maps. */ }
                }
                let anchor = mapped && findAnchor(doc, mapped);
                if (!anchor && !doc.hidden) {
                    if (badge?.anchor.isConnected && badge.anchor.ownerDocument === doc &&
                        badge.anchor.getClientRects().length && currentApp(badge.anchor, inspect) === badge.app &&
                        now < retryFallback) anchor = badge.anchor;
                    else if (now >= retryFallback) {
                        retryFallback = now + 2_000;
                        anchor = findPlayStats(doc, inspect);
                    } else if (!badge) { issue = "deferred"; return; }
                }
                const id = anchor && currentApp(anchor, inspect);
                const game = id && snapshot.games.find(g => g.appId === id);
                found = !!anchor;
                resolved = !!id;
                matched = !!game;
                if (anchor && game) {
                    if (!badge || badge.anchor !== anchor || badge.app !== id || !badge.button.isConnected) {
                        badge?.remove();
                        badge = mountBadge(anchor, game.appId, mapped);
                    }
                    badge.update(shownGame(game, session, now), now);
                    mounted = badge.button.isConnected;
                    return;
                }
            }
        } catch { issue = " unsupported"; }
        finally {
            const next = "snapshot=" + (snapshot.games.length ? "paired" : "missing") +
                " desktop=" + Number(hasDesktop) + " map=" + Number(!!mapped) + " anchor=" + Number(found) +
                " id=" + Number(resolved) + " match=" + Number(matched) + " mounted=" + Number(mounted) + issue;
            if (issue !== "deferred" && diagnostic !== next) {
                diagnostic = next;
                console.info("[Carryover] " + next);
            }
        }
        badge?.remove();
        badge = undefined;
    }

    function publish(raw: string) {
        if (disposed) return;
        snapshot = decode(raw);
        refreshBadge();
        listeners.forEach(update => update());
    }

    async function refresh() {
        if (reading || disposed) return;
        reading = true;
        // A stuck IPC request must not freeze the last successful report.
        try {
            publish(reportText(await Promise.race([
                backend.readCarryoverStatus(),
                new Promise<string>(resolve => { timeout = setTimeout(() => resolve(""), 8_000); }),
            ])));
        } catch { publish(""); }
        finally {
            clearTimeout(timeout);
            reading = false;
        }
    }

    // A launch can start from Home, the tray, or another Library page. Prompt
    // handling is independent of badge discovery and never hooks Play.
    async function refreshSession() {
        if (readingSession || disposed) return;
        if (!snapshot.games.length) { decisions.close(); session = undefined; return; }
        readingSession = true;
        let raw = "";
        try {
            raw = reportText(await Promise.race([
                backend.readSteamSession(),
                new Promise<string>(resolve => { sessionTimeout = setTimeout(() => resolve(""), 3_000); }),
            ]));
        } catch { /* The older wrapper has no session file. */ }
        finally {
            clearTimeout(sessionTimeout);
            readingSession = false;
        }
        if (disposed) return;
        const decision = decisionFor(raw, snapshot.games, Date.now());
        try { decisions.sync(decision, decision && desktop()); } catch { decisions.close(); }
        const next = decodeSession(raw);
        if (next?.checked === session?.checked && next?.appId === session?.appId &&
            next?.state === session?.state && next?.detail === session?.detail) return;
        session = next && decision ? { ...next, decisionUntil: decision.expiresAt } : next;
        refreshBadge();
        listeners.forEach(update => update());
    }

    function Settings() {
        const [report, setReport] = useState({ ...snapshot, session });
        useEffect(() => {
            const update = () => setReport({ ...snapshot, session });
            listeners.add(update);
            update();
            void refresh();
            void refreshSession();
            return () => { listeners.delete(update); };
        }, []);
        return (
            <section aria-label="Carryover save status" style={{ padding: 12, color: "#d7e2ee", lineHeight: 1.5 }}>
                <h3 style={{ margin: "0 0 6px" }}>Paired saves</h3>
                <div style={{ color: "#adbdce" }}>Select a game to see its last save check.</div>
                {report.games.length > 0 && <small style={{ color: "#adbdce" }}>
                    {badge?.button.isConnected ? "Cloud status is visible in the Library." :
                        "Waiting for a paired Library page with a supported Play bar."}
                </small>}
                {report.message && <p role="status">{report.message}</p>}
                {report.games.map(game => {
                    const now = Date.now();
                    const active = shownGame(game, report.session, now);
                    const view = desktopView(active, now);
                    return (
                        <details key={game.appId} style={{ marginTop: 10, padding: 12, background: "#ffffff0c", borderRadius: 4 }}>
                            <summary style={{ cursor: "pointer", overflowWrap: "anywhere" }}>
                                <span style={{ color: view.color, display: "inline-flex", gap: 6, alignItems: "center", float: "right", marginLeft: 8 }}>
                                    <Icon game={active} stale={view.stale} />{view.stale ? "Check status" : view.label}
                                </span>
                                {game.name}
                            </summary>
                            <div style={{ whiteSpace: "pre-line", overflowWrap: "anywhere", marginTop: 8, clear: "both" }}>
                                {view.stale && view.label + "\n"}{view.details}
                            </div>
                        </details>
                    );
                })}
            </section>
        );
    }

    void refresh();
    const poll = setInterval(refresh, 5_000);
    const page = setInterval(() => {
        refreshBadge();
        return refreshSession();
    }, 750);
    return {
        title: "Carryover",
        icon: <Icon />,
        content: <Settings />,
        onDismount() {
            disposed = true;
            clearTimeout(timeout);
            clearTimeout(sessionTimeout);
            clearInterval(poll);
            clearInterval(page);
            listeners.clear();
            decisions.close();
            badge?.remove();
        },
    };
});
