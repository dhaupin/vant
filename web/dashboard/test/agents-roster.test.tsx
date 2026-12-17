import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Agents, {
  AgentActions,
  AgentDetailPanel,
  RosterView,
  formatAgentTime,
  parseAgentDetail,
  rosterRefusal,
  extractRoster,
  filterRoster,
  killArgs,
  protoContent,
  protoLoadArgs,
  readProtoNames,
  resultFailed,
  resultText,
  rosterStats,
  rosterTenantFiltered,
  runAgentKill,
  runAgentProtoList,
  runAgentProtoLoad,
  runAgentSpawn,
  spawnArgs,
  stateTone,
  type RosterAgent,
} from "../src/modules/agents";

/**
 * Agents roster pins: tolerant extraction of the door's real record,
 * truthful stats/filtering, honest state tones, and the polished view
 * rendering real rows or an honest empty state (never fabricated rows).
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: false,
  tools: [] as Array<{ name: string; allowed?: boolean; guestClass?: string }>,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => mock.doorOpen,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () => ({
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { tools: mock.tools },
      refetch: vi.fn(),
    }),
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = false;
  mock.tools = [
    { name: "agent_spawn", guestClass: "write" },
    { name: "agent_kill", guestClass: "write" },
    { name: "agent_proto_list", guestClass: "read" },
    { name: "agent_proto_load", guestClass: "read" },
  ];
  vi.mocked(api.exec).mockReset();
});

describe("extractRoster", () => {
  it("tolerates id/agentId, supports mcp, and omits empty fields", () => {
    const items = extractRoster({
      agents: [
        { id: "a1", name: "Ada", role: "builder", state: "running", mcp: true },
        { agentId: "a2", name: "  ", role: "", state: "idle", mcp: false },
        { id: "", name: "dropped" },
        null,
        "not-a-record",
      ],
    });
    expect(items).toEqual([
      { agentId: "a1", name: "Ada", role: "builder", state: "running", mcp: true },
      { agentId: "a2", state: "idle", mcp: false },
    ]);
  });

  it("accepts a bare array and refuses non-list shapes honestly", () => {
    expect(extractRoster([{ id: "x" }])).toEqual([{ agentId: "x", mcp: false }]);
    expect(extractRoster(null)).toEqual([]);
    expect(extractRoster({})).toEqual([]);
    expect(extractRoster({ agents: "nope" })).toEqual([]);
  });

  it("keeps a returned agent_list refusal typed instead of an empty roster", () => {
    const err = rosterRefusal({ code: "E_GUEST_ADMIN", error: "agent_list refused" });
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toBe("agent_list refused");
    expect(err?.code).toBe("E_GUEST_ADMIN");
    expect(err?.kind).toBe("refused");
    expect(rosterRefusal({ agents: [], count: 0 })).toBeNull();
  });
});

describe("rosterStats and stateTone", () => {
  const items: RosterAgent[] = [
    { agentId: "a1", name: "Ada", state: "running", mcp: true },
    { agentId: "a2", name: "Bo", state: "idle", mcp: false },
    { agentId: "a3", name: "Cy", state: "paused", mcp: true },
    { agentId: "a4", name: "Di", mcp: false },
  ];

  it("computes total, active, idle, other, mcp, and actual state breakdown", () => {
    expect(rosterStats(items)).toEqual({
      total: 4,
      active: 1,
      idle: 1,
      other: 2,
      mcp: 2,
      states: [
        { state: "idle", count: 1 },
        { state: "paused", count: 1 },
        { state: "running", count: 1 },
        { state: "unknown", count: 1 },
      ],
    });
  });

  it("is truthful for an empty roster", () => {
    expect(rosterStats([])).toEqual({
      total: 0,
      active: 0,
      idle: 0,
      other: 0,
      mcp: 0,
      states: [],
    });
  });

  it("maps known states to neutral/positive/error without mislabeling unknown states", () => {
    expect(stateTone("active")).toBe("positive");
    expect(stateTone("RUNNING")).toBe("positive");
    expect(stateTone("busy")).toBe("positive");
    expect(stateTone("failed")).toBe("error");
    expect(stateTone("terminated")).toBe("error");
    expect(stateTone("idle")).toBe("neutral");
    expect(stateTone("paused")).toBe("neutral");
    expect(stateTone("custom-state")).toBe("neutral");
    expect(stateTone(undefined)).toBe("neutral");
  });
});

describe("filterRoster", () => {
  const items: RosterAgent[] = [
    { agentId: "a1", name: "Ada", role: "builder", state: "running", mcp: true },
    { agentId: "a2", name: "Bo", role: "reviewer", state: "idle", mcp: false },
    { agentId: "a3", state: "paused", mcp: false },
  ];

  it("searches name, id, role, and state case-insensitively", () => {
    expect(filterRoster(items, "ADA", "all").map((a) => a.agentId)).toEqual(["a1"]);
    expect(filterRoster(items, "a3", "all").map((a) => a.agentId)).toEqual(["a3"]);
    expect(filterRoster(items, "reviewer", "all").map((a) => a.agentId)).toEqual(["a2"]);
    expect(filterRoster(items, "paused", "all").map((a) => a.agentId)).toEqual(["a3"]);
  });

  it("combines search with the derived state filter", () => {
    expect(filterRoster(items, "", "idle").map((a) => a.agentId)).toEqual(["a2"]);
    expect(filterRoster(items, "ada", "idle")).toEqual([]);
    expect(filterRoster(items, "", "all")).toHaveLength(3);
  });
});

describe("agent_list tenant filter detection", () => {
  it("reads the pod's tenantFilter.applied flag only when it is truly applied", () => {
    expect(
      rosterTenantFiltered({ agents: [], count: 0, tenantFilter: { applied: true, failed: false } }),
    ).toBe(true);
    expect(rosterTenantFiltered({ agents: [], tenantFilter: { applied: false } })).toBe(false);
    expect(rosterTenantFiltered({ agents: [] })).toBe(false);
    expect(rosterTenantFiltered([])).toBe(false);
    expect(rosterTenantFiltered(null)).toBe(false);
  });
});

describe("RosterView rendering", () => {
  const items: RosterAgent[] = [
    { agentId: "a1", name: "Ada", role: "builder", state: "running", mcp: true },
    { agentId: "a2", name: "Bo", role: "reviewer", state: "failed", mcp: false },
    { agentId: "a3", state: "mystery", mcp: false },
  ];

  it("renders real rows, ids, role/state badges, MCP marker, stats and count", () => {
    const html = renderToString(
      <RosterView items={items} query="" stateFilter="all" />,
    );
    expect(html).toContain("Ada");
    expect(html).toContain("a1");
    expect(html).toContain("builder");
    expect(html).toContain("running");
    expect(html).toContain("MCP");
    expect(html).toContain("Bo");
    expect(html).toContain("failed");
    expect(html).toContain("mystery");
    expect(html).toContain("Showing 3 of 3 agents");
    expect(html).toContain('aria-label="Details for Ada"');
    expect(html).toContain("Search agents");
    expect(html).toContain("Filter by state");
    expect(html).toContain("Clear filters");
    expect(html).toContain("By state");
  });

  it("shows visible count and empty-filter message when filters exclude all rows", () => {
    const html = renderToString(
      <RosterView items={items} query="nobody-matches" stateFilter="all" />,
    );
    expect(html).toContain("Showing 0 of 3 agents");
    expect(html).toContain("No agents match these filters");
    expect(html).not.toContain("Ada");
  });

  it("renders an honest empty roster with zero stats and no fake rows", () => {
    const html = renderToString(<RosterView items={[]} query="" stateFilter="all" />);
    expect(html).toContain("No agents yet");
    expect(html).toContain("Total");
    expect(html).toContain(">0<");
    expect(html).not.toContain("Showing ");
    expect(html).not.toContain("Search agents");
  });

  it("says when the empty roster is filtered for this seat", () => {
    const html = renderToString(
      <RosterView
        items={[]}
        query=""
        stateFilter="all"
        emptyTitle="No agents visible to this seat"
        emptyDetail="The pod filtered the agent roster for this guest."
      />,
    );
    expect(html).toContain("No agents visible to this seat");
    expect(html).toContain("The pod filtered the agent roster for this guest.");
    expect(html).not.toContain("No agents are registered on this pod yet");
  });

  it("renders the agent detail panel and loads extra door fields when allowed", () => {
    const html = renderToString(
      <AgentDetailPanel
        agent={{ agentId: "a1", name: "Ada", role: "builder", state: "running", mcp: true }}
      />,
    );
    expect(html).toContain("Agent details");
    expect(html).toContain("Ada");
    expect(html).toContain("a1");
    expect(html).toContain("builder");
    expect(html).toContain("running");
    expect(html).toContain("Ready");
    expect(html).toContain("Loading capabilities, budget, and last seen from the door");
  });

  it("does not invent missing detail fields and names the operator gate", () => {
    const html = renderToString(
      <AgentDetailPanel agent={{ agentId: "a2", mcp: false }} canGetDetail={false} />,
    );
    expect(html).toContain("not reported");
    expect(html).toContain("Not enabled");
    expect(html).toContain("Capabilities, budgets, and last seen need an operator seat");
  });

  it("parses agent_get capabilities, budget, and last seen without inventing values", () => {
    const detail = parseAgentDetail({
      agent: {
        id: "a1",
        name: "Ada",
        role: "builder",
        state: "idle",
        brain: "vant",
        workspace: "default",
        capabilities: ["canRead", "canWrite"],
        created: 1000,
        lastSeen: 5000,
        budget: {
          steps: 3,
          elapsedMs: 2500,
          callsLastMinute: 1,
          limits: { maxSteps: 10, maxWallMs: 60000 },
          remainingSteps: 7,
          remainingMs: 57500,
          extra: "ignored",
        },
      },
      ignored: true,
    });
    expect(detail).toEqual({
      agentId: "a1",
      name: "Ada",
      role: "builder",
      state: "idle",
      brain: "vant",
      workspace: "default",
      capabilities: ["canRead", "canWrite"],
      created: 1000,
      lastSeen: 5000,
      budget: {
        steps: 3,
        elapsedMs: 2500,
        callsLastMinute: 1,
        limits: { maxSteps: 10, maxWallMs: 60000 },
        remainingSteps: 7,
        remainingMs: 57500,
      },
    });
    expect(parseAgentDetail({ agent: { id: "a2", capabilities: null } })?.capabilities).toBeNull();
    expect(parseAgentDetail({ agent: { id: "a2" } })?.budget).toBeNull();
    expect(parseAgentDetail({ error: "not found" })).toBeNull();
    expect(formatAgentTime(5000)).toBe("1970-01-01T00:00:05.000Z");
    expect(formatAgentTime(null)).toBe("not reported");
  });
});

describe("Agents module", () => {
  it("renders the heading, refresh control, honest copy, and loading skeleton", () => {
    const html = renderToString(<Agents />);
    expect(html).toContain("Agents");
    expect(html).toContain("Refresh");
    expect(html).toContain("See which agents are on this pod, what they do, and whether they are working.");
    expect(html).toContain("state filters only narrow the list you see.");
    expect(html).toContain("data-skeleton");
  });

  it("shows Not connected and no roster controls when no seat is open", () => {
    mock.doorOpen = false;
    const html = renderToString(<Agents />);
    expect(html).toContain("Not connected");
    expect(html).toContain("agent roster");
    expect(html).not.toContain("Manage agents");
    expect(html).not.toContain("data-skeleton");
    expect(html).not.toContain(">Refresh<");
  });

  it("keeps the roster readable and gates only the agent actions for a non-operator seat", () => {
    const html = renderToString(<Agents />);
    expect(html).toContain("Managing agents needs an operator seat");
    expect(html).toContain("can read the roster");
    expect(html).toContain("list or load agent protos");
    expect(html).toContain("List protos");
    expect(html).toContain("Load proto");
    expect(html).not.toContain("Spawn agent");
    expect(html).not.toContain("Kill agent");
  });

  it("hides write-class protos and missing guestClass, and keeps spawn and kill gated", () => {
    mock.tools = [
      { name: "agent_spawn", guestClass: "write" },
      { name: "agent_kill", guestClass: "write" },
      { name: "agent_proto_list", guestClass: "write" },
      { name: "agent_proto_load" },
    ];
    const html = renderToString(<Agents />);
    expect(html).not.toContain("List protos");
    expect(html).not.toContain("Load proto");
    expect(html).not.toContain("Spawn agent");
    expect(html).not.toContain("Kill agent");
    expect(html).toContain("Managing agents needs an operator seat");
  });

  it("shows read-class proto controls to a guest without a spawn or kill gate when no writes are offered", () => {
    mock.tools = [
      { name: "agent_proto_list", guestClass: "read" },
      { name: "agent_proto_load", guestClass: "read" },
    ];
    const html = renderToString(<Agents />);
    expect(html).toContain("List protos");
    expect(html).toContain("Load proto");
    expect(html).not.toContain("Spawn agent");
    expect(html).not.toContain("Kill agent");
    expect(html).not.toContain("Managing agents needs an operator seat");
  });

  it("keeps all allowed controls for an operator even when guestClass is write", () => {
    mock.operatorSeat = true;
    mock.tools = [
      { name: "agent_spawn", guestClass: "write" },
      { name: "agent_kill", guestClass: "write" },
      { name: "agent_proto_list", guestClass: "write" },
      { name: "agent_proto_load", guestClass: "write" },
    ];
    const html = renderToString(<Agents />);
    expect(html).toContain("Spawn agent");
    expect(html).toContain("Kill agent");
    expect(html).toContain("List protos");
    expect(html).toContain("Load proto");
    expect(html).not.toContain("Managing agents needs an operator seat");
  });
});

describe("agent action helpers", () => {
  const blank = {
    name: "",
    role: "",
    parent: "",
    brain: "",
    team: "",
    roleId: "",
    reportsTo: "",
    capabilities: "",
  };

  it("builds spawn args from the real fields and omits blanks", () => {
    expect(spawnArgs(blank)).toEqual({ ok: true, args: {} });
    expect(
      spawnArgs({
        ...blank,
        name: "  Ada ",
        role: "builder",
        parent: " parent-1 ",
        brain: "vant",
        team: "team-1",
        roleId: "role-1",
        reportsTo: "lead-1",
        capabilities: "canRead, canWrite, ",
      }),
    ).toEqual({
      ok: true,
      args: {
        name: "Ada",
        role: "builder",
        parent: "parent-1",
        brain: "vant",
        team: "team-1",
        roleId: "role-1",
        reportsTo: "lead-1",
        capabilities: ["canRead", "canWrite"],
      },
    });
  });

  it("refuses capabilities without a parent before the wire", () => {
    expect(spawnArgs({ ...blank, capabilities: "canRead" })).toEqual({
      ok: false,
      error: "Capabilities need a parent agent. Add a parent ID or leave capabilities empty.",
    });
  });

  it("validates kill and proto-load ids", () => {
    expect(killArgs("  ")).toEqual({ ok: false, error: "Enter an agent ID to kill." });
    expect(killArgs(" a1 ")).toEqual({ ok: true, args: { id: "a1" } });
    expect(protoLoadArgs("")).toEqual({ ok: false, error: "Enter a proto name to load." });
    expect(protoLoadArgs(" builder ")).toEqual({ ok: true, args: { name: "builder" } });
  });

  it("reads proto names and content from real answer shapes", () => {
    expect(readProtoNames({ protos: ["builder", { name: "reviewer" }, { id: "qa" }, "builder"] })).toEqual([
      "builder",
      "reviewer",
      "qa",
    ]);
    expect(readProtoNames({ result: { protos: ["nested"] } })).toEqual(["nested"]);
    expect(readProtoNames({ protos: "nope" })).toEqual([]);
    expect(protoContent({ content: "# proto" })).toBe("# proto");
    expect(protoContent({ result: { content: "nested" } })).toBe("nested");
    expect(protoContent({ error: "no" })).toBeNull();
  });

  it("classifies results and keeps typed refusal text", () => {
    expect(resultFailed({ id: "a1" })).toBe(false);
    expect(resultFailed(true)).toBe(false);
    expect(resultFailed(false)).toBe(true);
    expect(resultFailed({ ok: false, code: "E_DELEGATION_PARENT_UNKNOWN", error: "needs a parent" })).toBe(true);
    expect(resultText({ code: "E_DELEGATION_PARENT_UNKNOWN", error: "needs a parent" })).toContain(
      "refused — E_DELEGATION_PARENT_UNKNOWN: needs a parent",
    );
    expect(resultText({ id: "a1" })).toContain('"id": "a1"');
  });
});

describe("Agent controls with mocked exec", () => {
  const blank = {
    name: "Ada",
    role: "builder",
    parent: "parent-1",
    brain: "",
    team: "",
    roleId: "",
    reportsTo: "",
    capabilities: "",
  };

  beforeEach(() => {
    vi.mocked(api.exec).mockReset();
  });

  it("spawns through agent_spawn and keeps a typed refusal", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ id: "a1", name: "Ada" });
    const ok = await runAgentSpawn(blank);
    expect(api.exec).toHaveBeenCalledWith("agent_spawn", { name: "Ada", role: "builder", parent: "parent-1" });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain('"id": "a1"');

    vi.mocked(api.exec).mockResolvedValueOnce({
      code: "E_DELEGATION_PARENT_UNKNOWN",
      error: "needs a parent",
    });
    const refused = await runAgentSpawn(blank);
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_DELEGATION_PARENT_UNKNOWN: needs a parent");
  });

  it("kills through agent_kill and rejects a blank id before the wire", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ killed: true });
    const ok = await runAgentKill(" a1 ");
    expect(api.exec).toHaveBeenCalledWith("agent_kill", { id: "a1" });
    expect(ok.bad).toBe(false);
    const blankId = await runAgentKill("  ");
    expect(blankId.bad).toBe(true);
    expect(api.exec).toHaveBeenCalledTimes(1);
  });

  it("lists protos and keeps an error answer as a refusal", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ protos: ["builder", "reviewer"] });
    const ok = await runAgentProtoList();
    expect(api.exec).toHaveBeenCalledWith("agent_proto_list", {});
    expect(ok.out.bad).toBe(false);
    expect(ok.names).toEqual(["builder", "reviewer"]);

    vi.mocked(api.exec).mockResolvedValueOnce({ code: "E_DENIED", error: "no access" });
    const refused = await runAgentProtoList();
    expect(refused.out.bad).toBe(true);
    expect(refused.names).toBeNull();
    expect(refused.out.text).toContain("no access");
  });

  it("loads a proto and keeps its content or refusal", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ content: "# builder" });
    const ok = await runAgentProtoLoad(" builder ");
    expect(api.exec).toHaveBeenCalledWith("agent_proto_load", { name: "builder" });
    expect(ok.out.bad).toBe(false);
    expect(ok.content).toBe("# builder");

    vi.mocked(api.exec).mockResolvedValueOnce({ error: "unknown proto" });
    const refused = await runAgentProtoLoad("missing");
    expect(refused.out.bad).toBe(true);
    expect(refused.content).toBeNull();
  });
});

describe("Agent actions rendering", () => {
  it("renders the spawn, kill, and proto controls with real labels", () => {
    const html = renderToString(<AgentActions onChanged={() => {}} />);
    expect(html).toContain("Manage agents");
    expect(html).toContain("Spawn agent");
    expect(html).toContain("Parent agent ID");
    expect(html).toContain("Capabilities (comma-separated, optional)");
    expect(html).toContain("Kill agent");
    expect(html).toContain("List protos");
    expect(html).toContain("Load proto");
  });

  it("hides controls the pod does not offer and renders nothing when none exist", () => {
    const onlySpawn = renderToString(
      <AgentActions canSpawn canKill={false} canProtoList={false} canProtoLoad={false} onChanged={() => {}} />,
    );
    expect(onlySpawn).toContain("Spawn agent");
    expect(onlySpawn).not.toContain("Kill agent");
    expect(onlySpawn).not.toContain("List protos");
    const none = renderToString(
      <AgentActions canSpawn={false} canKill={false} canProtoList={false} canProtoLoad={false} onChanged={() => {}} />,
    );
    expect(none).toBe("");
  });
});
