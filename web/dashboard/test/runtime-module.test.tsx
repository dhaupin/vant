import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Runtime page pins: the real compute_status + compute_list shapes normalize
 * without inventing connectors or functions, and only an operator seat sees
 * the read controls.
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
  default: Runtime,
  normalizeComputeStatus,
  normalizeComputeList,
} = await import("../src/modules/runtime");

const TOOLS = ["compute_status", "compute_list"];

beforeEach(() => {
  mock.tools = [...TOOLS];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("runtime shape helpers", () => {
  it("normalizes the real compute_status shape and sorts connectors", () => {
    const status = normalizeComputeStatus({
      name: "Compute",
      type: "polyglot-ffi",
      version: "0.8.6",
      available: ["python", "rust"],
      connectors: {
        rust: { loaded: false, error: "missing toolchain" },
        python: { loaded: true, version: "0.8.6", methods: ["run", "eval"] },
        broken: null,
      },
    });
    expect(status).not.toBeNull();
    expect(status).toMatchObject({
      name: "Compute",
      type: "polyglot-ffi",
      version: "0.8.6",
      available: ["python", "rust"],
    });
    expect(status?.connectors).toEqual([
      { language: "python", loaded: true, version: "0.8.6", methods: ["run", "eval"], error: null },
      { language: "rust", loaded: false, version: null, methods: [], error: "missing toolchain" },
    ]);
    expect(normalizeComputeStatus({ result: { available: ["go"] } })?.available).toEqual(["go"]);
    expect(normalizeComputeStatus({ nope: true })).toBeNull();
    expect(normalizeComputeStatus(null)).toBeNull();
  });

  it("normalizes compute_list wrappers and bare arrays", () => {
    expect(normalizeComputeList({ functions: ["node", "python", "node"] })).toEqual([
      "node",
      "python",
    ]);
    expect(normalizeComputeList(["go", "", "go", "rust"])).toEqual(["go", "rust"]);
    expect(
      normalizeComputeList({ result: { functions: [{ name: "python" }, { language: "rust" }] } }),
    ).toEqual(["python", "rust"]);
    expect(normalizeComputeList({ functions: "nope" })).toBeNull();
    expect(normalizeComputeList(null)).toBeNull();
  });
});

describe("Runtime page gate", () => {
  it("shows a plain admin notice to a guest seat", () => {
    mock.operatorSeat = false;
    const html = renderToString(<Runtime />);
    expect(html).toContain("Viewing runtimes needs admin access");
    expect(html).not.toContain("Runtime status");
    expect(html).not.toContain("Refresh");
  });

  it("renders the read-only sections for an operator seat", () => {
    const html = renderToString(<Runtime />);
    expect(html).toContain("Runtime");
    expect(html).toContain("Runtime status");
    expect(html).toContain("Functions available");
    expect(html).toContain("Running code stays on the pod host");
    expect(html).not.toContain("Viewing runtimes needs admin access");
  });

  it("hides runtime reads when the compute tools are marked allowed:false", () => {
    mock.tools = [
      { name: "compute_status", allowed: false },
      { name: "compute_list", allowed: false },
    ];
    const html = renderToString(<Runtime />);
    expect(html).toContain("cannot read runtime status");
    expect(html).not.toContain("Runtime status");
  });
});
