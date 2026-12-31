import { appId } from "./status.ts";
import { cloudPath } from "./cloud.ts";
import { desktopView, type DesktopGame } from "./session.ts";

type Inspect = (node: HTMLElement) => unknown;
type Props = { overview?: { appid?: unknown }; details?: { unAppID?: unknown }; appid?: unknown; appId?: unknown; appID?: unknown };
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
        add(p.details?.unAppID);
        add(p.appid ?? p.appId ?? p.appID);
    }
    // During navigation an old route and a new game can briefly coexist.
    const url = node.ownerDocument.location?.href ?? "";
    add(url.match(/\/(?:games\/details|library\/app)\/(-?\d+)(?:[/?#]|$)/i)?.[1]);
    return ids.size === 1 ? ids.values().next().value : undefined;
}

export type PlayClasses = Partial<Record<"GameStatsSection" | "StatusAndStats" | "GameStat" |
    "GameStatIconForced" | "GameStatRight" | "PlayBarLabel" | "PlayBarDetailLabel", string>>;

function visible(node: Element) {
    return node.getClientRects().length > 0 && !node.closest("[aria-hidden=true]") &&
        (!node.checkVisibility || node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
}

export function findAnchor(doc: Document, classes: PlayClasses) {
    if (doc.hidden || !doc.body || doc.body.classList.contains("GamepadUI")) return;
    for (const name of [classes.GameStatsSection, classes.StatusAndStats]) {
        if (!name) continue;
        const candidates = Array.from(doc.getElementsByClassName(name)).filter(visible);
        if (candidates.length === 1) return candidates[0] as HTMLElement;
        if (candidates.length > 1) return;
    }
}

// Steam's newer frontend sometimes ships without a class map. In a Play row
// the primary action and status columns receive the same overview. Validate
// the React children and rendered controls together, in any Steam language.
export function findPlayStats(doc: Document, inspect: Inspect) {
    if (doc.hidden || !doc.body || doc.body.classList.contains("GamepadUI")) return;
    const found = new Set<HTMLElement>();
    const visited = new Set<HTMLElement>();
    for (const control of doc.querySelectorAll<HTMLElement>("[aria-label]:not([data-carryover])")) {
        let child = control;
        for (let n = 0; n < 6 && child.parentElement; ++n) {
            const row = child.parentElement;
            if (row.children.length === 3 && child === row.lastElementChild && !visited.has(row)) {
                visited.add(row);
                type Column = { props?: Props & { bShowingPlayBar?: boolean } };
                const props = activeProps(row, inspect)[0] as { children?: Column[] } | undefined;
                const columns = props?.children;
                if (Array.isArray(columns) && columns.length === 3) {
                    const play = columns[0]?.props;
                    const stats = columns[1]?.props;
                    const id = appId(play?.overview?.appid);
                    if (id && play && "bShowingPlayBar" in play && !play.bShowingPlayBar &&
                        id === appId(stats?.overview?.appid) && id === appId(stats?.details?.unAppID)) {
                        const group = row.children[1];
                        // The stats block and the compact title are siblings. The
                        // title replaces stats while the sticky header is showing.
                        const bar = group.lastElementChild;
                        const area = bar?.firstElementChild;
                        if (bar?.children.length === 2 && area?.tagName === "DIV" &&
                            visible(area) && currentApp(area as HTMLElement, inspect) === id) {
                            found.add(area as HTMLElement);
                        }
                    }
                }
            }
            child = row;
        }
    }
    if (found.size === 1) return found.values().next().value;
}

export function mountBadge(anchor: HTMLElement, app: string, classes: PlayClasses = {}) {
    const doc = anchor.ownerDocument;
    const button = doc.createElement("button");
    button.type = "button";
    button.dataset.carryover = app;
    button.className = classes.GameStat || "";
    button.style.cssText = "display:flex;order:-1;align-self:center;align-items:center;" +
        "font:inherit;cursor:pointer;flex:0 1 auto;min-width:32px;max-width:190px;color:inherit;" +
        "background:transparent;border:0;box-sizing:border-box;text-align:start;transition:background .12s ease;" +
        (classes.GameStat ? "" : "padding:6px;margin-inline:5px;border-radius:4px");
    const glyph = doc.createElement("span");
    glyph.className = classes.GameStatIconForced || "";
    glyph.style.cssText = "flex:none;display:flex;align-items:center;justify-content:center;width:30px;height:30px;margin:3px";
    const icon = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 32 32");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("style", "width:26px;height:26px;flex:none;display:block");
    icon.setAttribute("fill", "currentColor");
    icon.setAttribute("fill-rule", "evenodd");
    const path = doc.createElementNS(icon.namespaceURI, "path");
    icon.append(path);
    glyph.append(icon);
    const copy = doc.createElement("span");
    copy.className = classes.GameStatRight || "";
    copy.style.cssText = "min-width:0;display:block;padding-inline-start:5px";
    const heading = doc.createElement("span");
    const line = doc.createElement("span");
    line.setAttribute("aria-live", "polite");
    heading.className = classes.PlayBarLabel || "";
    line.className = classes.PlayBarDetailLabel || "";
    heading.textContent = "CLOUD STATUS";
    const fit = "display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;";
    heading.style.cssText = fit + (classes.PlayBarLabel ? "" : "color:#ffffff85;font-size:14px;line-height:16px;letter-spacing:1px");
    line.style.cssText = fit + (classes.PlayBarDetailLabel ? "" : "font-size:13px;line-height:16px");
    copy.append(heading, line);
    button.append(glyph, copy);

    const panel = doc.createElement("div");
    panel.id = "carryover-status-" + app;
    panel.setAttribute("role", "tooltip");
    panel.style.cssText = "position:fixed;z-index:10000;padding:14px 16px;border:1px solid #405267;" +
        "border-radius:4px;background:linear-gradient(145deg,#283747,#1b2634);color:#c5d1dc;" +
        "font:14px/1.5 'Motiva Sans',sans-serif;box-shadow:0 8px 24px #0007;pointer-events:none;" +
        "white-space:pre-line;overflow-wrap:anywhere;width:min(320px,90vw);box-sizing:border-box";
    const title = doc.createElement("div");
    title.style.cssText = "font-size:12px;font-weight:600;color:#adbdce;letter-spacing:.35px";
    const status = doc.createElement("div");
    status.style.cssText = "font-weight:500;font-size:17px;margin:5px 0 9px";
    const text = doc.createElement("div");
    panel.append(title, status, text);
    button.setAttribute("aria-expanded", "false");
    let pinned = false;
    let hover: ReturnType<typeof setTimeout> | undefined;
    function close() {
        clearTimeout(hover);
        pinned = false;
        panel.remove();
        button.setAttribute("aria-expanded", "false");
        button.removeAttribute("aria-describedby");
        button.style.background = "transparent";
    }
    function show() {
        if (!button.isConnected) return;
        const rect = button.getBoundingClientRect();
        if (rect.bottom <= 0) return;
        if (!panel.isConnected) doc.body.append(panel);
        const { clientHeight, clientWidth } = doc.documentElement;
        const left = Math.max(4, Math.min(rect.left, clientWidth - panel.offsetWidth - 8));
        const top = rect.bottom + panel.offsetHeight + 10 <= clientHeight ? rect.bottom + 6
            : Math.max(4, rect.top - panel.offsetHeight - 6);
        panel.style.left = left + "px";
        panel.style.top = top + "px";
        button.setAttribute("aria-expanded", "true");
        button.setAttribute("aria-describedby", panel.id);
        button.style.background = "#ffffff14";
    }
    button.onmouseenter = () => {
        clearTimeout(hover);
        hover = setTimeout(show, 220);
    };
    button.onmouseleave = () => { if (!pinned) close(); };
    button.onclick = () => {
        if (pinned) { close(); return; }
        pinned = true;
        clearTimeout(hover);
        show();
    };
    button.onkeydown = (event) => {
        if (event.key === "Escape" && panel.isConnected) {
            event.stopPropagation();
            close();
        }
    };
    button.onfocus = () => {
        button.style.outline = "2px solid #67c9ff";
        if (button.matches(":focus-visible")) show();
    };
    button.onblur = () => { button.style.outline = ""; close(); };
    doc.addEventListener("scroll", close, true);
    doc.defaultView?.addEventListener("resize", close);
    anchor.prepend(button);
    let last = "";
    return {
        anchor, button, app,
        update(game: DesktopGame, now: number) {
            const { label, shortLabel, color, details, stale } = desktopView(game, now);
            const full = [game.name, label, details].join("\n");
            const size = anchor.clientWidth > 0 && anchor.clientWidth < 200 ? "icon"
                : anchor.clientWidth < 365 ? "short" : "full";
            if (full + size === last) return;
            last = full + size;
            path.setAttribute("d", cloudPath(game, stale));
            copy.style.display = size === "icon" ? "none" : "block";
            const visibleLabel = size === "full" && !stale ? label : shortLabel;
            if (line.textContent !== visibleLabel) line.textContent = visibleLabel;
            const synced = !stale && game.state === "synced";
            icon.style.color = synced ? "#ffffff66" : color;
            line.style.color = synced ? "#ffffff52" : color;
            title.textContent = "Carryover · " + game.name;
            status.style.color = color;
            status.textContent = label;
            text.textContent = details;
            button.setAttribute("aria-label", "Carryover · " + full);
            if (panel.isConnected) show();
        },
        remove() {
            doc.removeEventListener("scroll", close, true);
            doc.defaultView?.removeEventListener("resize", close);
            close();
            button.remove();
        },
    };
}
