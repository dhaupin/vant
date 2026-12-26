import type { PagesContext } from "../types";
import { checkRequestBudget } from "./edge-control.cjs";

/**
 * Pre-auth request budget shared by the solo hop and stream doors.
 *
 * This runs before any body read, JSON parse or HMAC verification, so an
 * unauthenticated caller cannot spend the isolate's CPU or memory budget
 * without limit. The window map lives in edge-control.cjs and is bounded.
 * CF-Connecting-IP is the only client address trusted; a caller-supplied
 * X-Forwarded-For would buy a fresh budget per spoofed value.
 */

export function clientIp(request: Request): string {
    return request.headers.get("CF-Connecting-IP")?.trim() || "local";
}

export function rateLimitResponse(context: PagesContext): Response | null {
    const refusal = checkRequestBudget(context.env, clientIp(context.request));
    if (!refusal) return null;
    return new Response(JSON.stringify({
        ok: false,
        code: refusal.code,
        error: "This client made too many requests. Wait a moment, then try again.",
        retryAfterSeconds: refusal.retryAfterSeconds,
    }), {
        status: 429,
        headers: {
            "content-type": "application/json",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "cache-control": "no-store",
            "retry-after": String(refusal.retryAfterSeconds),
        },
    });
}
