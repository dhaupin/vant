import { afterEach, describe, expect, it, vi } from "vitest";
import {
  indexeddbKV,
  loadProfileFromPrfDevice,
  readPrfBinding,
  memoryKV,
} from "../src/lib/profile-store";
import { importProfile, type SovereignProfile } from "../src/lib/profile";
import { sealEnvelope } from "../src/lib/seal";

/**
 * Hardening pins for the sovereign profile lane.
 *
 * 1. indexeddbKV().withDb used to leave its promise PENDING FOREVER when the
 *    transaction/store call threw inside open.onsuccess, and resolved a
 *    write on request success before the transaction committed (a later
 *    abort was reported as "saved").
 * 2. readPrfBinding accepted a corrupt salt/credentialId encoding, so the
 *    unlock half threw a raw atob DOMException or E_PROFILE_STORE instead
 *    of the typed E_PROFILE_PRF refusal.
 * 3. importProfile's shape law checked only hop.origin's https prefix: a
 *    hop with a non-URL origin or non-string id/flavor/e2e imported fine
 *    and later rendered as [object Object].
 */

const PASS = "the-sovereign-passphrase-1";
const KEY = "c".repeat(16) + "d".repeat(16);
const TOKEN = "vguest_" + "a".repeat(30);

type IdbScript = { transactionThrows?: boolean; abortAfterRequest?: boolean; resultValue?: unknown };

