import type { Handler, PagesContext } from "../../types";
import { forward } from "../../lib/bridge";
import { methods } from "../../lib/methods";
import { mutationGuard } from "../../lib/origin-guard";

export const onRequestPost: Handler = async (context: PagesContext) => {
  const refused = mutationGuard(context.request);
  if (refused) return refused;
  return forward(context, context.request, { requireSeat: true });
};

export const onRequest: Handler = methods({ POST: onRequestPost }, "POST");
