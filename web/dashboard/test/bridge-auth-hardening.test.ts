import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { forward } from "../functions/lib/bridge";
import { mutationGuard } from "../functions/lib/origin-guard";
import { BODY_LIMIT_BYTES } from "../functions/lib/body";
import { makeAccounts } from "../functions/lib/accounts";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import { onRequestPost as execPost } from "../functions/api/mcp/exec";
import { onRequestPost as sessionPost, onRequestDelete as sessionDelete } from "../functions/api/session";
import { onRequestPost as setStatusPost } from "../functions/api/users/set-status";
import { onRequestPost as usersPost } from "../functions/api/users";
import { onRequestPost as requestOtpPost } from "../functions/api/auth/request-otp";
import { onRequestPost as verifyOtpPost } from "../functions/api/auth/verify-otp";
import { onRequestDelete as authSessionDelete } from "../functions/api/auth/session";
import { onRequestPut as landerPut, onRequestDelete as landerDelete } from "../functions/api/lander";
import { onRequestPut as settingsPut } from "../functions/api/dashboard-settings";
import { onRequestPost as relayPost } from "../functions/api/r/relay";
import type { PagesContext } from "../functions/types";

/**
 * Hardening pins for the non-relay dashboard bridge/auth edges:
 *  1. bridge.forward never follows a pod redirect (manual redirect + 502).
 *  2. every bridged POST, including /api/mcp/exec, spends the shared 1 MiB cap.
 *  3. every state-changing route refuses cross-origin requests (including
 *     same-site sibling hosts and auth routes) and browser form Content-Types,
 *     before spending a rate budget, reading a body, or touching a store.
 *  4. pod token verification also refuses redirects instead of following them.
 *  5. sign-out expires the HttpOnly property cookie on the server.
 *  6. dashboard _headers ships an enforcing CSP that still allows the
 *     operator-entered pod endpoints, EventSource lane, and lander images.
 */

const env = {
  VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com",
  VANT_EDGE_RATE_PER_MIN: "10000",
};

const OPERATOR_TOKEN = "vopcap_aaaaaaaaaaaaaaaaaa_" + "b".repeat(64);

function pages(request: Request, extraEnv: Record<string, unknown> = env): PagesContext {
  return { request, env: extraEnv, params: {} } as unknown as PagesContext;
}

function memoryStore(): KVStore {
  const rows = new Map<string, string>();
  return {
    async get(key) {
      return rows.get(key) ?? null;
    },
    async put(key, value) {
      rows.set(key, value);
    },
    async delete(key) {
      rows.delete(key);
    },
    async list(prefix) {
      return [...rows.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("dashboard bridge hardening", () => {
  it("forward refuses a pod redirect instead of following it", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/next" } });
    });
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const res = await forward(pages(request), request);
    expect(res.status).toBe(502);
    expect(res.headers.get("location")).toBeNull();
    const body = (await res.json()) as { error?: string; detail?: string };
    expect(body.error).toBe("E_BRIDGE_UNREACHABLE");
    expect(body.detail).toMatch(/redirect/i);
    expect(JSON.stringify(body)).not.toContain("evil.example");
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.redirect).toBe("manual");
  });

  it("/api/mcp/exec refuses a declared body over 1 MiB with 413 E_BODY_TOO_LARGE before fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const big = "{\"tool\":\"x\",\"args\":{\"value\":\"" + "a".repeat(1024 * 1024) + "\"}}";
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer vguest_test_token",
        "CF-Connecting-IP": "198.51.100.70",
      },
      body: big,
    });
    const res = await execPost(pages(request));
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error?: string }).error).toBe("E_BODY_TOO_LARGE");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("/api/mcp/exec refuses a streamed body over 1 MiB with no Content-Length", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600_000).fill(97));
        controller.enqueue(new Uint8Array(600_000).fill(97));
        controller.close();
      },
    });
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer vguest_test_token",
        "CF-Connecting-IP": "198.51.100.71",
      },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(request.headers.get("content-length")).toBeNull();
    const res = await execPost(pages(request));
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error?: string }).error).toBe("E_BODY_TOO_LARGE");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("/api/mcp/exec counts UTF-8 bytes, not string length, against the 1 MiB cap", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    // ~600k characters but ~1.2 MB of UTF-8 bytes.
    const body = "{\"x\":\"" + "\u00e9".repeat(600_000) + "\"}";
    expect(body.length).toBeLessThan(BODY_LIMIT_BYTES);
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(BODY_LIMIT_BYTES);
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer vguest_test_token",
        "CF-Connecting-IP": "198.51.100.72",
      },
      body,
    });
    const res = await execPost(pages(request));
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error?: string }).error).toBe("E_BODY_TOO_LARGE");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("control: a body exactly at the 1 MiB cap is forwarded unchanged", async () => {
    const calls: Array<{ init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ init });
      return new Response(JSON.stringify({ result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const body = "{" + "a".repeat(BODY_LIMIT_BYTES - 2) + "}";
    expect(new TextEncoder().encode(body).byteLength).toBe(BODY_LIMIT_BYTES);
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer vguest_test_token",
        "CF-Connecting-IP": "198.51.100.72",
      },
      body,
    });
    const res = await execPost(pages(request));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.body).toBe(body);
  });

  it("control: a small /api/mcp/exec body is forwarded as JSON with manual redirects", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const payload = JSON.stringify({ tool: "vant_health", args: {} });
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer vguest_test_token",
      },
      body: payload,
    });
    const res = await execPost(pages(request));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.redirect).toBe("manual");
    expect(calls[0].init?.body).toBe(payload);
  });
});

