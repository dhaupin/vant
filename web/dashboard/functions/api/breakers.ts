import type { Handler } from "../types";
import { breakerStates } from "../lib/bridge";
import { methods } from "../lib/methods";

export const onRequestGet: Handler = async (_context) => {
  return new Response(
    JSON.stringify({ breakers: breakerStates(), note: "This shows failures seen by this edge worker. The pod's own breaker is the source of truth." }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
};

export const onRequest: Handler = methods({ GET: onRequestGet }, "GET");
