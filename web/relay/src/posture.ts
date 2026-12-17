/**
 * The relay posture MODEL - everything the solo-relay page (main.ts) states,
 * as data, so pins can hold it without a DOM (web/relay/test/posture.test.js).
 *
 * The page's own claim (main.ts, prd-relay.md 4.0) is what these functions
 * encode: a relay's honest surface is its capabilities, and the "does NOT
 * have" half is a REFUSAL LIST, not prose. Two laws fall out of that and are
 * pinned:
 *   1. A capability the caps payload does not report renders as ABSENT (an
 *      explicit statement), never as a blank line and never as a throw.
 *   2. The page reads ONLY the contract's capability keys. A payload cannot
 *      smuggle an admin surface (or any other field) onto the page: pickCaps
 *      copies an allowlist, so a renderer can never echo a key it was not
 *      told about.
 *
 * The probe takes an injected fetch, so the suite is hermetic (no live
 * network, no loopback server).
 */

/** The public capability shape (r/2 `capsShape`). Every field is optional
 *  HERE on purpose: a payload missing one is a state the page must survive. */
export interface Caps {
    relay?: string;
    flavor?: string;
    gated?: boolean;
    gateReady?: boolean;
    e2e?: string;
    events?: string;
    surface?: string[];
    posture?: string;
}

/** The keys this page is allowed to read from a caps payload - the contract's
 *  own list, nothing else. */
export const CAPS_KEYS = [
    "relay",
    "flavor",
    "gated",
    "gateReady",
    "e2e",
    "events",
    "surface",
    "posture",
] as const;

export type Probe = { state: "off" | "down" } | { state: "on"; caps: Caps };
export type State = { kind: "loading" } | { kind: "on"; caps: Caps } | { kind: "off" } | { kind: "down" };

export interface Row {
    label: string;
    value: string;
    /** false for prose values (the page renders them bold, not monospace) */
    mono?: boolean;
}

/** The one fetch the page makes; injected so the suite never touches a network. */
export type FetchLike = (url: string) => Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
}>;

export const CAPABILITIES_ROUTE = "/api/r/capabilities";

export const ABSENT = "absent - this relay did not report it";
export const NO_SURFACE = "none - this relay reports no mounted routes";

/** The page copy for the states that carry no posture (loading / off / down). */
export const COPY = {
    loading: "Reading this relay's public capabilities...",
    down: "The edge is unreachable - the relay posture cannot be read right now.",
    off: "No /api/r surface is mounted here: this deploy is NOT a relay. Set this in the Pages project settings with two variables:",
    offConfig: "VANT_RELAY_ENABLED=1\nVANT_RELAY_GATE_KEY=<256-bit hex, at least 16 chars>\n(mint one with `vant relay gate`)",
    offNote: "Without the key, hop and stream calls refuse with 503 (fail-closed). The capabilities route still reports gateReady false.",
} as const;

function nonEmpty(v: unknown): string | null {
    return typeof v === "string" && v.trim() ? v : null;
}

/**
 * Copy the capability keys out of a raw payload. Returns null only when the
 * answer is not a JSON object at all (that is a "down" edge, classified by
 * readPosture); a partial object is kept as-is so whatItIs() can state which
 * capabilities are absent.
 */
export function pickCaps(raw: unknown): Caps | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const src = raw as Record<string, unknown>;
    const caps: Caps = {};
    const relay = nonEmpty(src.relay);
    if (relay) caps.relay = relay;
    const flavor = nonEmpty(src.flavor);
    if (flavor) caps.flavor = flavor;
    if (typeof src.gated === "boolean") caps.gated = src.gated;
    if (typeof src.gateReady === "boolean") caps.gateReady = src.gateReady;
    const e2e = nonEmpty(src.e2e);
    if (e2e) caps.e2e = e2e;
    const events = nonEmpty(src.events);
    if (events) caps.events = events;
    const posture = nonEmpty(src.posture);
    if (posture) caps.posture = posture;
    if (Array.isArray(src.surface)) {
        caps.surface = src.surface.filter((s): s is string => typeof s === "string");
    }
    return caps;
}

/**
 * Read the live posture through an injected fetch. Total: every failure
 * (transport throw, non-JSON body, 5xx) is the `down` state, and only a 404
 * is `off` (the unmounted-route answer the pod also gives). A page that fails
 * to read the edge must SAY so - it may never render an empty posture.
 */
export async function readPosture(fetchImpl: FetchLike): Promise<Probe> {
    try {
        const res = await fetchImpl(CAPABILITIES_ROUTE);
        if (res.status === 404) return { state: "off" };
        if (!res.ok) return { state: "down" };
        const caps = pickCaps(await res.json());
        if (!caps) return { state: "down" };
        return { state: "on", caps };
    } catch {
        return { state: "down" };
    }
}

/** The "what the relay IS" rows. Absent → ABSENT; an empty surface is its own
 *  honest answer (NONE), not a blank line. */
export function whatItIs(caps: Caps): Row[] {
    const surface = caps.surface ?? [];
    return [
        { label: "relay", value: caps.relay ?? ABSENT },
        { label: "flavor", value: caps.flavor ?? ABSENT },
        {
            label: "gated",
            value:
                typeof caps.gated === "boolean"
                    ? String(caps.gated) + " (the gate IS the route HMAC secret: X-Signature-256)"
                    : ABSENT,
        },
        {
            label: "gate ready",
            value:
                typeof caps.gateReady === "boolean"
                    ? String(caps.gateReady) +
                      (caps.gateReady ? "" : " - no secret set: envelopes refuse until one lands in Pages settings")
                    : ABSENT,
        },
        {
            label: "e2e law",
            value: caps.e2e ? caps.e2e + " - encrypted pipes only, no plaintext hops" : ABSENT,
        },
        { label: "stream", value: caps.events ?? ABSENT },
        { label: "surface", value: surface.length ? surface.join(", ") : NO_SURFACE },
    ];
}

/** The posture paragraph (the free-text half of the capability answer). */
export function postureLine(caps: Caps): string {
    return caps.posture ?? ABSENT;
}

/**
 * The REFUSAL LIST - what a solo relay does NOT have, by construction. It is
 * constant because it is a property of the flavor, not of the payload: a
 * payload cannot add or remove one of these claims.
 */
export const REFUSALS: ReadonlyArray<Row> = [
    {
        label: "default profile pin",
        value: "NONE - a solo relay brings no instance config and refuses to inherit one",
        mono: false,
    },
    {
        label: "instance profile",
        value: "none by construction - the relay holds no origins, no chains, no keys",
    },
    {
        label: "channel keys",
        value: "none by construction - the relay verifies envelope SHAPE, never content",
    },
    {
        label: "admin / accounts / guest / budget surfaces",
        value: "none by construction - chain hops only",
        mono: false,
    },
    {
        label: "logins / users / sessions",
        value: "none - nothing to know, nothing to steal from this host",
        mono: false,
    },
];

export function whatItIsNot(_caps: Caps): Row[] {
    return REFUSALS.map((row) => ({ ...row }));
}
