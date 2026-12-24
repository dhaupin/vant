import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LineageView,
  idRefusal,
  lineageEntries,
  readLineage,
  type TravelerStatusOut,
} from "../src/modules/traveler/lineage";
import { ApiError } from "../src/api";

/**
 * The #463 READ half, pinned (the UI surface for travelers row):
 *
 *   R1 — the reader asks the door for `{ id, lineage: true }` and returns the
 *        door's answer untouched (no frontend re-derivation of the ledger).
 *   R2 — a gap renders IN PLACE, between the landings around it: the frame
 *        never closes a hole the pod reported.
 *   R3 — the honest flags each get a visible line: unreadable bodies are
 *        counted and never promoted, a missing body and a non-verifying
 *        packet both refuse to be judged.
 *   R4 — an empty lineage, and an answer with NO lineage block at all, are
 *        distinct states; neither fabricates rows.
 *   R5 — the id pre-flight refuses a blank/prefix id locally (the door would
 *        otherwise answer for the latest packet, i.e. the wrong job).
 *   R6 — (control) on the REAL wire a missing/non-verifying ref is refused by
 *        the door (`traveler_status` resolves through loadById first, so it
 *        throws STORAGE_NOT_FOUND rather than answering a lineage with
 *        bodyMissing/targetUnverified set). The client must surface that as a
 *        typed refusal — never as an empty lineage that reads like "no
 *        landings". The frame's own flag branches (R3) stay defensive: they
 *        are what a pod that answers flags instead of refusing would hit.
 */

const ID = "a".repeat(64);
const ID2 = "b".repeat(64);

const row = (seq: number, op: string, by: string, ts: number, id = ID) => ({ id, seq, ts, op, by });

