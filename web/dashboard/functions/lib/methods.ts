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
    const method = context.request.method;
    // Own-property lookup only: an arbitrary HTTP method token such as
    // "constructor" or "toString" must not resolve Object.prototype and be
    // called as a handler (it returns a non-Response or throws).
    const handler = Object.prototype.hasOwnProperty.call(handlers, method) ? handlers[method] : undefined;
    if (typeof handler === "function") return handler(context);
    return Promise.resolve(
      new Response(JSON.stringify({ error: "E_METHOD_NOT_ALLOWED", allow }), {
        status: 405,
        headers: { "Content-Type": "application/json", Allow: allow },
      }),
    );
  };
}
