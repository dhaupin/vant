import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Habitat page pins: real workspace/boundary shapes normalize without
 * inventing fields, the access-check arguments stay small and honest, and
 * only an operator seat sees the read controls.
 */

const mock = vi.hoisted(() => ({
  tools: [] as string[],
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
    data: { tools: mock.tools.map((name) => ({ name })) },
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
  default: Habitats,
  normalizeWorkspaces,
  normalizeStatus,
  normalizeBoundaries,
  ruleList,
  canArgs,
  formatTime,
} = await import("../src/modules/habitats");

const TOOLS = [
  "vant_habitat_status",
  "vant_habitat_listWorkspaces",
  "vant_habitat_getBoundaries",
  "vant_habitat_can",
];

beforeEach(() => {
  mock.tools = [...TOOLS];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("habitat shape helpers", () => {
  it("normalizes workspace lists and drops malformed rows", () => {
    const rows = normalizeWorkspaces({
      workspaces: [
        { id: "default", name: "Default", owner: "agent-1", created: 1700000000000 },
        { id: "default", name: "duplicate" },
        { name: "named-only" },
        { id: "" },
        null,
      ],
    });
    expect(rows.map((row) => row.id)).toEqual(["default", "named-only"]);
    expect(rows[0]).toMatchObject({ name: "Default", owner: "agent-1" });
    expect(normalizeWorkspaces([{ id: "array-form" }])[0].id).toBe("array-form");
    expect(normalizeWorkspaces({ nope: true })).toEqual([]);
  });

  it("normalizes status counts and current workspace", () => {
    const status = normalizeStatus({
      workspaces: [{ id: "default" }],
      currentWorkspace: "default",
      boundaries: 3,
      inputs: 2,
      contexts: 1,
    });
    expect(status.workspaces).toHaveLength(1);
    expect(status).toMatchObject({ currentWorkspace: "default", boundaries: 3, inputs: 2, contexts: 1 });
    expect(normalizeStatus(null)).toEqual({ workspaces: [] });
  });

  it("normalizes boundary policies and keeps only string rules", () => {
    const rows = normalizeBoundaries({
      boundaries: {
        "_brain:identity": { readableBy: ["public", 7], writableBy: ["role:admin"], container: "default" },
        "_island:notes": { readableBy: "bad", writableBy: [] },
        broken: null,
      },
    });
    expect(rows.map((row) => row.resource)).toEqual(["_brain:identity", "_island:notes"]);
    expect(rows[0].readableBy).toEqual(["public"]);
    expect(rows[0].writableBy).toEqual(["role:admin"]);
    expect(rows[0].container).toBe("default");
    expect(rows[1].readableBy).toEqual([]);
    expect(ruleList(["a", "", 2, "b"])).toEqual(["a", "b"]);
  });

  it("builds a small access-check context and trims input", () => {
    expect(canArgs(" _brain:identity ", "read", " agent-1 ", " default ", "admin, viewer")).toEqual({
      resource: "_brain:identity",
      mode: "read",
      userCtx: { userId: "agent-1", workspace: "default", roles: ["admin", "viewer"] },
    });
    expect(canArgs("_island:notes", "write", "", "", "")).toEqual({
      resource: "_island:notes",
      mode: "write",
    });
  });

  it("formats timestamps without inventing a date", () => {
    expect(formatTime(1700000000000)).toContain("2023-11-14");
    expect(formatTime("yesterday")).toBe("yesterday");
    expect(formatTime(null)).toBe("not reported");
  });
});

describe("Habitats page gate", () => {
  it("shows a plain admin notice to a guest seat", () => {
    mock.operatorSeat = false;
    const html = renderToString(<Habitats />);
    expect(html).toContain("Viewing habitats needs admin access");
    expect(html).not.toContain("Check access");
    expect(html).not.toContain("vant habitat init");
    expect(html).not.toContain("Refresh");
  });

  it("renders the read-only sections for an operator seat", () => {
    const html = renderToString(<Habitats />);
    expect(html).toContain("Habitats");
    expect(html).toContain("Workspaces");
    expect(html).toContain("Access boundaries");
    expect(html).toContain("Check access");
    expect(html).toContain("Changes stay on the pod host");
    expect(html).not.toContain("Viewing habitats needs admin access");
  });
});
