import { callable, definePlugin, useQuickAccessVisible } from "@decky/api";
import {
    basicAppDetailsSectionStylerClasses, ButtonItem, findClassModule, getReactInstance, PanelSection,
    PanelSectionRow, playSectionClasses, Router, staticClasses,
} from "@decky/ui";
import { useEffect, useState } from "react";
import { decode, type Game, type Snapshot } from "../../millennium/frontend/status.ts";
import { cloudPath } from "../../millennium/frontend/cloud.ts";
import { decisionFor, type Answer } from "../../millennium/frontend/decision.ts";
import { decodeSession, duringSession, desktopView } from "../../millennium/frontend/session.ts";
import { libraryBadge, routeId } from "./library.ts";
import { dialogs } from "./dialog.tsx";

const readStatus = callable<[], string>("read_status");
const readSession = callable<[], string>("read_session");
const answer = callable<[string, string, Answer], boolean>("answer_prompt");

type History = {
    location?: { pathname?: string };
    listen?: (listener: () => void) => () => void;
};
function mainWindow() {
    const store = window.SteamUIStore?.WindowStore ?? Router?.WindowStore;
    const instance = store?.GamepadUIMainWindowInstance;
    const history = (instance as { m_history?: History } | undefined)?.m_history;
    return {
        doc: instance?.BrowserWindow?.document,
        path: history?.location?.pathname || instance?.m_locationPathname || "",
        history,
    };
}

function Icon({ game, stale }: { game?: Game; stale?: boolean }) {
    return <svg width="1.32em" height="1.32em" viewBox="0 0 32 32" aria-hidden="true" fill="currentColor" fillRule="evenodd">
        <path d={cloudPath(game, stale)} />
    </svg>;
}

function GameRow({ game }: { game: Game }) {
    const [open, setOpen] = useState(false);
    const view = desktopView(game, Date.now());
    return <PanelSectionRow>
        <ButtonItem layout="below" label={game.name} onClick={() => setOpen(!open)}
            description={open ? <div style={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>
                {view.stale && view.label + "\n"}{view.details}
            </div> : undefined}>
            <span aria-expanded={open} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ display: "flex", color: view.color }}><Icon game={game} stale={view.stale} /></span>
                <span style={{ flex: 1, textAlign: "left", whiteSpace: "normal", overflowWrap: "anywhere" }}>
                    {view.stale ? "Check status" : view.label}
                </span>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                    strokeWidth="2" aria-hidden="true" style={{ transform: open ? "rotate(180deg)" : undefined }}>
                    <path d="m3 6 5 5 5-5" />
                </svg>
            </span>
        </ButtonItem>
    </PanelSectionRow>;
}

