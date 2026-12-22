import { afterEach, describe, expect, it, vi } from "vitest";
import { exec } from "../src/api";
import { actions, getState } from "../src/state";
import { importProfile, type SovereignProfile } from "../src/lib/profile";
import {
  bindPrfProfile,
  indexeddbKV,
  loadProfileFromDevice,
  loadProfileFromPrfDevice,
  memoryKV,
  storeProfileOnDevice,
} from "../src/lib/profile-store";
import { sealEnvelope } from "../src/lib/seal";
import { routeToRestore } from "../src/frame/uistate";

/**
 * Hardening pins for the Round 355 UI core:
 *   1. The direct-door lane must not carry the Bearer token over plain
 *      http:// to a public host, and a stored/profile pod address must pass
 *      the same reach law (https anywhere, http only on local networks).
 *   2. Device and PRF profile unlock use the SAME shape law as importProfile:
 *      a tampered sealed payload is refused instead of merged into state.
 *   3. /?tour=1 is an explicit destination and is not rewritten to the
 *      remembered route.
 */

const PASS = "the-sovereign-passphrase-1";
const KEY32 = "c".repeat(16) + "d".repeat(16);
const TOKEN = "vguest_" + "a".repeat(30);

const VALID: SovereignProfile = {
  v: 1,
  kind: "bolete-profile",
  exported: 1,
  chain: [{ id: "hop-1", origin: "https://relay.example.com", flavor: "solo-relay", e2e: "envelope-required", added: 1 }],
  channelKeys: { local: KEY32 },
  tokens: { local: TOKEN },
  relayUsage: true,
};

const PRF_BYTES = new Uint8Array(64).map((_, i) => (i * 7 + 3) % 256);
const RAW_ID = new Uint8Array(16).map((_, i) => (i + 1) % 256);

function prfNavigator(): unknown {
  return {
    credentials: {
      create: async () => ({ rawId: RAW_ID.slice().buffer }),
      get: async () => ({ getClientExtensionResults: () => ({ prfResults: [PRF_BYTES.slice().buffer] }) }),
    },
  };
}

/** A small stateful IndexedDB shim for indexeddbKV(). */
function statefulIndexedDB() {
  const rows = new Map<string, unknown>();
  const factory = {
    open(_name: string, _version?: number) {
      const openReq: Record<string, unknown> = {};
      queueMicrotask(() => {
        const db = {
          createObjectStore() {},
          close() {},
          transaction(_store: string, _mode: string) {
            const tx: Record<string, unknown> = {};
            tx.objectStore = () => ({
              get(key: string) {
                const req: Record<string, unknown> = {};
                queueMicrotask(() => {
                  req.result = rows.get(key);
                  (req.onsuccess as (() => void) | undefined)?.();
                });
                return req;
              },
              put(value: unknown, key: string) {
                rows.set(key, value);
                const req: Record<string, unknown> = {};
                queueMicrotask(() => {
                  (req.onsuccess as (() => void) | undefined)?.();
                  queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
                });
                return req;
              },
              delete(key: string) {
                rows.delete(key);
                const req: Record<string, unknown> = {};
                queueMicrotask(() => {
                  (req.onsuccess as (() => void) | undefined)?.();
                  queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
                });
                return req;
              },
            });
            return tx;
          },
        };
        openReq.result = db;
        (openReq.onsuccess as (() => void) | undefined)?.();
      });
      return openReq;
    },
  };
  return { factory, rows };
}

