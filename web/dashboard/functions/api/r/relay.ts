import type { Handler, PagesContext } from "../../types";
import { clientIp, forward as podBridgeForward, podTokenFor, rateGate } from "../../lib/bridge";
import { methods } from "../../lib/methods";
import { mutationGuard } from "../../lib/origin-guard";
import { BODY_LIMIT_BYTES, readBodyText, readCappedResponse, cancelResponseBody } from "../../lib/body";
import {
    CAPS_VERSION,
    SIGNATURE_HEADER,
    EVENTS,
    CODES,
    TRANSPORT_STATUS,
    MAX_CTEXT,
    HOP_TIMEOUT_MS,
    EDGE_ENV_KEYS,
    envelopeShape,
    isPrivateIp,
    isHardPrivateIp,
} from "../../lib/relay-contract.cjs";
// (the traveler carrier, tr/1) the bridge's newest family rides the vendored
// traveler contract — the SAME shape law the pod's plain copy pins to kit
// head. Typed E_TRAVELER_* refusals ride the 200 ack exactly like the pod.
import { TRAVEL_WIRE_EVENT, travelerShape } from "../../lib/traveler-contract.cjs";

/**
 * Dashboard-relay flavor, r/2 (pass 236 ruling): the dashboard PIGGYBACKS
 * a relay on its own Pages deploy when the operator flips the posture env.
 * The wire is WEBHOOK-NATIVE - the same crew-shaped envelope the pod's
 * webhook transport serves (web/kit/contracts/relay-contract.js r/2, vendored
 * + pinned). The retired r/1 REST hop face (/api/r/exec + x-relay-gate)
 * is gone; this intake is POST /api/r/relay.
 *
 *   1. posture gate  - VANT_RELAY_ENABLED; off = the deploy is NOT a relay
 *                      and carries no route (404, parity with the pod)
 *   2. key gate      - enabled without VANT_RELAY_GATE_KEY serves nothing
 *                      (503 fail-closed: nothing to verify against)
 *   3. THE GATE IS THE HMAC SECRET - X-Signature-256 over the RAW UTF-8
 *      body bytes, WebCrypto HMAC-SHA256 + constant-time digest compare;
 *      the secret is spent at verification, NEVER rides upstream
 *   4. stale ts -> 401 (the edge is stateless: no cross-request replay
 *      cache; the ts window is the honest edge-side memory, the pod adds
 *      the byte-identical replay gate on its own transport)
 *   5. the envelope  - AES-256-GCM hex only; bent shapes = typed refusal
 *      INSIDE the 200 ack (application-level, never an HTTP error)
 *   6. origin guard  - https-only (the edge has NO lab escape), IP
 *                      literals range-checked; metadata/hard-private NEVER
 *                      pass; names by reachability at fetch time.
 *
 * Ack shape (r/2): { received, event, handlers, dispatched, reply } - the
 * forward's answer rides the SAME post's ack back (reply.raw verbatim).
 */

const FRESHNESS_WINDOW_MS = 10 * 60 * 1000;
// (repo lint gate) built from char codes to avoid the no-control-regex
// rule — the same convention lib/vaf.js uses for its control-char scan;
// semantics identical to the literal /[\x00-\x1f]/ it replaces.
const _HAS_CONTROL_CHARS = new RegExp(
    '[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + ']',
    'u',
);

/** A rooted path still resolves RELATIVE to the origin it is joined with:
 *  "//host/x" (and "/\host/x", which the URL parser reads the same way)
 *  is a scheme-relative reference that swaps the guarded host out. The
 *  joined URL must keep the checked origin, or the path is refused. */
function keepsOrigin(path: string, target: URL): boolean {
    try {
        return new URL(path, target).origin === target.origin;
    } catch (_e) {
        return false;
    }
}

/** Browser-lane seat credentials: guest tokens or scoped operator-seat tokens. */
function isBrowserSeatToken(token: string): boolean {
    return token.startsWith("vguest_") || token.startsWith("vopcap_");
}

/** Parse an Authorization header strictly as `Bearer <token>`. A bare
 *  prefix (`vguest_...` without the scheme) is malformed and must never
 *  be treated as a credential lane. */
function parseBearerHeader(raw: string | null): { ok: true; token: string | null } | { ok: false } {
    if (raw === null) return { ok: true, token: null };
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { ok: false };
    const match = /^Bearer[ \t]+(\S+)$/i.exec(trimmed);
    if (!match) return { ok: false };
    const token = match[1];
    if (token.length === 0 || token.length > 512 || !/^[!-~]+$/.test(token)) return { ok: false };
    return { ok: true, token };
}

