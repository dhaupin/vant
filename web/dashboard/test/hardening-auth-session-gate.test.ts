import { describe, expect, it } from "vitest";
import { onRequestGet } from "../functions/api/auth/session";
import { KV_BINDING } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * Hardening pin: GET /api/auth/session spends its own edge rate budget
 * (`auth-session` scope) before any KV read. A bsess_-shaped random cookie
 * used to cost one store read per request with no limit.
 */

const emptyKv = {
  get: async () => null,
  put: async () => {},
  delete: async () => {},
  list: async () => [],
};

function ctx(ip: string, limit = "2", kv: unknown = emptyKv): PagesContext {
  return {
    request: new Request("https://dash.example/api/auth/session?p=local", {
      headers: { "CF-Connecting-IP": ip },
    }),
    env: { [KV_BINDING]: kv, VANT_EDGE_RATE_PER_MIN: limit },
    params: {},
  } as unknown as PagesContext;
}

describe("GET /api/auth/session spends the edge rate budget", () => {
  it("answers 429 E_EDGE_THROTTLED with Retry-After once the per-IP budget is spent", async () => {
    const ip = "198.51.100.77";
    const first = await onRequestGet(ctx(ip));
    expect(first.status).toBe(401);
    const second = await onRequestGet(ctx(ip));
    expect(second.status).toBe(401);
    const third = await onRequestGet(ctx(ip));
    expect(third.status).toBe(429);
    expect(third.headers.get("Retry-After")).toMatch(/^\d+$/);
    const body = (await third.json()) as { error?: string; retryAfterSeconds?: number };
    expect(body.error).toBe("E_EDGE_THROTTLED");
    expect(typeof body.retryAfterSeconds).toBe("number");
  });

  it("another client address keeps its own budget (control)", async () => {
    const res = await onRequestGet(ctx("198.51.100.78"));
    expect(res.status).toBe(401);
  });

  it("spends the budget before any store read", async () => {
    const ip = "198.51.100.79";
    const noStore = (): PagesContext => ({
      request: new Request("https://dash.example/api/auth/session?p=local", {
        headers: { "CF-Connecting-IP": ip },
      }),
      env: { VANT_EDGE_RATE_PER_MIN: "1" },
      params: {},
    }) as unknown as PagesContext;
    const first = await onRequestGet(noStore());
    expect(first.status).toBe(503);
    const second = await onRequestGet(noStore());
    expect(second.status).toBe(429);
  });
});
