import type { Handler } from "../../types";
import {
    SIGNATURE_HEADER,
    EDGE_ENV_KEYS,
    HOP_TIMEOUT_MS,
} from "../../lib/relay-contract.cjs";
import { refusedIpLiteral, refusedLocalName } from "../../lib/host-guard";
import { acquireStream } from "../../lib/edge-control.cjs";
import { cancelResponseBody } from "../../lib/body";
import { rateLimitResponse } from "../../lib/rate-guard";
import { methods } from "../../lib/methods";

/**
 * SOLO-relay flavor: GET /api/r/events - the r/2 SSE stream-through
 * (prd-relay.md §3.2 scope note). A DECLARED stream (origin + path, the
 * same guards the hop intake runs) whose BYTES pipe through verbatim:
 * the relay opens the upstream stream and stays BLIND.
 *
 * The r/2 gate on a GET: there is no body to sign, so the DECLARATION is
 * the signed payload - X-Signature-256 = HMAC-SHA256 hex over the exact
 * query string bytes (origin + path + ts), verified with WebCrypto and a
 * constant-time digest compare. The gate secret is spent at verification
 * and NEVER rides upstream.
 *
 * Laws (r/2, parity with the pod face):
 *   1. posture gate - VANT_RELAY_ENABLED; off = no route (404)
 *   2. key gate     - no gate secret serves nothing (503 fail-closed)
 *   3. the gate     - HMAC over the query bytes; missing/mis-signed 401;
 *                     stale ts 401 (the edge is stateless - the ts window
 *                     is the honest edge-side freshness memory)
 *   4. NO envelope here - a stream has no request body to close; the
 *      stream rides THROUGH BLIND (byte-verbatim). The relay still
 *      cannot read it: it holds no keys and never decodes. Honest limit,
 *      stated live on the caps page: stream CONTENT shapes cross hop-
 *      visible until the e2e rung wraps the feed itself.
 *   5. origin guard - https-only (no lab escape on the edge), IP-literal
 *      range checks (metadata + hard-private NEVER pass); names by
 *      reachability at fetch time.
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

function json(status: number, payload: unknown, extraHeaders: Record<string, string> = {}): Response {
    // Small-arm hardening (pass 234, kept): every stream refusal answers
    // no-sniff and no-referrer (nothing here reveals the stream's contents).
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            "content-type": "application/json",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            ...extraHeaders,
        },
    });
}

/** WebCrypto HMAC-SHA256 over the exact declaration bytes. */
async function signatureVerdictOk(declaration: string, presented: string, secret: string): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/i.test(presented)) return false;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", key, enc.encode(declaration));
    const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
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

