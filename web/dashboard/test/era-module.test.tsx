import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Era module pins: argument builders trim and cap input, normalization keeps
 * real pod shapes (open/none/refused, archived rollups, trace tail, succession
 * info), and every section renders honest open/empty/refused/missing states.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<string | { name: string; allowed?: boolean }>,
  doorOpen: true,
  operatorSeat: true,
}));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isSuccess: true,
    isPending: false,
    isError: false,
    data: { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
    refetch: vi.fn(),
  }),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

const {
  default: Era,
  eraStartArgs,
  eraCloseArgs,
  normalizeCurrent,
  normalizeArchivedEras,
  normalizeTrace,
  recentSpans,
  normalizeSuccession,
  successionIsEmpty,
  bucketTotal,
  formatTime,
  toolRefusalText,
  unwrapEnvelope,
  EraCurrentSection,
  EraHistorySection,
  EraTraceSection,
  EraSuccessionSection,
  EraActions,
} = await import("../src/modules/era");

/** React SSR inserts comment markers between adjacent text nodes. */
const cleanHtml = (html: string) => html.replace(/<!-- -->/g, "");

const ERA_TOOLS = [
  "era_current",
  "era_list",
  "era_trace",
  "era_start",
  "era_close",
  "vant_succession_info",
];

beforeEach(() => {
  mock.tools = [...ERA_TOOLS];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("era argument builders", () => {
  it("trims start intent and optional next sentence, dropping an empty next", () => {
    expect(eraStartArgs("  QC sweep  ")).toEqual({ intent: "QC sweep" });
    expect(eraCloseArgs("  check the market suite first  ")).toEqual({
      next: "check the market suite first",
    });
    expect(eraCloseArgs("   ")).toEqual({});
    expect(eraCloseArgs("")).toEqual({});
  });

  it("caps the next sentence at 400 characters", () => {
    const args = eraCloseArgs("x".repeat(450));
    expect(args.next).toHaveLength(400);
  });

  it("formats timestamps in fixed UTC text", () => {
    expect(formatTime(0)).toBe("1970-01-01 00:00:00 UTC");
    expect(formatTime(null)).toBeNull();
    expect(formatTime(1e20)).toBeNull();
  });
});

describe("era answers and refusal helpers", () => {
  it("unwraps an envelope and surfaces returned refusals", () => {
    expect(unwrapEnvelope({ result: { ok: true } })).toEqual({ ok: true });
    expect(toolRefusalText({ error: "Nope", code: "E_X" })).toBe("E_X: Nope");
    expect(toolRefusalText({ result: { error: "Nope", code: "E_X" } })).toBe("E_X: Nope");
    expect(toolRefusalText({ open: false, code: "E_ERA_NONE" })).toBeNull();
    expect(toolRefusalText({ open: false, code: "E_STATE_CORRUPT", reason: "corrupt" })).toBe(
      "E_STATE_CORRUPT: corrupt",
    );
    expect(toolRefusalText({ eras: [] })).toBeNull();
  });

  it("normalizes an open current era with bucket counts and integrity", () => {
    const view = normalizeCurrent({
      open: true,
      integrity: true,
      era: {
        id: "era-abc123",
        intent: "  Ship the era page  ",
        startedAt: 1000,
        closedAt: null,
        next: null,
        threads: [{ type: "agent:spawn" }, { type: "task:assigned" }],
        spend: [],
        social: [{ type: "forum:publish" }],
        stones: [{ type: "audit:anchor" }],
        memory: [],
        overflow: { social: true },
      },
    });
    expect(view).toEqual({
      kind: "open",
      integrity: true,
      era: {
        id: "era-abc123",
        intent: "Ship the era page",
        startedAt: 1000,
        closedAt: null,
        next: null,
        integrity: null,
        buckets: [
          { key: "threads", label: "Work threads", count: 2, overflow: false },
          { key: "spend", label: "Spending", count: 0, overflow: false },
          { key: "social", label: "Social", count: 1, overflow: true },
          { key: "stones", label: "Milestones", count: 1, overflow: false },
          { key: "memory", label: "Memory", count: 0, overflow: false },
        ],
      },
    });
  });

  it("treats E_ERA_NONE as absence and other codes as typed refusals", () => {
    expect(normalizeCurrent({ open: false, code: "E_ERA_NONE" })).toEqual({ kind: "none" });
    expect(
      normalizeCurrent({ open: false, code: "E_STATE_CORRUPT", reason: "corrupt" }),
    ).toEqual({
      kind: "refused",
      message: "corrupt",
      code: "E_STATE_CORRUPT",
    });
    expect(normalizeCurrent({ error: "Nope", code: "E_X" })).toEqual({
      kind: "refused",
      message: "E_X: Nope",
    });
    expect(normalizeCurrent(null)).toEqual({
      kind: "refused",
      message: "The pod did not return a current era.",
    });
    expect(normalizeCurrent({ open: true })).toEqual({
      kind: "refused",
      message: "The pod returned an open era without its record.",
    });
  });

  it("normalizes archived eras newest first and sums rollup bucket shapes", () => {
    const eras = normalizeArchivedEras({
      ok: true,
      eras: [
        {
          id: "era-old",
          intent: "Older wake",
          startedAt: 100,
          closedAt: 200,
          next: "old hand-off",
          integrity: true,
        },
        {
          id: "era-new",
          intent: "  Newer wake ",
          startedAt: 300,
          closedAt: 400,
          next: null,
          integrity: false,
          threads: { count: 3, byType: { "agent:spawn": 3 } },
          spend: { byType: { "escrow:hold": 2, "escrow:release": 1 } },
          social: { count: 1, overflow: true },
        },
        { id: "" },
        null,
        "junk",
      ],
    });
    expect(eras.map((e) => e.id)).toEqual(["era-new", "era-old"]);
    expect(eras[0].intent).toBe("Newer wake");
    expect(eras[0].integrity).toBe(false);
    expect(eras[0].next).toBeNull();
    expect(eras[0].buckets).toEqual([
      { key: "threads", label: "Work threads", count: 3, overflow: false },
      { key: "spend", label: "Spending", count: 3, overflow: false },
      { key: "social", label: "Social", count: 1, overflow: true },
      { key: "stones", label: "Milestones", count: 0, overflow: false },
      { key: "memory", label: "Memory", count: 0, overflow: false },
    ]);
    expect(bucketTotal(eras[0])).toBe(7);
    expect(normalizeArchivedEras({ error: "Nope", code: "E_X" })).toEqual([]);
    expect(normalizeArchivedEras(null)).toEqual([]);
  });
});

describe("trace and succession normalization", () => {
  it("normalizes the trace tail from the pod's handler shape", () => {
    const trace = normalizeTrace({
      ok: true,
      eraId: "era-123",
      count: 2,
      failed: [
        { span_id: "sp_2", verb: "hold", subsystem: "escrow", error_code: "E_QUOTA" },
      ],
      slowest: { span_id: "sp_1", verb: "learn", subsystem: "memory", duration_ms: 37 },
      spans: [
        { span_id: "sp_1", verb: "learn", subsystem: "memory", duration_ms: 37, ok: true },
        {
          span_id: "sp_2",
          verb: "hold",
          subsystem: "escrow",
          duration_ms: 5,
          ok: false,
          error_code: "E_QUOTA",
        },
        { verb: "no-id" },
        null,
      ],
    });
    expect(trace.eraId).toBe("era-123");
    expect(trace.count).toBe(2);
    expect(trace.failures).toEqual([
      { id: "sp_2", verb: "hold", subsystem: "escrow", code: "E_QUOTA" },
    ]);
    expect(trace.slowest).toEqual({
      id: "sp_1",
      verb: "learn",
      subsystem: "memory",
      durationMs: 37,
    });
    expect(trace.spans).toEqual([
      {
        id: "sp_1",
        verb: "learn",
        subsystem: "memory",
        durationMs: 37,
        ok: true,
        errorCode: null,
      },
      {
        id: "sp_2",
        verb: "hold",
        subsystem: "escrow",
        durationMs: 5,
        ok: false,
        errorCode: "E_QUOTA",
      },
    ]);
  });

  it("returns an empty trace when nothing was reported and bounds recent spans", () => {
    expect(normalizeTrace(null)).toEqual({
      eraId: null,
      count: 0,
      failures: [],
      slowest: null,
      spans: [],
    });
    const spans = Array.from({ length: 10 }, (_, i) => ({
      id: `sp_${i + 1}`,
      verb: "run",
      subsystem: "test",
      durationMs: i,
      ok: true,
      errorCode: null,
    }));
    const recent = recentSpans(spans, 8);
    expect(recent).toHaveLength(8);
    expect(recent[0].id).toBe("sp_10");
    expect(recent[7].id).toBe("sp_3");
  });

  it("normalizes succession info and detects an empty record", () => {
    expect(
      normalizeSuccession({
        trustLevel: "high",
        currentVersion: "0.8.6",
        previousBrain: "vant",
      }),
    ).toEqual({ trustLevel: "high", currentVersion: "0.8.6", previousBrain: "vant" });
    expect(normalizeSuccession({ trustLevel: "low", currentVersion: 3 })).toEqual({
      trustLevel: "low",
      currentVersion: "3",
      previousBrain: null,
    });
    expect(normalizeSuccession(null)).toEqual({
      trustLevel: null,
      currentVersion: null,
      previousBrain: null,
    });
    expect(successionIsEmpty(normalizeSuccession(null))).toBe(true);
    expect(successionIsEmpty(normalizeSuccession({ trustLevel: "medium" }))).toBe(false);
  });
});

describe("era section rendering", () => {
  const openView = normalizeCurrent({
    open: true,
    integrity: true,
    era: {
      id: "era-open",
      intent: "Ship the era page",
      startedAt: 0,
      threads: [{ type: "agent:spawn" }],
      spend: [],
      social: [],
      stones: [],
      memory: [],
    },
  });

  it("ignores era tools the door marks allowed:false", () => {
    mock.tools = [
      { name: "era_current", allowed: false },
      { name: "era_list", allowed: false },
      { name: "era_trace", allowed: false },
      { name: "vant_succession_info", allowed: false },
      { name: "era_start", allowed: false },
      { name: "era_close", allowed: false },
    ];
    const html = renderToString(<Era />);
    expect(html).toContain("cannot use the era pages");
    expect(html).not.toContain("data-skeleton");
  });

  it("renders the module header, summary skeleton, and honest missing states", () => {
    const html = renderToString(<Era />);
    expect(html).toContain("Eras");
    expect(html).toContain("Refresh");
    expect(html).toContain("data-skeleton");
    expect(html).toContain("Follow each wake");

    mock.tools = [];
    const noTools = renderToString(<Era />);
    expect(noTools).toContain("Not connected");
    expect(noTools).toContain("cannot use the era pages");

    mock.doorOpen = false;
    const closed = renderToString(<Era />);
    expect(closed).toContain("Not connected");
    expect(closed).toContain("No account is signed in yet");
  });

  it("renders the current era card, absence, refusal, and missing action note", () => {
    const openHtml = renderToString(<EraCurrentSection current={openView} canRead={true} />);
    expect(openHtml).toContain("Current era");
    expect(openHtml).toContain("Ship the era page");
    expect(openHtml).toContain("era-open");
    expect(openHtml).toContain("Checksum matches");
    expect(openHtml).toContain("Work threads");
    expect(cleanHtml(openHtml)).toContain("1 item recorded in this era");
    expect(openHtml).toContain("1970-01-01 00:00:00 UTC");

    const noneHtml = renderToString(
      <EraCurrentSection current={{ kind: "none" }} canRead={true} />,
    );
    expect(noneHtml).toContain("No open era");

    const refusedHtml = renderToString(
      <EraCurrentSection
        current={{ kind: "refused", message: "E_STATE_CORRUPT: corrupt" }}
        canRead={true}
      />,
    );
    expect(refusedHtml).toContain("Could not read the current era.");
    expect(refusedHtml).toContain("E_STATE_CORRUPT: corrupt");

    const missingHtml = renderToString(
      <EraCurrentSection current={{ kind: "unknown" }} canRead={false} />,
    );
    expect(missingHtml).toContain("era_current");
  });

  it("renders past eras with hand-off sentences and honest empty/refusal states", () => {
    const eras = normalizeArchivedEras({
      eras: [
        {
          id: "era-1",
          intent: "First wake",
          startedAt: 0,
          closedAt: 1000,
          next: "Check the market suite first",
          integrity: false,
        },
        { id: "era-2", intent: "Second wake", startedAt: 2000, closedAt: 3000, integrity: true },
      ],
    });
    const html = renderToString(
      <EraHistorySection eras={eras} canRead={true} failure={null} />,
    );
    expect(html).toContain("Past eras");
    expect(cleanHtml(html)).toContain("2 archived eras");
    expect(html).toContain("Check the market suite first");
    expect(html).toContain("No note was left for the next wake.");
    expect(html).toContain("Checksum differs");
    expect(html).toContain("Second wake");

    const emptyHtml = renderToString(
      <EraHistorySection eras={[]} canRead={true} failure={null} />,
    );
    expect(emptyHtml).toContain("No past eras yet.");

    const refusedHtml = renderToString(
      <EraHistorySection eras={[]} canRead={true} failure="E_X: no list" />,
    );
    expect(cleanHtml(refusedHtml)).toContain("Could not read past eras. E_X: no list");

    const missingHtml = renderToString(
      <EraHistorySection eras={[]} canRead={false} failure={null} />,
    );
    expect(missingHtml).toContain("era_list");
  });

  it("renders trace stats, failed spans, recent spans, and empty/missing states", () => {
    const trace = normalizeTrace({
      eraId: "era-open",
      count: 2,
      failed: [{ span_id: "sp_2", verb: "hold", subsystem: "escrow", error_code: "E_QUOTA" }],
      slowest: { span_id: "sp_1", verb: "learn", subsystem: "memory", duration_ms: 37 },
      spans: [
        { span_id: "sp_1", verb: "learn", subsystem: "memory", duration_ms: 37, ok: true },
        {
          span_id: "sp_2",
          verb: "hold",
          subsystem: "escrow",
          duration_ms: 5,
          ok: false,
          error_code: "E_QUOTA",
        },
      ],
    });
    const html = renderToString(
      <EraTraceSection trace={trace} canRead={true} failure={null} />,
    );
    expect(html).toContain("Activity trace");
    expect(html).toContain("learn · 37 ms");
    expect(cleanHtml(html)).toContain("hold (escrow) — E_QUOTA");
    expect(cleanHtml(html)).toContain("Recent steps");
    expect(cleanHtml(html)).toContain("failed: E_QUOTA");
    expect(html).toContain("era-open");

    const emptyHtml = renderToString(
      <EraTraceSection trace={normalizeTrace(null)} canRead={true} failure={null} />,
    );
    expect(emptyHtml).toContain("No activity has been recorded for this wake yet.");

    const refusedHtml = renderToString(
      <EraTraceSection trace={null} canRead={true} failure="E_TRACE: down" />,
    );
    expect(cleanHtml(refusedHtml)).toContain(
      "Could not read the activity trace. E_TRACE: down",
    );

    const missingHtml = renderToString(
      <EraTraceSection trace={null} canRead={false} failure={null} />,
    );
    expect(missingHtml).toContain("era_trace");
  });

  it("renders succession details, empty info, refusal, and missing state", () => {
    const html = renderToString(
      <EraSuccessionSection
        info={{ trustLevel: "high", currentVersion: "0.8.6", previousBrain: "vant" }}
        canRead={true}
        failure={null}
      />,
    );
    expect(html).toContain("Succession");
    expect(html).toContain("high");
    expect(html).toContain("0.8.6");
    expect(html).toContain("vant");

    const noPrevious = renderToString(
      <EraSuccessionSection
        info={{ trustLevel: "medium", currentVersion: null, previousBrain: null }}
        canRead={true}
        failure={null}
      />,
    );
    expect(noPrevious).toContain("none recorded");
    expect(noPrevious).toContain("not reported");

    const emptyHtml = renderToString(
      <EraSuccessionSection info={null} canRead={true} failure={null} />,
    );
    expect(emptyHtml).toContain("No succession details are available yet.");

    const refusedHtml = renderToString(
      <EraSuccessionSection info={null} canRead={true} failure="E_SUCCESSION: bad" />,
    );
    expect(cleanHtml(refusedHtml)).toContain(
      "Could not read succession details. E_SUCCESSION: bad",
    );

    const missingHtml = renderToString(
      <EraSuccessionSection info={null} canRead={false} failure={null} />,
    );
    expect(missingHtml).toContain("vant_succession_info");
  });

  it("renders start and close actions only when the current era state and action allow it", () => {
    const startHtml = renderToString(
      <EraActions
        caps={["era_start", "era_close"]}
        current={{ kind: "none" }}
        onChanged={() => undefined}
      />,
    );
    expect(startHtml).toContain("Start a new era");
    expect(startHtml).toContain("Why this wake exists");
    expect(startHtml).not.toContain("Close the open era");

    const noStart = renderToString(
      <EraActions caps={["era_close"]} current={{ kind: "none" }} onChanged={() => undefined} />,
    );
    expect(noStart).toContain("era_start");

    const closeHtml = renderToString(
      <EraActions
        caps={["era_start", "era_close"]}
        current={openView}
        onChanged={() => undefined}
      />,
    );
    expect(closeHtml).toContain("Close the open era");
    expect(closeHtml).toContain(
      "I understand this closes the open era and saves it to Past eras.",
    );
    expect(closeHtml).toContain("Note for the next wake (optional)");
    expect(closeHtml).toContain("Only one era can be open at a time.");

    const noClose = renderToString(
      <EraActions caps={["era_start"]} current={openView} onChanged={() => undefined} />,
    );
    expect(noClose).toContain("era_close");

    const unknownHtml = renderToString(
      <EraActions
        caps={["era_start", "era_close"]}
        current={{ kind: "unknown" }}
        onChanged={() => undefined}
      />,
    );
    expect(unknownHtml).toContain("Actions will appear after the current era loads.");
  });
});