describe("dashboard mutation origin guard", () => {
  const cookie = "vg_session_local=vguest_test_token";

  it("refuses a cross-origin same-site cookie request", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Cookie: cookie,
        Origin: "https://other.creadev.org",
        "Sec-Fetch-Site": "same-site",
      },
      body: "{}",
    });
    const res = await execPost(pages(request));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: string }).error).toBe("E_CROSS_ORIGIN");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("control: same-origin /api/mcp/exec proceeds to the pod bridge", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    vi.stubGlobal("fetch", fetchSpy);
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Cookie: cookie,
        Origin: "https://dash.example",
        "Sec-Fetch-Site": "same-origin",
      },
      body: "{}",
    });
    const res = await execPost(pages(request));
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("control: a JSON request with no fetch metadata still proceeds (non-browser client)", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    vi.stubGlobal("fetch", fetchSpy);
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer vguest_test_token",
        "CF-Connecting-IP": "198.51.100.73",
      },
      body: "{}",
    });
    const res = await execPost(pages(request));
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("refuses a browser form Content-Type even from the same origin", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        Cookie: cookie,
        Origin: "https://dash.example",
        "Sec-Fetch-Site": "same-origin",
      },
      body: "{}",
    });
    const res = await execPost(pages(request));
    expect(res.status).toBe(415);
    expect(((await res.json()) as { error?: string }).error).toBe("E_JSON_REQUIRED");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  type Route = {
    name: string;
    run: (request: Request, env?: Record<string, unknown>) => Promise<Response>;
    method: string;
    path: string;
    body?: string;
    needsJson?: boolean;
    env?: Record<string, unknown>;
  };

  const routes: Route[] = [
    { name: "POST /api/mcp/exec", run: (r, e) => execPost(pages(r, e)), method: "POST", path: "/api/mcp/exec?p=local", body: "{}", needsJson: true },
    { name: "POST /api/session", run: (r, e) => sessionPost(pages(r, e)), method: "POST", path: "/api/session?p=local", body: "{}", needsJson: true },
    { name: "DELETE /api/session", run: (r, e) => sessionDelete(pages(r, e)), method: "DELETE", path: "/api/session?p=local" },
    { name: "POST /api/auth/request-otp", run: (r, e) => requestOtpPost(pages(r, e)), method: "POST", path: "/api/auth/request-otp", body: "{}", needsJson: true },
    { name: "POST /api/auth/verify-otp", run: (r, e) => verifyOtpPost(pages(r, e)), method: "POST", path: "/api/auth/verify-otp", body: "{}", needsJson: true },
    { name: "DELETE /api/auth/session", run: (r, e) => authSessionDelete(pages(r, e)), method: "DELETE", path: "/api/auth/session?p=local" },
    { name: "POST /api/users/set-status", run: (r, e) => setStatusPost(pages(r, e)), method: "POST", path: "/api/users/set-status", body: "{}", needsJson: true },
    { name: "POST /api/users", run: (r, e) => usersPost(pages(r, e)), method: "POST", path: "/api/users", body: "{}", needsJson: true },
    { name: "PUT /api/lander", run: (r, e) => landerPut(pages(r, e)), method: "PUT", path: "/api/lander?p=local", body: "{}", needsJson: true },
    { name: "DELETE /api/lander", run: (r, e) => landerDelete(pages(r, e)), method: "DELETE", path: "/api/lander?p=local" },
    { name: "PUT /api/dashboard-settings", run: (r, e) => settingsPut(pages(r, e)), method: "PUT", path: "/api/dashboard-settings?p=local", body: "{}", needsJson: true },
    { name: "POST /api/r/relay", run: (r, e) => relayPost(pages(r, e)), method: "POST", path: "/api/r/relay?p=local", body: "{}", needsJson: true, env: { VANT_RELAY_ENABLED: "1" } },
  ];

  for (const route of routes) {
    it(`${route.name} refuses a cross-origin cookie request with 403 E_CROSS_ORIGIN`, async () => {
      const headers: Record<string, string> = {
        Cookie: cookie,
        Origin: "https://other.creadev.org",
        "Sec-Fetch-Site": "same-site",
        ...(route.body ? { "content-type": "application/json" } : {}),
      };
      const request = new Request(`https://dash.example${route.path}`, {
        method: route.method,
        headers,
        body: route.body,
      });
      const res = await route.run(request, { ...env, ...route.env });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error?: string }).error).toBe("E_CROSS_ORIGIN");
    });
  }

  for (const route of routes.filter((r) => r.needsJson)) {
    it(`${route.name} refuses a non-JSON body type with 415 E_JSON_REQUIRED`, async () => {
      const request = new Request(`https://dash.example${route.path}`, {
        method: route.method,
        headers: {
          Cookie: cookie,
          Origin: "https://dash.example",
          "Sec-Fetch-Site": "same-origin",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: route.body,
      });
      const res = await route.run(request, { ...env, ...route.env });
      expect(res.status).toBe(415);
      expect(((await res.json()) as { error?: string }).error).toBe("E_JSON_REQUIRED");
    });
  }

  it("refuses a cross-origin Referer when Origin is absent", async () => {
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Cookie: cookie,
        Referer: "https://other.creadev.org/page",
      },
      body: "{}",
    });
    const res = await execPost(pages(request));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: string }).error).toBe("E_CROSS_ORIGIN");
  });

  it("refuses a sibling-site relay.call before any pod fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const request = new Request("https://dash.example/api/r/relay?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Cookie: cookie,
        Origin: "https://other.creadev.org",
        "Sec-Fetch-Site": "same-site",
      },
      body: JSON.stringify({
        event: "relay.call",
        from: "other-site",
        ts: Date.now(),
        nonce: "n1",
        payload: { tool: "brain_write", args: { name: "a.md", content: "x" } },
        v: { major: 2 },
      }),
    });
    const res = await relayPost(pages(request, { ...env, VANT_RELAY_ENABLED: "1" }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: string }).error).toBe("E_CROSS_ORIGIN");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses cross-origin and form posts before spending the rate budget on every mutation route", async () => {
    for (const [index, route] of routes.entries()) {
      const limitedEnv = { ...env, ...route.env, VANT_EDGE_RATE_PER_MIN: "1" };
      const attempts: Array<{
        label: string;
        headers: Record<string, string>;
        ip: string;
        status: number;
        code: string;
      }> = [
        {
          label: "cross-origin form",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            Origin: "https://other.creadev.org",
            "Sec-Fetch-Site": "same-site",
          },
          ip: `198.51.100.${150 + index}`,
          status: 403,
          code: "E_CROSS_ORIGIN",
        },
        ...(route.needsJson
          ? [{
              label: "same-origin form",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                Origin: "https://dash.example",
                "Sec-Fetch-Site": "same-origin",
              },
              ip: `198.51.100.${200 + index}`,
              status: 415,
              code: "E_JSON_REQUIRED",
            }]
          : []),
      ];
      for (const attempt of attempts) {
        // Budget is 1/min. A second refused call with the same IP proves the
        // guard answered before the rate gate spent a unit (otherwise 429).
        for (let i = 0; i < 2; i += 1) {
          const request = new Request(`https://dash.example${route.path}`, {
            method: route.method,
            headers: { ...attempt.headers, "CF-Connecting-IP": attempt.ip },
            body: route.body,
          });
          const res = await route.run(request, limitedEnv);
          expect(res.status, `${route.name}: ${attempt.label} #${i}`).toBe(attempt.status);
          expect(((await res.json()) as { error?: string }).error).toBe(attempt.code);
        }
      }
    }
  });
});

