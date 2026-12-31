import { currentApp } from "../../millennium/frontend/library.ts";
import { appId, describe, deviceName, type Game } from "../../millennium/frontend/status.ts";

type Layout = Partial<Record<"ActionRow" | "AppButtons" | "AppActionButton" | "ActionButtonAndStatusPanel" |
    "GameStatsSection" | "StatusAndStats", string>>;

// The gamepad window uses in-memory history, so its URL alone is insufficient.
export function routeId(path: string): string | undefined {
    return appId(/^\/(?:library\/app|games\/details)\/(-?\d+)(?:[/?#]|$)/.exec(path)?.[1]);
}

export function anchorFor(doc: Document, layouts: Layout[]) {
    if (doc.hidden || !doc.body) return;
    // Use Decky's class maps, including live mappings when Steam changes hashes.
    // On an action row, stay outside both control groups.
    for (const key of ["ActionRow", "GameStatsSection", "StatusAndStats", "ActionButtonAndStatusPanel"] as const) {
        const visible = new Set<HTMLElement>();
        for (const layout of layouts) {
            const name = layout?.[key];
            if (!name) continue;
            for (const node of Array.from(doc.getElementsByClassName(name))) {
                if (node.getClientRects().length && !node.closest('button,a,[role="button"],[aria-hidden="true"]')) {
                    visible.add(node as HTMLElement);
                }
            }
        }
        if (visible.size > 1) return;
        const [anchor] = visible;
        if (!anchor) continue;
        const before = key === "ActionRow" ? Array.from(anchor.children).find(child =>
            layouts.some(({ AppButtons }) => AppButtons && AppButtons.split(" ").every(name => child.classList.contains(name)))) : null;
        return { anchor, before: before ?? null };
    }
    // A renamed row can still be identified by its two direct control groups.
    // Never search by translated Play text or modify either button.
    const candidates = new Set<Element>();
    for (const { AppActionButton, AppButtons } of layouts) {
        if (!AppActionButton || !AppButtons) continue;
        for (const controls of Array.from(doc.getElementsByClassName(AppButtons))) {
            const row = controls.parentElement;
            if (!row || !row.getClientRects().length || row.closest('button,a,[role="button"],[aria-hidden="true"]')) continue;
            const play = row.getElementsByClassName(AppActionButton);
            if (play.length === 1 && !controls.contains(play[0])) candidates.add(controls);
        }
    }
    if (candidates.size === 1) {
        const [before] = candidates;
        return { anchor: before.parentElement!, before };
    }
}

const cloud = "M6 18a4.5 4.5 0 0 1-.4-9 6.5 6.5 0 0 1 12.5-1.6A5.4 5.4 0 0 1 19 18";
export function iconPath(game?: Game, stale = false) {
    if (stale || game?.state === "unknown" || game?.state === "offline") return cloud + " M12 11v4l2 1";
    if (game?.state === "synced") return cloud + " M8 15l3 3 5-6";
    if (game && ["error", "conflict", "pending"].includes(game.state)) return cloud + " M12 11v3.5 M12 18v.1";
    return cloud + " M9 14l3-3 3 3 M12 11v9";
}

function mount(host: HTMLElement, before: Element | null, id: string) {
    const doc = host.ownerDocument;
    const badge = doc.createElement("span");
    badge.dataset.carryover = id;
    badge.setAttribute("role", "img");
    badge.style.cssText = "display:flex;align-self:center;align-items:center;gap:7px;margin:0 10px;" +
        "pointer-events:none;flex:0 1 auto;min-width:0;max-width:165px;overflow:hidden;line-height:1.2";
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.style.cssText = "flex:none;width:23px;height:23px;fill:none;stroke:currentColor;" +
        "stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round";
    const path = doc.createElementNS(ns, "path");
    svg.append(path);
    const text = doc.createElement("span");
    text.style.minWidth = "0";
    const top = doc.createElement("span");
    const bottom = doc.createElement("span");
    const fit = "display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    top.style.cssText = fit + "color:#adbdcb;font-size:11px;letter-spacing:.55px;font-weight:600;text-transform:uppercase";
    bottom.style.cssText = fit + "font-size:14px;font-weight:500";
    text.append(top, bottom);
    badge.append(svg, text);
    host.insertBefore(badge, before);
    let previous = "";
    return {
        badge,
        update(game: Game, now: number) {
            const view = describe(game, now);
            const description = ["Carryover", game.name, view.label, view.details].join(". ");
            if (previous === description) return;
            previous = description;
            badge.setAttribute("aria-label", description);
            badge.style.color = view.color;
            path.setAttribute("d", iconPath(game, view.stale));
            const active = !view.stale && (game.state === "playing" || game.state === "pending");
            top.textContent = active && game.device ? "Carryover · " + deviceName(game.device) : "Carryover";
            bottom.textContent = view.stale ? "Check status" : view.shortLabel;
        },
    };
}

export function libraryBadge() {
    let mounted: ReturnType<typeof mount> | undefined;
    const clear = () => {
        mounted?.badge.remove();
        mounted = undefined;
    };
    return {
        clear,
        show(doc: Document, layouts: Layout[], inspect: (node: HTMLElement) => unknown, game: Game, now: number) {
            const target = anchorFor(doc, layouts);
            // Require DOM or React evidence matching the route. A route can change
            // before the old page leaves the screen.
            if (!target || currentApp(target.anchor, inspect) !== game.appId) return clear();
            if (!mounted || mounted.badge.parentElement !== target.anchor || mounted.badge.dataset.carryover !== game.appId) {
                clear();
                mounted = mount(target.anchor, target.before, game.appId);
            }
            mounted.update(game, now);
        },
    };
}
