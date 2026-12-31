import { definePlugin, findClassModule, findSP, getReactInstance, playSectionClasses, Router } from "millennium";
import { useEffect, useState } from "react";
import { currentApp, findAnchor, mountBadge } from "./library.ts";
import { decode, describe, type Snapshot } from "./status.ts";

const Icon = () => (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M7 18a5 5 0 0 1-.4-10 6.3 6.3 0 0 1 12 1 4.6 4.6 0 0 1-.2 9" />
        <path d="m9 15 3-3 3 3m-3-3v9" />
    </svg>
);

function desktop() {
    const windows = Router?.WindowStore?.SteamUIWindows?.map(item => item.BrowserWindow) ?? [];
    try { windows.push(findSP()); } catch { /* Steam may still be starting. */ }
    return windows.find(win => win && !win.closed && /^SP Desktop(?:_uid\d+)?$/.test(win.name))
        ?? windows.find(win => win && !win.closed && !/gamepad|BPM|overlay/i.test(win.name)
            && win.document?.body && !win.document.body.classList.contains("GamepadUI"));
}

export default definePlugin(() => {
    let snapshot: Snapshot = { games: [], message: "Reading Carryover status…" };
    let badge: ReturnType<typeof mountBadge> | undefined;
    let disposed = false;
    let reading = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const listeners = new Set<() => void>();

    function refreshBadge() {
        if (disposed) return;
        try {
            const doc = snapshot.games.length ? desktop()?.document : undefined;
            if (doc) {
                const classes = playSectionClasses?.GameStatsSection ? playSectionClasses
                    : findClassModule(m => m?.GameStatsSection && m?.PlayBar);
                const anchor = classes && findAnchor(doc, classes);
                const id = anchor && currentApp(anchor, node => getReactInstance?.(node));
                const game = id && snapshot.games.find(g => g.appId === id);
                if (anchor && game) {
                    if (!badge || badge.anchor !== anchor || badge.app !== id || !badge.button.isConnected) {
                        badge?.remove();
                        badge = mountBadge(anchor, game.appId);
                    }
                    badge.update(game, Date.now());
                    return;
                }
            }
        } catch { /* An unsupported Steam layout must leave the game page alone. */ }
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
        // Never leave a fresh green badge on screen when IPC is unresponsive.
        timeout = setTimeout(() => publish(""), 10_000);
        let raw = "";
        try { raw = await backend.readCarryoverStatus(); } catch { /* No local report. */ }
        clearTimeout(timeout);
        reading = false;
        publish(raw);
    }

    function Settings() {
        const [report, setReport] = useState(snapshot);
        useEffect(() => {
            const update = () => setReport(snapshot);
            listeners.add(update);
            update();
            void refresh();
            return () => { listeners.delete(update); };
        }, []);
        return (
            <section aria-label="Carryover save status" style={{ padding: 12, color: "#d7e2ee", lineHeight: 1.5 }}>
                <h3 style={{ margin: "0 0 6px" }}>Paired games</h3>
                <div>Last check by Carryover. Select a game for details.</div>
                {report.message && <p role="status">{report.message}</p>}
                {report.games.map(game => {
                    const view = describe(game, Date.now());
                    return (
                        <details key={game.appId} style={{ marginTop: 10, padding: 12, background: "#ffffff0c", borderRadius: 4 }}>
                            <summary style={{ cursor: "pointer", overflowWrap: "anywhere" }}>
                                {game.name} <span style={{ color: view.color }}> · {view.label}</span>
                            </summary>
                            <div style={{ whiteSpace: "pre-line", overflowWrap: "anywhere", marginTop: 8 }}>{view.details}</div>
                        </details>
                    );
                })}
            </section>
        );
    }

    void refresh();
    // Read one small local file. No mutation observer on Steam's changing DOM.
    const poll = setInterval(refresh, 5_000);
    const page = setInterval(refreshBadge, 750);
    return {
        title: "Carryover",
        icon: <Icon />,
        content: <Settings />,
        onDismount() {
            disposed = true;
            clearTimeout(timeout);
            clearInterval(poll);
            clearInterval(page);
            listeners.clear();
            badge?.remove();
        },
    };
});
