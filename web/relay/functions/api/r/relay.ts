import type { Handler } from "../../types";
import {
    LIMITS,
    CODE_EDGE_THROTTLED,
    acquire,
    hmacHex,
} from "../../lib/edge-control.cjs";
import { methods } from "../../lib/methods";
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
} from "../../lib/relay-contract.cjs";
import { readBodyText, readCappedResponse, cancelResponseBody } from "../../lib/body";
import { refusedIpLiteral, refusedLocalName } from "../../lib/host-guard";
import { rateLimitResponse } from "../../lib/rate-guard";

/**
 * SOLO-relay flavor, r/2 (pass 236 ruling): a PURE relay anyone hosts
 * SOLO - chain hops ONLY, no admin surfaces BY CONSTRUCTION. The wire is
 * WEBHOOK-NATIVE: the same crew-shaped envelope the pod's webhook
 * transport serves (web/kit/contracts/relay-contract.js r/2, vendored +
 * pinned). The retired r/1 REST hop face (/api/r/exec + x-relay-gate) is
 * gone; this intake is POST /api/r/relay.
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
 *   7. bounded fan-out - 16 forwards run, 64 wait, the next is refused
 *                      with 503 + Retry-After (drop-new). The forward
 *                      carries an x-relay-forward HMAC the upstream can
 *                      verify with the same gate secret; the secret never
 *                      rides upstream (vant#605).
 *
 * Method: POST only. onRequest answers every other verb with a typed 405
 * JSON (E_METHOD_NOT_ALLOWED), never the SPA fallback HTML.
 *
 * Ack shape (r/2): { received, event, handlers, dispatched, reply } - the
 * forward's answer rides the SAME post's ack back (reply.raw verbatim).
 */

const BODY_LIMIT = 1024 * 1024;     // the doors' shared 1 MiB cap
const FRESHNESS_WINDOW_MS = 10 * 60 * 1000;
const FORWARD_HEADER = "x-relay-forward"; // HMAC over METHOD + origin + path + body

/** Structured edge log. Fields only: never a body, a secret or a header. */
function logEdge(fields: Record<string, unknown>): void {
    try {
        console.log(JSON.stringify({ edge: "relay", ...fields }));
    } catch (_e) {
        // A log line never fails a request.
    }
}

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

interface RelayAck {
    received: boolean;
    event: string;
    handlers: number;
    dispatched: number;
    reply?: unknown;
}

// (repo lint gate) built from char codes to avoid the no-control-regex
// rule — the same convention lib/vaf.js uses for its control-char scan;
// semantics identical to the literal /[\x00-\x1f]/ it replaces.
const _HAS_CONTROL_CHARS = new RegExp(
    '[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + ']',
    'u',
);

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

function plain(status: number, payload: unknown, extra: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            "content-type": "application/json",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            ...extra,
        },
    });
}

/** WebCrypto HMAC-SHA256 over the exact raw bytes + constant-time compare. */
async function signatureVerdictOk(raw: string, presented: string, secret: string): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/i.test(presented)) return false;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", key, enc.encode(raw));
    const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
    // constant-time: both sides are fixed 64-hex digests at this point
    let diff = 0;
    for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ presented.charCodeAt(i);
    return diff === 0;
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