interface RelayAck {
    received: boolean;
    event: string;
    handlers: number;
    dispatched: number;
    reply?: unknown;
}

function ack(payload: RelayAck, status = 200): Response {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            "content-type": "application/json",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
        },
    });
}

function plain(status: number, payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            "content-type": "application/json",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
        },
    });
}

/** WebCrypto HMAC-SHA256 over the exact raw bytes + constant-time compare. */
async function hmacHex(secret: string, message: string): Promise<string> {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", key, enc.encode(message));
    return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** WebCrypto HMAC-SHA256 over the exact raw bytes + constant-time compare. */
async function signatureVerdictOk(raw: string, presented: string, secret: string): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/i.test(presented)) return false;
    const hex = await hmacHex(secret, raw);
    // constant-time: both sides are fixed 64-hex digests at this point
    let diff = 0;
    for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ presented.charCodeAt(i);
    return diff === 0;
}

/** A complete seal shape: a string sig and a finite numeric ts. */
function validSeal(value: unknown): { sig: string; ts: number } | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const s = value as { sig?: unknown; ts?: unknown };
    if (typeof s.sig !== "string" || typeof s.ts !== "number" || !Number.isFinite(s.ts)) return null;
    return { sig: s.sig, ts: s.ts };
}

function enabled(env: Record<string, unknown>): boolean {
    const v = env[EDGE_ENV_KEYS.enabled];
    return v === "1" || v === "true";
}

function gateSecret(env: Record<string, unknown>): string | null {
    const v = env[EDGE_ENV_KEYS.gateKey];
    return typeof v === "string" && v.length >= 16 ? v : null;
}

interface CrewEnvelope {
    event?: unknown;
    from?: unknown;
    ts?: unknown;
    nonce?: unknown;
    payload?: unknown;
    v?: { major?: unknown };
}

/** A pod door refusal can ride inside an HTTP 200 `{ result }` body:
 *  result.isError, result.ok === false, a truncated answer, or an in-band
 *  `result.error` (the mcp executor answers its refusals in-band, matching
 *  the pod bridge's `_dispatchBridge`). */
function inBandRefusal(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const result = (parsed as { result?: unknown }).result;
    if (!result || typeof result !== "object" || Array.isArray(result)) return false;
    const rec = result as Record<string, unknown>;
    return rec.isError === true || rec.ok === false || rec.truncated === true || Boolean(rec.error);
}

/** The bridge forward (shared by every translate-to-door family): each
 *  translated door call crosses to the pod's /api/mcp/exec with the
 *  SERVER-side delegated bearer — the browser never holds a credential
 *  (pass-237 doctrine). The LAST forward's body is the answer: ok rides
 *  2xx + no top-level error and no in-band result refusal; a pod 401 is
 *  typed POD_AUTH (a pod credential is required), any other refusal is
 *  typed UPST, and the FIRST refused call stops the family there. */
