import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * VAF page pins: the status parser keeps real fields without inventing values,
 * malformed answers are refused, and only an operator seat sees the read view.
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

const { default: VafModule, normalizeExtensions, formatCount, readVafStatus } = await import(
  "../src/modules/vaf"
);

beforeEach(() => {
  mock.tools = ["vant_vaf_status"];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("vaf helpers", () => {
  it("reads the pod's config and state without inventing missing values", () => {
    const status = readVafStatus({
      config: {
        maxRequestsPerMinute: 60,
        maxStringLength: 100000,
        maxDepth: 5,
        blockedExtensions: [".exe", ".bat"],
      },
      state: { activeIPs: 0, blockedIPs: 2, failedAttempts: 3 },
    });
    expect(status).not.toBeNull();
    expect(status?.config).toEqual({
      maxRequestsPerMinute: 60,
      maxStringLength: 100000,
      maxDepth: 5,
      blockedExtensions: [".exe", ".bat"],
    });
    expect(status?.state).toEqual({ activeIPs: 0, blockedIPs: 2, failedAttempts: 3 });

    const partial = readVafStatus({ config: { maxDepth: 4 }, state: { activeIPs: 1 } });
    expect(partial?.config.maxRequestsPerMinute).toBeNull();
    expect(partial?.config.blockedExtensions).toEqual([]);
    expect(partial?.state.blockedIPs).toBeNull();
  });

  it("unwraps a result envelope and refuses an unrelated shape", () => {
    expect(readVafStatus({ result: { state: { failedAttempts: 7 } } })?.state.failedAttempts).toBe(7);
    expect(readVafStatus(null)).toBeNull();
    expect(readVafStatus("nope")).toBeNull();
    expect(readVafStatus({ hello: "world" })).toBeNull();
  });

  it("normalizes blocked extensions and formats counts honestly", () => {
    expect(normalizeExtensions([" .exe ", "", 7, ".exe", ".bat"])).toEqual([".exe", ".bat"]);
    expect(normalizeExtensions("not-a-list")).toEqual([]);
    expect(formatCount(60)).toBe("60");
    expect(formatCount(100000)).toBe("100,000");
    expect(formatCount(null)).toBe("not reported");
  });
});

describe("VAF page gate", () => {
  it("shows a plain admin notice to a guest seat with no controls", () => {
    mock.operatorSeat = false;
    const html = renderToString(<VafModule />);
    expect(html).toContain("Viewing VAF status needs admin access");
    expect(html).not.toContain("Refresh");
    expect(html).not.toContain("Input limits");
    expect(html).not.toContain("Blocked extensions");
  });

  it("renders the read-only sections for an operator seat", () => {
    const html = renderToString(<VafModule />);
    expect(html).toContain(">VAF<");
    expect(html).toContain("Input limits");
    expect(html).toContain("Blocked extensions");
    expect(html).toContain("Changes stay on the pod host");
    expect(html).toContain("Refresh");
    expect(html).not.toContain("Viewing VAF status needs admin access");
  });

  it("says plainly when the pod does not offer the status tool", () => {
    mock.tools = [];
    const html = renderToString(<VafModule />);
    expect(html).toContain("Not connected");
    expect(html).toContain("does not offer input-check status");
  });

  it("hides VAF status when vant_vaf_status is marked allowed:false", () => {
    mock.tools = [{ name: "vant_vaf_status", allowed: false }];
    const html = renderToString(<VafModule />);
    expect(html).toContain("Not connected");
    expect(html).toContain("does not offer input-check status for this seat");
    expect(html).not.toContain("Input limits");
  });

  it("says plainly when no seat is signed in", () => {
    mock.doorOpen = false;
    const html = renderToString(<VafModule />);
    expect(html).toContain("Not connected");
    expect(html).toContain("No account is signed in yet");
    expect(html).not.toContain("Refresh");
  });
});