export const onRequestPost: Handler = async (context) => {
    const env = context.env;

    // 1. posture: an unmounted relay routes nowhere.
    if (!enabled(env)) {
        return plain(404, { error: "Not Found" });
    }

    // 2. key gate: fail-closed (no secret = nothing to verify against).
    const secret = gateSecret(env);
    if (secret === null) {
        return plain(503, {
            ok: false,
            code: "E_RELAY_GATE_REQUIRED",
            error:
                "This solo relay is gated but has no gate secret set - it accepts nothing until the operator sets VANT_RELAY_GATE_KEY in Pages settings.",
        });
    }

    // 2b. pre-auth request budget: spend it before reading the body or
    // verifying a signature, so an unauthenticated caller cannot spend the
    // isolate's CPU and memory without limit.
    const limited = rateLimitResponse(context);
    if (limited) {
        logEdge({ event: "request_refused", code: CODE_EDGE_THROTTLED });
        return limited;
    }

    // body cap (the doors' shared posture) + raw bytes for the signature.
    // A declared length over the cap refuses before the read; a streamed
    // body is read under the same byte cap and cancelled once crossed, so
    // a chunked request cannot make the edge buffer it just to answer 413.
    const bodyRead = await readBodyText(context.request, BODY_LIMIT);
    if (!bodyRead.ok) {
        return plain(TRANSPORT_STATUS.TOO_LARGE, { error: "Body too large (1 MiB cap)" });
    }
    const raw = bodyRead.text;

    // 3. THE GATE: two credential lanes, the header law AND the SEALED lane.
    // (r/2 SEALED lane) A COMPLETE seal inside the payload ({ sig, ts } over
    // the ct bytes) is its own credential: a valid seal skips the header
    // law — the KEYLESS last mile where the middlebox relay blind-forwards
    // { ct }
    // verbatim and cannot header-sign for the pod it reaches (the seal IS
    // the credential, prd-relay.md §2.2). A PRESENT seal that fails verify
    // refuses like a missigned header; NO seal falls to the header law
    // unchanged (the pod's own crew sends). The edge is stateless: no
    // cross-request replay cache — the seal's OWN ts window is the honest
    // edge-side memory; the byte-identical replay gate lives at the pod.
    let crew: CrewEnvelope | null = null;
    try {
        crew = JSON.parse(raw) as CrewEnvelope;
    } catch (_e) {
        crew = null;
    }
    if (!crew || typeof crew !== "object" || Array.isArray(crew)) {
        return plain(400, { error: "The relay intake expects a JSON envelope: { event, from, ts, nonce, payload, v }." });
    }

    let authenticated = false;
    let sealedPayload: { ct: string; seal: { sig: string; ts: number } } | null = null;
    if (crew.payload && typeof crew.payload === "object" && !Array.isArray(crew.payload)) {
        const p = crew.payload as { ct?: unknown; seal?: unknown };
        const sealPresent = Object.prototype.hasOwnProperty.call(p, "seal") && p.seal !== undefined;
        if (sealPresent) {
            const s = (p.seal && typeof p.seal === "object" && !Array.isArray(p.seal))
                ? p.seal as { sig?: unknown; ts?: unknown }
                : null;
            if (s === null || typeof p.ct !== "string" || typeof s.sig !== "string"
                || typeof s.ts !== "number" || !Number.isFinite(s.ts)) {
                return plain(TRANSPORT_STATUS.UNAUTHENTICATED, {
                    error: "Invalid seal: a present seal must be a complete { sig: string, ts: number } object over the ct.",
                });
            }
            sealedPayload = { ct: p.ct, seal: { sig: s.sig, ts: s.ts } };
        }
    }
    if (sealedPayload !== null) {
        if (!(await signatureVerdictOk(sealedPayload.ct, sealedPayload.seal.sig, secret))) {
            return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "Invalid seal signature" });
        }
        if (Math.abs(Date.now() - sealedPayload.seal.ts) > FRESHNESS_WINDOW_MS) {
            return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "Stale seal: ts outside the replay window" });
        }
        authenticated = true;
    }
    if (!authenticated) {
        const presented = context.request.headers.get(SIGNATURE_HEADER);
        if (presented === null || presented.length === 0) {
            return plain(TRANSPORT_STATUS.UNAUTHENTICATED, {
                error: `A r/2 relay envelope requires the ${SIGNATURE_HEADER} header (or a sealed payload): HMAC-SHA256 hex over the raw body bytes.`,
            });
        }
        if (!(await signatureVerdictOk(raw, presented, secret))) {
            return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "Invalid signature" });
        }
    }

    // 4. event + freshness already parsed above;
    const incomingEvent = typeof crew.event === "string" ? crew.event : "";
    const ts = typeof crew.ts === "number" ? crew.ts : NaN;
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > FRESHNESS_WINDOW_MS) {
        return plain(TRANSPORT_STATUS.UNAUTHENTICATED, { error: "Stale envelope: ts outside the freshness window" });
    }
    if (incomingEvent !== EVENTS.hop) {
        // relay.ride is a POD-face event (the channel key lives with the
        // pod; the edge holds no keys to open rides and never fakes it).
        return ack({
            received: true,
            event: incomingEvent || "(none)",
            handlers: 0,
            dispatched: 0,
            reply: { ok: false, code: CODES.UNKNOWN_EVENT, error: "this solo relay edge forwards relay.hop envelopes only (rides decode at the pod)." },
        });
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
            reply: { ok: false, code: CODES.BAD_ORIGIN, error: "Hop origin unparseable - explicit client-declared origins only." } });
    }
    if (target.protocol !== "https:") {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.BAD_ORIGIN, error: "This solo relay only forwards to explicit, public, https origins." } });
    }
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (!host || host.length > 253) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.BAD_ORIGIN, error: "Hop hostname malformed." } });
    }
    if (refusedIpLiteral(host)) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.BAD_ORIGIN, error: "Private/loopback/link-local/metadata hop targets are refused on the edge." } });
    }
    if (refusedLocalName(host)) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.BAD_ORIGIN, error: "The hop origin must be a public dotted host name. Localhost and single-label hosts are refused." } });
    }

    // path guard: rooted, sane.
    const path = typeof frame.path === "string" ? frame.path : "";
    if (!path.startsWith("/") || path.length > 512 || path.includes("..") || _HAS_CONTROL_CHARS.test(path)
        || !keepsOrigin(path, target)) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.BAD_PATH, error: "Hop path must be a rooted, sane URL path." } });
    }

    // envelope guard: ENCRYPTED PIPES ONLY - no downgrade, ever; typed
    // refusal rides INSIDE the 200 ack (application-level, not HTTP).
    const ct = typeof frame.ct === "string" ? frame.ct : "";
    if (!envelopeShape(ct)) {
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.NEEDS_ENVELOPE,
                error: "The hop body must be an AES-256-GCM envelope (salt:iv:tag:cipher) keyed by the e2e channel key - plaintext never hops." } });
    }

    // 6. forward VERBATIM: { ct } rides origin+path; the gate secret
    //    NEVER rides upstream (spent at verification). Typed failures ride
    //    the ack reply honestly instead of errors.
    //    (r/2 SEALED hop-LAST-MILE) a payload that SHIPPED a seal forwards
    //    it beside the ct: the last mile into a pod's own webhook route
    //    stays credentialed even though this relay holds no gate key of
    //    its own — the seal IS the credential the rider sealed with its
    //    key, and the receiving pod's verify set honors it. No seal, no
    //    change: the bare { ct } forward stays byte-exact.
    // Forward ONLY the complete seal validated at intake; never coerce a
    // malformed object into an invalid upstream credential.
    const forwardSeal = sealedPayload ? sealedPayload.seal : null;
    // Bounded fan-out (vant#605): at most LIMITS.maxInFlight forwards run
    // now, at most LIMITS.maxQueue wait, and the next request is refused
    // with Retry-After. Drop-new, never drop-accepted.
    const slot = await acquire(LIMITS);
    if (!slot.ok) {
        logEdge({ event: "forward_refused", code: slot.code, inFlight: slot.inFlight, queued: slot.queued });
        return plain(503, {
            ok: false,
            code: slot.code,
            error: "The edge is at its forward ceiling. Retry after the hint.",
            inFlight: slot.inFlight,
            queued: slot.queued,
            retryAfter: slot.retryAfter,
        }, { "retry-after": String(slot.retryAfter) });
    }

    const t0 = Date.now();
    let text: string;
    const hopAbort = new AbortController();
    const hopTimer = setTimeout(() => hopAbort.abort(new Error("hop timeout")), HOP_TIMEOUT_MS);
    const onClientAbort = (): void => {
        hopAbort.abort(context.request.signal.reason ?? new Error("client aborted"));
    };
    if (context.request.signal.aborted) onClientAbort();
    else context.request.signal.addEventListener("abort", onClientAbort, { once: true });
    try {
        const forwardBody = JSON.stringify(forwardSeal ? { ct, seal: forwardSeal } : { ct });
        // The forward credential (vant#605): the upstream verifies this
        // digest with the same gate secret. The secret itself never rides.
        const forwardSig = await hmacHex(
            secret,
            ["POST", target.origin, path, forwardBody].join("\n"),
        );
        const up = await fetch(new URL(path, target), {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-vant-relay": CAPS_VERSION,
                [FORWARD_HEADER]: forwardSig,
            },
            body: forwardBody,
            // the origin/path guards checked THIS url: a followed redirect
            // could swap in an unchecked host (http, loopback, metadata)
            redirect: "manual",
            signal: hopAbort.signal,
        });
        if (up.status >= 300 && up.status < 400) {
            await cancelResponseBody(up);
            logEdge({ event: "forward", ok: false, code: CODES.UPST, ms: Date.now() - t0 });
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.UPST, error: "The hop target answered with a redirect. This relay does not follow redirects.", ms: Date.now() - t0 } });
        }
        const answer = await readCappedResponse(up, MAX_CTEXT);
        if (!answer.ok) {
            logEdge({ event: "forward", ok: false, code: CODES.UPST, ms: Date.now() - t0 });
            return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
                reply: { ok: false, code: CODES.UPST, error: answer.tooLarge ? "The hop target answered beyond the body cap." : "The hop target could not be reached.", ms: Date.now() - t0 } });
        }
        text = answer.text;
        logEdge({ event: "forward", ok: true, status: up.status, ms: Date.now() - t0 });
    } catch {
        // Fixed sentence: a fetch error message can name DNS or network detail.
        logEdge({ event: "forward", ok: false, code: CODES.UPST, ms: Date.now() - t0 });
        return ack({ received: true, event: incomingEvent, handlers: 0, dispatched: 0,
            reply: { ok: false, code: CODES.UPST, error: "The hop target could not be reached.", ms: Date.now() - t0 } });
    } finally {
        clearTimeout(hopTimer);
        context.request.signal.removeEventListener("abort", onClientAbort);
        slot.release();
    }
    return ack({
        received: true,
        event: incomingEvent,
        handlers: 0,
        dispatched: 1,
        reply: { ok: true, raw: text, ms: Date.now() - t0 },
    });
};

export const onRequest: Handler = methods({ POST: onRequestPost }, "POST");
