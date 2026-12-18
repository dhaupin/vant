import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * QoS page pins: the status parser keeps real fields without inventing values,
 * duration and byte formatters stay honest, and only an operator seat sees the
 * read view.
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
  default: QosModule,
  readQosStatus,
  formatDuration,
  formatBytes,
  formatTime,
  formatCount,
} = await import("../src/modules/qos");

beforeEach(() => {
  mock.tools = ["qos_status"];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("qos helpers", () => {
  it("reads current activity, circuit state, and limits without inventing values", () => {
    const status = readQosStatus({
      active: 1,
      canProceed: true,
      circuit: { open: false, failures: 2, lastFailure: 1700000000000 },
      maxInputSize: 1048576,
      limits: {
        maxConcurrent: 3,
        failureThreshold: 5,
        failureWindowMs: 30000,
        defaultTimeoutMs: 30000,
      },
    });
    expect(status).toEqual({
      active: 1,
      canProceed: true,
      circuit: { open: false, failures: 2, lastFailure: 1700000000000 },
      maxInputSize: 1048576,
      limits: {
        maxConcurrent: 3,
        failureThreshold: 5,
        failureWindowMs: 30000,
        defaultTimeoutMs: 30000,
      },
    });

    const partial = readQosStatus({ circuit: { open: true } });
    expect(partial?.active).toBeNull();
    expect(partial?.circuit.open).toBe(true);
    expect(partial?.circuit.failures).toBeNull();
    expect(partial?.limits.maxConcurrent).toBeNull();
  });

  it("unwraps a result envelope and refuses an unrelated shape", () => {
    expect(readQosStatus({ result: { active: 2, canProceed: false } })?.active).toBe(2);
    expect(readQosStatus(null)).toBeNull();
    expect(readQosStatus({ nothing: true })).toBeNull();
  });

  it("formats durations, byte sizes, times, and counts honestly", () => {
    expect(formatDuration(30000)).toBe("30 seconds");
    expect(formatDuration(1500)).toBe("1.5 seconds");
    expect(formatDuration(250)).toBe("250 ms");
    expect(formatDuration(60000)).toBe("1 minute");
    expect(formatDuration(null)).toBe("not reported");
    expect(formatBytes(1048576)).toBe("1 MiB");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(null)).toBe("not reported");
    expect(formatTime(0)).toBe("never");
    expect(formatTime(null)).toBe("never");
    expect(formatTime(1700000000000)).toContain("2023-11-14");
    expect(formatCount(3)).toBe("3");
    expect(formatCount(null)).toBe("not reported");
  });
});

describe("QoS page gate", () => {
  it("shows a plain admin notice to a guest seat with no controls", () => {
    mock.operatorSeat = false;
    const html = renderToString(<QosModule />);
    expect(html).toContain("Viewing QoS status needs admin access");
    expect(html).not.toContain("Refresh");
    expect(html).not.toContain("Circuit breaker");
    expect(html).not.toContain("Limits");
  });

  it("renders the read-only sections for an operator seat", () => {
    const html = renderToString(<QosModule />);
    expect(html).toContain(">QoS<");
    expect(html).toContain("Circuit breaker");
    expect(html).toContain("Limits");
    expect(html).toContain("Changes stay on the pod host");
    expect(html).toContain("Refresh");
    expect(html).not.toContain("Viewing QoS status needs admin access");
  });

  it("says plainly when the pod does not offer the status tool", () => {
    mock.tools = [];
    const html = renderToString(<QosModule />);
    expect(html).toContain("No QoS status for this seat");
    expect(html).toContain("does not offer quality-of-service status");
    expect(html).toContain('data-testid="qos-unavailable"');
  });

  it("hides QoS status when qos_status is marked allowed:false", () => {
    mock.tools = [{ name: "qos_status", allowed: false }];
    const html = renderToString(<QosModule />);
    expect(html).toContain("No QoS status for this seat");
    expect(html).toContain("does not offer quality-of-service status for this seat");
    expect(html).not.toContain("Circuit breaker");
  });

  it("says plainly when no seat is signed in", () => {
    mock.doorOpen = false;
    const html = renderToString(<QosModule />);
    expect(html).toContain("Not connected");
    expect(html).toContain("No account is signed in yet");
    expect(html).not.toContain("Refresh");
  });
});
