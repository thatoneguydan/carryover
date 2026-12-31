import { ConfirmModal, DialogButton, showModal } from "millennium";
import { useState } from "react";
import { cancelAnswer, confirmChoice, decisionCopy, type Answer, type Decision } from "./decision.ts";

type PickSave = "local" | "cloud";
type Action = { text: string; run: () => void };
type Handle = { Close(): void; ClosedPromise?: Promise<void> };

// Steam's desktop modal can own a separate browser surface. Updating its
// outer handle may leave the original children in place. Keep the choice
// and confirmation inside the same mounted React tree.
function SaveActions({ request, answer }: { request: Decision; answer: (a: Answer) => void }) {
    const [choice, setChoice] = useState<PickSave>();
    const copy = decisionCopy(request);
    const confirm = choice && confirmChoice(request, choice);
    const selecting = request.kind === "conflict" && !choice;
    return <div>
        {confirm && <strong>{confirm.title}</strong>}
        <div style={{ whiteSpace: "pre-line", lineHeight: 1.45, overflowWrap: "anywhere" }}>
            {selecting ? copy.body + "\n\nLocal save · " + copy.local + "\nCloud save · " + copy.cloud
                : (confirm || copy).body}
        </div>
        <div key={choice ?? "choose"} style={{ display: "flex", gap: 8, marginTop: 20 }}>
            {selecting ? (["local", "cloud"] as const).map(side =>
                <DialogButton key={side} type="button" onClick={() => setChoice(side)}>
                    {side === "local" ? "Use local save" : "Use cloud save"}
                </DialogButton>
            ) : <DialogButton type="button" onClick={() => answer(choice ?? "yes")}>
                {(confirm || copy).accept}
            </DialogButton>}
        </div>
    </div>;
}

// Never open a browser window. Older clients without the Steam components
// still get an in-page dialog in the same Library document.
function inlineDialog(doc: Document, title: string, text: string, cancelLabel: string,
    cancel: () => void, actions: Action[]): Handle {
    const dialog = doc.createElement("dialog");
    dialog.setAttribute("aria-label", title);
    dialog.style.cssText = "color:#dcdedf;background:linear-gradient(135deg,#323b46,#1e232a);" +
        "border:0;border-top:2px solid #67c1f5;box-shadow:0 20px 80px #000c;padding:30px;" +
        "font:15px/1.45 'Motiva Sans',sans-serif;max-width:min(480px,80vw);overflow-wrap:anywhere;" +
        "position:fixed;inset:0;margin:auto;z-index:100000";
    const heading = doc.createElement("h2");
    heading.textContent = title;
    heading.style.cssText = "margin:0 0 16px;font-size:21px;color:white";
    const body = doc.createElement("div");
    body.style.whiteSpace = "pre-line";
    body.textContent = text;
    const buttons = doc.createElement("div");
    buttons.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;margin-top:22px";
    for (const a of [{ text: cancelLabel, run: cancel }, ...actions]) {
        const b = doc.createElement("button");
        b.type = "button";
        b.className = "DialogButton";
        b.textContent = a.text;
        b.style.cssText = "flex:1 1 auto;padding:8px 14px;border:0;color:white;background:#455465;cursor:pointer";
        b.onclick = a.run;
        buttons.append(b);
    }
    dialog.append(heading, body, buttons);
    dialog.oncancel = e => { e.preventDefault(); cancel(); };
    doc.body.append(dialog);
    try { dialog.showModal(); } catch { dialog.setAttribute("open", ""); }
    buttons.firstElementChild && (buttons.firstElementChild as HTMLElement).focus();
    return { Close: () => dialog.remove() };
}

