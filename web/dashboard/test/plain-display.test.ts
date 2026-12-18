import { describe, expect, it } from "vitest";
import {
  plainActionResult,
  plainDetail,
  plainGeometryAddress,
  plainIslandLabel,
} from "../src/lib/plain-display";

describe("plain display helpers", () => {
  it("formats nested details and arrays without raw JSON", () => {
    expect(plainDetail({ property: "local", reason: "pod_refused" }, "No extra details.", true)).toBe(
      "Property: local · Reason: pod refused",
    );
    expect(plainDetail({ workId: "work_1", tags: ["a", "b"] })).toBe(
      "Work ID: work_1 · Tags: a, b",
    );
    expect(plainDetail({ coords: { theta: 3.6, phi: 0.6 } })).toBe(
      "Coords: Theta: 3.6 · Phi: 0.6",
    );
    expect(plainDetail({})).toBe("No extra details.");
    expect(plainDetail([1, 2])).toBe("1, 2");
  });

  it("reads geometry addresses and island rows as plain text", () => {
    expect(plainGeometryAddress({ workspaceId: "default", address: "ws-default@3.6,0.6" })).toBe(
      "ws-default@3.6,0.6",
    );
    expect(plainGeometryAddress({ workspaceId: "default", barcode: "9-1" })).toBe(
      "Workspace ID: default · Barcode: 9-1",
    );
    expect(plainIslandLabel({ name: "GitHub", type: "lazy", source: "storage", triggers: ["pr"] })).toBe(
      "GitHub (lazy, from storage) · triggers: pr",
    );
    expect(plainIslandLabel({ type: "lazy", source: "storage" })).toBe(
      "Type: lazy · Source: storage",
    );
    expect(plainIslandLabel({})).toBe("Unnamed island");
  });

  it("turns action results into plain text and keeps raw details out of the main line", () => {
    expect(plainActionResult({ text: '{\n  "listings": 3,\n  "trades": 2\n}', bad: false })).toBe(
      "Listings: 3 · Trades: 2",
    );
    expect(
      plainActionResult(
        { text: "refused — E_SKILLS_DISABLED: skills prototype disabled\n\n{}", bad: true },
        { E_SKILLS_DISABLED: "The skills gate is off." },
      ),
    ).toBe("The skills gate is off.");
    expect(
      plainActionResult({ text: "refused — E_MARKET_CONSENT: consent flag missing\n\n{}", bad: true }),
    ).toBe("The pod refused this action: consent flag missing");
    expect(plainActionResult({ text: "Enter a listing ID.", bad: true })).toBe(
      "Enter a listing ID.",
    );
  });
});
