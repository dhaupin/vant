import type { Handler } from "../types";

/**
 * Catch-all for unknown /api/* paths. Without it a GET to a mistyped API
 * path falls through to the SPA asset (200 HTML), and a non-GET answers an
 * empty 405: neither tells a caller that no route exists. Static function
 * routes win over this catch-all, so only unmatched paths land here.
 */
export const onRequest: Handler = async () =>
  new Response(
    JSON.stringify({ error: "E_NOT_FOUND", detail: "No API route exists at this path." }),
    {
      status: 404,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    },
  );
