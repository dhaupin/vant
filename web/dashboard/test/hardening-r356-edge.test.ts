import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forward } from "../functions/lib/bridge";
import { onRequestDelete as sessionDelete } from "../functions/api/auth/session";
import { onRequestPut as landerPut, onRequestDelete as landerDelete } from "../functions/api/lander";
import { onRequestPut as settingsPut } from "../functions/api/dashboard-settings";
import { onRequestPost as relayPost } from "../functions/api/r/relay";
import { makeAccounts } from "../functions/lib/accounts";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import { LEDGER_PREFIX } from "../functions/lib/ledger";
import { CODES } from "../functions/lib/relay-contract.cjs";
import type { PagesContext } from "../functions/types";

/**
 * Round 356 edge hardening pins.
 *
 * 1  anonymous pre-auth refusals write no ledger rows: forward() spends the
 *    edge budget before the origin-missing ledger write, and DELETE
 *    /api/auth/session is rate-gated and records only a live session
 * 2  lander PUT/DELETE and dashboard-settings PUT spend the edge budget
 *    before any store read
 * 3  relay.hop refuses localhost, *.localhost, and single-label hosts before
 *    any fetch (public IP literals and dotted names still pass)
 */

type Store = KVStore & { rows: Map<string, string> };

function memoryStore(): Store {
  const rows = new Map<string, string>();
  return {
    rows,
    async get(key) {
      return rows.get(key) ?? null;
    },
    async put(key, value, _options) {
      void _options;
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

function ledgerRows(store: Store): string[] {
  return [...store.rows.entries()]
    .filter(([key]) => key.startsWith(LEDGER_PREFIX))
    .map(([, value]) => value);
}

function ctx(url: string, init: RequestInit, env: Record<string, unknown>): PagesContext {
  return {
    request: new Request(url, init),
    env,
    params: {},
  } as unknown as PagesContext;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("1: anonymous pre-auth refusals write no ledger rows", () => {
  it("forward() with a missing origin writes no ledger row for an anonymous caller and throttles after budget", async () => {
    const store = memoryStore();
    const env = { [KV_BINDING]: store, VANT_EDGE_RATE_PER_MIN: "2" };
    const statuses: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const request = new Request("https://dash.example/api/mcp/exec?p=r356-origin-missing", {
        method: "POST",
        headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.231" },
        body: "{}",
      });
      const res = await forward(
        ctx("https://dash.example/api/mcp/exec?p=r356-origin-missing", { method: "POST" }, env),
        request,
      );
      statuses.push(res.status);
      if (res.status === 429) {
        expect(((await res.json()) as { error?: string }).error).toBe("E_EDGE_THROTTLED");
      }
    }
    expect(statuses).toEqual([503, 503, 429, 429, 429, 429, 429, 429]);
    expect(ledgerRows(store)).toEqual([]);
  });

  it("forward() with a credential still records the origin-missing refusal (control)", async () => {
    const store = memoryStore();
    const env = { [KV_BINDING]: store, VANT_EDGE_RATE_PER_MIN: "10" };
    const request = new Request("https://dash.example/api/mcp/exec?p=r356-origin-cred", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer vguest_test",
        "CF-Connecting-IP": "198.51.100.234",
      },
      body: "{}",
    });
    const res = await forward(ctx("https://dash.example/api/mcp/exec?p=r356-origin-cred", { method: "POST" }, env), request);
    expect(res.status).toBe(503);
    expect(ledgerRows(store).some((row) => row.includes("bridge.refused"))).toBe(true);
  });

  it("DELETE /api/auth/session throttles a fake bsess_ cookie and writes no ledger row", async () => {
    const store = memoryStore();
    const env = { [KV_BINDING]: store, VANT_EMAIL_SALT: "salt", VANT_EDGE_RATE_PER_MIN: "2" };
    const call = (ip: string) =>
      sessionDelete(
        ctx(
          "https://dash.example/api/auth/session?p=local",
          {
            method: "DELETE",
            headers: { Cookie: "bdash_session=bsess_fakefakefake", "CF-Connecting-IP": ip },
          },
          env,
        ),
      );
    expect((await call("198.51.100.232")).status).toBe(200);
    expect((await call("198.51.100.232")).status).toBe(200);
    const third = await call("198.51.100.232");
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error?: string }).error).toBe("E_EDGE_THROTTLED");
    expect(ledgerRows(store)).toEqual([]);
  });

  it("DELETE /api/auth/session records auth.session.destroyed for a live session (control)", async () => {
    const store = memoryStore();
    const accounts = makeAccounts(store, "salt");
    const sent = await accounts.requestOtp("logout@x.dev");
    if (sent.verdict !== "send") throw new Error("expected send");
    const made = await accounts.verifyOtp("logout@x.dev", sent.code);
    if (made.verdict !== "ok") throw new Error("expected ok");

    const res = await sessionDelete(
      ctx(
        "https://dash.example/api/auth/session?p=local",
        {
          method: "DELETE",
          headers: { Cookie: `bdash_session=${made.sessionId}`, "CF-Connecting-IP": "198.51.100.233" },
        },
        { [KV_BINDING]: store, VANT_EMAIL_SALT: "salt", VANT_EDGE_RATE_PER_MIN: "10" },
      ),
    );
    expect(res.status).toBe(200);
    expect(await accounts.sessionFor(made.sessionId)).toBeNull();
    expect(ledgerRows(store).some((row) => row.includes("auth.session.destroyed"))).toBe(true);
  });
});

