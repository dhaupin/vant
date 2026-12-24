import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LineageView, type TravelerStatusOut } from "../src/modules/traveler/lineage";
import {
  formatWhen as formatResolutionWhen,
  normalizeCitations as normalizeResolutionCitations,
  normalizeResolution,
} from "../src/modules/resolution";
import { normalizeCitations, normalizeDeltas } from "../src/modules/sources";
import { normalizeRedeemResult, refusalMessage } from "../src/modules/pairing";

/**
 * Round 355 module pins (group B).
 *
 * A finite number can still sit outside the JS Date range (|n| > 8.64e15),
 * where `new Date(n).toISOString()` throws RangeError. One bent timestamp in
 * a pod answer used to crash the traveler lineage view or turn the
 * resolution and sources lists into an error card. The guards return the
 * module's existing "not reported" fallback instead.
 *
 * Pairing used to render whatever `reason`, `token`, or refusal field the pod
 * sent: an object crashed React and a non-string token could reach setToken.
 * `normalizeRedeemResult` and `refusalMessage` are the type gates the panels
 * now share before state or DOM.
 */

const ID = "a".repeat(64);
const OUT_OF_RANGE = 1e17;

describe("R355-B1: out-of-range timestamps degrade to the plain fallback", () => {
  it("traveler lineage renders a bent ts as — instead of throwing", () => {
    const status: TravelerStatusOut = {
      id: ID,
      lineage: {
        rows: [
          { id: ID, seq: 1, ts: OUT_OF_RANGE, op: "open", by: "a" },
          { id: ID, seq: 2, ts: Number.NaN, op: "station:press", by: "b" },
          { id: ID, seq: 3, ts: 1764580800000, op: "station:ship", by: "c" },
        ],
        gaps: [],
        maxSeq: 3,
        empty: false,
      },
    };
    const html = renderToString(<LineageView status={status} />);
    expect(html).toContain("2025-12-01T09:20:00Z");
    expect(html).toContain("—");
    // the view rendered all three rows instead of falling into an error boundary
    expect(html).toContain("#01");
    expect(html).toContain("#02");
    expect(html).toContain("#03");
  });

  it("resolution formatWhen answers 'not reported' for out-of-range numbers", () => {
    expect(formatResolutionWhen(OUT_OF_RANGE)).toBe("not reported");
    expect(formatResolutionWhen(-OUT_OF_RANGE)).toBe("not reported");
    expect(formatResolutionWhen(Number.NaN)).toBe("not reported");
    expect(formatResolutionWhen(1700000000000)).toBe("2023-11-14 22:13:20 UTC");
  });

  it("resolution normalizeResolution keeps the valid rows when one timestamp is bent", () => {
    const ledger = normalizeResolution({
      resolutions: [
        { file: "bent.md", entry: "x", createdAt: OUT_OF_RANGE, expiresAt: Number.MAX_VALUE },
        { file: "good.md", entry: "y", createdAt: 1700000000000 },
      ],
    });
    expect(ledger).not.toBeNull();
    expect(ledger?.resolutions).toHaveLength(2);
    expect(ledger?.resolutions[0].createdAt).toBeNull();
    expect(ledger?.resolutions[0].expiresAt).toBeNull();
    expect(ledger?.resolutions[1].createdAt).toBe("2023-11-14T22:13:20.000Z");
  });

  it("resolution normalizeCitations keeps the valid rows when one timestamp is bent", () => {
    const list = normalizeResolutionCitations({
      sources: [
        { id: 1, commit: "aaaa1111", timestamp: OUT_OF_RANGE },
        { id: 2, commit: "bbbb2222", timestamp: 1700000000000 },
      ],
    });
    expect(list).not.toBeNull();
    expect(list?.sources).toHaveLength(2);
    expect(list?.sources[0].timestamp).toBeNull();
    expect(list?.sources[1].timestamp).toBe("2023-11-14T22:13:20.000Z");
  });

  it("sources normalizeCitations and normalizeDeltas keep the list when a timestamp is bent", () => {
    const list = normalizeCitations({
      count: 2,
      sources: [
        { id: 1, commit: "aaaa1111", timestamp: OUT_OF_RANGE },
        { id: 2, commit: "bbbb2222", timestamp: 1700000000000 },
      ],
    });
    expect(list.sources).toHaveLength(2);
    expect(list.sources[0].timestamp).toBeNull();
    expect(list.sources[1].timestamp).toBe("2023-11-14T22:13:20.000Z");

    const deltas = normalizeDeltas({
      deltas: [
        { file: "a.md", change: "old", changed_at: OUT_OF_RANGE },
        { file: "b.md", change: "new", changed_at: 1700000000000 },
      ],
    });
    // newest first: both rows survive, the bent timestamp is null
    expect(deltas.map((d) => d.change)).toEqual(["new", "old"]);
    expect(deltas[0].changedAt).toBe("2023-11-14T22:13:20.000Z");
    expect(deltas[1].changedAt).toBeNull();
  });
});

