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
  isValidBase64,
  laneAvailabilityText,
  needsSharePayload,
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
