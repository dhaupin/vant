import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * RLS page pins: real workspace/boundary shapes normalize without invented
 * fields, agent-context lookups show the subject or the typed refusal, can
 * verdicts stay verbatim, context JSON is validated before any door call, and
 * only an operator seat sees the read view.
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
    data: {
      tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)),
    },
    refetch: vi.fn(),
  }),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

const { HABITAT_ACTIONS } = await import("../src/modules/habitats/actions");
const {
  default: RlsModule,
  normalizeWorkspaces,
  normalizeStatus,
  normalizeBoundaries,
  ruleList,
  readAgentContext,
  readCanAnswer,
  parseContextJson,
  buildCanArgs,
  rlsProblem,
  formatTime,
} = await import("../src/modules/rls");

const TOOLS = [
  "vant_habitat_status",
  "vant_habitat_listWorkspaces",
  "vant_habitat_getBoundaries",
  "vant_habitat_agentContext",
  "vant_habitat_can",
  ...HABITAT_ACTIONS.map((item) => item.tool),
];

beforeEach(() => {
  mock.tools = [...TOOLS];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("rls shape helpers", () => {
  it("normalizes workspace lists from envelopes and bare arrays, dropping bad rows", () => {
    const rows = normalizeWorkspaces({
      result: {
        workspaces: [
          { id: "default", name: "Default", owner: "agent-1", created: 1700000000000 },
          { id: "default", name: "duplicate" },
          { name: "named-only" },
          { id: "" },
          null,
          "bad",
        ],
      },
    });
    expect(rows.map((row) => row.id)).toEqual(["default", "named-only"]);
    expect(rows[0]).toMatchObject({
      name: "Default",
      owner: "agent-1",
      created: 1700000000000,
    });
    expect(normalizeWorkspaces([{ id: "array-form" }])[0].id).toBe("array-form");
    expect(normalizeWorkspaces({ nope: true })).toEqual([]);
    expect(normalizeWorkspaces(null)).toEqual([]);
  });

  it("normalizes status counts and current workspace honestly", () => {
    const status = normalizeStatus({
      workspaces: [{ id: "default" }],
      currentWorkspace: "default",
      boundaries: 3,
      inputs: 2,
      contexts: 1,
    });
    expect(status.workspaces).toHaveLength(1);
    expect(status).toMatchObject({
      currentWorkspace: "default",
      boundaries: 3,
      inputs: 2,
      contexts: 1,
    });
    expect(normalizeStatus(null)).toEqual({ workspaces: [] });
    expect(normalizeStatus({ currentWorkspace: "  " })).toEqual({ workspaces: [] });
  });

  it("normalizes boundary policies sorted by resource and keeps only string rules", () => {
    const rows = normalizeBoundaries({
      boundaries: {
        "_island:notes": { readableBy: "bad", writableBy: [] },
        "_brain:identity": {
          readableBy: ["public", 7, "public"],
          writableBy: ["role:admin"],
          container: "default",
        },
        broken: null,
      },
    });
    expect(rows.map((row) => row.resource)).toEqual(["_brain:identity", "_island:notes"]);
    expect(rows[0].readableBy).toEqual(["public"]);
    expect(rows[0].writableBy).toEqual(["role:admin"]);
    expect(rows[0].container).toBe("default");
    expect(rows[1].readableBy).toEqual([]);
    expect(ruleList(["a", "", 2, "b", "a"])).toEqual(["a", "b"]);
    expect(normalizeBoundaries({ result: { boundaries: {} } })).toEqual([]);
  });

  it("reads an agent context subject from the direct and enveloped answers", () => {
    const subject = {
      userId: "agent-1",
      agentId: "agent-1",
      name: "Agent One",
      workspace: "default",
      roles: ["editor", 7, "editor"],
      team: null,
      brain: "vant",
    };
    const parsed = readAgentContext(subject);
    expect(parsed).toMatchObject({
      ok: true,
      subject: {
        userId: "agent-1",
        agentId: "agent-1",
        name: "Agent One",
        workspace: "default",
        roles: ["editor"],
        team: null,
        brain: "vant",
      },
    });
    const enveloped = readAgentContext({ result: subject });
    expect(enveloped && enveloped.ok && enveloped.subject.userId).toBe("agent-1");
  });

  it("surfaces AGENT_NOT_FOUND and other refusals instead of inventing a subject", () => {
    const missing = readAgentContext({
      error: "AGENT_NOT_FOUND: ghost (spawn it first)",
      code: "AGENT_NOT_FOUND",
    });
    expect(missing).toEqual({
      ok: false,
      code: "AGENT_NOT_FOUND",
      error: "AGENT_NOT_FOUND: ghost (spawn it first)",
    });
    const refused = readAgentContext({ error: "rls unavailable" });
    expect(refused).toEqual({
      ok: false,
      code: "REFUSED",
      error: "rls unavailable",
    });
    expect(readAgentContext({ hello: "world" })).toBeNull();
    expect(readAgentContext("nope")).toBeNull();
  });

  it("reads can verdicts (allowed and denied) and typed refusals verbatim", () => {
    const allowed = readCanAnswer({
      allowed: true,
      resource: "_brain:identity",
      mode: "read",
      workspace: "default",
      verified: false,
    });
    expect(allowed).toMatchObject({
      kind: "verdict",
      allowed: true,
      resource: "_brain:identity",
      mode: "read",
      workspace: "default",
      verified: false,
    });
    const denied = readCanAnswer({
      result: { allowed: false, resource: "_brain:identity", mode: "write" },
    });
    expect(denied).toMatchObject({
      kind: "verdict",
      allowed: false,
      resource: "_brain:identity",
      mode: "write",
      verified: null,
    });
    expect(readCanAnswer({ error: "RLS_DENIED: refused", code: "RLS_DENIED" })).toEqual({
      kind: "refused",
      error: "RLS_DENIED: refused",
    });
    expect(readCanAnswer({ allowed: "yes" })).toBeNull();
    expect(readCanAnswer(null)).toBeNull();
  });

  it("validates optional JSON context and builds a small can call", () => {
    expect(parseContextJson("")).toEqual({ ok: true });
    expect(parseContextJson(' {"roles":["viewer"],"workspace":"default"} ')).toEqual({
      ok: true,
      context: { roles: ["viewer"], workspace: "default" },
    });
    expect(parseContextJson("{not json").ok).toBe(false);
    expect(parseContextJson("[]")).toEqual({
      ok: false,
      error: 'Context must be a JSON object, for example {"roles":["viewer"]}.',
    });
    expect(parseContextJson("null").ok).toBe(false);

    expect(buildCanArgs(" _brain:identity ", "read", "")).toEqual({
      ok: true,
      args: { resource: "_brain:identity", mode: "read" },
    });
    expect(
      buildCanArgs("_island:notes", "write", '{"workspace":"default"}'),
    ).toEqual({
      ok: true,
      args: {
        resource: "_island:notes",
        mode: "write",
        userCtx: { workspace: "default" },
      },
    });
    expect(buildCanArgs("  ", "read", "")).toEqual({
      ok: false,
      error: "Enter a resource to check.",
    });
    expect(buildCanArgs("_brain:identity", "delete", "")).toEqual({
      ok: false,
      error: "Mode must be read or write.",
    });
    expect(buildCanArgs("_brain:identity", "read", "[1]").ok).toBe(false);
  });

  it("turns returned refusals into typed errors and leaves normal answers alone", () => {
    const refused = rlsProblem({ error: "workspace store offline", code: "E_HABITAT" });
    expect(refused?.message).toBe("workspace store offline");
    expect(refused?.code).toBe("E_HABITAT");
    expect(refused?.kind).toBe("refused");
    const enveloped = rlsProblem({ result: { error: "nope" } });
    expect(enveloped?.message).toBe("nope");
    expect(enveloped?.kind).toBe("refused");
    expect(rlsProblem({ workspaces: [] })).toBeNull();
    expect(rlsProblem(null)).toBeNull();
  });

  it("formats timestamps without inventing a date", () => {
    expect(formatTime(1700000000000)).toContain("2023-11-14");
    expect(formatTime("yesterday")).toBe("yesterday");
    expect(formatTime(null)).toBe("not reported");
  });
});

describe("RLS page gate", () => {
  it("shows a plain admin notice to a guest seat with no controls", () => {
    mock.operatorSeat = false;
    const html = renderToString(<RlsModule />);
    expect(html).toContain("Viewing row-level security needs admin access");
    expect(html).not.toContain("Workspace registry");
    expect(html).not.toContain("Check agent context");
    expect(html).not.toContain("Check access");
    expect(html).not.toContain("Fail-closed posture");
    expect(html).not.toContain("Refresh");
  });

  it("shows Not connected when no account is signed in", () => {
    mock.doorOpen = false;
    const html = renderToString(<RlsModule />);
    expect(html).toContain("Not connected");
    expect(html).toContain("No account is signed in yet");
    expect(html).not.toContain("Workspace registry");
  });

  it("shows a plain message when the pod offers no RLS tools", () => {
    mock.tools = ["agent_list"];
    const html = renderToString(<RlsModule />);
    expect(html).toContain("Not connected");
    expect(html).toContain("cannot use row-level security tools");
    expect(html).not.toContain("Workspace registry");
  });

  it("treats allowed:false RLS tools as unavailable", () => {
    mock.tools = TOOLS.map((name) => ({ name, allowed: false }));
    const html = renderToString(<RlsModule />);
    expect(html).toContain("Not connected");
    expect(html).toContain("cannot use row-level security tools");
    expect(html).not.toContain("Workspace registry");
    expect(html).not.toContain("Habitat actions");
  });

  it("renders the read-only sections, proviso, and fail-closed posture for an operator seat", () => {
    const html = renderToString(<RlsModule />);
    expect(html).toContain(">RLS<");
    expect(html).toContain("Workspace registry");
    expect(html).toContain("Access boundaries");
    expect(html).toContain("Who row-level security recognizes");
    expect(html).toContain("Agents register via provisionAgent, humans via grant.");
    expect(html).toContain("Agent provisioning lookup");
    expect(html).toContain("Check agent context");
    expect(html).toContain("Check access");
    expect(html).toContain("Fail-closed posture");
    expect(html).toContain("An empty rule list means nobody matches, not everyone.");
    expect(html).toContain("Habitat actions");
    expect(html).toContain("Review action");
    expect(html).toContain("Pod host CLI remains available");
    expect(html).not.toContain("Changes stay on the pod host");
    expect(html).toContain("Refresh");
    expect(html).not.toContain("Viewing row-level security needs admin access");
  });

  it("shows only seat-allowed habitat actions and sends admin changes to the pod host CLI", () => {
    const readOnly = new Set([
      "vant_habitat_getUserRoles",
      "vant_habitat_verifyToken",
      "vant_habitat_check",
    ]);
    mock.tools = TOOLS.map((name) =>
      HABITAT_ACTIONS.some((item) => item.tool === name)
        ? { name, allowed: readOnly.has(name) }
        : name,
    );
    const html = renderToString(<RlsModule />);
    expect(html).toContain("Habitat actions");
    expect(html).toContain("Read user roles");
    expect(html).toContain("Enforce check");
    expect(html).not.toContain("Create workspace");
    expect(html).not.toContain("Mint token");
    expect(html).not.toContain("Review action");
    expect(html).toContain("Some habitat actions are not allowed for this seat and are hidden.");
    expect(html).toContain("Workspace, role, policy, and token changes are not available to an operator seat here. Use the pod host CLI:");
    expect(html).not.toContain("An operator seat can use the Habitat actions above.");
    expect(html).toContain("Pod host CLI remains available");
  });

  it("says plainly when individual lookup or check tools are absent", () => {
    mock.tools = ["vant_habitat_status", "vant_habitat_listWorkspaces"];
    const html = renderToString(<RlsModule />);
    expect(html).toContain("Workspace registry");
    expect(html).toContain("This pod does not offer a boundary list.");
    expect(html).toContain("This pod does not offer an agent context lookup.");
    expect(html).toContain("This pod does not offer an access check.");
    expect(html).not.toContain("Agent ID");
    expect(html).not.toContain("Context (optional JSON object)");
    expect(html).not.toContain(">Check access</button>");
  });
});
