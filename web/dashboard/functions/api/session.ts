import type { Handler, PagesContext } from "../types";
import { establishSession, clearSession, json } from "../lib/bridge";
import { mutationGuard } from "../lib/origin-guard";

export const onRequestPost: Handler = async (context: PagesContext) => {
  const refused = mutationGuard(context.request);
  if (refused) return refused;
  const property = new URL(context.request.url).searchParams.get("p") ?? "local";
  return establishSession(context.request, context.env, property);
};

export const onRequestDelete: Handler = async (context: PagesContext) => {
  const refused = mutationGuard(context.request);
  if (refused) return refused;
  const property = new URL(context.request.url).searchParams.get("p") ?? "local";
  return clearSession(context.request, context.env, property);
};

/** Without this, a GET falls through to the SPA asset and answers 200 HTML,
 *  so a mistyped method reads as success instead of a routing error. */
export const onRequestGet: Handler = async () =>
  json({ error: "E_METHOD_NOT_ALLOWED", allow: "POST, DELETE" }, 405);

/** One dispatcher for every other verb (PUT, PATCH, OPTIONS, HEAD): the
 *  allowed verbs reach their handlers, everything else answers the same
 *  typed 405 as GET. */
export const onRequest: Handler = (context) => {
  const method = context.request.method;
  if (method === "POST") return onRequestPost(context);
  if (method === "DELETE") return onRequestDelete(context);
  return onRequestGet(context);
};
