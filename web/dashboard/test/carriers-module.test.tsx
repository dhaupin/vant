import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";

const mock = vi.hoisted(() => ({
  toolsError: null as unknown,
  operatorSeat: true,
  doorOpen: true,
  tools: [] as Array<{ name: string; guestClass?: string; allowed?: boolean }>,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => mock.doorOpen,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () =>
      mock.toolsError
        ? {
            isSuccess: false,
            isPending: false,
            isError: true,
            error: mock.toolsError,
            data: undefined,
            refetch: vi.fn(),
          }
        : {
            isSuccess: true,
            isPending: false,
            isError: false,
            data: { tools: mock.tools },
            refetch: vi.fn(),
          },
  };
});

import Carriers, {
  LaneRow,
  UNREADABLE_CARRIER_ANSWER,
  isValidBase64,
  laneAvailabilityText,
  ledgerStateFromAnswer,
  needsSharePayload,
  normalizeAudit,
  normalizeShare,
  normalizeStamp,
  normalizeStatus,
  rosterStateFromAnswer,
  shareGate,
  shareLaneOptions,
} from "../src/modules/carriers";

beforeEach(() => {
  mock.toolsError = null;
  mock.operatorSeat = true;
  mock.doorOpen = true;
  mock.tools = [];
});

describe("Carriers lane rows", () => {
  it("shows declared-absent lanes as not built yet with their blocker, not as an error", () => {
    const blocker = "no GDScript runner is bound to a vant lane";
    const html = renderToString(
      <LaneRow
        lane={{
          id: "gdscript",
          kind: "builtin",
          carries: "code-gdscript",
          available: false,
          family: "payload",
          blocker,
          note: "a GDScript payload rides the stone frame",
        }}
      />,
    );
    expect(html).toContain("Declared, not built yet");
    expect(html).toContain(blocker);
    expect(html).not.toContain("text-err");
    expect(html).not.toContain("Not available right now");
  });

  it("shows the note for available lanes and falls back to the note when no blocker is sent", () => {
    expect(
      laneAvailabilityText({ available: true, note: "The traveler object verbatim" }),
    ).toBe("The traveler object verbatim");
    expect(laneAvailabilityText({ available: false, note: "raster lane" })).toBe(
      "Declared, not built yet — raster lane",
    );
    expect(laneAvailabilityText({ available: false })).toBe("Declared, not built yet.");
  });

  it("shows built payload lanes as available with their note, not as not built", () => {
    const html = renderToString(
      <LaneRow
        lane={{
          id: "gdscript",
          kind: "builtin",
          carries: "code-gdscript",
          available: true,
          family: "payload",
          note: "Carries GDScript source in the stone frame; does not run it.",
        }}
      />,
    );
    expect(html).toContain("Carries GDScript source in the stone frame");
    expect(html).not.toContain("Declared, not built yet");
  });
});

describe("Carriers module states", () => {
  it("shows a tools-query error instead of loading lanes forever", () => {
    mock.toolsError = new ApiError("unreachable", "network");
    const html = renderToString(<Carriers />);
    expect(html).toContain('data-testid="carriers-tools-error"');
    expect(html).toContain("The dashboard cannot reach the pod");
    expect(html).not.toContain("Loading lanes…");
    expect(html).not.toContain("Loading packet history…");
  });

  it("shows NotConnected instead of loading forever when no seat is connected", () => {
    mock.doorOpen = false;
    const html = renderToString(<Carriers />);
    expect(html).toContain('data-testid="carriers-not-connected"');
    expect(html).toContain("Not connected");
    expect(html).not.toContain("Loading lanes…");
    expect(html).not.toContain("Loading packet history…");
  });
});

describe("Share lane options", () => {
  it("includes custom plates from the roster so they can be picked for sharing", () => {
    const options = shareLaneOptions({
      lanes: [{ id: "qr", kind: "builtin", carries: "full-object", available: true }],
      plates: [
        { id: "plc-press", kind: "plate", carries: "id-pointer", frame: { prefix: "PLC:", suffix: ":END" } },
      ],
    });
    expect(options.map((lane) => lane.id)).toEqual(["qr", "plc-press"]);
    expect(options[1]).toMatchObject({ available: true, carries: "id-pointer" });
    expect(shareLaneOptions(null)).toEqual([]);
  });

  it("keeps a lane that is also listed as a plate once, not twice", () => {
    const options = shareLaneOptions({
      lanes: [{ id: "qr", kind: "builtin", carries: "full-object" }],
      plates: [{ id: "qr", kind: "plate", carries: "full-object" }],
    });
    expect(options.map((lane) => lane.id)).toEqual(["qr"]);
    expect(options[0].kind).toBe("builtin");
  });
});

