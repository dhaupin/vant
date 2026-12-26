import { describe, expect, it } from "vitest";
import { keys, makeAccounts, type AccountRecord } from "../functions/lib/accounts";
import {
  KV_BINDING,
  StoreFailureError,
  StoreUnavailableError,
  storeFor,
  type KVStore,
} from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * Open-gap pins (T1112-VANT-XW3GM).
 *
 * A1 - listAccounts caps valid accounts after sorting newest-first. A cap
 *      applied to raw key order lets hash order / corrupt rows hide newer
 *      accounts.
 * A2 - corrupt JSON or wrong-shaped account rows are skipped before the cap,
 *      so they cannot consume roster slots or fabricate rows.
 * K1 - a configured KV binding whose get/put/delete/list rejects surfaces a
 *      typed StoreFailureError (still a StoreUnavailableError for route catches),
 *      never a raw error or a silent [].
 * K2 - a page-walk failure after the first page is typed too, not a raw throw.
 * K3 - a valid old positional-only adapter still works: object-options call
 *      rejects, positional call returns rows.
 */

function memoryStore(): KVStore & { rows: Map<string, string> } {
  const rows = new Map<string, string>();
  return {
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
    rows,
  };
}

function contextWith(binding: unknown): PagesContext {
  return {
    request: new Request("https://dashboard.test/api/users"),
    env: { [KV_BINDING]: binding },
    params: {},
  };
}

function failingBinding(): {
  get: () => Promise<never>;
  put: () => Promise<never>;
  delete: () => Promise<never>;
  list: () => Promise<never>;
} {
  const fail = () => Promise.reject(new Error("kv unavailable"));
  return { get: fail, put: fail, delete: fail, list: fail };
}

describe("listAccounts selection and cap (T1112)", () => {
  it("A1 returns the newest 200 valid accounts across more than 200 keys", async () => {
    const store = memoryStore();
    const oldHashes: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const eh = i.toString(16).padStart(32, "0");
      oldHashes.push(eh);
      await store.put(
        keys.account(eh),
        JSON.stringify({ created: i + 1, role: "viewer", status: "active" } satisfies AccountRecord),
      );
    }
    const newHashes: string[] = [];
    for (let i = 0; i < 201; i += 1) {
      const eh = (0x100 + i).toString(16).padStart(32, "0");
      newHashes.push(eh);
      await store.put(
        keys.account(eh),
        JSON.stringify({ created: 1000 + i, role: "viewer", status: "active" } satisfies AccountRecord),
      );
    }

    const rows = await makeAccounts(store, "salt").listAccounts();
    expect(rows).toHaveLength(200);
    expect(rows[0].emailHash).toBe(newHashes[200]);
    expect(rows[0].created).toBe(1200);
    expect(rows.map((r) => r.emailHash)).toEqual(newHashes.slice(1).reverse());
    expect(rows.some((r) => oldHashes.includes(r.emailHash))).toBe(false);
  });

  it("A2 skips corrupt JSON and wrong-shaped rows before the 200 cap", async () => {
    const store = memoryStore();
    for (let i = 0; i < 200; i += 1) {
      const eh = i.toString(16).padStart(32, "0");
      await store.put(keys.account(eh), i % 2 ? "not-json" : JSON.stringify({ role: "viewer" }));
    }
    const valid = "f".repeat(32);
    await store.put(
      keys.account(valid),
      JSON.stringify({ created: 42, role: "admin", status: "active" } satisfies AccountRecord),
    );
    await store.put(
      keys.account("e".repeat(32)),
      JSON.stringify({ created: 43, role: "owner", status: "active" }),
    );
    await store.put(
      keys.account("d".repeat(32)),
      JSON.stringify({ created: "44", role: "admin", status: "active" }),
    );

    const rows = await makeAccounts(store, "").listAccounts();
    expect(rows).toEqual([
      { emailHash: valid, role: "admin", status: "active", created: 42 },
    ]);
  });
});

describe("KV adapter typed failures (T1112)", () => {
  it("K1 wraps get/put/delete/list rejections in StoreFailureError", async () => {
    const store = storeFor(contextWith(failingBinding()));
    for (const call of [
      () => store.get("acct:x"),
      () => store.put("acct:x", "{}"),
      () => store.delete("acct:x"),
      () => store.list("acct:"),
    ]) {
      let caught: unknown;
      try {
        await call();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(StoreFailureError);
      expect(caught).toBeInstanceOf(StoreUnavailableError);
      expect((caught as StoreFailureError).code).toBe("E_STORE_FAILURE");
      expect((caught as Error & { cause?: unknown }).cause).toBeInstanceOf(Error);
    }
  });

  it("K2 wraps a page-walk failure instead of leaking a raw error or partial list", async () => {
    let calls = 0;
    const binding = {
      get: () => Promise.resolve(null),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      list(options: { cursor?: string }) {
        calls += 1;
        if (!options?.cursor) {
          return Promise.resolve({
            keys: [{ name: "acct:first" }],
            list_complete: false,
            cursor: "next",
          });
        }
        return Promise.reject(new Error("second page failed"));
      },
    };
    const store = storeFor(contextWith(binding));
    await expect(store.list("acct:")).rejects.toBeInstanceOf(StoreFailureError);
    expect(calls).toBe(2);
  });

  it("K3 keeps a valid positional-only legacy adapter working", async () => {
    const rows = [{ name: "acct:legacy-one" }, { name: "acct:legacy-two" }];
    const binding = {
      get: () => Promise.resolve(null),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      list(arg: string | { prefix?: string }) {
        if (typeof arg !== "string") return Promise.reject(new TypeError("positional prefix only"));
        return Promise.resolve(rows.filter((r) => r.name.startsWith(arg)));
      },
    };
    const store = storeFor(contextWith(binding));
    await expect(store.list("acct:")).resolves.toEqual(rows);
  });
});
