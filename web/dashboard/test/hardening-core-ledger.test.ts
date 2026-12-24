import { describe, expect, it } from "vitest";
import { LEDGER_PREFIX, makeLedger } from "../functions/lib/ledger";
import type { KVStore } from "../functions/lib/kv";

/**
 * Hardening pins for the dashboard ledger read.
 *
 * The ledger's own law says corrupt rows are skipped, not faked, and that
 * rows hold only the { at, kind, detail } shape with primitive detail
 * values. A valid-JSON foreign row under the `aud:` prefix (null, a wrong
 * shape, or extra fields) used to flow straight into the admin audit
 * inbox. The read now shape-gates every row and the cap is normalized so
 * recent(0) answers nothing instead of everything.
 */

function memoryStore(): KVStore & { rows: Map<string, string> } {
  const rows = new Map<string, string>();
  return {
    rows,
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

describe("ledger hardening: recent() shape gate and cap", () => {
  it("skips valid-JSON rows that are not ledger events instead of handing them to the inbox", async () => {
    const store = memoryStore();
    const ledger = makeLedger(store);
    await ledger.append("auth.otp.requested", { role: "viewer" });
    store.rows.set(`${LEDGER_PREFIX}0000000000000001:ffffffff`, "null");
    store.rows.set(
      `${LEDGER_PREFIX}0000000000000002:ffffffff`,
      JSON.stringify({ at: "not-a-number", kind: "bridge.refused", detail: {} }),
    );
    store.rows.set(
      `${LEDGER_PREFIX}0000000000000003:ffffffff`,
      JSON.stringify({ at: 7, kind: "bridge.refused", detail: { reason: "origin_missing", nested: { a: 1 } }, extra: "x" }),
    );

    const events = await ledger.recent();
    expect(events).toHaveLength(2);
    expect(events.every((e) => e !== null && typeof e === "object")).toBe(true);
    expect(events.some((e) => (e as unknown as { extra?: string }).extra !== undefined)).toBe(false);
    for (const event of events) {
      expect(typeof event.at).toBe("number");
      expect(typeof event.kind).toBe("string");
      expect(event.detail).toBeTypeOf("object");
    }
    const foreign = events.find((e) => e.at === 7);
    expect(foreign).toEqual({ at: 7, kind: "bridge.refused", detail: { reason: "origin_missing" } });
  });

  it("normalizes the cap: recent(0) answers nothing and a positive cap still works", async () => {
    const store = memoryStore();
    const ledger = makeLedger(store);
    await ledger.append("auth.otp.requested", { role: "viewer" });
    await ledger.append("auth.otp.verified", {});
    expect(await ledger.recent(0)).toEqual([]);
    expect(await ledger.recent(1)).toHaveLength(1);
    expect(await ledger.recent(1)).not.toEqual([]);
  });
});