describe("Share payload helpers", () => {
  it("asks for the right payload per lane and nothing for other lanes", () => {
    expect(needsSharePayload("gdscript")).toBe("code");
    expect(needsSharePayload("binary")).toBe("base64");
    expect(needsSharePayload("png")).toBeNull();
    expect(needsSharePayload("qr")).toBeNull();
    expect(needsSharePayload("my-plate")).toBeNull();
  });

  it("accepts standard base64 with whitespace and rejects bad bodies", () => {
    expect(isValidBase64("AAECAw==")).toBe(true);
    expect(isValidBase64("AAEC\nAw==")).toBe(true);
    expect(isValidBase64("AAECAw")).toBe(true);
    expect(isValidBase64("")).toBe(false);
    expect(isValidBase64("not base64!")).toBe(false);
    expect(isValidBase64("A")).toBe(false);
    expect(isValidBase64("AA=A")).toBe(false);
  });
});

describe("Share preview gate", () => {
  it("drops an in-flight answer when the lane, address, or payload changes", () => {
    const gate = shareGate();
    const first = gate.start();
    expect(gate.current(first)).toBe(true);
    gate.edit();
    expect(gate.current(first)).toBe(false);
  });

  it("keeps only the newest build's answer when a second build starts", () => {
    const gate = shareGate();
    const first = gate.start();
    const second = gate.start();
    expect(gate.current(first)).toBe(false);
    expect(gate.current(second)).toBe(true);
  });
});

