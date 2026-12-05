import { describe, expect, it, vi } from "vitest";
import {
    ABSENT,
    CAPABILITIES_ROUTE,
    CAPS_KEYS,
    COPY,
    NO_SURFACE,
    pickCaps,
    postureLine,
    readPosture,
    whatItIs,
    whatItIsNot,
} from "../src/posture";

/**
 * The relay page claims two things it can only claim because nothing can add
 * to them: what the relay IS comes from the caps payload, and what it does
 * NOT have is a refusal list (prd-relay.md 4.0). These pins hold both halves
 * with no DOM and no network.
 */

const CAPS = {
    relay: "r/2",
    flavor: "solo-relay",
    gated: true,
    gateReady: true,
    e2e: "envelope-required",
    events: "GET /api/r/events",
    surface: ["POST /api/r/relay"],
    posture: "solo-relay flavor: chain hops only",
};

type Rows = ReturnType<typeof whatItIs>;
const rowOf = (rows: Rows, label: string) => {
    const row = rows.find((r) => r.label === label);
    if (!row) throw new Error("no row labelled " + label);
    return row;
};

/** A replied edge: the shape FetchLike needs, no live network. */
const reply = (status: number, body?: unknown) => () =>
    Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    });

describe("an absent capability is stated, never blank and never a crash", () => {
    it("a partial payload renders ABSENT for what it did not report", () => {
        const rows = whatItIs({ relay: "r/2" });
        expect(rowOf(rows, "relay").value).toBe("r/2");
        expect(rowOf(rows, "stream").value).toBe(ABSENT);
        expect(rowOf(rows, "gate ready").value).toBe(ABSENT);
        expect(postureLine({ relay: "r/2" })).toBe(ABSENT);
    });

    it("a caps payload with NO fields still renders every row, each with a value", () => {
        const rows = whatItIs({});
        expect(rows).toHaveLength(7);
        for (const row of rows) expect(row.value.trim().length).toBeGreaterThan(0);
        expect(rowOf(rows, "relay").value).toBe(ABSENT);
    });

    it("an empty surface is its own honest answer, not a blank line", () => {
        const rows = whatItIs({ ...CAPS, surface: [] });
        expect(rowOf(rows, "surface").value).toBe(NO_SURFACE);
    });

    it("a reported capability is rendered with its own meaning", () => {
        const rows = whatItIs({ ...CAPS, gateReady: false });
        expect(rowOf(rows, "gated").value).toContain("X-Signature-256");
        expect(rowOf(rows, "gate ready").value).toContain("no secret set");
        expect(rowOf(rows, "surface").value).toBe("POST /api/r/relay");
    });
});

describe("the refusal list is a property of the flavor, not of the payload", () => {
    it("a relay claiming no admin surface renders exactly that denial", () => {
        const refusals = whatItIsNot(CAPS);
        expect(refusals).toHaveLength(5);
        const admin = refusals.find((r) => r.label.includes("admin"));
        expect(admin?.value).toBe("none by construction - chain hops only");
        // the denial is the ONLY place a surface word appears on this page
        const what = JSON.stringify(whatItIs(CAPS));
        expect(what).not.toMatch(/admin/i);
        expect(what).not.toMatch(/accounts/i);
    });

    it("a payload cannot smuggle an admin surface (or any other key) onto the page", () => {
        const sniffed = pickCaps({
            ...CAPS,
            adminUrl: "https://admin.example/root",
            accounts: ["buffy"],
            profilePin: "deadbeef",
        });
        expect(sniffed).not.toBeNull();
        const rendered = JSON.stringify([whatItIs(sniffed!), postureLine(sniffed!), whatItIsNot(sniffed!)]);
        expect(rendered).not.toContain("admin.example");
        expect(rendered).not.toContain("buffy");
        expect(rendered).not.toContain("deadbeef");
        // and the copy holds only the contract's own capability keys
        for (const key of Object.keys(sniffed!)) {
            expect(CAPS_KEYS).toContain(key);
        }
    });
});

describe("the probe is total: every failure is a named state, never an empty page", () => {
    it("404 is OFF (the unmounted-route answer)", async () => {
        expect(await readPosture(reply(404, { error: "Not Found" }))).toEqual({ state: "off" });
    });

    it("a 500 edge is DOWN", async () => {
        expect(await readPosture(reply(500, { error: "boom" }))).toEqual({ state: "down" });
    });

    it("a transport throw is DOWN", async () => {
        const dead = vi.fn(async () => {
            throw new Error("ECONNREFUSED");
        });
        expect(await readPosture(dead)).toEqual({ state: "down" });
    });

    it("a non-object body is DOWN (a relay that answers something else is not readable)", async () => {
        expect(await readPosture(reply(200, null))).toEqual({ state: "down" });
        expect(await readPosture(reply(200, ["not", "a", "caps", "object"]))).toEqual({ state: "down" });
    });

    it("a good answer is ON, and the raw payload is not echoed onward", async () => {
        const probe = await readPosture(reply(200, { ...CAPS, adminUrl: "https://admin.example" }));
        expect(probe.state).toBe("on");
        expect(probe.state === "on" && Object.keys(probe.caps)).not.toContain("adminUrl");
    });

    it("asks the page's own relative route and nothing else (no live network)", async () => {
        const f = vi.fn(reply(200, CAPS));
        await readPosture(f);
        expect(f).toHaveBeenCalledTimes(1);
        expect(f).toHaveBeenCalledWith(CAPABILITIES_ROUTE);
        expect(CAPABILITIES_ROUTE.startsWith("/")).toBe(true);
    });

    it("the down/off copy exists to be shown (a failed read cannot render empty)", () => {
        expect(COPY.down.trim().length).toBeGreaterThan(0);
        expect(COPY.down).toMatch(/unreachable/i);
        expect(COPY.off.trim().length).toBeGreaterThan(0);
        expect(COPY.offConfig).toContain("VANT_RELAY_GATE_KEY");
    });
});