async function forwardDoorCalls(
    context: PagesContext,
    doorCalls: Array<{ tool: string; args: unknown }>,
    browserToken = "",
): Promise<{ ok: boolean; parsed: unknown; ms: number; err: string; status: number }> {
    const tBridge = Date.now();
    let lastUp: Response | null = null;
    let lastErr = "";
    let text = "";
    let parsed: unknown = null;
    let doorOk = false;
    // The pod door is the authority: the bridge resolves the credential
    // from THIS request (podTokenFor reads Authorization, then the bound
    // session cookie). Rebuilding the request without them forwarded every
    // translated call with no credential at all, so a pod with its default
    // mcpRequireKey=false executed it unauthenticated - and a forged
    // `vguest_` prefix satisfied the browserLane gate above with nothing
    // left to verify it. Carry the caller's credential through so the pod
    // validates what the edge only shape-checked. The browser lane must also
    // resolve a real seat at the edge; requireSeat makes a missing credential
    // refuse with 401 before any pod fetch.
    const carried: Record<string, string> = {
        "content-type": "application/json",
        // the bridge's edge rate gate keys on this address: without it every
        // translated call shared the "local" bucket and one caller's traffic
        // throttled every other relay/browser-lane caller
        "CF-Connecting-IP": clientIp(context.request),
    };
    if (browserToken) {
        // server-bound browser session: podTokenFor resolved the pod token
        // from the session cookie. Forward ONLY that token — the dashboard
        // session cookie itself never crosses to the pod.
        carried["Authorization"] = `Bearer ${browserToken}`;
    } else {
        const callerAuth = context.request.headers.get("Authorization");
        if (callerAuth) carried["Authorization"] = callerAuth;
    }
    const requireSeat = browserToken.length > 0;
    for (const dc of doorCalls) {
        try {
            const doorUrl = new URL(context.request.url);
            doorUrl.pathname = "/api/mcp/exec";
            doorUrl.search = "";
            // the bridge resolves WHICH pod from ?p= (bridgeOptions; absent =
            // "local"): keep the caller's property, or its Bearer lands on
            // the local pod
            const property = new URL(context.request.url).searchParams.get("p");
            if (property) doorUrl.searchParams.set("p", property);
            lastUp = await podBridgeForward(context, new Request(doorUrl, {
                method: "POST",
                headers: carried,
                body: JSON.stringify(dc),
            }), { requireSeat });
        } catch (e) {
            lastErr = e instanceof Error ? e.message : "the bridge forward failed";
            lastUp = null;
        }
        text = "";
        parsed = null;
        if (lastUp) {
            // Cap the pod answer while reading and cancel on overflow. A broken
            // body becomes a typed UPST ack, never a rejected handler.
            const answer = await readCappedResponse(lastUp, BODY_LIMIT_BYTES);
            if (!answer.ok) {
                lastErr = answer.tooLarge
                    ? "The pod answered with a body over the size cap."
                    : "The pod's answer could not be read.";
                doorOk = false;
                break;
            }
            text = answer.text;
            try { parsed = text ? JSON.parse(text) : null; } catch (_e) { parsed = null; }
        }
        doorOk = !!lastUp && lastUp.status >= 200 && lastUp.status < 300
            && !(parsed && typeof parsed === "object" && (parsed as { error?: unknown }).error)
            && !inBandRefusal(parsed);
        // a refused call ends the family (the pod's _dispatchBridge law):
        // a later success must never mask it behind a delivered ack
        if (!doorOk) break;
    }
    return {
        ok: doorOk,
        parsed,
        ms: Date.now() - tBridge,
        err: doorOk ? "" : (lastErr || "The pod did not accept the bridge call."),
        status: lastUp ? lastUp.status : 0,
    };
}

/** The pod's own safe refusal code from a JSON-RPC error body or an
 *  in-band `{ result }` refusal (E_* only). The free-text message is never
 *  echoed; the code is the actionable part. */
function podReasonCode(parsed: unknown): string | null {
    if (!parsed || typeof parsed !== "object") return null;
    const top = parsed as { error?: unknown; result?: unknown };
    for (const src of [top, top.result]) {
        if (!src || typeof src !== "object" || Array.isArray(src)) continue;
        const rec = src as Record<string, unknown>;
        const err = rec.error;
        const candidates: unknown[] = [rec.reasonCode, rec.code];
        if (typeof err === "string") {
            candidates.push(err);
        } else if (err && typeof err === "object" && !Array.isArray(err)) {
            const e = err as Record<string, unknown>;
            candidates.push(e.reasonCode, e.code, e.reason);
            const data = e.data;
            if (data && typeof data === "object" && !Array.isArray(data)) {
                const d = data as Record<string, unknown>;
                candidates.push(d.reasonCode, d.code);
            }
        }
        for (const candidate of candidates) {
            if (typeof candidate === "string" && /^E_[A-Z0-9_]{2,63}$/.test(candidate)) return candidate;
        }
    }
    return null;
}

/** The edge bridge's own typed refusals: it answers before the pod does when
 *  the origin is missing, the breaker is open, the edge budget is spent, or
 *  the pod cannot be reached. None of these is "the pod did not accept". */
const EDGE_REFUSALS = new Map<string, string>([
    ["E_EDGE_THROTTLED", "This relay is throttling this client (E_EDGE_THROTTLED). Wait a moment, then try again."],
    ["E_BRIDGE_BREAKER", "This relay paused calls to the pod after repeated failures (E_BRIDGE_BREAKER). Try again shortly."],
    ["E_BRIDGE_UNREACHABLE", "This relay could not reach the pod (E_BRIDGE_UNREACHABLE)."],
]);

function edgeRefusalText(parsed: unknown): string | null {
    if (!parsed || typeof parsed !== "object") return null;
    const err = (parsed as { error?: unknown }).error;
    if (typeof err !== "string") return null;
    const known = EDGE_REFUSALS.get(err);
    if (known) return known;
    if (/^VANT_PROPERTY_[A-Z0-9_]+_ORIGIN is not configured$/.test(err)) {
        return "This relay has no pod origin configured for this property.";
    }
    return null;
}