export function decisionHost(send: (id: string, answer: Answer) => Promise<boolean>) {
    console.info("[Carryover] start 0.3.0 native=" + Number([showModal, ConfirmModal, DialogButton].every(Boolean)));
    let current: { id: string; app: string; remove(): void } | undefined;
    let answered = "";

    function close() {
        const previous = current;
        current = undefined; // programmatic removal cannot answer a superseded request
        previous?.remove();
    }

    function sync(d?: Decision, parent?: Window) {
        if (d && current?.id === d.id && current.app === d.appId) return;
        close();
        if (!d || !parent?.document.body || d.id === answered || d.expiresAt <= Date.now()) return;
        const request = d;
        const target = parent;
        const copy = decisionCopy(request);
        let modal: Handle | undefined;
        let generation = 0;
        const expiry = setTimeout(() => { if (current === token) close(); }, request.expiresAt - Date.now());
        const token = {
            id: request.id, app: request.appId,
            remove() {
                clearTimeout(expiry);
                try { modal?.Close(); } catch { /* Steam tore down the window first. */ }
            },
        };
        current = token;

        function answer(value: Answer) {
            if (current !== token || Date.now() >= request.expiresAt) return;
            answered = request.id;
            console.info("[Carryover] handoff=started");
            close();
            // The backend revalidates both the pending request and paired game.
            // Never replay an affirmative response if Steam loses a reply.
            let timeout: ReturnType<typeof setTimeout>;
            void Promise.race([
                send(request.id, value),
                new Promise<boolean>(resolve => { timeout = setTimeout(() => resolve(false), 5000); }),
            ]).then(ok => {
                console.info("[Carryover] handoff=" + (ok ? "sent" : "rejected"));
                if (!ok && answered === request.id) answered = "";
            }, () => {
                console.info("[Carryover] handoff=unavailable");
                if (answered === request.id) answered = "";
            }).finally(() => clearTimeout(timeout));
        }

        function render(choice?: PickSave) {
            const revision = ++generation;
            const active = () => current === token && revision === generation;
            const cancel = () => { if (active()) answer(cancelAnswer(request)); };
            // Desktop Steam can dismiss its alert without firing onOK or
            // fnOnClose. A removed dialog is a cancellation too. Ignore React
            // remounts, a switch to confirmation, and programmatic cleanup.
            let mounted = false;
            const bodyRef = (node: HTMLDivElement | null) => {
                mounted = !!node;
                if (!node) setTimeout(() => { if (!mounted) cancel(); }, 0);
            };
            const selecting = request.kind === "conflict" && !choice;
            const view = choice ? confirmChoice(request, choice) : copy;
            const text = selecting ? view.body + "\n\nLocal save · " + copy.local + "\nCloud save · " + copy.cloud : view.body;
            const actions: Action[] = selecting ? [
                { text: "Use local save", run: () => { if (active()) render("local"); } },
                { text: "Use cloud save", run: () => { if (active()) render("cloud"); } },
            ] : [{ text: view.accept, run: () => { if (active()) answer(choice ?? "yes"); } }];

            // The native default, Escape, close icon and background dismissal
            // all take the safe option. Only a deliberate secondary action can
            // launch anyway or confirm replacement of one side of a conflict.
            try {
                if (!modal && [showModal, ConfirmModal, DialogButton].every(Boolean)) {
                    const element = (
                        <ConfirmModal strTitle={view.title} bAlertDialog bDestructiveWarning={!!choice}
                            strOKButtonText={view.cancel} closeModal={cancel} onOK={cancel} onCancel={cancel} onEscKeypress={cancel}>
                            <div ref={bodyRef}><SaveActions request={request} answer={answer} /></div>
                        </ConfirmModal>
                    );
                    if (!modal) {
                        modal = showModal(element, target, {
                            bNeverPopOut: true, bForcePopOut: false, strTitle: view.title,
                            fnOnClose: () => { if (current === token) answer(cancelAnswer(request)); },
                        });
                        if (typeof modal?.Close === "function") {
                            const dismissed = () => { if (current === token) answer(cancelAnswer(request)); };
                            modal.ClosedPromise?.then(dismissed, dismissed);
                            console.info("[Carryover] dialog=native");
                            return;
                        }
                    }
                }
            } catch { /* Older Millennium API. Keep the decision inside Steam. */ }
            modal?.Close();
            if (active()) {
                console.info("[Carryover] dialog=inline");
                modal = inlineDialog(target.document, view.title, text, view.cancel, cancel, actions);
            }
        }
        render();
    }
    return { sync, close };
}