/** landings for seq 1,2,4 with seq 3 never recorded — the gap case. */
const gapped: TravelerStatusOut = {
  id: ID,
  seen: true,
  seq: 4,
  stations: [
    { seq: 1, op: "open", by: "bolete-browser", ts: 0 },
    { seq: 2, op: "station:press", by: "press-2", ts: 0 },
    { seq: 3, op: "station:bind", by: "binder", ts: 0 },
    { seq: 4, op: "station:ship", by: "dock", ts: 0 },
  ],
  ledgerRows: 3,
  lineage: {
    rows: [
      row(1, "open", "bolete-browser", 1764580800000, ID),
      row(2, "station:press", "press-2", 1764584460000, ID2),
      row(4, "station:ship", "dock", 1764591600000, ID),
    ],
    gaps: [3],
    unreadable: 1,
    maxSeq: 4,
    empty: false,
    bodyMissing: false,
    targetUnverified: false,
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("traveler lineage — the read half (#463)", () => {
  it("R1: the reader asks for lineage:true and hands the door's answer back untouched", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ result: gapped }), { status: 200 }),
    );
    const answer = await readLineage(ID);
    expect(answer.lineage?.rows).toHaveLength(3);
    expect(answer.lineage?.gaps).toEqual([3]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toContain("/api/mcp/exec");
    const body = String(init.body);
    expect(body).toContain('"tool":"traveler_status"');
    expect(body).toContain('"lineage":true'); // the whole point of the read
    expect(body).toContain(ID);
    expect(body).not.toContain("lineageRows"); // no invented field names
  });

  it("R2: a gap renders in place, between its neighbours, named as a gap", () => {
    const html = renderToString(<LineageView status={gapped} />);
    expect(html).toContain("station:press");
    expect(html).toContain("press-2"); // the landing's own `by`, from its body
    expect(html).toContain("2025-12-01T10:21:00Z"); // the landing's own ts, ISO
    expect(html).toContain("no landing recorded");
    expect(html).toContain("#03");
    // the order IS the evidence: seq 2 lands, seq 3 is the hole, seq 4 lands after it
    const at2 = html.indexOf("#02");
    const at3 = html.indexOf("#03");
    const at4 = html.indexOf("#04");
    expect(at2).toBeGreaterThan(-1);
    expect(at2).toBeLessThan(at3);
    expect(at3).toBeLessThan(at4);
    // the gap is counted where a reader looks first, and the walk is labelled
    expect(html).toContain("never landed on this brain");
    expect(html).toContain("oldest → newest");
  });

  it("R3: unreadable rows are counted, a missing body and a bent packet refuse judgment", () => {
    const html = renderToString(<LineageView status={gapped} />);
    expect(html).toContain("could not be verified at their address");
    expect(html).toContain("never as a landing");

    const missing = renderToString(
      <LineageView status={{ id: ID, lineage: { rows: [], gaps: [], maxSeq: 0, empty: true, bodyMissing: true } }} />,
    );
    expect(missing).toContain("No packet body at that address on this brain");

    const bent = renderToString(
      <LineageView status={{ id: ID, lineage: { rows: [], gaps: [], maxSeq: 0, empty: true, targetUnverified: true } }} />,
    );
    expect(bent).toContain("does not verify at its own address");
    expect(bent).toContain("NOT judged");
  });

  it("R4: an empty lineage and a lineage-less answer are distinct, and neither invents a row", () => {
    const empty = renderToString(
      <LineageView status={{ id: ID, stations: [{ seq: 1, op: "open", by: "x", ts: 0 }], lineage: { rows: [], gaps: [], maxSeq: 1, empty: true } }} />,
    );
    expect(empty).toContain("No landings recorded for this job on this brain");
    expect(empty).not.toContain("no landing recorded"); // no fabricated gap row
    expect(empty).not.toContain("<li");

    const bare = renderToString(<LineageView status={{ id: ID, seq: 2 }} />);
    expect(bare).toContain("answered without a lineage block");
    expect(bare).toContain("lineage:true");
    expect(bare).not.toContain("oldest → newest");
  });

  it("R4b: a complete lineage has no gap copy and lists every landing", () => {
    const full = renderToString(
      <LineageView
        status={{
          id: ID,
          lineage: {
            rows: [row(1, "open", "a", 1), row(2, "station:press", "b", 2)],
            gaps: [],
            unreadable: 0,
            maxSeq: 2,
            empty: false,
          },
        }}
      />,
    );
    expect(full).toContain("station:press");
    expect(full).not.toContain("no landing recorded");
    expect(full).not.toContain("never landed on this brain");
  });

  it("R5: the id pre-flight refuses blank and prefix ids before any wire", () => {
    expect(idRefusal("")).toContain("LATEST packet");
    expect(idRefusal("   ")).toContain("LATEST packet");
    expect(idRefusal(ID.slice(0, 12))).toContain("not a 64-hex content address");
    expect(idRefusal(ID.toUpperCase())).toContain("not a 64-hex content address");
    expect(idRefusal(ID)).toBeNull();
  });

  it("R6 (control): a missing/non-verifying ref rejects as a typed door refusal, never an empty lineage", async () => {
    // The exact envelope lib/mcp.js's traveler_status handler produces when
    // loadById() finds no body that verifies at the named address.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: "STORAGE_NOT_FOUND", message: "traveler not found in the pin ledger" },
        }),
        { status: 200 },
      ),
    );
    const err = await readLineage(ID).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).kind).toBe("refused");
    // the door's own words survive the wire; a re-worded refusal would hide
    // which half refused (index miss vs unverifiable body)
    expect((err as ApiError).message).toContain("traveler not found in the pin ledger");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("R2b: lineageEntries walks 1..maxSeq once — a landing and a gap never double-count", () => {
    const entries = lineageEntries(gapped.lineage!);
    expect(entries.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(entries[2].row).toBeUndefined();
    expect(entries[3].row?.op).toBe("station:ship");
  });

  it("R2c: a huge maxSeq never drives the walk — only named rows and gaps become entries", () => {
    const started = performance.now();
    const entries = lineageEntries({
      rows: [
        { seq: 2, op: "two" },
        { seq: 1, op: "one" },
        { seq: 1.5, op: "fraction" },
        { seq: 0, op: "zero" },
      ],
      gaps: [4, 2.5, -3, Number.NaN],
      maxSeq: 50_000_000,
    });
    const elapsed = performance.now() - started;
    expect(entries.map((e) => e.seq)).toEqual([1, 2, 4]);
    expect(entries[0].row?.op).toBe("one");
    expect(entries[1].row?.op).toBe("two");
    expect(entries[2].row).toBeUndefined();
    // A loop over 1..maxSeq takes ~700ms here; the keyed walk is instant.
    expect(elapsed).toBeLessThan(200);
  });

  it("R2d: an empty lineage with a huge reported maxSeq still renders the honest empty state", () => {
    const html = renderToString(
      <LineageView
        status={{
          id: ID,
          lineage: { rows: [], gaps: [], maxSeq: 50_000_000, empty: true },
        }}
      />,
    );
    expect(html).toContain("No landings recorded for this job on this brain");
  });
});
