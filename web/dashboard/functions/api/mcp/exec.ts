import type { Handler, PagesContext } from "../../types";
import { forward } from "../../lib/bridge";
import { methods } from "../../lib/methods";

export const onRequestPost: Handler = (context: PagesContext) => forward(context, context.request);

export const onRequest: Handler = methods({ POST: onRequestPost }, "POST");
