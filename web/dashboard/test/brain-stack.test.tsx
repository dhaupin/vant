import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRAIN_STACK_ACTIONS,
  BrainStackPanel,
  buildBrainStackAction,
  isBrainStackWrite,
  runBrainStackAction,
} from "../src/modules/brains/brain-stack-actions";

const mock = vi.hoisted(() => ({
  operatorSeat: true,
}));

vi.mock("../src/frame/conn", () => ({
  useOperatorSeat: () => mock.operatorSeat,
}));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");
const STACK_GUEST_READ = new Set([
  "brain_state",
  "brain_migration_status",
  "brain_geo_list",
  "brain_geo_load",
  "brain_evolution_status",
]);
const ALL_BRAIN_STACK_TOOLS = BRAIN_STACK_ACTIONS.map((row) => ({
  name: row.tool,
  guestClass: STACK_GUEST_READ.has(row.tool) ? "read" : "write",
}));

beforeEach(() => {
  mock.operatorSeat = true;
  vi.mocked(api.exec).mockReset();
});

describe("brain stack action definitions and builders", () => {
  it("covers all 21 brain stack, geometry, and evolution tools", () => {
    expect(BRAIN_STACK_ACTIONS).toHaveLength(21);
    expect(BRAIN_STACK_ACTIONS.map((row) => row.tool)).toEqual([
      "brain_stack",
      "brain_state",
      "brain_current",
      "brain_migration_status",
      "brain_geo_brains",
      "brain_geo_list",
      "brain_geo_load",
      "brain_evolution_status",
      "brain_evolution_history",
      "brain_discover",
      "brain_synapses",
      "brain_connections",
      "brain_switch",
      "brain_push",
      "brain_attend",
      "brain_link",
      "brain_share",
      "brain_geo_store",
      "brain_evolution_start",
      "brain_evolution_insight",
      "brain_evolution_end",
    ]);
    expect(isBrainStackWrite("stack")).toBe(false);
    expect(isBrainStackWrite("discover")).toBe(false);
    expect(isBrainStackWrite("connections")).toBe(false);
    expect(isBrainStackWrite("switch")).toBe(true);
    expect(isBrainStackWrite("push")).toBe(true);
    expect(isBrainStackWrite("attend")).toBe(true);
    expect(isBrainStackWrite("link")).toBe(true);
    expect(isBrainStackWrite("share")).toBe(true);
    expect(isBrainStackWrite("geoStore")).toBe(true);
    expect(isBrainStackWrite("evolutionStart")).toBe(true);
    expect(isBrainStackWrite("evolutionInsight")).toBe(true);
    expect(isBrainStackWrite("evolutionEnd")).toBe(true);
  });

  it("builds exact read args including defaults and omissions", () => {
    expect(buildBrainStackAction("stack", {})).toEqual({
      ok: true,
      action: "stack",
      tool: "brain_stack",
      args: {},
    });
    expect(buildBrainStackAction("stack", { wait: "true" })).toEqual({
      ok: true,
      action: "stack",
      tool: "brain_stack",
      args: { wait: true },
    });
    expect(buildBrainStackAction("state", {})).toEqual({
      ok: true,
      action: "state",
      tool: "brain_state",
      args: {},
    });
    expect(buildBrainStackAction("current", {})).toEqual({
      ok: true,
      action: "current",
      tool: "brain_current",
      args: {},
    });
    expect(buildBrainStackAction("migrationStatus", {})).toEqual({
      ok: true,
      action: "migrationStatus",
      tool: "brain_migration_status",
      args: {},
    });
    expect(buildBrainStackAction("geoBrains", {})).toEqual({
      ok: true,
      action: "geoBrains",
      tool: "brain_geo_brains",
      args: {},
    });
    expect(buildBrainStackAction("geoList", {})).toEqual({
      ok: true,
      action: "geoList",
      tool: "brain_geo_list",
      args: {},
    });
    expect(buildBrainStackAction("geoList", { brain: " alpha " })).toEqual({
      ok: true,
      action: "geoList",
      tool: "brain_geo_list",
      args: { brain: "alpha" },
    });
    expect(buildBrainStackAction("geoLoad", { barcode: "9-00001-00001-1" })).toEqual({
      ok: true,
      action: "geoLoad",
      tool: "brain_geo_load",
      args: { barcode: "9-00001-00001-1" },
    });
    expect(
      buildBrainStackAction("geoLoad", { barcode: " 9-00001-00001-1 ", brain: " alpha " }),
    ).toEqual({
      ok: true,
      action: "geoLoad",
      tool: "brain_geo_load",
      args: { barcode: "9-00001-00001-1", brain: "alpha" },
    });
    expect(buildBrainStackAction("discover", { query: " memory " })).toEqual({
      ok: true,
      action: "discover",
      tool: "brain_discover",
      args: { query: "memory", type: "all" },
    });
    expect(buildBrainStackAction("discover", { query: "memory", type: "agents" })).toEqual({
      ok: true,
      action: "discover",
      tool: "brain_discover",
      args: { query: "memory", type: "agents" },
    });
    expect(buildBrainStackAction("connections", { brain: " alpha " })).toEqual({
      ok: true,
      action: "connections",
      tool: "brain_connections",
      args: { brain: "alpha", depth: 2 },
    });
    expect(buildBrainStackAction("connections", { brain: "alpha", depth: "4" })).toEqual({
      ok: true,
      action: "connections",
      tool: "brain_connections",
      args: { brain: "alpha", depth: 4 },
    });
    expect(buildBrainStackAction("synapses", {})).toEqual({
      ok: true,
      action: "synapses",
      tool: "brain_synapses",
      args: {},
    });
    expect(buildBrainStackAction("evolutionStatus", {})).toEqual({
      ok: true,
      action: "evolutionStatus",
      tool: "brain_evolution_status",
      args: {},
    });
    expect(buildBrainStackAction("evolutionHistory", {})).toEqual({
      ok: true,
      action: "evolutionHistory",
      tool: "brain_evolution_history",
      args: {},
    });
  });

  it("builds exact write args including defaults and optional omissions", () => {
    expect(buildBrainStackAction("switch", { name: " alpha " })).toEqual({
      ok: true,
      action: "switch",
      tool: "brain_switch",
      args: { name: "alpha" },
    });
    expect(buildBrainStackAction("push", { name: "alpha" })).toEqual({
      ok: true,
      action: "push",
      tool: "brain_push",
      args: { name: "alpha", type: "private" },
    });
    expect(buildBrainStackAction("push", { name: "alpha", type: "public" })).toEqual({
      ok: true,
      action: "push",
      tool: "brain_push",
      args: { name: "alpha", type: "public" },
    });
    expect(buildBrainStackAction("attend", { name: "alpha", score: "0.75" })).toEqual({
      ok: true,
      action: "attend",
      tool: "brain_attend",
      args: { name: "alpha", score: 0.75 },
    });
    expect(buildBrainStackAction("link", { from: " alpha ", to: " beta " })).toEqual({
      ok: true,
      action: "link",
      tool: "brain_link",
      args: { from: "alpha", to: "beta", type: "relates" },
    });
    expect(
      buildBrainStackAction("link", { from: "alpha", to: "beta", type: "depends" }),
    ).toEqual({
      ok: true,
      action: "link",
      tool: "brain_link",
      args: { from: "alpha", to: "beta", type: "depends" },
    });
    expect(
      buildBrainStackAction("share", {
        insight: "  Keep notes short.  ",
        source: " ada ",
        tags: " review, memory, review ",
      }),
    ).toEqual({
      ok: true,
      action: "share",
      tool: "brain_share",
      args: {
        insight: "Keep notes short.",
        source: "ada",
        tags: ["review", "memory"],
      },
    });
    expect(buildBrainStackAction("share", { insight: "An insight" })).toEqual({
      ok: true,
      action: "share",
      tool: "brain_share",
      args: { insight: "An insight" },
    });
    expect(
      buildBrainStackAction("geoStore", {
        key: " point ",
        data: '{"x":1,"y":2}',
        brain: " alpha ",
      }),
    ).toEqual({
      ok: true,
      action: "geoStore",
      tool: "brain_geo_store",
      args: { key: "point", data: { x: 1, y: 2 }, brain: "alpha" },
    });
    expect(buildBrainStackAction("geoStore", { key: "point", data: '{"x":1}' })).toEqual({
      ok: true,
      action: "geoStore",
      tool: "brain_geo_store",
      args: { key: "point", data: { x: 1 } },
    });
    expect(buildBrainStackAction("evolutionStart", {})).toEqual({
      ok: true,
      action: "evolutionStart",
      tool: "brain_evolution_start",
      args: {},
    });
    expect(buildBrainStackAction("evolutionStart", { sessionId: " sess-1 " })).toEqual({
      ok: true,
      action: "evolutionStart",
      tool: "brain_evolution_start",
      args: { sessionId: "sess-1" },
    });
    expect(buildBrainStackAction("evolutionInsight", { insight: "  Learned this " })).toEqual({
      ok: true,
      action: "evolutionInsight",
      tool: "brain_evolution_insight",
      args: { insight: "Learned this" },
    });
    expect(buildBrainStackAction("evolutionEnd", {})).toEqual({
      ok: true,
      action: "evolutionEnd",
      tool: "brain_evolution_end",
      args: {},
    });
  });

  it("refuses unsafe names, missing fields, and bad values before the wire", () => {
    const brainError =
      "Brain names must start with a letter or number, then use letters, numbers, dots, dashes, or underscores (64 characters max). No slashes or '..'.";
    expect(buildBrainStackAction("switch", {})).toEqual({ ok: false, error: "Enter a brain name." });
    expect(buildBrainStackAction("switch", { name: "../evil" })).toEqual({
      ok: false,
      error: brainError,
    });
    expect(buildBrainStackAction("push", { name: "a/b" })).toEqual({ ok: false, error: brainError });
    expect(buildBrainStackAction("push", { name: "alpha", type: "shared" })).toEqual({
      ok: false,
      error: "Choose a brain type: private or public.",
    });
    expect(buildBrainStackAction("connections", {})).toEqual({
      ok: false,
      error: "Enter a brain name.",
    });
    expect(buildBrainStackAction("connections", { brain: "alpha", depth: "0" })).toEqual({
      ok: false,
      error: "Depth must be a whole number from 1 to 10.",
    });
    expect(buildBrainStackAction("connections", { brain: "alpha", depth: "1.5" })).toEqual({
      ok: false,
      error: "Depth must be a whole number from 1 to 10.",
    });
    expect(buildBrainStackAction("connections", { brain: "alpha", depth: "11" })).toEqual({
      ok: false,
      error: "Depth must be a whole number from 1 to 10.",
    });
    expect(buildBrainStackAction("geoList", { brain: ".." })).toEqual({
      ok: false,
      error: brainError,
    });
    expect(buildBrainStackAction("geoLoad", {})).toEqual({
      ok: false,
      error: "Enter a barcode.",
    });
    expect(buildBrainStackAction("geoStore", { key: "k", data: "" })).toEqual({
      ok: false,
      error: "Enter JSON data.",
    });
    expect(buildBrainStackAction("geoStore", { key: "k", data: "[]" })).toEqual({
      ok: false,
      error: "Data must be a JSON object.",
    });
    expect(buildBrainStackAction("geoStore", { key: "k", data: "{bad" })).toEqual({
      ok: false,
      error: "Data is not valid JSON.",
    });
    expect(buildBrainStackAction("discover", {})).toEqual({
      ok: false,
      error: "Enter a topic to discover.",
    });
    expect(buildBrainStackAction("discover", { query: "x", type: "people" })).toEqual({
      ok: false,
      error: "Choose a discover type: all, agents, or skills.",
    });
    expect(buildBrainStackAction("attend", { name: "alpha" })).toEqual({
      ok: false,
      error: "Enter an attention score.",
    });
    expect(buildBrainStackAction("attend", { name: "alpha", score: "abc" })).toEqual({
      ok: false,
      error: "Attention score must be a number.",
    });
    expect(buildBrainStackAction("attend", { name: "alpha", score: "-0.1" })).toEqual({
      ok: false,
      error: "Attention score must be between 0 and 1.",
    });
    expect(buildBrainStackAction("attend", { name: "alpha", score: "1.1" })).toEqual({
      ok: false,
      error: "Attention score must be between 0 and 1.",
    });
    expect(buildBrainStackAction("link", { to: "beta" })).toEqual({
      ok: false,
      error: "Enter a source brain or concept.",
    });
    expect(buildBrainStackAction("link", { from: "alpha" })).toEqual({
      ok: false,
      error: "Enter a target brain or concept.",
    });
    expect(buildBrainStackAction("link", { from: "alpha", to: "beta", type: "owns" })).toEqual({
      ok: false,
      error: "Choose a link type: relates, depends, builds, or alternatives.",
    });
    expect(buildBrainStackAction("share", {})).toEqual({
      ok: false,
      error: "Enter an insight to share.",
    });
    expect(buildBrainStackAction("evolutionInsight", {})).toEqual({
      ok: false,
      error: "Enter an evolution insight.",
    });
  });
});