function fakeIndexedDB(script: IdbScript) {
  const calls = { closed: 0, puts: [] as Array<{ key: unknown; value: unknown }> };
  const factory = {
    open(_name: string, _version?: number) {
      const openReq: Record<string, unknown> = {};
      queueMicrotask(() => {
        const db = {
          createObjectStore() {},
          close() {
            calls.closed += 1;
          },
          transaction(_store: string, _mode: string) {
            if (script.transactionThrows) throw new Error("boom");
            const tx: Record<string, unknown> = {};
            tx.objectStore = () => ({
              get(_key: string) {
                const req: Record<string, unknown> = {};
                queueMicrotask(() => {
                  req.result = script.resultValue;
                  (req.onsuccess as (() => void) | undefined)?.();
                });
                return req;
              },
              put(value: unknown, key: unknown) {
                calls.puts.push({ key, value });
                const req: Record<string, unknown> = {};
                queueMicrotask(() => {
                  (req.onsuccess as (() => void) | undefined)?.();
                  queueMicrotask(() => {
                    if (script.abortAfterRequest) (tx.onabort as (() => void) | undefined)?.();
                    else (tx.oncomplete as (() => void) | undefined)?.();
                  });
                });
                return req;
              },
              delete() {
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
  return { factory, calls };
}

async function settle(promise: Promise<unknown>): Promise<string> {
  return Promise.race([
    promise.then(
      () => "resolved",
      (err: unknown) => "rejected:" + (err instanceof Error ? err.message : String(err)),
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve("hang"), 100)),
  ]);
}

afterEach(() => vi.unstubAllGlobals());

describe("indexeddbKV: every call settles, and a write means committed", () => {
  it("a throw from transaction() rejects typed instead of hanging forever", async () => {
    const { factory } = fakeIndexedDB({ transactionThrows: true });
    vi.stubGlobal("indexedDB", factory as unknown as IDBFactory);
    const kv = indexeddbKV();
    const outcome = await settle(kv.get("k"));
    expect(outcome).toMatch(/^rejected:.*E_PROFILE_STORE/);
  });

  it("a transaction abort after request success rejects the write (never reported as saved)", async () => {
    const { factory } = fakeIndexedDB({ abortAfterRequest: true });
    vi.stubGlobal("indexedDB", factory as unknown as IDBFactory);
    const kv = indexeddbKV();
    const outcome = await settle(kv.put("k", { hello: "world" }));
    expect(outcome).toMatch(/^rejected:.*E_PROFILE_STORE/);
  });

  it("a committed write and a read still work, and the connection is closed (controls)", async () => {
    const { factory, calls } = fakeIndexedDB({ resultValue: "stored" });
    vi.stubGlobal("indexedDB", factory as unknown as IDBFactory);
    const kv = indexeddbKV();
    await expect(kv.put("k", "v")).resolves.toBeUndefined();
    expect(calls.puts).toEqual([{ key: "k", value: "v" }]);
    await expect(kv.get("k")).resolves.toBe("stored");
    expect(calls.closed).toBeGreaterThanOrEqual(1);
  });
});

describe("readPrfBinding: corrupt encodings stay on the typed E_PROFILE_PRF path", () => {
  const bad = (over: Record<string, unknown>) => ({
    kind: "bolete-prf-binding",
    boundAt: 1,
    credentialId: "AAAA",
    salt: "aa".repeat(32),
    userId: "AAAA",
    ct: "aa:bb:cc:dd",
    ...over,
  });

  it("a non-base64url credentialId refuses typed before any atob call", async () => {
    const kv = memoryKV();
    await kv.put("prf-binding", bad({ credentialId: "!!!" }));
    await expect(readPrfBinding(kv)).rejects.toThrow(/E_PROFILE_PRF/);
    await expect(loadProfileFromPrfDevice(kv)).rejects.toThrow(/E_PROFILE_PRF/);
  });

  it("a non-hex or odd-length salt refuses typed", async () => {
    const kv = memoryKV();
    await kv.put("prf-binding", bad({ salt: "zz" }));
    await expect(loadProfileFromPrfDevice(kv)).rejects.toThrow(/E_PROFILE_PRF/);
    await kv.put("prf-binding", bad({ salt: "abc" }));
    await expect(readPrfBinding(kv)).rejects.toThrow(/E_PROFILE_PRF/);
  });

  it("a 1-mod-4 base64url credentialId refuses typed", async () => {
    const kv = memoryKV();
    await kv.put("prf-binding", bad({ credentialId: "A" }));
    await expect(readPrfBinding(kv)).rejects.toThrow(/E_PROFILE_PRF/);
  });

  it("a well-formed record still reads back (control)", async () => {
    const kv = memoryKV();
    const rec = bad({});
    await kv.put("prf-binding", rec);
    expect(await readPrfBinding(kv)).toEqual(rec);
  });
});

describe("importProfile: the chain hop shape is part of the shape law", () => {
  async function sealedImport(chain: unknown): Promise<SovereignProfile> {
    const forged = JSON.stringify({
      v: 1,
      kind: "bolete-profile",
      exported: Date.now(),
      chain,
      channelKeys: { local: KEY },
      tokens: { local: TOKEN },
    });
    const env = await sealEnvelope(forged, PASS, { minLen: 8, what: "passphrase" });
    return importProfile("vprof-1:" + env, PASS);
  }

  const goodHop = { id: "hop-1", origin: "https://relay.example.com", flavor: "solo-relay", e2e: "envelope-required", added: 1 };

  it("refuses a hop whose origin only looks like https (not a URL)", async () => {
    await expect(sealedImport([{ ...goodHop, origin: "https://exa mple" }])).rejects.toThrow(/E_PROFILE_SHAPE/);
  });

  it("refuses a hop with non-string id, flavor, or e2e", async () => {
    await expect(sealedImport([{ ...goodHop, id: { oops: 1 } }])).rejects.toThrow(/E_PROFILE_SHAPE/);
    await expect(sealedImport([{ ...goodHop, flavor: 5 }])).rejects.toThrow(/E_PROFILE_SHAPE/);
    await expect(sealedImport([{ ...goodHop, e2e: null }])).rejects.toThrow(/E_PROFILE_SHAPE/);
    await expect(sealedImport([{ ...goodHop, added: "yesterday" }])).rejects.toThrow(/E_PROFILE_SHAPE/);
  });

  it("accepts a complete hop (control)", async () => {
    const back = await sealedImport([goodHop]);
    expect(back.chain[0].origin).toBe("https://relay.example.com");
  });
});