describe("mutationGuard edge shapes", () => {
  const target = "https://dash.example/api/mcp/exec";

  function guard(init: RequestInit & { headers?: Record<string, string> }): Response | null {
    return mutationGuard(new Request(target, init));
  }

  async function errorOf(res: Response | null): Promise<{ status: number; error?: string }> {
    expect(res).not.toBeNull();
    const body = (await res!.json()) as { error?: string };
    return { status: res!.status, error: body.error };
  }

  it("refuses Origin: null and unparseable or lookalike origins", async () => {
    for (const origin of ["null", "not a url", "https://dash.example.evil.test"]) {
      const res = guard({ method: "POST", headers: { Origin: origin, "content-type": "application/json" }, body: "{}" });
      expect(await errorOf(res), origin).toEqual({ status: 403, error: "E_CROSS_ORIGIN" });
    }
  });

  it("refuses cross-site or same-site fetch metadata even with no Origin or Referer", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const res = guard({ method: "POST", headers: { "Sec-Fetch-Site": site, "content-type": "application/json" }, body: "{}" });
      expect(await errorOf(res), site).toEqual({ status: 403, error: "E_CROSS_ORIGIN" });
    }
  });

  it("refuses a cross-origin Origin even when Sec-Fetch-Site is absent", async () => {
    const res = guard({ method: "POST", headers: { Origin: "https://other.creadev.org", "content-type": "application/json" }, body: "{}" });
    expect(await errorOf(res)).toEqual({ status: 403, error: "E_CROSS_ORIGIN" });
  });

  it("allows same-origin Origin or Referer controls", () => {
    expect(guard({
      method: "POST",
      headers: { Origin: "https://dash.example", "Sec-Fetch-Site": "same-origin", "content-type": "application/json; charset=utf-8" },
      body: "{}",
    })).toBeNull();
    expect(guard({
      method: "POST",
      headers: { Referer: "https://dash.example/settings", "Sec-Fetch-Site": "same-origin", "content-type": "application/json" },
      body: "{}",
    })).toBeNull();
  });

  it("requires every repeated Content-Type media type to be JSON", async () => {
    const res = guard({
      method: "POST",
      headers: { Origin: "https://dash.example", "Sec-Fetch-Site": "same-origin", "content-type": "application/json, text/plain" },
      body: "{}",
    });
    expect(await errorOf(res)).toEqual({ status: 415, error: "E_JSON_REQUIRED" });
  });

  it("allows a bodyless POST and skips the JSON rule for DELETE and safe methods", () => {
    expect(guard({ method: "POST", headers: { Origin: "https://dash.example", "Sec-Fetch-Site": "same-origin" } })).toBeNull();
    expect(guard({ method: "DELETE", headers: { Origin: "https://dash.example", "content-type": "application/x-www-form-urlencoded" } })).toBeNull();
    expect(guard({ method: "GET", headers: { Origin: "https://other.creadev.org" } })).toBeNull();
    // The method rule does not exempt a cross-origin DELETE from the origin check.
    expect(guard({ method: "DELETE", headers: { Origin: "https://other.creadev.org" } })?.status).toBe(403);
  });

  it("normalises host case and default ports, refuses another port, and allows Sec-Fetch-Site: none", async () => {
    expect(guard({
      method: "POST",
      headers: { Origin: "https://DASH.EXAMPLE:443", "Sec-Fetch-Site": "same-origin", "content-type": "application/json" },
      body: "{}",
    })).toBeNull();
    expect(await errorOf(guard({
      method: "POST",
      headers: { Origin: "https://dash.example:8443", "content-type": "application/json" },
      body: "{}",
    }))).toEqual({ status: 403, error: "E_CROSS_ORIGIN" });
    expect(guard({
      method: "POST",
      headers: { "Sec-Fetch-Site": "none", "content-type": "application/json" },
      body: "{}",
    })).toBeNull();
  });

  it("every API file with a state-changing handler applies mutationGuard", () => {
    const apiDir = new URL("../functions/api/", import.meta.url);
    const files: string[] = [];
    const walk = (dir: URL, prefix: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix + entry.name;
        if (entry.isDirectory()) walk(new URL(entry.name + "/", dir), rel + "/");
        else files.push(rel);
      }
    };
    walk(apiDir, "");
    const handler = /export\s+const\s+onRequest(?:Post|Put|Patch|Delete)\b/;
    const guardCall = /mutationGuard\s*\(\s*context\.request\s*\)/;
    const stateChanging: string[] = [];
    const unguarded: string[] = [];
    for (const rel of files.filter((f) => f.endsWith(".ts")).sort()) {
      const src = readFileSync(new URL(rel, apiDir), "utf8");
      if (!handler.test(src)) continue;
      stateChanging.push(rel);
      if (!guardCall.test(src)) unguarded.push(rel);
    }
    expect(unguarded).toEqual([]);
    expect(stateChanging).toEqual(expect.arrayContaining([
      "auth/request-otp.ts",
      "auth/session.ts",
      "auth/verify-otp.ts",
      "dashboard-settings.ts",
      "lander.ts",
      "mcp/exec.ts",
      "r/relay.ts",
      "session.ts",
      "users/set-status.ts",
    ]));
  });
});

