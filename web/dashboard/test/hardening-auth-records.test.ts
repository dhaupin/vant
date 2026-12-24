import { describe, expect, it } from "vitest";
import { onRequestGet as readAuthSession } from "../functions/api/auth/session";
import {
  emailHashFor,
  hashCode,
  keys,
  makeAccounts,
  type SessionRecord,
} from "../functions/lib/accounts";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * Hardening pass: a corrupt account-store row is a STATE, never a crash and
 * never an open limit. readJson() already says "a corrupt row behaves as
 * absent: a state, not a crash" - these pins hold verifyOtp and sessionFor
 * to that law for rows that still parse as JSON but have the wrong shape.
 *
 *   T1  code row `{}` (missing hash/salt/expires/attempts) used to throw
 *       TypeError out of constantTimeEqual and leave the row in place.
 *   T2  code row with a future expiry and NO numeric attempts budget used to
 *       decrement undefined -> NaN, so `NaN <= 0` stayed false: unlimited
 *       guesses inside the TTL, and every mismatch re-put the row.
 *   T3  session row with created + emailHash but no tokens map was returned
 *       as a live session; seatFor read rec.tokens[property] and threw, so
 *       GET /api/auth/session answered 500 instead of a typed 401.
 */

const SALT = "salt";

function memoryStore(): KVStore & { rows: Map<string, string> } {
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

describe("corrupt account-store rows", () => {
  it("T1: a code row with no usable fields verifies as expired, not a TypeError", async () => {
    const store = memoryStore();
    const accounts = makeAccounts(store, SALT);
    const eh = await emailHashFor("op@x.dev", SALT);
    await store.put(keys.code(eh), "{}");

    await expect(accounts.verifyOtp("op@x.dev", "123456")).resolves.toEqual({ verdict: "expired" });
    expect(await store.get(keys.code(eh))).toBeNull();
  });

  it("T2: a code row without a numeric attempts budget cannot absorb guesses", async () => {
    const store = memoryStore();
    const accounts = makeAccounts(store, SALT);
    const eh = await emailHashFor("op@x.dev", SALT);
    const salt = "abc123";
    const hash = await hashCode("654321", salt);
    // valid-looking JSON, future expiry, no attempts field
    await store.put(keys.code(eh), JSON.stringify({ hash, salt, expires: Date.now() + 60_000 }));

    await expect(accounts.verifyOtp("op@x.dev", "000000")).resolves.toEqual({ verdict: "expired" });
    expect(await store.get(keys.code(eh))).toBeNull();
  });

  it("T3: a session row without a tokens map reads as no session, not a 500 on the probe", async () => {
    const store = memoryStore();
    const accounts = makeAccounts(store, SALT);
    const eh = await emailHashFor("op@x.dev", SALT);
    const sid = "bsess_norecordshape";
    const malformed = {
      emailHash: eh,
      role: "admin",
      created: Date.now(),
    } as unknown as SessionRecord;
    await store.put(keys.session(sid), JSON.stringify(malformed));

    expect(await accounts.sessionFor(sid)).toBeNull();
    await expect(accounts.seatFor(sid, "local")).resolves.toBeNull();

    const ctx = {
      request: new Request("https://dash.example/api/auth/session?p=local", {
        headers: { Cookie: `bdash_session=${sid}` },
      }),
      env: { [KV_BINDING]: store, VANT_EMAIL_SALT: SALT },
      params: {},
    } as unknown as PagesContext;
    const res = await readAuthSession(ctx);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toBe("E_NO_SESSION");
  });
});
