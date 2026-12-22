import { describe, expect, it } from "vitest";
import * as requestOtp from "../functions/api/auth/request-otp";
import * as verifyOtp from "../functions/api/auth/verify-otp";
import * as authSession from "../functions/api/auth/session";
import * as session from "../functions/api/session";
import * as users from "../functions/api/users";
import * as setStatus from "../functions/api/users/set-status";
import { KV_BINDING } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * Hardening pass: a mistyped method on the account routes must answer a
 * typed 405, not fall through to the SPA asset (observed live on the dev
 * stack: GET /api/auth/request-otp and GET /api/users/set-status answered
 * 200 text/html, and POST /api/auth/session answered an empty 405).
 * api/session.ts already carried this law for GET only ("Without this, a
 * GET falls through to the SPA asset and answers 200 HTML, so a mistyped
 * method reads as success"); every account route now exports an onRequest
 * dispatcher that routes the allowed verbs and answers the rest typed.
 */

type Dispatcher = { onRequest?: (context: PagesContext) => Promise<Response> };

const emptyKv = {
  get: async () => null,
  put: async () => {},
  delete: async () => {},
  list: async () => [],
};

function ctx(method: string, path: string): PagesContext {
  return {
    request: new Request(`https://dash.example${path}`, { method }),
    env: { [KV_BINDING]: emptyKv },
    params: {},
  } as unknown as PagesContext;
}

describe("session probe property rule", () => {
  it("GET /api/auth/session refuses an invalid ?p= with 400 E_BAD_PROPERTY before any store read", async () => {
    const get = (authSession as Dispatcher).onRequest;
    const res = await get!(ctx("GET", "/api/auth/session?p=Bad!Value"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "E_BAD_PROPERTY",
      detail: "The property id is not valid.",
    });
  });
});

const routes: Array<{
  name: string;
  path: string;
  mod: Dispatcher;
  allow: string;
  wrong: string[];
  allowed: Array<{ method: string; path: string; status: number; error?: string }>;
}> = [
  {
    name: "POST /api/auth/request-otp",
    path: "/api/auth/request-otp",
    mod: requestOtp as Dispatcher,
    allow: "POST",
    wrong: ["GET", "PUT", "PATCH", "DELETE"],
    allowed: [{ method: "POST", path: "/api/auth/request-otp", status: 400, error: "E_BAD_BODY" }],
  },
  {
    name: "POST /api/auth/verify-otp",
    path: "/api/auth/verify-otp",
    mod: verifyOtp as Dispatcher,
    allow: "POST",
    wrong: ["GET", "PUT", "PATCH", "DELETE"],
    allowed: [{ method: "POST", path: "/api/auth/verify-otp", status: 400, error: "E_BAD_BODY" }],
  },
  {
    name: "GET, DELETE /api/auth/session",
    path: "/api/auth/session",
    mod: authSession as Dispatcher,
    allow: "GET, DELETE",
    wrong: ["POST", "PUT", "PATCH"],
    allowed: [{ method: "GET", path: "/api/auth/session", status: 401, error: "E_NO_SESSION" }],
  },
  {
    name: "POST, DELETE /api/session",
    path: "/api/session",
    mod: session as Dispatcher,
    allow: "POST, DELETE",
    wrong: ["PUT", "PATCH", "OPTIONS"],
    // an invalid ?p= is refused typed before any store is touched
    allowed: [{ method: "DELETE", path: "/api/session?p=bad!id", status: 400 }],
  },
  {
    name: "GET, POST /api/users",
    path: "/api/users",
    mod: users as Dispatcher,
    allow: "GET, POST",
    wrong: ["PUT", "PATCH", "DELETE"],
    allowed: [{ method: "GET", path: "/api/users", status: 401, error: "E_NO_SESSION" }],
  },
  {
    name: "POST /api/users/set-status",
    path: "/api/users/set-status",
    mod: setStatus as Dispatcher,
    allow: "POST",
    wrong: ["GET", "PUT", "PATCH", "DELETE"],
    allowed: [{ method: "POST", path: "/api/users/set-status", status: 401, error: "E_NO_SESSION" }],
  },
];

describe("account routes answer a typed 405 for other methods", () => {
  for (const route of routes) {
    it(`${route.name}: wrong methods answer 405 E_METHOD_NOT_ALLOWED with allow`, async () => {
      expect(route.mod.onRequest).toBeTypeOf("function");
      const onRequest = route.mod.onRequest!;
      for (const method of route.wrong) {
        const res = await onRequest(ctx(method, route.path));
        expect(res.status, `${method} ${route.path}`).toBe(405);
        expect(res.headers.get("Content-Type")).toContain("application/json");
        const body = (await res.json()) as { error?: string; allow?: string };
        expect(body, `${method} ${route.path}`).toEqual({
          error: "E_METHOD_NOT_ALLOWED",
          allow: route.allow,
        });
      }
    });
  }

  it("allowed methods still reach their real handler through onRequest", async () => {
    for (const route of routes) {
      const onRequest = route.mod.onRequest!;
      for (const call of route.allowed) {
        const res = await onRequest(ctx(call.method, call.path));
        expect(res.status, `${call.method} ${call.path}`).toBe(call.status);
        if (call.error) {
          const body = (await res.json()) as { error?: string };
          expect(body.error, `${call.method} ${call.path}`).toBe(call.error);
        }
      }
    }
  });
});