export const onRequestGet: Handler = async (context) => {
    const env = context.env;

    // 1. posture
    if (!enabled(env)) {
        return json(404, { error: "Not Found" });
    }

    // 2. key gate
    const secret = gateSecret(env);
    if (secret === null) {
        return json(503, {
            ok: false,
            code: "E_RELAY_GATE_REQUIRED",
            error: "This relay is gated but has no gate secret set - it refuses all streams until the operator sets VANT_RELAY_GATE_KEY in Pages settings.",
        });
    }

    // 2b. pre-auth request budget: spend it before body/signature parsing.
    const limited = rateLimitResponse(context);
    if (limited) return limited;

    // 3. the gate: HMAC over the exact declaration bytes
    const url = new URL(context.request.url);
    const origin = url.searchParams.get("origin") ?? "";
    const path = url.searchParams.get("path") ?? "";
    const tsRaw = url.searchParams.get("ts") ?? "";
    const declaration = url.search; // the signed bytes = the query
    const presented = context.request.headers.get(SIGNATURE_HEADER);
    if (presented === null || presented.length === 0) {
        return json(401, {
            error: `A r/2 relay stream requires the ${SIGNATURE_HEADER} header: HMAC-SHA256 hex over the raw query-string declaration.`,
        });
    }
    if (!(await signatureVerdictOk(declaration, presented, secret))) {
        return json(401, { error: "Invalid signature" });
    }
    if (!/^\d{1,16}$/.test(tsRaw)) {
        return json(401, { error: "Invalid declaration: ts must be an integer epoch in milliseconds" });
    }
    const ts = parseInt(tsRaw, 10);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > FRESHNESS_WINDOW_MS) {
        return json(401, { error: "Stale declaration: ts outside the freshness window" });
    }

    // 4. the declared stream target (same guards as the intake, no envelope)
    let target: URL;
    try {
        target = new URL(origin);
    } catch (_e) {
        return json(403, {
            ok: false,
            error: "Stream origin unparseable - explicit client-declared origins only.",
        });
    }
    if (target.protocol !== "https:") {
        return json(403, {
            ok: false,
            error: "This relay only forwards to explicit, public, https origins.",
        });
    }
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (!host || host.length > 253) {
        return json(403, { ok: false, error: "Stream hostname malformed." });
    }
    if (refusedIpLiteral(host)) {
        return json(403, {
            ok: false,
            error: "Private/loopback/link-local/metadata stream targets are refused on the edge.",
        });
    }
    if (refusedLocalName(host)) {
        return json(403, {
            ok: false,
            error: "Stream origin must be a public dotted host name. Localhost and single-label hosts are refused.",
        });
    }
    if (!path.startsWith("/") || path.length > 512 || path.includes("..") || _HAS_CONTROL_CHARS.test(path)
        || !keepsOrigin(path, target)) {
        return json(400, { ok: false, error: "Stream path must be a rooted, sane URL path." });
    }

    // 5. hold a per-isolate stream slot (drop-new, no queue). A live stream
    //    can hold its slot indefinitely, so the next stream is refused before
    //    any upstream fetch and the slot frees on end, error, or client cancel.
    const slot = acquireStream();
    if (!slot.ok) {
        return json(503, {
            ok: false,
            code: slot.code,
            error: "This relay isolate is at its live-stream limit. Retry shortly.",
            inFlight: slot.inFlight,
            retryAfter: slot.retryAfter,
        }, { "retry-after": String(slot.retryAfter) });
    }

    let handedOff = false;
    try {
        // 6. the stream-through: GET upstream, pipe BYTES verbatim (blind both
        //    directions; the gate secret never rides upstream). SSE is long-
        //    lived: the connect timeout applies only to first-byte reachability
        //    (AbortSignal.timeout would also abort the BODY, killing every live
        //    stream HOP_TIMEOUT_MS in) - so the timer is cleared once headers land.
        const connect = new AbortController();
        const connectTimer = setTimeout(() => connect.abort(new Error("connect timeout")), HOP_TIMEOUT_MS);
        const onClientAbort = (): void => {
            connect.abort(context.request.signal.reason ?? new Error("client aborted"));
        };
        if (context.request.signal.aborted) onClientAbort();
        else context.request.signal.addEventListener("abort", onClientAbort, { once: true });
        let up: Response | Error;
        try {
            up = await fetch(new URL(path, target), {
                method: "GET",
                headers: {
                    "accept": "text/event-stream",
                    "cache-control": "no-store",
                    "x-vant-relay": "r/2",
                },
                // the origin/path guards checked THIS url: a followed redirect
                // could swap in an unchecked host (http, loopback, metadata)
                redirect: "manual",
                signal: connect.signal,
            }).then(
                (r) => r,
                (e: unknown) => (e instanceof Error ? e : new Error("fetch failed")),
            );
        } finally {
            clearTimeout(connectTimer);
            context.request.signal.removeEventListener("abort", onClientAbort);
        }
        if (!(up instanceof Response)) {
            return json(502, { ok: false, error: "The stream target could not be reached." });
        }
        if (up.status >= 300 && up.status < 400) {
            await cancelResponseBody(up);
            return json(502, { ok: false, error: "The stream target answered with a redirect. This relay does not follow redirects." });
        }
        if (!(up.status >= 200 && up.status < 300)) {
            await cancelResponseBody(up);
            return json(502, { ok: false, error: "The stream target answered outside posture (non-2xx)." });
        }
        if (!up.body) {
            return json(502, { ok: false, error: "The stream target answered without a body to stream." });
        }

        // BYTE-VERBATIM pipe: bytes ride through untouched, and the wrapper
        // returns the slot when the stream ends, errors, or the client cancels.
        const reader = up.body.getReader();
        let streamDone = false;
        const release = (): void => {
            if (streamDone) return;
            streamDone = true;
            slot.release();
        };
        const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const { done, value } = await reader.read();
                    if (done) {
                        release();
                        controller.close();
                        return;
                    }
                    if (value) controller.enqueue(value);
                } catch (error) {
                    release();
                    controller.error(error);
                }
            },
            cancel(reason) {
                release();
                return reader.cancel(reason);
            },
        });
        handedOff = true;
        return new Response(body, {
            status: 200,
            headers: {
                "content-type": up.headers.get("content-type") ?? "text/event-stream",
                "cache-control": "no-store",
                "x-relay-streamed": "r/2",
                "x-content-type-options": "nosniff",
                "referrer-policy": "no-referrer",
            },
        });
    } finally {
        if (!handedOff) slot.release();
    }
};

export const onRequest: Handler = methods({ GET: onRequestGet }, "GET");
