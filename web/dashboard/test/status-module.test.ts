import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api";
import {
  normalizePipelineReport,
  pipelineGroups,
  probeFailure,
} from "../src/modules/status/model";

describe("status failure classification", () => {
  it("separates an unreachable pod from a refused check", () => {
    expect(probeFailure(new ApiError("offline", "network"))).toEqual({ s: "offline" });
    expect(
      probeFailure(new ApiError("Not allowed", "refused", 403, { code: "PERMISSION_DENIED" })),
    ).toEqual({
      s: "refused",
      status: 403,
      why: "Not allowed",
    });
    expect(probeFailure(new TypeError("Failed to fetch"))).toEqual({ s: "offline" });
  });
});

describe("safety report normalization", () => {
  it("rejects a report without the required top-level fields", () => {
    expect(normalizePipelineReport(null)).toBeNull();
    expect(normalizePipelineReport([])).toBeNull();
    expect(normalizePipelineReport({ scanned: 2 })).toBeNull();
    expect(normalizePipelineReport({ unwired: [] })).toBeNull();
  });

  it("fills optional lists so a partial report never crashes the card", () => {
    const report = normalizePipelineReport({
      scanned: 3,
      unwired: ["lib/a.js"],
      exempt: [42, "lib/b.js"],
      modules: [
        { name: "lib/a.js", wired: [], role: "helper" },
        { name: "lib/c.js", wired: ["sandbox"], role: "entry" },
        { bad: true },
      ],
    });
    expect(report).toEqual({
      v: 0,
      scanned: 3,
      modules: [
        { name: "lib/a.js", wired: [], role: "helper" },
        { name: "lib/c.js", wired: ["sandbox"], role: "entry" },
      ],
      entryPoints: undefined,
      helpers: undefined,
      unwired: ["lib/a.js"],
      exempt: ["lib/b.js"],
    });
    expect(report && pipelineGroups(report)).toEqual({
      entryPoints: { scanned: 1, gated: 1, unwired: [] },
      helpers: { scanned: 1, gated: 0, unwired: ["lib/a.js"] },
    });
    const missing = normalizePipelineReport({ scanned: 1, unwired: [] });
    expect(missing?.exempt).toEqual([]);
    expect(missing?.modules).toEqual([]);
  });

  it("prefers the pod's own group summaries when present", () => {
    const report = normalizePipelineReport({
      scanned: 5,
      unwired: [],
      exempt: [],
      modules: [],
      entryPoints: { scanned: 4, gated: 3, unwired: ["lib/x.js"] },
      helpers: { scanned: 1, gated: 1 },
    });
    expect(report && pipelineGroups(report)).toEqual({
      entryPoints: { scanned: 4, gated: 3, unwired: ["lib/x.js"] },
      helpers: { scanned: 1, gated: 1, unwired: [] },
    });
  });
});
