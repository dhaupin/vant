import { describe, expect, it } from "vitest";
import { guestRowStatus, guestSummary, guestSummaryText, rosterGate } from "../src/modules/guests";

describe("guest roster status", () => {
  const now = 2_000;

  it("classifies active, expired, and removed guests", () => {
    expect(guestRowStatus({}, now)).toBe("active");
    expect(guestRowStatus({ expiresAt: 3_000 }, now)).toBe("active");
    expect(guestRowStatus({ expiresAt: 1_000 }, now)).toBe("expired");
    expect(guestRowStatus({ expiresAt: now }, now)).toBe("expired");
    expect(guestRowStatus({ expiresAt: 1_000, revokedAt: 1_500 }, now)).toBe("removed");
    expect(guestRowStatus({ expiresAt: Number.NaN }, now)).toBe("active");
  });

  it("counts expired guests apart from active and removed guests", () => {
    const rows = [
      { id: "a" },
      { id: "b", expiresAt: 3_000 },
      { id: "c", expiresAt: 1_000 },
      { id: "d", revokedAt: 500 },
    ];
    expect(guestSummary(rows, now)).toEqual({ total: 4, active: 2, expired: 1, removed: 1 });
    expect(guestSummaryText(rows, now)).toBe("4 guests on this pod · 2 active, 1 expired, 1 removed");
  });

  it("keeps the simple summary when every guest is active and keeps the singular form", () => {
    expect(guestSummaryText([{ id: "a" }], now)).toBe("1 guest on this pod");
    expect(guestSummaryText([{ id: "a" }, { id: "b", revokedAt: 500 }], now)).toBe(
      "2 guests on this pod · 1 active, 1 removed",
    );
  });
});

describe("guest roster load gate", () => {
  it("drops an older load that answers after a newer one", () => {
    const gate = rosterGate();
    const refresh = gate.start();
    const afterRevoke = gate.start();
    const applied: string[] = [];
    // the revoke-triggered reload answers first and paints the new roster
    if (gate.current(afterRevoke)) applied.push("after-revoke");
    // the slow refresh answers last: before the fix it overwrote the rows
    if (gate.current(refresh)) applied.push("stale-refresh");
    expect(applied).toEqual(["after-revoke"]);
    expect(gate.current(refresh)).toBe(false);
    expect(gate.current(afterRevoke)).toBe(true);
  });

  it("makes pending loads stale on unmount and lets a newer load start fresh", () => {
    const gate = rosterGate();
    const pending = gate.start();
    gate.cancel();
    expect(gate.current(pending)).toBe(false);
    const next = gate.start();
    expect(gate.current(next)).toBe(true);
    expect(gate.current(pending)).toBe(false);
  });
});
