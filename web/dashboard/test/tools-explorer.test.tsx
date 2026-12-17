import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tools explorer pins: tools group by family, search filters by name or
 * description, and only an operator seat sees the tool list and controls.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<{ name: string; description?: string; allowed?: boolean; guestClass?: string }>,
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
  seatCounts,
  ToolsExplorer,
  toolFromHash,
  toolRisk,
  parseStoredNames,
  parseRecentRuns,
  loadFavorites,
  saveFavorites,
  loadRecentRuns,
  saveRecentRuns,
  recordRecentRun,
  FAVORITES_KEY,
  RECENT_KEY,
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
  { name: "vant_storage_rm", description: "Remove a stored file" },
];

beforeEach(() => {
  mock.tools = [...SAMPLE];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

afterEach(() => {
  vi.unstubAllGlobals();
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
    expect(groups.map((group) => group.family)).toEqual(["agent", "audit", "market", "storage", "traveler"]);
    expect(groups.find((group) => group.family === "agent")?.tools.map((tool) => tool.name)).toEqual([
      "agent_list",
      "agent_spawn",
    ]);
    expect(groups.find((group) => group.family === "traveler")?.tools).toHaveLength(2);
  });

  it("counts allowed, refused, and unlabeled seat verdicts", () => {
    expect(seatCounts(SAMPLE)).toEqual({ allowed: 0, refused: 0, unlabeled: SAMPLE.length });
    expect(
      seatCounts([
        { name: "a", allowed: true },
        { name: "b", allowed: false },
        { name: "c" },
      ]),
    ).toEqual({ allowed: 1, refused: 1, unlabeled: 1 });
  });

  it("labels each tool allowed or refused when the pod reports seat labels", () => {
    const labeled = SAMPLE.map((tool, index) => ({ ...tool, allowed: index % 2 === 0 }));
    const html = plain(renderToString(<ToolsExplorer tools={labeled} initialQuery="traveler" />));
    expect(html).toContain("Seat: 4 allowed · 4 refused.");
    expect(html).toContain('data-testid="tool-seat-traveler_hop"');
    expect(html).toContain("Allowed");
    expect(html).toContain("Refused");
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
    expect(collapsed).toContain("8 actions in 5 families");
    expect(collapsed).toContain("agent");
    expect(collapsed).toContain("traveler");
    expect(collapsed).not.toContain("traveler_hop");

    const found = plain(renderToString(<ToolsExplorer tools={SAMPLE} initialQuery="traveler" />));
    expect(found).toContain("2 of 8 actions match");
    expect(found).toContain("traveler_hop");
    expect(found).toContain("traveler_carry");
    expect(found).not.toContain("market_list");
  });

  it("parses tool hashes and classifies risk labels", () => {
    expect(toolFromHash("#traveler_hop")).toBe("traveler_hop");
    expect(toolFromHash("vant_audit_list")).toBe("vant_audit_list");
    expect(toolFromHash("#")).toBe("");
    expect(toolRisk("vant_shell_exec")).toBe("exec");
    expect(toolRisk("vant_audit_list", "read")).toBe("read");
    expect(toolRisk("market_list", "write")).toBe("write");
    expect(toolRisk("guest_list", "admin")).toBe("admin");
    expect(toolRisk("agent_spawn")).toBe("write");
    expect(toolRisk("vant_audit_list")).toBe("read");
  });

  it("stores favorites and recent runs safely", () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    };
    saveFavorites(["a", "a", "b"], storage);
    expect(loadFavorites(storage)).toEqual(["a", "b"]);
    const runs = recordRecentRun(recordRecentRun([], "a", true, 1), "b", false, 2);
    saveRecentRuns(runs, storage);
    expect(loadRecentRuns(storage)).toEqual([
      { name: "b", at: 2, ok: false },
      { name: "a", at: 1, ok: true },
    ]);
    expect(parseStoredNames("not json")).toEqual([]);
    expect(parseRecentRuns("{}")).toEqual([]);
    expect(loadFavorites(null)).toEqual([]);
    expect(loadRecentRuns(null)).toEqual([]);
  });

  it("renders family jump controls, risk labels, favorites, and copy controls", () => {
    const html = plain(renderToString(<ToolsExplorer tools={SAMPLE} initialQuery="traveler" />));
    expect(html).toContain('data-testid="tools-family-jump"');
    expect(html).toContain('data-testid="tools-jump-traveler"');
    expect(html).toContain('data-testid="tools-expand-all"');
    expect(html).toContain('data-testid="tools-collapse-all"');
    expect(html).toContain('data-testid="tool-risk-traveler_hop"');
    expect(html).toContain("admin");
    expect(html).toContain("Review action");
    expect(html).toContain('data-testid="tool-favorite-traveler_hop"');
    expect(html).toContain('data-testid="tool-copy-request-traveler_hop"');
  });

  it("opens and highlights a deep-linked tool from the hash", () => {
    const html = plain(renderToString(<ToolsExplorer tools={SAMPLE} initialHash="#traveler_hop" />));
    expect(html).toContain('id="traveler_hop"');
    expect(html).toContain('data-highlighted="true"');
    expect(html).toContain("traveler_hop");
    expect(html).toContain("traveler_carry");
    expect(html).not.toContain("market_list");
  });

  it("renders favorites and recent runs from localStorage", () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    };
    data.set(FAVORITES_KEY, JSON.stringify(["traveler_hop"]));
    data.set(RECENT_KEY, JSON.stringify([{ name: "agent_list", at: 1, ok: true }]));
    vi.stubGlobal("window", {
      localStorage: storage,
      location: { hash: "" },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    const html = plain(renderToString(<ToolsExplorer tools={SAMPLE} />));
    expect(html).toContain('data-testid="tools-favorites"');
    expect(html).toContain("traveler_hop");
    expect(html).toContain('data-testid="tools-recent"');
    expect(html).toContain("agent_list");
    expect(html).toContain("ok");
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
    expect(html).toContain("8 actions in 5 families");
    expect(html).toContain("door decides");
    expect(html).not.toContain("The tool explorer needs an operator seat");
  });

  it("shows a non-allowlisted tool and says the door decides, not that it can run", () => {
    const html = plain(renderToString(<ToolsExplorer tools={SAMPLE} initialQuery="storage" />));
    expect(html).toContain("vant_storage_rm");
    expect(html).toContain("Allowed means the operator seat allowlist permits the tool");
    expect(html).toContain("Refused actions return their code.");
    expect(html).toContain("The pod did not report seat labels for these actions.");
  });
});
