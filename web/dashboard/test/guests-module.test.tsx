import { describe, expect, it } from "vitest";
import { guestRowStatus, guestSummary, guestSummaryText } from "../src/modules/guests";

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