describe("pod token verification refuses redirects", () => {
  async function adminSession(store: KVStore): Promise<string> {
    const accounts = makeAccounts(store, "salt");
    const sent = await accounts.requestOtp("admin@x.dev");
    if (sent.verdict !== "send") throw new Error("expected send");
    const made = await accounts.verifyOtp("admin@x.dev", sent.code);
    if (made.verdict !== "ok") throw new Error("expected ok");
    return made.sessionId;
  }

  function bindRequest(sid: string, body: unknown): Request {
    return new Request("https://dash.example/api/session?p=local", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Origin: "https://dash.example",
        "Sec-Fetch-Site": "same-origin",
        Cookie: `bdash_session=${sid}`,
        "CF-Connecting-IP": "198.51.100.61",
      },
      body: JSON.stringify(body),
    });
  }

  it("guest bind refuses a pod 302 and reports the pod as unreachable", async () => {
    const store = memoryStore();
    const sid = await adminSession(store);
    const calls: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
    });
    const res = await sessionPost(pages(bindRequest(sid, { token: "vguest_test_token" }), {
      ...env,
      [KV_BINDING]: store,
      VANT_EMAIL_SALT: "salt",
    }));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("E_GUEST_VERIFY_FAILED");
    expect(JSON.stringify(body)).not.toContain("evil.example");
    expect(res.headers.get("location")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].redirect).toBe("manual");
  });

  it("operator seat bind refuses a pod 302 and reports the pod as unreachable", async () => {
    const store = memoryStore();
    const sid = await adminSession(store);
    const calls: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response(null, { status: 307, headers: { Location: "https://evil.example/steal" } });
    });
    const res = await sessionPost(pages(bindRequest(sid, { token: OPERATOR_TOKEN, seat: "operator" }), {
      ...env,
      [KV_BINDING]: store,
      VANT_EMAIL_SALT: "salt",
    }));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("E_OPERATOR_VERIFY_FAILED");
    expect(JSON.stringify(body)).not.toContain("evil.example");
    expect(res.headers.get("location")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].redirect).toBe("manual");
  });

  function capEnv(store: KVStore) {
    return { ...env, [KV_BINDING]: store, VANT_EMAIL_SALT: "salt" };
  }

  function oversizedPodStream(onCancel: () => void): Response {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 8) controller.enqueue(new Uint8Array(600_000).fill(123));
        else controller.close();
      },
      cancel() { onCancel(); },
    });
    const response = new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    expect(response.headers.get("content-length")).toBeNull();
    return response;
  }

  it("guest bind refuses an oversized streamed pod verification body and cancels it", async () => {
    const store = memoryStore();
    const sid = await adminSession(store);
    let cancelled = false;
    vi.stubGlobal("fetch", async () => oversizedPodStream(() => { cancelled = true; }));
    const res = await sessionPost(pages(bindRequest(sid, { token: "vguest_test_token" }), capEnv(store)));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error?: string }).error).toBe("E_GUEST_VERIFY_FAILED");
    expect(cancelled).toBe(true);
  });

  it("operator bind refuses an oversized streamed pod verification body and cancels it", async () => {
    const store = memoryStore();
    const sid = await adminSession(store);
    let cancelled = false;
    vi.stubGlobal("fetch", async () => oversizedPodStream(() => { cancelled = true; }));
    const res = await sessionPost(pages(bindRequest(sid, { token: OPERATOR_TOKEN, seat: "operator" }), capEnv(store)));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error?: string }).error).toBe("E_OPERATOR_VERIFY_FAILED");
    expect(cancelled).toBe(true);
  });

  it("operator bind treats an opaque redirect (status 0) as unreachable, not refused", async () => {
    const store = memoryStore();
    const sid = await adminSession(store);
    vi.stubGlobal("fetch", async () => ({
      status: 0,
      type: "opaqueredirect",
      ok: false,
      headers: new Headers(),
      body: null,
      json: async () => ({}),
    }) as unknown as Response);
    const res = await sessionPost(pages(bindRequest(sid, { token: OPERATOR_TOKEN, seat: "operator" }), capEnv(store)));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error?: string }).error).toBe("E_OPERATOR_VERIFY_FAILED");
  });
});

