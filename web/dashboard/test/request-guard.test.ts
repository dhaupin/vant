import { afterEach, describe, expect, it, vi } from "vitest";
import { exec } from "../src/api";
import { RequestGuard, requestGuard, stableKey } from "../src/lib/request-guard";
import { safeExternalUrl } from "../src/lib/safe-url";
import { actions, getState } from "../src/state";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  requestGuard.reset();
  actions.switchProperty("local");
  actions.setToken("local", null);
  actions.setToken("work", null);
});

const okEnvelope = () =>
  new Response(JSON.stringify({ jsonrpc: "2.0", result: { ok: true } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("shared frontend request guard", () => {
  it("dedupes identical in-flight calls", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const guard = new RequestGuard();
    const run = () =>
      guard.run("same", async () => {
        calls += 1;
        await gate;
        return "ok";
      });
    const a = run();
    const b = run();
    release();
    await expect(Promise.all([a, b])).resolves.toEqual(["ok", "ok"]);
    expect(calls).toBe(1);
  });

  it("throttles a burst and reports the wait", async () => {
    let now = 1_000;
    const guard = new RequestGuard({ maxRequests: 2, windowMs: 1_000, now: () => now });
    await guard.run("a", async () => 1);
    await guard.run("b", async () => 2);
    await expect(guard.run("c", async () => 3)).rejects.toMatchObject({
      code: "E_CLIENT_THROTTLED",
      retryAfterSeconds: 1,
    });
    now = 2_001;
    await expect(guard.run("c", async () => 3)).resolves.toBe(3);
  });

  it("stableKey sorts keys", () => {
    expect(stableKey({ b: 1, a: 2 })).toBe(stableKey({ a: 2, b: 1 }));
    expect(stableKey({ a: 1 })).not.toBe(stableKey({ a: 2 }));
  });

  it("stableKey keeps a __proto__ key, so two payloads cannot share one single-flight key", () => {
    // JSON.parse creates `__proto__` as an OWN property; assigning that key onto
    // a `{}` copy re-parents the copy and drops the key, which collapsed two
    // different requests onto one in-flight promise.
    const a = JSON.parse('{"path":"/x","body":{"__proto__":{"evil":1},"q":1}}');
    const b = JSON.parse('{"path":"/x","body":{"__proto__":{"evil":2},"q":1}}');
    expect(Object.keys(a.body)).toContain("__proto__");
    expect(stableKey(a)).toContain('"__proto__"');
    expect(stableKey(a)).not.toBe(stableKey(b));
    // the sort copies keys, it never inherits them
    expect(Object.getPrototypeOf(JSON.parse(stableKey(a)).body)).toBe(Object.prototype);
  });

  it("safeExternalUrl allows only absolute http(s) links", () => {
    expect(safeExternalUrl("https://example.com/a?x=1")).toBe("https://example.com/a?x=1");
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("data:text/html,<script>")).toBeNull();
    expect(safeExternalUrl("//evil.example/")).toBeNull();
    expect(safeExternalUrl("/local/path")).toBeNull();
  });

  it("exec dedupes concurrent identical tool calls", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await gate;
      return okEnvelope();
    });
    vi.stubGlobal("fetch", fetchMock);
    const a = exec("guest_list", {});
    const b = exec("guest_list", {});
    release();
    await expect(Promise.all([a, b])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("exec does not share an in-flight call across token changes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await gate;
      return okEnvelope();
    });
    vi.stubGlobal("fetch", fetchMock);
    const property = getState().property;
    actions.setToken(property, "token-a");
    const a = exec("guest_list", {});
    actions.setToken(property, "token-b");
    const b = exec("guest_list", {});
    release();
    await Promise.all([a, b]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