describe("2: lander PUT/DELETE and dashboard-settings PUT spend the edge budget", () => {
  it("lander PUT answers 503 without a store, then 429 once the budget is spent", async () => {
    const env = { VANT_EDGE_RATE_PER_MIN: "1" };
    const call = () =>
      landerPut(
        ctx(
          "https://dash.example/api/lander?p=local",
          {
            method: "PUT",
            headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.241" },
            body: JSON.stringify({ md: "# hi" }),
          },
          env,
        ),
      );
    expect((await call()).status).toBe(503);
    const second = await call();
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error?: string }).error).toBe("E_EDGE_THROTTLED");
  });

  it("lander DELETE is gated the same way", async () => {
    const env = { VANT_EDGE_RATE_PER_MIN: "1" };
    const call = () =>
      landerDelete(
        ctx(
          "https://dash.example/api/lander?p=local",
          { method: "DELETE", headers: { "CF-Connecting-IP": "198.51.100.242" } },
          env,
        ),
      );
    expect((await call()).status).toBe(503);
    expect((await call()).status).toBe(429);
  });

  it("dashboard-settings PUT is gated the same way", async () => {
    const env = { VANT_EDGE_RATE_PER_MIN: "1" };
    const call = () =>
      settingsPut(
        ctx(
          "https://dash.example/api/dashboard-settings?p=local",
          {
            method: "PUT",
            headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.243" },
            body: JSON.stringify({ showPrivateModels: true }),
          },
          env,
        ),
      );
    expect((await call()).status).toBe(503);
    const second = await call();
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error?: string }).error).toBe("E_EDGE_THROTTLED");
  });
});

describe("3: relay.hop refuses localhost and single-label hosts", () => {
  const GATE = "k".repeat(32);
  const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";

  function signedHop(origin: string, ip: string): PagesContext {
    const raw = JSON.stringify({
      event: "relay.hop",
      from: "crew",
      ts: Date.now(),
      nonce: "n",
      payload: { origin, path: "/", ct: CT },
      v: { major: 2 },
    });
    return ctx(
      "https://dash.example/api/r/relay",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Signature-256": createHmac("sha256", GATE).update(raw).digest("hex"),
          "CF-Connecting-IP": ip,
        },
        body: raw,
      },
      { VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: GATE, VANT_EDGE_RATE_PER_MIN: "1000" },
    );
  }

  for (const [i, origin] of [
    "https://localhost",
    "https://localhost.",
    "https://localhost:8443",
    "https://LOCALHOST./",
    "https://api.localhost",
    "https://intranet",
    "https://pod/",
  ].entries()) {
    it(`refuses ${origin} typed BAD_ORIGIN and never fetches`, async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
      const res = await relayPost(signedHop(origin, `198.51.100.${250 + i}`));
      const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string } };
      expect(res.status).toBe(200);
      expect(ack.reply?.ok).toBe(false);
      expect(ack.reply?.code).toBe(CODES.BAD_ORIGIN);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }

  it("a public dotted host still forwards (control)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{\"pong\":true}", { status: 200 }));
    const res = await relayPost(signedHop("https://up.example.com", "198.51.100.249"));
    const ack = (await res.json()) as { reply?: { ok?: boolean } };
    expect(ack.reply?.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("a public IP literal still forwards (control)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{\"pong\":true}", { status: 200 }));
    const res = await relayPost(signedHop("https://203.0.113.10", "198.51.100.248"));
    const ack = (await res.json()) as { reply?: { ok?: boolean } };
    expect(ack.reply?.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
