import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Habitat page pins: real workspace/boundary shapes normalize without
 * inventing fields, the access-check arguments stay small and honest, and
 * only an operator seat sees the read controls.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<string | { name: string; allowed?: boolean }>,
  doorOpen: true,
  operatorSeat: true,
}));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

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

const api = await import("../src/api");
import { plainGeometryAddress } from "../src/lib/plain-display";

const {
  default: Habitats,
  normalizeWorkspaces,
  normalizeStatus,
  normalizeBoundaries,
  ruleList,
  canArgs,
  formatTime,
  accessOutcome,
} = await import("../src/modules/habitats");
const {
  HABITAT_ACTIONS,
  HabitatActionPanel,
  buildHabitatAction,
  runHabitatAction,
  canMutateHabitat,
} = await import("../src/modules/habitats/actions");

const TOOLS = [
  "vant_habitat_status",
  "vant_habitat_listWorkspaces",
  "vant_habitat_getBoundaries",
  "vant_habitat_can",
];
const ACTION_TOOLS = HABITAT_ACTIONS.map((item) => item.tool);

beforeEach(() => {
  vi.mocked(api.exec).mockReset();
  mock.tools = [...TOOLS, ...ACTION_TOOLS];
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

  it("classifies access-check refusals and verdicts without inventing an allow", () => {
    expect(accessOutcome({ allowed: false, resource: "_brain" })).toEqual({
      ok: true,
      allowed: false,
      raw: { allowed: false, resource: "_brain" },
    });
    expect(accessOutcome({ result: { resource: "_brain" } })).toEqual({
      ok: true,
      raw: { resource: "_brain" },
    });
    expect(accessOutcome({ code: "RLS_DENIED", error: "no access" })).toEqual({
      ok: false,
      error: "refused — RLS_DENIED: no access",
    });
  });

  it("formats timestamps without inventing a date", () => {
    expect(formatTime(1700000000000)).toContain("2023-11-14");
    expect(formatTime("yesterday")).toBe("yesterday");
    expect(formatTime(null)).toBe("not reported");
  });

  it("reads a workspace address as plain text, not raw geometry JSON", () => {
    expect(
      plainGeometryAddress({
        workspaceId: "default",
        address: "ws-default@3.6430,0.6030",
        barcode: "9-57982-19203-0",
      }),
    ).toBe("ws-default@3.6430,0.6030");
    expect(plainGeometryAddress({ workspaceId: "default", barcode: "9-1" })).toBe(
      "Workspace ID: default · Barcode: 9-1",
    );
    expect(plainGeometryAddress({ workspaceId: "default" })).not.toContain("{");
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

  it("renders read sections and the habitat action panel for an operator seat", () => {
    const html = renderToString(<Habitats />);
    expect(html).toContain("Habitats");
    expect(html).toContain("Workspaces");
    expect(html).toContain("Access boundaries");
    expect(html).toContain("Check access");
    expect(html).toContain("Habitat actions");
    expect(html).toContain("Review action");
    expect(html).toContain("This changes habitat state. Review it, then confirm.");
    expect(html).toContain("Pod host CLI remains available");
    expect(html).not.toContain("Changes stay on the pod host");
    expect(html).not.toContain("Viewing habitats needs admin access");
  });

  it("shows the mint-token warning and hides actions the door marks refused", () => {
    const html = renderToString(
      <HabitatActionPanel
        caps={HABITAT_ACTIONS.map((item) => ({ name: item.tool }))}
        defaultAction="mintToken"
      />,
    );
    expect(html).toContain("The pod shows the raw token once");
    expect(html).toContain("Review action");

    const refused = renderToString(
      <HabitatActionPanel
        caps={HABITAT_ACTIONS.map((item) => ({ name: item.tool, allowed: false }))}
      />,
    );
    expect(refused).not.toContain("Habitat actions");
  });

  it("shows only seat-allowed habitat actions and points to the pod host CLI for admin changes", () => {
    const readOnlyCaps = [
      { name: "vant_habitat_getUserRoles", allowed: true },
      { name: "vant_habitat_verifyToken", allowed: true },
      { name: "vant_habitat_check", allowed: true },
      { name: "vant_habitat_createWorkspace", allowed: false },
      { name: "vant_habitat_setPolicy", allowed: false },
      { name: "vant_habitat_mintToken", allowed: false },
    ];
    expect(canMutateHabitat(readOnlyCaps)).toBe(false);
    const readonly = renderToString(<HabitatActionPanel caps={readOnlyCaps} />);
    expect(readonly).toContain("Read user roles");
    expect(readonly).toContain("Enforce check");
    expect(readonly).not.toContain("Create workspace");
    expect(readonly).not.toContain("Mint token");
    expect(readonly).not.toContain("Review action");
    expect(readonly).toContain("Read user roles, verify a habitat token, or test an access rule.");
    expect(readonly).toContain("Workspace, role, policy, and token changes use the pod host CLI.");
    expect(readonly).toContain("Some habitat actions are not allowed for this seat and are hidden.");

    mock.tools = [
      ...TOOLS,
      { name: "vant_habitat_getUserRoles", allowed: true },
      { name: "vant_habitat_check", allowed: true },
      { name: "vant_habitat_createWorkspace", allowed: false },
      { name: "vant_habitat_mintToken", allowed: false },
    ];
    const html = renderToString(<Habitats />);
    expect(html).toContain("Habitat actions");
    expect(html).toContain("Read user roles");
    expect(html).not.toContain("Create workspace");
    expect(html).not.toContain("Review action");
    expect(html).toContain("Workspace, role, policy, and token changes are not available to an operator seat here. Use the pod host CLI:");
    expect(html).not.toContain("An operator seat can use the Habitat actions above.");
  });
});

describe("habitat action helpers", () => {
  it("builds exact args for all nine C1 actions", () => {
    expect(buildHabitatAction("createWorkspace", { workspaceId: " team ", optionsText: '{"name":"Team"}' })).toEqual({
      ok: true,
      action: "createWorkspace",
      tool: "vant_habitat_createWorkspace",
      args: { workspaceId: "team", options: { name: "Team" } },
    });
    expect(buildHabitatAction("setWorkspace", { workspaceId: "team" })).toEqual({
      ok: true,
      action: "setWorkspace",
      tool: "vant_habitat_setWorkspace",
      args: { workspaceId: "team" },
    });
    expect(buildHabitatAction("addRole", { workspaceId: "team", role: "editor", userId: "agent-1" })).toEqual({
      ok: true,
      action: "addRole",
      tool: "vant_habitat_addRole",
      args: { workspaceId: "team", role: "editor", userId: "agent-1" },
    });
    expect(buildHabitatAction("getUserRoles", { workspaceId: "team", userId: "agent-1" })).toEqual({
      ok: true,
      action: "getUserRoles",
      tool: "vant_habitat_getUserRoles",
      args: { workspaceId: "team", userId: "agent-1" },
    });
    expect(
      buildHabitatAction("setPolicy", { resource: "_brain:identity", policyText: '{"readableBy":["public"]}' }),
    ).toEqual({
      ok: true,
      action: "setPolicy",
      tool: "vant_habitat_setPolicy",
      args: { resource: "_brain:identity", policy: { readableBy: ["public"] } },
    });
    expect(buildHabitatAction("mintToken", { agentId: "agent-1", ttlMs: "60000" })).toEqual({
      ok: true,
      action: "mintToken",
      tool: "vant_habitat_mintToken",
      args: { agentId: "agent-1", ttlMs: 60000 },
    });
    expect(buildHabitatAction("revokeToken", { tokenOrHash: "abc" })).toEqual({
      ok: true,
      action: "revokeToken",
      tool: "vant_habitat_revokeToken",
      args: { tokenOrHash: "abc" },
    });
    expect(buildHabitatAction("verifyToken", { token: "tok" })).toEqual({
      ok: true,
      action: "verifyToken",
      tool: "vant_habitat_verifyToken",
      args: { token: "tok" },
    });
    expect(
      buildHabitatAction("check", {
        resource: "_brain:identity",
        mode: "write",
        userCtxText: '{"userId":"agent-1"}',
      }),
    ).toEqual({
      ok: true,
      action: "check",
      tool: "vant_habitat_check",
      args: { resource: "_brain:identity", mode: "write", userCtx: { userId: "agent-1" } },
    });
  });

  it("refuses blank fields, bad JSON, bad TTL, and bad mode before any door call", () => {
    expect(buildHabitatAction("createWorkspace", {})).toEqual({ ok: false, error: "Enter a workspace ID." });
    expect(buildHabitatAction("setWorkspace", {})).toEqual({ ok: false, error: "Enter a workspace ID." });
    expect(buildHabitatAction("addRole", { workspaceId: "team" })).toEqual({ ok: false, error: "Enter a role." });
    expect(buildHabitatAction("addRole", { workspaceId: "team", role: "editor" })).toEqual({
      ok: false,
      error: "Enter a user or agent ID.",
    });
    expect(buildHabitatAction("setPolicy", { resource: "x", policyText: "[]" })).toEqual({
      ok: false,
      error: "Policy must be a JSON object.",
    });
    expect(buildHabitatAction("setPolicy", { resource: "x", policyText: "{bad" })).toEqual({
      ok: false,
      error: "Policy is not valid JSON.",
    });
    expect(buildHabitatAction("mintToken", { agentId: "agent-1", ttlMs: "0" })).toEqual({
      ok: false,
      error: "Token lifetime must be a positive whole number of milliseconds.",
    });
    expect(buildHabitatAction("verifyToken", {})).toEqual({ ok: false, error: "Enter a token to verify." });
    expect(buildHabitatAction("check", { resource: "_brain:identity", mode: "delete" as "read" })).toEqual({
      ok: false,
      error: "Mode must be read or write.",
    });
  });

  it("runs an action through exec and keeps typed refusals and empty answers", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ workspaceId: "team" });
    const ok = await runHabitatAction("createWorkspace", { workspaceId: "team" });
    expect(api.exec).toHaveBeenCalledWith("vant_habitat_createWorkspace", { workspaceId: "team" });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain('"workspaceId": "team"');

    vi.mocked(api.exec).mockResolvedValueOnce({ code: "E_DENIED", error: "no access" });
    const refused = await runHabitatAction("revokeToken", { tokenOrHash: "abc" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_DENIED: no access");

    vi.mocked(api.exec).mockResolvedValueOnce({});
    const empty = await runHabitatAction("mintToken", { agentId: "agent-1" });
    expect(empty).toEqual({ text: "Token minted. The pod returned no token details.", bad: false });

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("The pod refused this request: denied", "refused", 403, { code: "RLS_DENIED" }),
    );
    const thrown = await runHabitatAction("check", { resource: "_brain:identity", mode: "read" });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — RLS_DENIED: The pod refused this request: denied");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("The pod refused this request: denied", "refused", 403, { code: "E_OPERATOR_TOOL_DENIED" }),
    );
    const operatorDenied = await runHabitatAction("check", { resource: "_brain:identity", mode: "read" });
    expect(operatorDenied.bad).toBe(true);
    expect(operatorDenied.text).toContain("refused — E_OPERATOR_TOOL_DENIED");
    expect(operatorDenied.text).toContain("operator seat does not allow this tool");

    vi.mocked(api.exec).mockResolvedValueOnce({ switched: false, current: "default" });
    const switched = await runHabitatAction("setWorkspace", { workspaceId: "team" });
    expect(switched.bad).toBe(true);
    expect(switched.text).toContain("did not switch workspace");

    vi.mocked(api.exec).mockResolvedValueOnce({ revoked: false });
    const revoked = await runHabitatAction("revokeToken", { tokenOrHash: "abc" });
    expect(revoked.bad).toBe(true);
    expect(revoked.text).toContain("did not revoke the token");
  });
});