describe("dashboard CSP and sign-out", () => {
  it("ships an enforcing CSP that blocks inline script and allows operator pod connections and lander images", () => {
    const raw = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
    const csp = raw.split("\n").find((line) => line.trim().startsWith("Content-Security-Policy:"));
    expect(csp).toBeTruthy();
    expect(raw).not.toMatch(/^\s*Content-Security-Policy-Report-Only\s*:/m);
    // The policy must sit in the global /* block, not only on /assets/*.
    expect(raw.split(/^\/assets\/\*/m)[0]).toContain(csp ?? "");
    const value = (csp ?? "").replace(/^\s*Content-Security-Policy:\s*/, "");
    const directives = value.split(";").map((part) => part.trim());
    expect(directives).toEqual(expect.arrayContaining([
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: https: http:",
      "font-src 'self' data:",
      "connect-src 'self' https: http:",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "object-src 'none'",
    ]));
    expect(raw).toMatch(/^\s*X-Frame-Options:\s*DENY\s*$/m);
    expect(raw).toMatch(/^\s*X-Content-Type-Options:\s*nosniff\s*$/m);
    expect(raw).toMatch(/^\s*Cross-Origin-Opener-Policy:\s*same-origin\s*$/m);
  });

  it("DELETE /api/session expires the HttpOnly property cookie on the server", async () => {
    const request = new Request("https://dash.example/api/session?p=local", {
      method: "DELETE",
      headers: {
        Origin: "https://dash.example",
        "Sec-Fetch-Site": "same-origin",
        "CF-Connecting-IP": "198.51.100.80",
      },
    });
    const res = await sessionDelete(pages(request));
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("vg_session_local=;");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Max-Age=0");
  });
});
