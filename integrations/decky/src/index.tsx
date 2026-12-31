import { callable, definePlugin, useQuickAccessVisible } from "@decky/api";
import {
    basicAppDetailsSectionStylerClasses, ButtonItem, findClassModule, getReactInstance, PanelSection,
    PanelSectionRow, playSectionClasses, Router, staticClasses,
} from "@decky/ui";
import { useEffect, useState } from "react";
import { decode, describe, type Game, type Snapshot } from "../../millennium/frontend/status.ts";
import { iconPath, libraryBadge, routeId } from "./library.ts";

const readStatus = callable<[], string>("read_status");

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
    return <svg width="1.32em" height="1.32em" viewBox="0 0 24 24" aria-hidden="true" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
        <path d={iconPath(game, stale)} />
    </svg>;
}

function GameRow({ game }: { game: Game }) {
    const [open, setOpen] = useState(false);
    const view = describe(game, Date.now());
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
            badge.show(page.doc, layouts, node => getReactInstance?.(node), game, Date.now());
        } catch {
            pageId = undefined;
            badge.clear(); // Unsupported client layouts still have Quick Access.
        }
    }

    function publish(raw: string) {
        if (disposed) return;
        snapshot = decode(raw);
        if (!raw) snapshot.message = "No local report. Check the Carryover status service on your Deck.";
        reconcile();
        listeners.forEach(update => update(snapshot));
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

    function QuickAccess() {
        const visible = useQuickAccessVisible();
        const [report, setReport] = useState(snapshot);
        useEffect(() => {
            if (!visible) return;
            listeners.add(setReport);
            setReport(snapshot);
            void refresh();
            return () => { listeners.delete(setReport); };
        }, [visible]);
        return <PanelSection title="Paired saves">
            {report.message && <PanelSectionRow><p role="status">{report.message}</p></PanelSectionRow>}
            {report.games.map(game => <GameRow key={game.appId} game={game} />)}
        </PanelSection>;
    }

    reconcile();
    // Avoid background Python IPC when the Deck is in a game or on Home.
    const statusTick = setInterval(() => (pageId || listeners.size) ? refresh() : undefined, 5_000);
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
            clearTimeout(timeout);
            listeners.clear();
            badge.clear();
            unsubscribe?.();
        },
    };
});
