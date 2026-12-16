import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tools explorer pins: tools group by family, search filters by name or
 * description, and only an operator seat sees the tool list and controls.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<{ name: string; description?: string }>,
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
    data: { tools: mock.tools },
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
  default: ToolsModule,
  familyOfTool,
  filterTools,
  groupToolsByFamily,
  ToolsExplorer,
} = await import("../src/modules/tools");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

const SAMPLE = [
  { name: "agent_list", description: "List agents" },
  { name: "agent_spawn", description: "Spawn an agent" },
  { name: "market_list", description: "Place a listing" },
  { name: "market_skill_buy", description: "Buy a skill" },
  { name: "traveler_hop", description: "Hop a traveler" },
  { name: "traveler_carry", description: "Carry a traveler" },
  { name: "vant_audit_list", description: "Read the pod audit ledger" },
];

beforeEach(() => {
  mock.tools = [...SAMPLE];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("tools explorer helpers", () => {
  it("maps tool names to family names", () => {
    expect(familyOfTool("traveler_hop")).toBe("traveler");
    expect(familyOfTool("market_skill_buy")).toBe("market");
    expect(familyOfTool("vant_habitat_can")).toBe("habitat");
    expect(familyOfTool("vant_audit_list")).toBe("audit");
    expect(familyOfTool("vant_call")).toBe("call");
    expect(familyOfTool("vant_agents_broadcast")).toBe("agent");
    expect(familyOfTool("carriers_list")).toBe("carrier");
    expect(familyOfTool("islands_canAccess")).toBe("island");
    expect(familyOfTool("")).toBe("other");
  });

  it("groups tools by family with sorted names and counts", () => {
    const groups = groupToolsByFamily(SAMPLE);
    expect(groups.map((group) => group.family)).toEqual(["agent", "audit", "market", "traveler"]);
    expect(groups.find((group) => group.family === "agent")?.tools.map((tool) => tool.name)).toEqual([
      "agent_list",
      "agent_spawn",
    ]);
    expect(groups.find((group) => group.family === "traveler")?.tools).toHaveLength(2);
  });

  it("filters by tool name or description, and keeps all tools for a blank query", () => {
    expect(filterTools(SAMPLE, "  ").length).toBe(SAMPLE.length);
    expect(filterTools(SAMPLE, "HOP").map((tool) => tool.name)).toEqual(["traveler_hop"]);
    expect(filterTools(SAMPLE, "skill").map((tool) => tool.name)).toEqual(["market_skill_buy"]);
    expect(filterTools(SAMPLE, "ledger").map((tool) => tool.name)).toEqual(["vant_audit_list"]);
    expect(filterTools(SAMPLE, "missing-tool")).toEqual([]);
  });

  it("renders collapsed families, then expands matching tools while searching", () => {
    const collapsed = plain(renderToString(<ToolsExplorer tools={SAMPLE} />));
    expect(collapsed).toContain("7 actions in 4 families");
    expect(collapsed).toContain("agent");
    expect(collapsed).toContain("traveler");
    expect(collapsed).not.toContain("traveler_hop");

    const found = plain(renderToString(<ToolsExplorer tools={SAMPLE} initialQuery="traveler" />));
    expect(found).toContain("2 of 7 actions match");
    expect(found).toContain("traveler_hop");
    expect(found).toContain("traveler_carry");
    expect(found).not.toContain("market_list");
  });
});

describe("Tools page gate", () => {
  it("shows a plain operator-seat notice to a guest seat with no tools or controls", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<ToolsModule />));
    expect(html).toContain("The tool explorer needs an operator seat");
    expect(html).toContain("bind an operator seat");
    expect(html).not.toContain("Find a tool");
    expect(html).not.toContain("traveler_hop");
    expect(html).not.toContain("agent_list");
  });

  it("says plainly when no seat is signed in", () => {
    mock.doorOpen = false;
    const html = plain(renderToString(<ToolsModule />));
    expect(html).toContain("Not connected");
    expect(html).toContain("No account is signed in yet");
    expect(html).not.toContain("Find a tool");
  });

  it("renders the grouped explorer with counts for an operator seat", () => {
    const html = plain(renderToString(<ToolsModule />));
    expect(html).toContain("Tools");
    expect(html).toContain("Find a tool");
    expect(html).toContain("7 actions in 4 families");
    expect(html).not.toContain("The tool explorer needs an operator seat");
  });
});