export default definePlugin(() => {
    const badge = libraryBadge();
    const listeners = new Set<(snapshot: Snapshot) => void>();
    let snapshot: Snapshot = { games: [], message: "Reading save status…" };
    let history: History | undefined;
    let unsubscribe: (() => void) | undefined;
    let disposed = false;
    let reading = false;
    let pageId: string | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let sessionTimeout: ReturnType<typeof setTimeout> | undefined;
    let polling = false;
    let rawSession = "";
    let session: ReturnType<typeof decodeSession>;
    const prompts = dialogs(answer, notify);

    function report() {
        const now = Date.now();
        return { ...snapshot, games: snapshot.games.map(g => duringSession(g, session, now)) };
    }

    function notify() {
        if (listeners.size) {
            const latest = report();
            listeners.forEach(update => update(latest));
        }
    }

    function decisions() {
        const decision = decisionFor(rawSession, snapshot.games, Date.now());
        let parent: Window | undefined;
        if (decision) {
            try { parent = mainWindow().doc?.defaultView ?? undefined; }
            catch { /* Fall back to Decky's default Steam window. */ }
        }
        prompts.update(decision, parent);
    }

    // Steam remounts the row as artwork, metadata and CSS modules arrive. A
    // short, inexpensive fallback tick also handles replacement window objects.
    function reconcile() {
        if (disposed) return;
        try {
            const page = mainWindow();
            if (page.history !== history) {
                unsubscribe?.();
                history = page.history;
                unsubscribe = history?.listen?.(badge.clear);
            }
            const id = page.doc && !page.doc.hidden ? routeId(page.path) : undefined;
            if (pageId !== id) {
                pageId = id;
                if (id) void refresh();
            }
            const game = id && snapshot.games.find(g => g.appId === id);
            if (!page.doc || !game) return badge.clear();
            const layouts = [
                basicAppDetailsSectionStylerClasses, playSectionClasses,
                findClassModule?.(m => m.AppActionButton && m.AppButtons),
                findClassModule?.(m => m.PlayBar && m.GameStatsSection),
            ].filter(layout => !!layout);
            const now = Date.now();
            badge.show(page.doc, layouts, node => getReactInstance?.(node), duringSession(game, session, now), now);
        } catch {
            pageId = undefined;
            badge.clear(); // Unsupported client layouts still have Quick Access.
        }
    }

    function publish(raw: string) {
        if (disposed) return;
        snapshot = decode(raw);
        if (!raw) snapshot.message = "No local report. Check the Carryover status service on your Deck.";
        decisions();
        reconcile();
        notify();
    }
    async function refresh() {
        if (disposed || reading) return;
        reading = true;
        try {
            const result = await Promise.race([
                readStatus(),
                new Promise<string>(resolve => { timeout = setTimeout(() => resolve(""), 8_000); }),
            ]);
            publish(result);
        } catch {
            publish("");
        } finally {
            clearTimeout(timeout);
            reading = false;
        }
    }

    // Launch requests can arrive from Home, Recents or the launch overlay.
    // This reads one small local file. The background watcher owns all cloud I/O.
    async function poll() {
        if (disposed || polling) return;
        polling = true;
        try {
            const raw = await Promise.race([
                readSession().catch(() => ""),
                new Promise<string>(resolve => { sessionTimeout = setTimeout(() => resolve(""), 2_000); }),
            ]);
            if (disposed) return;
            if (raw === rawSession) {
                if (raw) decisions(); // Expire abandoned prompts even without a new heartbeat.
                return;
            }
            rawSession = raw;
            session = decodeSession(raw);
            // Re-read enrollment on every new request, including on Home where
            // the full report isn't otherwise read. An in-flight refresh will
            // also call decisions() after it publishes the new snapshot.
            if (session) return await refresh();
            decisions();
            reconcile();
            notify();
        } finally {
            clearTimeout(sessionTimeout);
            polling = false;
        }
    }

    function QuickAccess() {
        const visible = useQuickAccessVisible();
        const [current, setReport] = useState(report());
        useEffect(() => {
            if (!visible) return;
            listeners.add(setReport);
            setReport(report());
            void refresh();
            return () => { listeners.delete(setReport); };
        }, [visible]);
        return <PanelSection title="Paired saves">
            {prompts.panel()}
            {current.message && <PanelSectionRow><p role="status">{current.message}</p></PanelSectionRow>}
            {current.games.map(game => <GameRow key={game.appId} game={game} />)}
        </PanelSection>;
    }

    reconcile();
    void poll();
    const sessionTick = setInterval(poll, 750);
    const statusTick = setInterval(() => (pageId || listeners.size || rawSession.includes('"prompt"'))
        ? refresh() : undefined, 5_000);
    const pageTick = setInterval(reconcile, 900);
    return {
        name: "Carryover",
        titleView: <div className={staticClasses?.Title}>Carryover</div>,
        icon: <Icon />,
        content: <QuickAccess />,
        onDismount() {
            disposed = true;
            clearInterval(statusTick);
            clearInterval(pageTick);
            clearInterval(sessionTick);
            clearTimeout(sessionTimeout);
            clearTimeout(timeout);
            prompts.clear();
            listeners.clear();
            badge.clear();
            unsubscribe?.();
        },
    };
});
