import { afterEach, describe, expect, it, vi } from "vitest";
import { getProperty } from "../src/frame/AuthGate";
import { toolsQueryKey } from "../src/frame/conn";
import { actions, getState, sanitizeChain } from "../src/state";

/**
 * Hardening pins for the frame/state layer:
 *  1. AuthGate's ?p= reader used its own unchecked parse, so an invalid
 *     property (for example ?p=Work) probed the server and rehydrated the
 *     tab token under a property the app never uses (state.property is
 *     "local" for that URL).
 *  2. Persisted chain hops trusted flavor/e2e/added/origin shapes, so a
 *     corrupt localStorage row or profile hop rendered "[object Object]" /
 *     "undefined" in the chain page.
 *  3. useToolsQuery keyed cached tools on booleans only, so swapping a
 *     pasted token or a server-bound seat kept the previous seat's tool
 *     list until the query happened to refetch.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AuthGate property parse matches the app's strict ?p= charset", () => {
  it("an invalid ?p= falls back to local; a valid one is returned", () => {
    vi.stubGlobal("window", { location: { search: "?p=Bad!Value" } });
    expect(getProperty()).toBe("local");
    vi.stubGlobal("window", { location: { search: "?p=work_2" } });
    expect(getProperty()).toBe("local");
    vi.stubGlobal("window", { location: { search: "?p=" + "a".repeat(41) } });
    expect(getProperty()).toBe("local");
    vi.stubGlobal("window", { location: { search: "?p=work" } });
    expect(getProperty()).toBe("work");
    vi.stubGlobal("window", { location: { search: "" } });
    expect(getProperty()).toBe("local");
  });
});

describe("stored chain hops are shape-gated like any other persisted pref", () => {
  it("sanitizeChain keeps only complete https hops with known fields", () => {
    const hops = sanitizeChain([
      {
        id: "h1",
        origin: "https://relay.example",
        flavor: "solo-relay",
        e2e: "envelope-required",
        added: 1700000000000,
        extra: "drop me",
      },
      { id: "h2", origin: "https://relay.example", flavor: { nested: true }, e2e: "envelope-required", added: 1 },
      { id: "h3", origin: "https://relay.example", flavor: "solo-relay", added: 1 },
      { id: "h4", origin: "https://", flavor: "solo-relay", e2e: "envelope-required", added: 1 },
      { id: "h5", origin: "http://relay.example", flavor: "solo-relay", e2e: "envelope-required", added: 1 },
      { id: "", origin: "https://relay.example", flavor: "solo-relay", e2e: "envelope-required", added: 1 },
      { origin: "https://relay.example", flavor: "solo-relay", e2e: "envelope-required", added: 1 },
      { id: "h6", origin: "https://relay.example", flavor: "solo-relay", e2e: "envelope-required", added: "yesterday" },
      null,
      "https://relay.example",
    ]);
    expect(hops).toEqual([
      {
        id: "h1",
        origin: "https://relay.example",
        flavor: "solo-relay",
        e2e: "envelope-required",
        added: 1700000000000,
      },
    ]);
    expect("extra" in hops[0]).toBe(false);
  });

  it("sanitizeChain caps the list at 16 hops and tolerates non-array input", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      id: `h${i}`,
      origin: `https://relay${i}.example`,
      flavor: "f",
      e2e: "e",
      added: i,
    }));
    expect(sanitizeChain(many)).toHaveLength(16);
    expect(sanitizeChain({ not: "an array" })).toEqual([]);
    expect(sanitizeChain(null)).toEqual([]);
  });

  it("addHop refuses corrupt caps (non-string flavor/e2e, unparseable https origin)", () => {
    const before = getState().chain.length;
    actions.addHop({ origin: "https://", flavor: "f", e2e: "e" });
    actions.addHop({ origin: "http://relay.example", flavor: "f", e2e: "e" });
    actions.addHop({ origin: "https://relay-bad.example", flavor: { evil: 1 } as unknown as string, e2e: "e" });
    actions.addHop({ origin: "https://relay-bad.example", flavor: "f", e2e: undefined as unknown as string });
    expect(getState().chain.length).toBe(before);
  });
});

describe("seat changes give cached per-seat reads a new key", () => {
  it("swapping a token bumps seatRevision and changes toolsQueryKey", () => {
    const rev0 = getState().seatRevision;
    const base = { property: "local", token: true, account: true, bound: true, operator: false, seatRevision: rev0 };
    const key0 = toolsQueryKey(base);

    actions.setToken("local", "vguest_aaaaaaaaaaaaaaaaaaaaaaaa_" + "a".repeat(24));
    const rev1 = getState().seatRevision;
    expect(rev1).toBeGreaterThan(rev0);
    expect(toolsQueryKey({ ...base, seatRevision: rev1 })).not.toEqual(key0);

    actions.setToken("local", "vguest_bbbbbbbbbbbbbbbbbbbbbbbb_" + "b".repeat(24));
    const rev2 = getState().seatRevision;
    expect(rev2).toBeGreaterThan(rev1);
    expect(toolsQueryKey({ ...base, seatRevision: rev2 })).not.toEqual(
      toolsQueryKey({ ...base, seatRevision: rev1 }),
    );

    actions.setToken("local", null);
    actions.clearAccount();
  });

  it("account, bind, and release each bump; a repeated identical markBound does not", () => {
    const start = getState().seatRevision;
    actions.setAccount({ role: "admin" }, [], []);
    const afterAccount = getState().seatRevision;
    expect(afterAccount).toBeGreaterThan(start);

    actions.markBound("local", true);
    const afterBind = getState().seatRevision;
    expect(afterBind).toBeGreaterThan(afterAccount);
    actions.markBound("local", true);
    expect(getState().seatRevision).toBe(afterBind);

    actions.clearSeat("local");
    const afterClear = getState().seatRevision;
    expect(afterClear).toBeGreaterThan(afterBind);

    actions.clearAccount();
    expect(getState().seatRevision).toBeGreaterThan(afterClear);
  });
});