async function sealedProfile(extra: Record<string, unknown>): Promise<string> {
  const payload = JSON.stringify({
    v: 1,
    kind: "bolete-profile",
    exported: 1,
    chain: [],
    tokens: {},
    channelKeys: {},
    ...extra,
  });
  return "vprof-1:" + (await sealEnvelope(payload, PASS, { minLen: 8, what: "passphrase" }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(globalThis, "navigator", { value: undefined, configurable: true });
  actions.setToken("local", null);
  actions.clearAccount();
  actions.setPodEndpoint("");
  for (const h of [...getState().chain]) actions.removeHop(h.id);
});

describe("direct-door lane: plain http only for local pods", () => {
  it("refuses a non-local http endpoint before any fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const s = getState();
    const prev = s.podEndpoint;
    // Simulate a poisoned state value (the stored-state writer also refuses it).
    s.podEndpoint = "http://pod.example.com:3457";
    try {
      await expect(exec("guest_list", {})).rejects.toThrow(/Plain http:\/\/ only works/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      s.podEndpoint = prev;
    }
  });

  it("a non-local http endpoint never lands through setPodEndpoint", () => {
    actions.setPodEndpoint("");
    actions.setPodEndpoint("http://pod.example.com:3457");
    expect(getState().podEndpoint).toBe("");
  });

  it("https works and carries the Bearer token", async () => {
    actions.setPodEndpoint("https://pod.example.com");
    actions.setToken("local", TOKEN);
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ jsonrpc: "2.0", result: { ok: true } }), { status: 200 }) as unknown as Response,
    );
    vi.stubGlobal("fetch", fetchMock);
    await exec("guest_list", {});
    expect(fetchMock.mock.calls[0][0]).toBe("https://pod.example.com/mcp/exec");
    const init = fetchMock.mock.calls[0][1] as { headers?: Record<string, string> };
    expect(init.headers?.Authorization).toContain("Bearer vguest_");
  });

  it("loopback and private-LAN http still reach the door (control)", async () => {
    actions.setToken("local", TOKEN);
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ jsonrpc: "2.0", result: {} }), { status: 200 }) as unknown as Response,
    );
    vi.stubGlobal("fetch", fetchMock);
    for (const door of ["http://localhost:3457", "http://127.0.0.1:3457", "http://192.168.1.20:3467"]) {
      actions.setPodEndpoint(door);
      await exec("guest_list", {});
      expect(fetchMock.mock.calls.map((call) => String(call[0]))).toContain(door + "/mcp/exec");
    }
  });

  it("state init ignores a stored non-local http endpoint and keeps a valid one", async () => {
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => (k === "bolete-pod-endpoint" ? "http://public.example:3457" : null),
      setItem() {},
      removeItem() {},
    });
    vi.resetModules();
    const bad = await import("../src/state");
    expect(bad.getState().podEndpoint).toBe("");

    vi.stubGlobal("localStorage", {
      getItem: (k: string) => (k === "bolete-pod-endpoint" ? "http://192.168.1.20:3467" : null),
      setItem() {},
      removeItem() {},
    });
    vi.resetModules();
    const good = await import("../src/state");
    expect(good.getState().podEndpoint).toBe("http://192.168.1.20:3467");
  });

  it("importProfile applies the same pod-address reach law", async () => {
    await expect(importProfile(await sealedProfile({ podEndpoint: "http://pod.example.com" }), PASS)).rejects.toThrow(
      /E_PROFILE_SHAPE/,
    );
    await expect(importProfile(await sealedProfile({ podEndpoint: "https://pod.example.com" }), PASS)).resolves.toMatchObject({
      podEndpoint: "https://pod.example.com",
    });
    await expect(importProfile(await sealedProfile({ podEndpoint: "http://localhost:3457" }), PASS)).resolves.toMatchObject({
      podEndpoint: "http://localhost:3457",
    });
    await expect(importProfile(await sealedProfile({ podEndpoint: "http://192.168.1.20:3467" }), PASS)).resolves.toMatchObject({
      podEndpoint: "http://192.168.1.20:3467",
    });
  });
});

