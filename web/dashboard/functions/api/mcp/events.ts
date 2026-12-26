import type { Handler, PagesContext } from "../../types";
import { forward } from "../../lib/bridge";
import { methods } from "../../lib/methods";

export const onRequestGet: Handler = (context: PagesContext) =>
  forward(context, context.request, { requireSeat: true });

export const onRequest: Handler = methods({ GET: onRequestGet }, "GET");
