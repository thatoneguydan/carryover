import { ButtonItem, DialogBodyText, DialogButton, DialogHeader, Focusable, ModalRoot, showModal } from "@decky/ui";
import { useState } from "react";
import {
    cancelAnswer, confirmChoice, decisionCopy, type Answer, type Decision,
} from "../../millennium/frontend/decision.ts";

type Request = { decision: Decision; reply: (answer: Answer) => void };

// Same controls in Steam's main window and in Quick Access. Gamescope may
// cover the main window with a launch screen before a game has a surface.
function Choices({ decision, reply }: Request) {
    const [choice, choose] = useState<"local" | "cloud">();
    const copy = decisionCopy(decision);
    const confirm = choice && confirmChoice(decision, choice);
    const pick = decision.kind === "conflict" && !confirm;
    const cancel = () => reply(cancelAnswer(decision));
    // Steam updates can break individual class or module lookups. Keep
    // Quick Access usable even when a particular dialog component is absent.
    const Header = DialogHeader || "h3";
    const Body = DialogBodyText || "div";
    const Button = DialogButton || ButtonItem;
    const Group = Focusable || "div";
    return <Group flow-children="column" onCancelButton={event => { event.stopPropagation(); cancel(); }}>
        <Header>{(confirm || copy).title}</Header>
        <Body style={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>
            {(confirm || copy).body}
        </Body>
        {pick && <Body style={{ overflowWrap: "anywhere" }}>
            <div><strong>Local</strong> · {copy.local}</div>
            <div><strong>Cloud</strong> · {copy.cloud}</div>
        </Body>}
        {/* Reset gamepad focus to Cancel on the confirmation screen. */}
        <Group key={choice || "start"} flow-children="column" style={{ display: "grid", gap: 8 }}>
            <Button preferredFocus onClick={cancel}>{copy.cancel}</Button>
            {pick && <Button onClick={() => choose("local")}>Use local save</Button>}
            {pick && <Button onClick={() => choose("cloud")}>Use cloud save</Button>}
            {!pick && <Button onClick={() => reply(choice || "yes")}>{(confirm || copy).accept}</Button>}
        </Group>
    </Group>;
}

type Send = (appId: string, requestId: string, answer: Answer) => Promise<boolean>;

export function dialogs(send: Send, changed: () => void) {
    let active: Request | undefined;
    let modal: ReturnType<typeof showModal> | undefined;
    let phase: "ready" | "sending" | "sent" | "retry" = "ready";

    function close() {
        const previous = modal;
        modal = undefined;
        try { previous?.Close(); } catch { /* Steam may have replaced the window. */ }
    }

    function clear() {
        active = undefined;
        close();
    }

    function update(decision?: Decision, parent?: EventTarget) {
        if (!decision) return clear();
        if (active?.decision.id === decision.id && active.decision.appId === decision.appId) return;
        clear();
        phase = "ready";
        const request: Request = { decision, reply };
        active = request;

        async function reply(answer: Answer) {
            if (active !== request || phase === "sending" || phase === "sent" ||
                Date.now() >= request.decision.expiresAt) return;
            phase = "sending";
            close();
            changed();
            let sent = false;
            try { sent = await send(request.decision.appId, request.decision.id, answer); }
            catch { /* No automatic retry of a destructive answer. */ }
            if (active !== request) return;
            phase = sent ? "sent" : "retry";
            changed();
        }

        // Suppress programmatic close callbacks on unload, supersession and
        // explicit answers. Steam may call both fnOnClose and ClosedPromise.
        const cancel = () => {
            if (active === request && phase === "ready") reply(cancelAnswer(request.decision));
        };
        if (!ModalRoot || !showModal) return;
        try {
            modal = showModal(
                <ModalRoot onCancel={cancel} onEscKeypress={cancel} closeModal={cancel}>
                    <Choices {...request} />
                </ModalRoot>,
                parent, { bNeverPopOut: true, strTitle: decisionCopy(decision).title, fnOnClose: cancel },
            );
            modal.ClosedPromise?.then(cancel, cancel);
        } catch { /* Quick Access still offers the pending decision. */ }
    }

    function panel() {
        if (!active || phase === "sent") return null;
        if (phase === "sending") return <p role="status">Sending choice…</p>;
        return <div key={active.decision.id}>
            {phase === "retry" && <p role="alert">Couldn’t send the choice. Review it and try again.</p>}
            <Choices {...active} />
        </div>;
    }

    return { update, clear, panel };
}