describe("device and PRF profile unlock keep the profile shape law", () => {
  const badPayloads: Array<{ why: string; patch: Record<string, unknown> }> = [
    { why: "a wrong version", patch: { v: 2 } },
    { why: "a non-guest token", patch: { tokens: { local: "vopcap_not-a-guest" } } },
    { why: "a non-array chain", patch: { chain: "not-an-array" } },
    { why: "a non-local http pod address", patch: { podEndpoint: "http://pod.example.com" } },
  ];

  for (const { why, patch } of badPayloads) {
    it(`loadProfileFromDevice refuses a sealed record with ${why}`, async () => {
      const kv = memoryKV();
      await storeProfileOnDevice(kv, { ...VALID, ...patch } as unknown as SovereignProfile);
      await expect(loadProfileFromDevice(kv)).rejects.toThrow(/E_PROFILE_STORE/);
    });
  }

  it("loadProfileFromPrfDevice refuses a sealed record that skips the shape law (valid record passes)", async () => {
    Object.defineProperty(globalThis, "navigator", { value: prfNavigator(), configurable: true });
    for (const { patch } of badPayloads) {
      const kv = memoryKV();
      await bindPrfProfile(kv, { ...VALID, ...patch } as unknown as SovereignProfile);
      await expect(loadProfileFromPrfDevice(kv)).rejects.toThrow(/E_PROFILE_PRF/);
    }
    const ok = memoryKV();
    await bindPrfProfile(ok, VALID);
    await expect(loadProfileFromPrfDevice(ok)).resolves.toEqual(VALID);
  });

  it("a damaged device record with non-hex bytes still refuses typed", async () => {
    const kv = memoryKV();
    await storeProfileOnDevice(kv, VALID);
    await kv.put("instance-profile", { sealedAt: 1, ct: "aa:bb:cc:1g" });
    await expect(loadProfileFromDevice(kv)).rejects.toThrow(/E_PROFILE_STORE/);
  });

  it("restoreDeviceProfile restores a valid sealed record (control)", async () => {
    const { factory } = statefulIndexedDB();
    vi.stubGlobal("indexedDB", factory as unknown as IDBFactory);
    await storeProfileOnDevice(indexeddbKV(), VALID);
    actions.clearAccount();
    actions.setPodEndpoint("");
    const landed = await actions.restoreDeviceProfile();
    expect(landed).toBe(true);
    expect(getState().tokens.local).toBe(TOKEN);
    expect(getState().channelKeys.local).toBe(KEY32);
    expect(getState().chain.some((h) => h.origin === "https://relay.example.com")).toBe(true);
    expect(getState().deviceProfile?.sealed).toBe(true);
  });

  it("restoreDeviceProfile refuses a tampered sealed record and lands nothing", async () => {
    const { factory } = statefulIndexedDB();
    vi.stubGlobal("indexedDB", factory as unknown as IDBFactory);
    await storeProfileOnDevice(indexeddbKV(), {
      ...VALID,
      tokens: { local: "vopcap_not-a-guest" },
      chain: { not: "an array" },
    } as unknown as SovereignProfile);
    actions.clearAccount();
    const landed = await actions.restoreDeviceProfile();
    expect(landed).toBe(false);
    expect(getState().tokens.local).toBeUndefined();
    expect(getState().deviceProfile).toBeNull();
  });

  it("restorePrfProfile resolves false instead of rejecting when storage refuses", async () => {
    await expect(actions.restorePrfProfile()).resolves.toBe(false);
  });
});

describe("route restore never rewrites an explicit tour replay", () => {
  const routes = ["/", "/budgets", "/chat"];
  const remembered = { category: null, route: "/budgets", instance: {} } as const;

  it("skips the restore for /?tour=1, with or without other params", () => {
    expect(routeToRestore(remembered, "/", routes, "?tour=1")).toBeNull();
    expect(routeToRestore(remembered, "/", routes, "?p=edge3&tour=1")).toBeNull();
  });

  it("a plain root visit or a property-only root visit still restores (control)", () => {
    expect(routeToRestore(remembered, "/", routes, "")).toBe("/budgets");
    expect(routeToRestore(remembered, "/", routes, "?p=edge3")).toBe("/budgets");
  });
});