describe("Carrier answer shape gate", () => {
  it("turns a returned refusal into a refused state naming the pod code", () => {
    expect(rosterStateFromAnswer({ error: "E_GUEST_ADMIN", reason: "guest roster is admin-only" })).toEqual({
      s: "refused",
      why: "guest roster is admin-only (E_GUEST_ADMIN)",
      kind: "refused",
    });
    expect(ledgerStateFromAnswer({ error: "E_TRAVELER_LEDGER" })).toEqual({
      s: "refused",
      why: "The pod refused this call (E_TRAVELER_LEDGER).",
      kind: "refused",
    });
    expect(normalizeAudit({ error: "The pod is busy" })).toEqual({
      ok: false,
      reason: "The pod is busy",
    });
  });

  it("refuses a malformed roster instead of casting it and crashing the render", () => {
    for (const bad of [
      null,
      "lanes",
      [],
      {},
      { lanes: null, plates: [] },
      { lanes: [{ kind: "builtin" }] },
      { lanes: [null] },
      { lanes: [], plates: "nope" },
      { lanes: [], plates: [{ id: "" }] },
    ]) {
      expect(rosterStateFromAnswer(bad), JSON.stringify(bad)).toEqual({
        s: "refused",
        why: UNREADABLE_CARRIER_ANSWER,
        kind: "refused",
      });
    }
  });

  it("keeps a valid roster and only well-typed optional fields (control)", () => {
    expect(
      rosterStateFromAnswer({
        lanes: [
          { id: "qr", kind: "builtin", carries: "full-object", available: true, family: "raster", note: "QR", extra: 1 },
          { id: "gdscript", kind: "builtin", carries: "code-gdscript", available: false, blocker: "no runner" },
        ],
        plates: [{ id: "plc-press", kind: "plate", carries: "id-pointer", frame: { prefix: "PLC:", suffix: ":END" } }],
      }),
    ).toEqual({
      s: "up",
      r: {
        lanes: [
          { id: "qr", kind: "builtin", carries: "full-object", available: true, family: "raster", note: "QR" },
          { id: "gdscript", kind: "builtin", carries: "code-gdscript", available: false, blocker: "no runner" },
        ],
        plates: [{ id: "plc-press", kind: "plate", carries: "id-pointer", frame: { prefix: "PLC:", suffix: ":END" } }],
      },
    });
    expect(rosterStateFromAnswer({ lanes: [], plates: [{ id: "my-plate", carries: "id-pointer" }] })).toEqual({
      s: "up",
      r: { lanes: [], plates: [{ id: "my-plate", kind: "plate", carries: "id-pointer" }] },
    });
    expect(rosterStateFromAnswer({ lanes: [] })).toEqual({ s: "up", r: { lanes: [], plates: [] } });
  });

  it("refuses a malformed ledger and keeps valid ids (control)", () => {
    for (const bad of [null, {}, { ids: null }, { ids: "abc" }, { ids: ["abc", 5] }, { ids: [""] }]) {
      expect(ledgerStateFromAnswer(bad), JSON.stringify(bad)).toEqual({
        s: "refused",
        why: UNREADABLE_CARRIER_ANSWER,
        kind: "refused",
      });
    }
    expect(ledgerStateFromAnswer({ ids: [], count: 0 })).toEqual({ s: "up", r: { ids: [], count: 0 } });
    expect(ledgerStateFromAnswer({ ids: ["abc", "def", "abc"] })).toEqual({
      s: "up",
      r: { ids: ["abc", "def"], count: 2 },
    });
    expect(ledgerStateFromAnswer({ ids: ["abc"], count: 9 })).toEqual({ s: "up", r: { ids: ["abc"], count: 9 } });
  });

  it("gates traveler_stamp answers: honest miss, valid raster, refusal, and bad shapes", () => {
    expect(normalizeStamp({ found: false, id: "a".repeat(64) }, "x")).toEqual({ ok: true, value: { found: false } });
    const good = {
      found: true,
      id: "a".repeat(64),
      kind: "qr",
      frame: "VANT:1:" + "a".repeat(64),
      png: "iVBORw0KGgo=",
      moduleCount: 21,
    };
    expect(normalizeStamp(good, "x")).toEqual({ ok: true, value: good });
    expect(normalizeStamp({ error: "E_GUEST_ADMIN" }, "x")).toEqual({
      ok: false,
      reason: "The pod refused this call (E_GUEST_ADMIN).",
    });
    for (const bad of [{}, { found: true }, { found: "no", png: "iVBORw0KGgo=" }, { found: true, png: "not base64!" }, { found: true, png: 42 }]) {
      expect(normalizeStamp(bad, "x"), JSON.stringify(bad)).toEqual({ ok: false, reason: UNREADABLE_CARRIER_ANSWER });
    }
    expect(normalizeStamp({ found: true, id: "abc" }, "fallback")).toEqual({
      ok: true,
      value: { found: true, id: "abc" },
    });
  });

  it("gates traveler_status answers and keeps the door's station rows", () => {
    const raw = {
      id: "abc",
      seen: true,
      seq: 2,
      stations: [{ seq: 1, by: "alice", op: "station:press", ts: 10, signer: null }],
      ledgerRows: 1,
    };
    expect(normalizeStatus(raw)).toEqual({
      ok: true,
      value: {
        id: "abc",
        seen: true,
        seq: 2,
        stations: [{ by: "alice", op: "station:press" }],
        ledgerRows: 1,
      },
    });
    expect(normalizeStatus({ id: "abc", seen: 3 })).toEqual({ ok: true, value: { id: "abc", seen: 3 } });
    for (const bad of [null, {}, { stations: "nope", seq: 1 }, { stations: ["alice"], seq: 1 }]) {
      expect(normalizeStatus(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: UNREADABLE_CARRIER_ANSWER });
    }
    expect(normalizeStatus({ error: "STORAGE_NOT_FOUND", reason: "traveler not found" })).toEqual({
      ok: false,
      reason: "traveler not found (STORAGE_NOT_FOUND)",
    });
  });

  it("gates traveler_audit answers", () => {
    expect(normalizeAudit({ id: "abc", report: { steps: [] } })).toEqual({
      ok: true,
      value: { id: "abc", report: { steps: [] } },
    });
    expect(normalizeAudit({ id: "abc" })).toEqual({ ok: false, reason: UNREADABLE_CARRIER_ANSWER });
    expect(normalizeAudit({ report: undefined })).toEqual({ ok: false, reason: UNREADABLE_CARRIER_ANSWER });
    expect(normalizeAudit({ error: "E_FORBIDDEN", code: "E_FORBIDDEN" })).toEqual({
      ok: false,
      reason: "The pod refused this call (E_FORBIDDEN).",
    });
  });

  it("gates carrier_encode answers: png bytes must be plain base64", () => {
    expect(
      normalizeShare({ carrier: "png", address: "a".repeat(64), png: "iVBORw0KGgo=", moduleCount: 21 }),
    ).toEqual({
      ok: true,
      value: { carrier: "png", address: "a".repeat(64), png: "iVBORw0KGgo=", moduleCount: 21 },
    });
    expect(normalizeShare({ artifact: "VANT:1:abc", address: "a".repeat(64) })).toEqual({
      ok: true,
      value: { artifact: "VANT:1:abc", address: "a".repeat(64) },
    });
    for (const bad of [null, {}, { carrier: "png" }, { png: 7, artifact: "x" }, { artifact: "x", png: "bad png!" }, { artifact: 5 }]) {
      expect(normalizeShare(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: UNREADABLE_CARRIER_ANSWER });
    }
    expect(normalizeShare({ error: "E_CARRIER_SHAPE", reason: "unknown lane" })).toEqual({
      ok: false,
      reason: "unknown lane (E_CARRIER_SHAPE)",
    });
  });
});
