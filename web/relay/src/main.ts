/**
 * The SOLO RELAY posture page (prd-relay.md 4.0, R1).
 *
 * A relay's honest surface is its capabilities, not an explainer. This
 * page reads the LIVE /api/r/capabilities of the deploy it rides on and
 * states two things plainly:
 *   1. what the relay IS   (flavor, caps version, gates, e2e law, surface)
 *   2. what it does NOT have (no default profile pin, no admin/story
 *      surfaces of any kind, no instance profile, no channel keys)
 * ZERO default-profile pin: a solo relay brings no instance config and
 * refuses to inherit one (the admission contract, prd-relay.md 4.0).
 *
 * The model those two halves are built from lives in ./posture.ts so it
 * can be pinned without a DOM (web/relay/test/posture.test.js); this file
 * is the DOM shell around it.
 */

import "./styles.css";
import {
    COPY,
    postureLine,
    readPosture,
    whatItIs,
    whatItIsNot,
    type Caps,
    type State,
} from "./posture";

const root = document.getElementById("root")!;

function el(tag: string, cls: string | null, text: string): HTMLElement {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    e.textContent = text;
    return e;
}

function li(label: string, value: string, mono = true): HTMLElement {
    const li = document.createElement("li");
    const l = el("span", null, label + ": ");
    const v = el("span", mono ? "mono" : "bold", value);
    li.appendChild(l);
    li.appendChild(v);
    return li;
}

function render(state: State, recheck: () => void): void {
    root.textContent = "";
    root.appendChild(el("h1", null, "Vant Relay"));
    root.appendChild(el("p", "soft", "the solo flavor - chain hops only, nothing else by construction"));

    if (state.kind === "loading") {
        root.appendChild(el("p", null, COPY.loading));
        return;
    }
    if (state.kind === "down") {
        root.appendChild(el("p", null, COPY.down));
    } else if (state.kind === "off") {
        root.appendChild(el("p", null, COPY.off));
        root.appendChild(el("pre", "mono", COPY.offConfig));
        root.appendChild(el("p", "soft", COPY.offNote));
    } else {
        const c: Caps = state.caps;
        root.appendChild(el("p", null, "This deploy IS a relay, verified live from its capabilities page:"));
        const what = document.createElement("ul");
        for (const row of whatItIs(c)) what.appendChild(li(row.label, row.value, row.mono !== false));
        root.appendChild(what);
        root.appendChild(el("p", "soft", postureLine(c)));

        // (the traveler carrier, tr/1) the honest ride CARAVE law, stated
        // from the plain posture: every pod-bound family (ride, sync, lost,
        // call AND the traveler packet) crosses a solo relay only as
        // ciphertext inside a sealed hop — the edge forwards { ct }
        // byte-verbatim and never decodes it; the door of arrival opens the seal
        // and lands the ledger. Plaintext never hops, no downgrade, ever.
        const travelTitle = el("h2", null, "What travels through this relay");
        const travel = document.createElement("p");
        travel.className = "soft";
        travel.style.whiteSpace = "pre-line";
        travel.textContent =
            "One carrier law: SEALED HOPS ONLY. Every pod-bound event — the ride,\n" +
            "the bridge families (sync | lost | call) and the traveler pin\n" +
            "(relay.travel, tr/1) — crosses this relay as an AES-256-GCM\n" +
            "envelope inside relay.hop { origin, path, ct }. This relay forwards\n" +
            "the ciphertext byte-verbatim and CANNOT read, mint, or decode a\n" +
            "traveler: the content address and ledger live at the sender and the\n" +
            "door of arrival. Plaintext never hops; an unsealed hop refuses typed\n" +
            "E_RELAY_NEEDS_ENVELOPE — no downgrade, ever.";
        root.appendChild(travelTitle);
        root.appendChild(travel);

        const notTitle = el("h2", null, "What this relay does NOT have");
        const not = document.createElement("ul");
        for (const row of whatItIsNot(c)) not.appendChild(li(row.label, row.value, row.mono !== false));
        root.appendChild(notTitle);
        root.appendChild(not);

        const fbTitle = el("h2", null, "The fallback share");
        const fb = document.createElement("p");
        fb.className = "soft";
        fb.style.whiteSpace = "pre-line";
        fb.textContent =
            "This relay is INTERCHANGEABLE. When any primary relay (e.g.\n" +
            "brain.creadev.org) goes dark, ANY other r/2 relay like this one\n" +
            "can take a slot in a client's chain - the client owns the chain\n" +
            "order, never the relay. Nothing lives here to migrate: no\n" +
            "logins, no instance info, no profiles. Every hop body arrives\n" +
            "as an AES-256-GCM envelope - encrypted by the client BEFORE it\n" +
            "touches this host - and this relay forwards it byte-verbatim,\n" +
            "holding no key to open it.";
        root.appendChild(fbTitle);
        root.appendChild(fb);
    }

    const again = el("button", "btn", "re-read posture");
    again.addEventListener("click", recheck);
    root.appendChild(again);
}

function check(): void {
    render({ kind: "loading" }, check);
    void readPosture(fetch).then((probe) => {
        render(probe.state === "on" ? { kind: "on", caps: probe.caps } : { kind: probe.state }, check);
    });
}

check();