describe("brain stack run helper", () => {
  it("calls exec and keeps typed refusals and thrown errors visible", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ current: "alpha" });
    const switched = await runBrainStackAction("switch", { name: " alpha " });
    expect(api.exec).toHaveBeenCalledWith("brain_switch", { name: "alpha" });
    expect(switched.bad).toBe(false);
    expect(switched.text).toContain('"current": "alpha"');

    vi.mocked(api.exec).mockResolvedValueOnce({
      code: "NOT_IMPLEMENTED",
      error: "evolution not available",
    });
    const refused = await runBrainStackAction("evolutionStatus", {});
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — NOT_IMPLEMENTED: evolution not available");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("denied", "refused", 403, { code: "E_GUEST_CAP" }),
    );
    const thrown = await runBrainStackAction("geoStore", {
      key: "point",
      data: '{"x":1}',
    });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_GUEST_CAP: denied");

    const local = await runBrainStackAction("switch", {});
    expect(local.bad).toBe(true);
    expect(local.text).toBe("Enter a brain name.");
  });
});

describe("brain stack panel SSR", () => {
  it("hides the panel when no brain stack tools are allowed", () => {
    expect(renderToString(<BrainStackPanel caps={[]} />)).toBe("");
    expect(
      renderToString(
        <BrainStackPanel caps={[{ name: "brain_switch", allowed: false }]} />,
      ),
    ).toBe("");
  });

  it("renders the operator panel with all allowed read and write actions", () => {
    const html = renderToString(<BrainStackPanel caps={ALL_BRAIN_STACK_TOOLS} />);
    expect(html).toContain('data-testid="brain-stack-panel"');
    expect(html).toContain("Brain stack and evolution");
    expect(html).toContain("Read the brain stack");
    expect(html).toContain("Read current brain");
    expect(html).toContain("List brains with geometry storage");
    expect(html).toContain("Read evolution history");
    expect(html).toContain("Discover who knows a topic");
    expect(html).toContain("Switch the current brain");
    expect(html).toContain("Push a brain onto the stack");
    expect(html).toContain("Store geometry data");
    expect(html).toContain("Start an evolution session");
    expect(html).toContain("End the evolution session");
    expect(html).not.toContain("Brain stack and evolution actions need an operator seat");
    expect(html).toContain("Read stack");
    expect(html).not.toContain("Review stack read");
  });

  it("shows review copy and precise warnings for writes", () => {
    const switchPanel = renderToString(
      <BrainStackPanel caps={[{ name: "brain_switch" }]} />,
    );
    expect(switchPanel).toContain("Review switch");
    expect(switchPanel).not.toContain("Confirm switch");
    expect(switchPanel).toContain(
      "This changes the current brain for this pod. Review it, then confirm.",
    );

    const pushPanel = renderToString(<BrainStackPanel caps={[{ name: "brain_push" }]} />);
    expect(pushPanel).toContain("Review push");
    expect(pushPanel).toContain("private");
    expect(pushPanel).toContain("public");
    expect(pushPanel).toContain(
      "This changes the active brain stack. Review it, then confirm.",
    );

    const sharePanel = renderToString(<BrainStackPanel caps={[{ name: "brain_share" }]} />);
    expect(sharePanel).toContain("Review share");
    expect(sharePanel).toContain("Share an insight");
    expect(sharePanel).toContain("Source agent (optional)");
    expect(sharePanel).toContain("Tags (optional, comma separated)");
    expect(sharePanel).toContain(
      "This shares an insight with matching agents. Review it, then confirm.",
    );

    const geoPanel = renderToString(
      <BrainStackPanel caps={[{ name: "brain_geo_store" }]} />,
    );
    expect(geoPanel).toContain("Review geometry store");
    expect(geoPanel).toContain("Data (JSON object)");
    expect(geoPanel).toContain(
      "This stores geometry data in the selected brain. Review it, then confirm.",
    );

    const endPanel = renderToString(
      <BrainStackPanel caps={[{ name: "brain_evolution_end" }]} />,
    );
    expect(endPanel).toContain("Review evolution end");
    expect(endPanel).toContain(
      "This ends the current evolution session and returns its summary. Review it, then confirm.",
    );
  });

  it("shows non-operators only door read-class tools and gates write-class reads and writes", () => {
    mock.operatorSeat = false;
    const html = renderToString(<BrainStackPanel caps={ALL_BRAIN_STACK_TOOLS} />);
    expect(html).toContain("Brain stack and evolution actions need an operator seat");
    expect(html).toContain("Sign in with an admin account");
    expect(html).toContain("Read neuron state");
    expect(html).toContain("Check brain migration status");
    expect(html).toContain("List geometry storage for a brain");
    expect(html).toContain("Load geometry data by barcode");
    expect(html).toContain("Read evolution session status");
    expect(html).not.toContain("Read the brain stack");
    expect(html).not.toContain("Read current brain");
    expect(html).not.toContain("List brains with geometry storage");
    expect(html).not.toContain("Read evolution history");
    expect(html).not.toContain("Discover who knows a topic");
    expect(html).not.toContain("Read synapse connections");
    expect(html).not.toContain("Read connected concepts");
    expect(html).not.toContain("Switch the current brain");
    expect(html).not.toContain("Push a brain onto the stack");
    expect(html).not.toContain("Set attention score");
    expect(html).not.toContain("Link two brains or concepts");
    expect(html).not.toContain("Store geometry data");
    expect(html).not.toContain("Start an evolution session");
    expect(html).not.toContain("End the evolution session");
    expect(html).not.toContain("Review switch");

    const writeClassReadOnly = renderToString(
      <BrainStackPanel caps={[{ name: "brain_current", guestClass: "write" }]} />,
    );
    expect(writeClassReadOnly).toContain('data-testid="brain-stack-operator-gate"');
    expect(writeClassReadOnly).not.toContain("Read current brain");
    expect(writeClassReadOnly).not.toContain("<select");
  });

  it("shows the gate card when a non-operator only has write tools", () => {
    mock.operatorSeat = false;
    const html = renderToString(<BrainStackPanel caps={[{ name: "brain_switch" }]} />);
    expect(html).toContain("Brain stack and evolution actions need an operator seat");
    expect(html).not.toContain("Review switch");
    expect(html).not.toContain("Switch the current brain");
  });

  it("hides tools the door marks allowed:false", () => {
    const html = renderToString(
      <BrainStackPanel
        caps={[
          { name: "brain_stack", allowed: false },
          { name: "brain_current", allowed: true },
        ]}
      />,
    );
    expect(html).toContain("Read current brain");
    expect(html).not.toContain('<option value="stack"');
  });
});
