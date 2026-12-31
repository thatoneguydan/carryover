import { appId, describe, type Game } from "./status.ts";

type Inspect = (node: HTMLElement) => unknown;
type Props = { overview?: { appid?: unknown }; appid?: unknown; appId?: unknown; appID?: unknown };
type Fiber = { return?: Fiber; memoizedProps?: Props; alternate?: Fiber; stateNode?: { current?: Fiber } };

// getReactInstance may point at React's previous commit. Only read the active
// tree. Do not modify React state, wrap Steam components or alter Play.
function activeProps(node: HTMLElement, inspect: Inspect): Props[] {
    let first: Fiber | undefined;
    try { first = inspect(node) as Fiber | undefined; } catch { return []; }
    if (first?.alternate) {
        let root = first;
        for (let i = 0; root.return && i < 100; i++) root = root.return;
        if (root.alternate && root.stateNode?.current === root.alternate) first = first.alternate;
    }
    const props: Props[] = [];
    for (let i = 0; first && i < 28; i++, first = first.return) {
        if (first.memoizedProps) props.push(first.memoizedProps);
    }
    return props;
}

export function currentApp(node: HTMLElement, inspect: Inspect): string | undefined {
    const ids = new Set<string>();
    const add = (v: unknown) => { const id = appId(v); if (id) ids.add(id); };
    const owner = node.closest("[data-appid],[data-app-id]");
    add(owner?.getAttribute("data-appid"));
    add(owner?.getAttribute("data-app-id"));
    for (const p of activeProps(node, inspect)) {
        add(p.overview?.appid);
        add(p.appid ?? p.appId ?? p.appID);
    }
    // During navigation an old route and a new game can briefly coexist.
    const url = node.ownerDocument.location?.href ?? "";
    add(url.match(/\/(?:games\/details|library\/app)\/(-?\d+)(?:[/?#]|$)/i)?.[1]);
    return ids.size === 1 ? ids.values().next().value : undefined;
}

export function findAnchor(doc: Document, classes: { GameStatsSection?: string; StatusAndStats?: string }) {
    if (doc.hidden || !doc.body || doc.body.classList.contains("GamepadUI")) return;
    for (const name of [classes.GameStatsSection, classes.StatusAndStats]) {
        if (!name) continue;
        const candidates = Array.from(doc.getElementsByClassName(name))
            .filter((node) => node.getClientRects().length > 0);
        if (candidates.length === 1) return candidates[0] as HTMLElement;
        if (candidates.length > 1) return;
    }
}

export function mountBadge(anchor: HTMLElement, app: string) {
    const doc = anchor.ownerDocument;
    const button = doc.createElement("button");
    button.type = "button";
    button.dataset.carryover = app;
    button.style.cssText = "display:flex;flex-direction:column;justify-content:center;align-items:flex-start;" +
        "font:inherit;cursor:pointer;min-width:0;max-width:168px;background:transparent;border:0;" +
        "padding:4px 8px;margin:0 4px;border-radius:3px;text-align:left;line-height:1.25";
    const heading = doc.createElement("span");
    const line = doc.createElement("span");
    heading.textContent = "CARRYOVER";
    const fit = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;";
    heading.style.cssText = fit + "color:#aebdca;font-size:11px;font-weight:600;letter-spacing:.5px";
    line.style.cssText = fit + "font-size:14px;font-weight:500";
    button.append(heading, line);

    const panel = doc.createElement("div");
    panel.id = "carryover-status-" + app;
    panel.setAttribute("role", "tooltip");
    panel.style.cssText = "position:fixed;z-index:10000;padding:12px 15px;border:1px solid #405267;" +
        "border-radius:4px;background:#1e2936;color:#d7e2ee;font:14px/1.5 'Motiva Sans',sans-serif;" +
        "box-shadow:0 8px 24px #0007;pointer-events:none;white-space:pre-line;overflow-wrap:anywhere;" +
        "width:min(300px,80vw);box-sizing:border-box";
    button.setAttribute("aria-expanded", "false");
    const close = () => {
        if (!panel.isConnected) return;
        panel.remove();
        button.setAttribute("aria-expanded", "false");
        button.removeAttribute("aria-describedby");
        button.style.background = "transparent";
    };
    button.onclick = () => {
        if (panel.isConnected) { close(); return; }
        const rect = button.getBoundingClientRect();
        if (rect.bottom <= 0) return;
        doc.body.append(panel);
        const left = Math.max(4, Math.min(rect.left, doc.documentElement.clientWidth - panel.offsetWidth - 8));
        panel.style.left = left + "px";
        panel.style.top = rect.bottom + 6 + "px";
        button.setAttribute("aria-expanded", "true");
        button.setAttribute("aria-describedby", panel.id);
        button.style.background = "#ffffff14";
    };
    button.onkeydown = (event) => {
        if (event.key === "Escape" && panel.isConnected) {
            event.stopPropagation();
            close();
        }
    };
    button.onfocus = () => { button.style.outline = "2px solid #67c9ff"; };
    button.onblur = () => { button.style.outline = ""; close(); };
    doc.addEventListener("scroll", close, true);
    doc.defaultView?.addEventListener("resize", close);
    anchor.append(button);
    let last = "";
    return {
        anchor, button, app,
        update(game: Game, now: number) {
            const { label, color, details } = describe(game, now);
            const title = [game.name, label, details].join("\n");
            if (title === last) return;
            last = title;
            line.textContent = label;
            line.style.color = color;
            panel.textContent = title;
            button.title = title;
            button.setAttribute("aria-label", "Carryover · " + title);
        },
        remove() {
            doc.removeEventListener("scroll", close, true);
            doc.defaultView?.removeEventListener("resize", close);
            close();
            button.remove();
        },
    };
}