describe("R355-B2: pairing gates refusal and voucher fields by type", () => {
  it("refusalMessage accepts only a non-empty string (or a string field on an object)", () => {
    expect(refusalMessage("  voucher expired ", "fallback")).toBe("voucher expired");
    expect(refusalMessage({ error: "E_USED", reason: "second" }, "fallback")).toBe("E_USED");
    expect(refusalMessage({ error: { nested: true }, reason: "Used code" }, "fallback")).toBe("Used code");
    expect(refusalMessage({ error: { nested: true }, reason: 42 }, "fallback")).toBe("fallback");
    expect(refusalMessage(null, "fallback")).toBe("fallback");
    expect(refusalMessage(["x"], "fallback")).toBe("fallback");
  });

  it("normalizeRedeemResult refuses non-object answers and non-string tokens", () => {
    expect(normalizeRedeemResult(null)).toBeNull();
    expect(normalizeRedeemResult("vguest_abc")).toBeNull();
    expect(normalizeRedeemResult([1, 2])).toBeNull();

    const bent = normalizeRedeemResult({ ok: true, token: { raw: "nope" }, reason: { why: "nope" }, guest: { id: 7, role: { r: 1 } } });
    expect(bent).not.toBeNull();
    expect(bent?.token).toBeUndefined();
    expect(bent?.guest).toEqual({});
    expect(typeof bent?.reason).toBe("string");
    expect(bent?.reason).toBe("The pod did not return a guest token.");
  });

  it("normalizeRedeemResult keeps only typed fields on a good answer (control)", () => {
    const good = normalizeRedeemResult({
      ok: true,
      token: "vguest_abc123",
      guest: { id: "g1", name: "dev", role: "human" },
      channelKey: 42,
      e2e: "bound",
      code: { bad: true },
      expiresInHours: Number.POSITIVE_INFINITY,
    });
    expect(good?.ok).toBe(true);
    expect(good?.token).toBe("vguest_abc123");
    expect(good?.guest).toEqual({ id: "g1", name: "dev", role: "human" });
    expect(good?.channelKey).toBeUndefined();
    expect(good?.code).toBeUndefined();
    expect(good?.expiresInHours).toBeUndefined();
    expect(good?.e2e).toBe("bound");
    expect(good?.reason).toBeUndefined();
  });

  it("normalizeRedeemResult carries a string refusal and keeps a valid channel key", () => {
    const refused = normalizeRedeemResult({ ok: false, reason: { object: true }, error: "E_PAIRING_USED" });
    expect(refused?.ok).toBeUndefined();
    expect(refused?.reason).toBe("E_PAIRING_USED");

    const keyed = normalizeRedeemResult({ ok: true, token: "vguest_abc123", channelKey: "aa11", e2e: "bound" });
    expect(keyed?.channelKey).toBe("aa11");
  });
});
