import type { Handler } from "../types";

/** Route an API file's allowed verbs through one dispatcher and answer every
 *  other method with a typed 405 JSON body. Without an onRequest export a
 *  GET to a POST-only (or unknown) API path falls through to the SPA asset
 *  (200 HTML), so a mistyped method reads as success. */
export function methods(
    handlers: Partial<Record<string, Handler>>,
    allow: string,
): Handler {
    return (context) => {
        const handler = handlers[context.request.method];
        if (handler) return handler(context);
        return Promise.resolve(
            new Response(JSON.stringify({ error: "E_METHOD_NOT_ALLOWED", allow }), {
                status: 405,
                headers: {
                    "Content-Type": "application/json",
                    Allow: allow,
                    "X-Content-Type-Options": "nosniff",
                    "Referrer-Policy": "no-referrer",
                    "Cache-Control": "no-store",
                },
            }),
        );
    };
}