/** Shape a refused forward for the ack. A pod 401 is its own typed reason
 *  (the pod requires a credential) instead of the generic upstream failure,
 *  so the relay caller can tell what to fix. Other refusals keep UPST and
 *  name the pod's reason code when it sent one. */
function forwardRefusal(fwd: { err: string; ms: number; status: number; parsed: unknown }): { ok: false; code: string; error: string; ms: number } {
    if (fwd.status === 401) {
        return {
            ok: false,
            code: CODES.POD_AUTH,
            error: "The pod refused the call with 401: it requires a valid pod credential. Send a guest or seat token in the Authorization header, or bind a seat again in Settings.",
            ms: fwd.ms,
        };
    }
    const edge = edgeRefusalText(fwd.parsed);
    if (edge) return { ok: false, code: CODES.UPST, error: edge, ms: fwd.ms };
    const reason = podReasonCode(fwd.parsed);
    return {
        ok: false,
        code: CODES.UPST,
        error: reason ? `The pod refused the call (${reason}).` : fwd.err,
        ms: fwd.ms,
    };
}

export const onRequestPost: Handler = async (context) => {
    const env = context.env;

    // 1. posture: an unmounted relay routes nowhere.
    if (!enabled(env)) {
        return plain(404, { error: "Not Found" });
    }

    // 1a. same-origin/JSON guard: a sibling site could otherwise drive the
    //     cookie-backed browser lane (or spend an operator's relay budget)
    //     with a simple cross-site POST.
    const refused = mutationGuard(context.request);
    if (refused) return refused;

    // 1b. edge budget: every relay POST spends its own per-IP scope before
    // any body read, pod bridge call or hop fetch.
    const budget = rateGate(context, "relay", clientIp(context.request));
    if (budget) return budget;

    // 2a. THE BROWSER LANE (pass-237 doctrine: clients hand INTENT,
    //     never credentials). A request bearing the SAME identity the
    //     pod bridge already forwards (Bearer vguest_* or a bound session
    //     token) and NO signature header rides the bridge lane below:
    //     family gate → pod bridge forward with the SERVER-side token.
    //     No gate secret exists for this lane; nothing in the envelope
    //     ever carries a credential.
    //     A bound account session carries its pod token server-side (HttpOnly
    //     cookie, no Authorization header) — resolve it through the SAME
    //     bridge helper the door forward uses, and accept a guest token or
    //     a scoped operator-seat token (vopcap_). podTokenFor already prefers
    //     a live admin operator seat over an old tab's carried guest token.
    const rawAuth = context.request.headers.get("Authorization");
    const parsedAuth = parseBearerHeader(rawAuth);
    if (!parsedAuth.ok) {
        return plain(TRANSPORT_STATUS.UNAUTHENTICATED, {
            error: "E_RELAY_AUTH_INVALID",
            detail: "The Authorization header must use Bearer <token>.",
        });
    }
    const noSignature = context.request.headers.get(SIGNATURE_HEADER) === null;
    const relayProperty = /^[a-z0-9-]{1,40}$/.test(new URL(context.request.url).searchParams.get("p") ?? "")
        ? (new URL(context.request.url).searchParams.get("p") as string)
        : "local";
    const relayToken = noSignature
        ? await podTokenFor(context, context.request, relayProperty)
        : null;
    // Browser lane exists only when the bridge RESOLVED a real seat token.
    // A bare prefix or an unverified Bearer never makes an anonymous request
    // "browser lane" - the raw Authorization shape was checked above.
    const browserToken = noSignature && relayToken && isBrowserSeatToken(relayToken) ? relayToken : "";
    const browserLane = browserToken.length > 0;

    // 2b. key gate for the RELAY LANE (external webhook senders):
    // fail-closed (no secret = nothing to verify against).
    const secret = gateSecret(env);
    if (!browserLane && secret === null) {
        return plain(503, {
            ok: false,
            code: "E_RELAY_GATE_REQUIRED",
            error:
                "This relay is on but has no gate key, so it refuses every request. The operator must set VANT_RELAY_GATE_KEY in Pages settings.",
        });
    }

    // body cap (the doors' shared posture) + raw bytes for the signature.
    // The shared reader checks a declared oversize early and counts UTF-8
    // BYTES while streaming, so a missing Content-Length cannot force a
    // multi-MB read before the check.
    const bodyRead = await readBodyText(context.request, BODY_LIMIT_BYTES);
    if (!bodyRead.ok) {
        return plain(TRANSPORT_STATUS.TOO_LARGE, { error: "The request body is too large. The limit is 1 MiB." });
    }
    const raw = bodyRead.text;

    // 3. THE GATE (RELAY LANE only; the browser lane is intent-borne):
    // two credential lanes - the header law AND (r/2 SEALED lane) the seal
    // inside the payload. A COMPLETE seal ({ sig, ts } over the ct bytes)
    // that verifies skips the header law — the KEYLESS last mile where a
    // middlebox relay blind-forwards { ct }
    // verbatim and cannot header-sign for the pod it reaches (the seal IS
    // the credential, prd-relay.md §2.2). A PRESENT seal that fails verify
    // refuses like a missigned header; NO seal falls to the header law
    // unchanged. The edge is stateless: the seal's OWN ts window is the
    // honest edge-side memory; the byte-identical replay gate lives at the
    // pod's transport.
    let crew: CrewEnvelope | null = null;
    let sealedPayload: { ct: string; seal: { sig: string; ts: number } } | null = null;
    if (!browserLane) {
        try {
            crew = JSON.parse(raw) as CrewEnvelope;
        } catch (_e) {
            crew = null;
        }
        if (!crew || typeof crew !== "object" || Array.isArray(crew)) {
            return plain(400, { error: "Send a JSON envelope with event, from, ts, nonce, payload, and v." });
        }
        let authenticated = false;
        if (crew.payload && typeof crew.payload === "object" && !Array.isArray(crew.payload)) {
            const p = crew.payload as { ct?: unknown; seal?: unknown };
            const sealPresent = Object.prototype.hasOwnProperty.call(p, "seal") && p.seal !== undefined;
            if (sealPresent) {
                // Parity with the solo edge: a PRESENT seal is the credential
                // lane. A malformed seal (including null or beside a non-string
                // ct) refuses 401 instead of falling back to the header lane.
                if (typeof p.ct !== "string") {
                    return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "The seal shape is invalid." });
                }
                const seal = validSeal(p.seal);
                if (seal === null) {
                    return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "The seal shape is invalid." });
                }
                sealedPayload = { ct: p.ct, seal };
            }
        }
        if (sealedPayload !== null) {
            if (!(await signatureVerdictOk(sealedPayload.ct, sealedPayload.seal.sig, secret as string))) {
                return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "The seal signature is invalid." });
            }
            if (Math.abs(Date.now() - sealedPayload.seal.ts) > FRESHNESS_WINDOW_MS) {
                return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "The seal timestamp is outside the allowed time window. Check the clock and try again." });
            }
            authenticated = true;
        }
        if (!authenticated) {
            const presented = context.request.headers.get(SIGNATURE_HEADER);
            if (presented === null || presented.length === 0) {
                return plain(TRANSPORT_STATUS.UNAUTHENTICATED, {
                    error: `A relay envelope needs the ${SIGNATURE_HEADER} header or a sealed payload. The header is an HMAC-SHA256 hex signature over the raw body bytes.`,
                });
            }
            if (!(await signatureVerdictOk(raw, presented, secret as string))) {
                return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "The signature is invalid." });
            }
        }
    }

    // 4. parse the crew envelope (browser lane) or reuse the gate's parse.
    if (browserLane) {
        let parsedCrew: CrewEnvelope | null = null;
        try {
            parsedCrew = JSON.parse(raw) as CrewEnvelope;
        } catch (_e) {
            parsedCrew = null;
        }
        crew = parsedCrew;
    }
    if (!crew || typeof crew !== "object" || Array.isArray(crew)) {
        return plain(400, { error: "Send a JSON envelope with event, from, ts, nonce, payload, and v." });
    }

    const incomingEvent = typeof crew.event === "string" ? crew.event : "";
    const ts = typeof crew.ts === "number" ? crew.ts : NaN;
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > FRESHNESS_WINDOW_MS) {
        return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "The envelope timestamp is outside the allowed time window. Check the clock and try again." });
    }
    if (incomingEvent !== EVENTS.hop
        && incomingEvent !== EVENTS.sync && incomingEvent !== EVENTS.lost && incomingEvent !== EVENTS.call
        && incomingEvent !== EVENTS.travel && incomingEvent !== EVENTS.ride) {
        return ack({
            received: true,
            event: incomingEvent || "(none)",
            handlers: 0,
            dispatched: 0,
            reply: { ok: false, code: CODES.UNKNOWN_EVENT, error: "This relay accepts relay.hop, relay.sync, relay.lost, relay.call, and relay.travel on the relay lane, plus relay.ride from a paired browser." },
        });
    }

    // A hop makes this edge fetch an arbitrary public origin, so it is not a
    // bridge family: the browser lane (no signature, prefix-shaped seat
    // token) must not reach it. Only the signed/sealed relay lane may hop.
    if (incomingEvent === EVENTS.hop && browserLane) {
        return ack({
            received: true,
            event: incomingEvent,
            handlers: 0,
            dispatched: 0,
            reply: {
                ok: false,
                code: CODES.UNKNOWN_EVENT,
                error: "A relay.hop makes this relay fetch another public origin, so it needs the signed relay lane (X-Signature-256 or a sealed payload). The browser lane carries relay.sync, relay.lost, relay.call, relay.travel, and relay.ride.",
            },
        });
    }

    // ---- the interface-handler bridge (pass 237, §3.3) --------------------
    // The webapp hands INTENT; the edge spends its OWN delegated pod
    // access server-side (the existing pod bridge lib - the browser JS
    // never sees a credential). Bridge families translate to the door's
    // existing verbs; hop propagates untouched below.
    // (pass 271 e2e rung, prd-relay.md §5) THE SEALED RIDE LANE: the paired
    // sovereign browser hands the SEALED envelope { ct } — the edge CANNOT
    // open it (the channel key lives at the pod and with the client; the
    // edge is relay-blind BY LAW) and forwards the door verb relay_ride,
    // whose shared ride core opens, rides, and re-seals. Only the paired
    // browser lane (vguest_ bearer, no signature) reaches this; a relay
    // lane ride still refuses (rides decode at the pod, never here).
    if (incomingEvent === EVENTS.ride && !browserLane) {
        return ack({
            received: true,
            event: incomingEvent,
            handlers: 0,
            dispatched: 0,
            reply: { ok: false, code: CODES.UNKNOWN_EVENT, error: "The pod opens rides because the channel key stays there. This relay only carries sealed rides from a paired browser. Sign the envelope for the pod's own webhook instead." },
        });
    }
    // (the traveler carrier, tr/1) THE TRAVEL FAMILY: the enterprise router
    // object crosses the bridge as a STRUCTURAL packet. guard = the vendored
    // kit's shape law (opaque hex id, append-only ledger, seq == length —
    // the same law the pod's plain copy pins); translate = the door's
    // EXISTING brain_write record slot, id-named so the ledger is
    // address-greppable (the pod face's _travelerToDoor law, mirrored).
    if (incomingEvent === TRAVEL_WIRE_EVENT) {
        const law = travelerShape(crew.payload);
        if (law) {
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: law.code, error: law.error } });
        }
        const traveler = crew.payload as { id: string; tr: string };
        const fwd = await forwardDoorCalls(context, [{
            tool: "brain_write",
            args: {
                name: "traveler-" + traveler.id + "-tr"
                    + (String(traveler.tr).endsWith("1") ? "1" : String(traveler.tr).slice(3)) + ".json",
                content: JSON.stringify(crew.payload),
                format: "json",
            },
        }], browserToken);
        if (!fwd.ok) {
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: forwardRefusal(fwd) });
        }
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 1,
            reply: { ok: true, family: incomingEvent, answer: fwd.parsed, ms: fwd.ms } });
    }
    if (incomingEvent === EVENTS.sync || incomingEvent === EVENTS.lost || incomingEvent === EVENTS.call || incomingEvent === EVENTS.ride) {
        const bp = (crew.payload && typeof crew.payload === "object" && !Array.isArray(crew.payload))
            ? (crew.payload as { entries?: unknown[]; name?: unknown; content?: unknown; format?: unknown; tool?: unknown; method?: unknown; args?: unknown; ct?: unknown })
            : null;
        if (bp === null) {
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.NEEDS_ENVELOPE, error: "The bridge payload shape is invalid. Expected sync { name, content } or { entries: [...] }, lost {}, call { tool | method, args? }, or ride { ct } (the sealed envelope)." } });
        }
        if (incomingEvent === EVENTS.ride && typeof bp.ct !== "string") {
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.NEEDS_ENVELOPE, error: "The bridge payload shape is invalid. Expected sync { name, content } or { entries: [...] }, lost {}, call { tool | method, args? }, or ride { ct } (the sealed envelope)." } });
        }
        if (incomingEvent === EVENTS.sync) {
            const rawEntries = Array.isArray(bp.entries) && bp.entries.length > 0 ? bp.entries : null;
            const entriesOk = rawEntries !== null && rawEntries.every((entry) => {
                if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
                const rec = entry as { name?: unknown; content?: unknown };
                return typeof rec.name === "string" && typeof rec.content === "string";
            });
            const singleOk = rawEntries === null && typeof bp.name === "string" && typeof bp.content === "string";
            if (!entriesOk && !singleOk) {
                return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                    reply: { ok: false, code: CODES.NEEDS_ENVELOPE, error: "The bridge payload shape is invalid. Expected sync { name, content } or { entries: [{ name, content, format? }] }." } });
            }
            if (rawEntries !== null && rawEntries.length > 64) {
                return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                    reply: { ok: false, code: CODES.NEEDS_ENVELOPE, error: "A relay.sync batch carries at most 64 entries." } });
            }
        }
        const entries: Array<{ name?: unknown; content?: unknown; format?: unknown }> =
            incomingEvent === EVENTS.sync && Array.isArray(bp.entries) && bp.entries.length
                ? (bp.entries.slice(0, 64) as Array<{ name?: unknown; content?: unknown; format?: unknown }>)
                : [{ name: bp.name, content: bp.content, format: bp.format }];
        const doorCalls: Array<{ tool: string; args: unknown }> = incomingEvent === EVENTS.ride
            ? [{ tool: "relay_ride", args: { ct: bp.ct } }]
            : incomingEvent === EVENTS.sync
              ? entries.map((en) => ({
                tool: "brain_write",
                args: { name: en.name, content: en.content, format: en.format },
              }))
              : incomingEvent === EVENTS.lost
                ? [{ tool: "context_heartbeat", args: { action: "status" } }, { tool: "brain_current", args: {} }]
                : [{ tool: String(bp?.tool ?? bp?.method ?? ""), args: bp?.args }];
        if (incomingEvent === EVENTS.call && !String(doorCalls[0].tool).trim()) {
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.NEEDS_ENVELOPE, error: "A bridge call needs a tool name (or method) and optional args. The pod checks the rest." } });
        }
        const fwd = await forwardDoorCalls(context, doorCalls, browserToken);
        // Sealed ride: the client reads reply.ok / reply.code and opens reply.ct.
        // Keep the pod's ride ack ({ ok, rode, ct } or a typed E_RIDE_* refusal)
        // at the top of reply, never behind the generic family/answer wrapper,
        // even when the pod marked the refusal in-band (result.ok=false).
        if (incomingEvent === EVENTS.ride) {
            const ride = (fwd.parsed as { result?: unknown } | null)?.result;
            if (ride && typeof ride === "object" && !Array.isArray(ride)) {
                return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 1,
                    reply: { ...(ride as Record<string, unknown>), ms: fwd.ms } });
            }
            if (!fwd.ok) {
                return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                    reply: forwardRefusal(fwd) });
            }
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.UPST, error: "The pod's ride answer could not be read.", ms: fwd.ms } });
        }
        if (!fwd.ok) {
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: forwardRefusal(fwd) });
        }
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 1,
            reply: { ok: true, family: incomingEvent, answer: fwd.parsed, ms: fwd.ms } });
    }

    // 5. the hop frame { origin, path, ct }.
    const payload = (crew.payload && typeof crew.payload === "object" && !Array.isArray(crew.payload))
        ? (crew.payload as { origin?: unknown; path?: unknown; ct?: unknown })
        : null;
    const frame = payload ?? {};

    // origin guard: https-only on the edge (no lab escape), IP literals.
    const origin = typeof frame.origin === "string" ? frame.origin : "";
    let target: URL;
    try {
        target = new URL(origin);
    } catch (_e) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.BAD_ORIGIN, error: "The hop origin is not a valid URL. Send a full, public https origin." } });
    }
    if (target.protocol !== "https:") {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.BAD_ORIGIN, error: "This relay only forwards to an explicit public https origin." } });
    }
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (!host || host.length > 253) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.BAD_ORIGIN, error: "The hop origin has an invalid host name." } });
    }
    const ipLiteral = /^[0-9a-f:.]+$/i.test(host) && (host.indexOf(":") !== -1 || /^[0-9.]+$/.test(host));
    if (ipLiteral) {
        if (isHardPrivateIp(host) || isPrivateIp(host)) {
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.BAD_ORIGIN, error: "This relay refuses private, loopback, link-local, and cloud metadata addresses." } });
        }
    } else {
        // A public hop target is a dotted DNS name. Single-label names
        // (localhost, intranet hosts) and localhost. / *.localhost resolve to
        // loopback or an internal host, so refuse them before any fetch.
        const bare = host.toLowerCase().replace(/\.+$/, "");
        if (!bare || !bare.includes(".") || bare === "localhost" || bare.endsWith(".localhost")) {
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.BAD_ORIGIN, error: "The hop origin must be a public dotted host name. Localhost and single-label hosts are refused." } });
        }
    }

    // path guard: rooted, sane.
    const path = typeof frame.path === "string" ? frame.path : "";
    if (!path.startsWith("/") || path.length > 512 || path.includes("..") || _HAS_CONTROL_CHARS.test(path)
        || !keepsOrigin(path, target)) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.BAD_PATH, error: "The hop path must start with / and be a clean URL path." } });
    }

    // envelope guard: ENCRYPTED PIPES ONLY - no downgrade, ever; typed
    // refusal rides INSIDE the 200 ack (application-level, not HTTP).
    const ct = typeof frame.ct === "string" ? frame.ct : "";
    if (!envelopeShape(ct)) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.NEEDS_ENVELOPE,
                error: "The hop body must be a sealed AES-256-GCM envelope (salt:iv:tag:cipher) made with the end-to-end channel key. Plain text never crosses this relay." } });
    }

    // 6. forward VERBATIM: { ct } rides origin+path; the gate secret
    //    NEVER rides upstream (spent at verification). Typed failures ride
    //    the ack reply honestly instead of errors.
    //    (r/2 SEALED hop-LAST-MILE) a payload that SHIPPED a seal forwards
    //    it beside the ct: the last mile into a pod's own webhook route
    //    stays credentialed even though this edge holds no rider keys —
    //    the seal IS the credential the rider sealed with its key, and
    //    the receiving pod's verify set honors it. No seal, no change.
    //    Only an already-verified complete seal is forwarded; a present but
    //    malformed seal was refused at the auth gate above.
    const forwardSeal = sealedPayload !== null && sealedPayload.ct === ct ? sealedPayload.seal : null;
    if (secret === null) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.UPST, error: "This relay has no gate key to credential the hop." } });
    }
    const t0 = Date.now();
    let text: string;
    // Link a client disconnect and the hop timeout to the same abort signal,
    // matching the solo edge: either one cancels the outbound fetch. The
    // listener stays until the answer is fully read (not only until headers).
    const hopAbort = new AbortController();
    const hopTimer = setTimeout(() => hopAbort.abort(new Error("hop timeout")), HOP_TIMEOUT_MS);
    const onClientAbort = (): void => {
        hopAbort.abort(context.request.signal.reason ?? new Error("client aborted"));
    };
    if (context.request.signal.aborted) onClientAbort();
    else context.request.signal.addEventListener("abort", onClientAbort, { once: true });
    try {
        const forwardBody = JSON.stringify(forwardSeal ? { ct, seal: forwardSeal } : { ct });
        const forwardSig = await hmacHex(
            secret,
            ["POST", target.origin, path, forwardBody].join("\n"),
        );
        const up = await fetch(new URL(path, target), {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-vant-relay": CAPS_VERSION,
                "x-relay-forward": forwardSig,
            },
            body: forwardBody,
            // the origin/path guards checked THIS url: a followed redirect
            // could swap in an unchecked host (http, loopback, metadata)
            redirect: "manual",
            signal: hopAbort.signal,
        });
        if (up.status >= 300 && up.status < 400) {
            await cancelResponseBody(up);
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.UPST, error: "The hop target answered with a redirect. This relay does not follow redirects.", ms: Date.now() - t0 } });
        }
        const answer = await readCappedResponse(up, MAX_CTEXT);
        if (!answer.ok) {
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.UPST, error: answer.tooLarge ? "The hop target answered with a body over the size cap." : "The hop target could not be reached.", ms: Date.now() - t0 } });
        }
        text = answer.text;
    } catch {
        // Fixed sentence: a fetch error message can name DNS or network detail.
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.UPST, error: "The hop target could not be reached.", ms: Date.now() - t0 } });
    } finally {
        clearTimeout(hopTimer);
        context.request.signal.removeEventListener("abort", onClientAbort);
    }
    return ack({
        received: true,
        event: incomingEvent,
        handlers: 0,
        dispatched: 1,
        reply: { ok: true, raw: text, ms: Date.now() - t0 },
    });
};

/** One dispatcher for every verb: without it a GET (or any other non-POST)
 *  falls through to the SPA asset and answers 200 HTML, so a mistyped
 *  method reads as success instead of a routing error. */
export const onRequest: Handler = methods({ POST: onRequestPost }, "POST");
