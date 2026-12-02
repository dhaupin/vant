import { describe, expect, it } from "vitest";
import { BUILD_STAMP, isVerifiable, stampsAgree, withBuildStamp } from "../src/lib/build";

/** The cache-busting breaker (prd-web.md 10): hashes change only when
 *  content changes, every bridge call carries the stamp, and a mismatch is
 *  reported honestly - never guessed. */

describe("build stamp", () => {
  it("is the unversioned default in a test/dev checkout", () => {
    expect(BUILD_STAMP).toBe("dev");
    expect(isVerifiable(BUILD_STAMP)).toBe(false);
  });

  it("appends ?h=<stamp> to a relative bridge URL", () => {
    expect(withBuildStamp("/api/build", "abc123")).toBe("/api/build?h=abc123");
  });

  it("preserves an existing query and the hash fragment", () => {
    expect(withBuildStamp("/api/r/capabilities?x=1#top", "abc123")).toBe(
      "/api/r/capabilities?x=1&h=abc123#top",
    );
  });

  it("keeps absolute URLs absolute", () => {
    expect(withBuildStamp("https://prop.example/api/r/capabilities", "abc123")).toBe(
      "https://prop.example/api/r/capabilities?h=abc123",
    );
  });

  it("is a no-op when the stamp is unverifiable (dev)", () => {
    expect(withBuildStamp("/api/build", "dev")).toBe("/api/build");
    expect(withBuildStamp("/api/build", "")).toBe("/api/build");
  });

  it("agrees only when both sides are verifiable and equal", () => {
    expect(stampsAgree("abc123", "abc123")).toBe(true);
    expect(stampsAgree("abc123", "def456")).toBe(false);
    // unverifiable never raises a false alarm
    expect(stampsAgree("dev", "abc123")).toBeNull();
    expect(stampsAgree("abc123", "dev")).toBeNull();
    expect(stampsAgree("abc123", null)).toBeNull();
    expect(stampsAgree("dev", null)).toBeNull();
  });
});
