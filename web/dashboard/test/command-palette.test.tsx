import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  tools: [
    { name: "vant_audit_list", description: "Read the pod audit ledger", guestClass: "read", allowed: true },
    { name: "work_assign", description: "Assign a work order", guestClass: "write", allowed: true },
    { name: "guest_issue", description: "Issue a guest token", guestClass: "admin", allowed: false },
  ],
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useToolsQuery: () => ({
      isSuccess: true,
      isPending: false,
      isError: false,
      data: { tools: mock.tools },
      refetch: vi.fn(),
    }),
  };
});

const {
  CommandPalette,
  PaletteResults,
  buildPaletteEntries,
  filterPaletteEntries,
  seatLabelForTiers,
  toolPermissionLabel,
} = await import("../src/frame/CommandPalette");

const plain = (html: string) => html.replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");

describe("command palette helpers", () => {
  it("labels page seats and tool permissions plainly", () => {
    expect(seatLabelForTiers(["O", "H", "A", "S"])).toBe("All seats");
    expect(seatLabelForTiers(["H", "S"])).toBe("Seats: human, service");
    expect(toolPermissionLabel({ name: "a", guestClass: "read" })).toContain("Read-class guest");
    expect(toolPermissionLabel({ name: "b", guestClass: "write" })).toContain("Operator seat required");
    expect(toolPermissionLabel({ name: "c", guestClass: "admin" })).toContain("Admin operator seat");
    expect(toolPermissionLabel({ name: "d", allowed: false })).toContain("Refused");
    expect(toolPermissionLabel({ name: "e" })).toContain("checked by the pod");
  });

  it("builds page, action, and tool entries with route and permission", () => {
    const entries = buildPaletteEntries(mock.tools);
    const workbench = entries.find((entry) => entry.id === "page:workbench");
    expect(workbench).toMatchObject({ kind: "page", title: "Workbench", route: "/workbench" });
    expect(workbench?.permission).toBe("All seats");

    const tools = entries.find((entry) => entry.id === "page:tools");
    expect(tools?.route).toBe("/tools");

    const action = entries.find((entry) => entry.id === "action:workbench");
    expect(action).toMatchObject({ kind: "action", route: "/workbench" });

    expect(entries.find((entry) => entry.id === "action:onboarding")).toMatchObject({
      kind: "action",
      title: "Open Connect page",
      route: "/onboarding",
    });
    expect(entries.find((entry) => entry.id === "action:status")).toMatchObject({
      kind: "action",
      title: "Check pod status",
      route: "/status",
    });
    expect(entries.find((entry) => entry.id === "action:tour")).toMatchObject({
      kind: "action",
      title: "Replay live board tour",
      route: "/?tour=1",
    });

    const tool = entries.find((entry) => entry.id === "tool:work_assign");
    expect(tool).toMatchObject({
      kind: "tool",
      title: "work_assign",
      detail: "Assign a work order",
      route: "/tools#work_assign",
    });
    expect(tool?.permission).toContain("Operator seat required");
    expect(entries.some((entry) => entry.title === "guest_issue")).toBe(true);
  });

  it("filters by title, detail, route, or permission across every token", () => {
    const entries = buildPaletteEntries(mock.tools);
    expect(filterPaletteEntries(entries, "workbench").some((entry) => entry.id === "action:workbench")).toBe(true);
    expect(filterPaletteEntries(entries, "ledger").some((entry) => entry.id === "tool:vant_audit_list")).toBe(true);
    expect(filterPaletteEntries(entries, "/tools#work_assign").map((entry) => entry.id)).toEqual([
      "tool:work_assign",
    ]);
    expect(filterPaletteEntries(entries, "operator settings").map((entry) => entry.id)).toContain(
      "action:settings",
    );
    expect(filterPaletteEntries(entries, "replay tour").map((entry) => entry.id)).toContain(
      "action:tour",
    );
    expect(filterPaletteEntries(entries, "connect page").map((entry) => entry.id)).toContain(
      "action:onboarding",
    );
    expect(filterPaletteEntries(entries, "zzz-no-match")).toEqual([]);
    expect(filterPaletteEntries(entries, "   ")).toHaveLength(entries.length);
  });
});

describe("command palette rendering", () => {
  it("renders the closed search button and searchable results with route and permission", () => {
    const closed = plain(renderToString(<CommandPalette />));
    expect(closed).toContain('data-testid="command-palette-open"');
    expect(closed).toContain("Ctrl K");
    expect(closed).not.toContain('data-testid="command-palette-dialog"');

    const entries = buildPaletteEntries(mock.tools);
    const results = filterPaletteEntries(entries, "workbench");
    const html = plain(renderToString(<PaletteResults results={results} property="local" />));
    expect(html).toContain('data-testid="command-palette-results"');
    expect(html).toContain('data-testid="command-palette-item-page"');
    expect(html).toContain("/workbench");
    expect(html).toContain("Needs: All seats");

    const toolHtml = plain(renderToString(<PaletteResults results={filterPaletteEntries(entries, "work_assign")} />));
    expect(toolHtml).toContain("work_assign");
    expect(toolHtml).toContain("/tools#work_assign");
    expect(toolHtml).toContain("Needs: Operator seat required to run on /tools");
  });

  it("shows an honest no-match state and keeps the property in result links", () => {
    const empty = plain(renderToString(<PaletteResults results={[]} />));
    expect(empty).toContain('data-testid="command-palette-empty"');
    expect(empty).toContain("No pages, actions, or tools match");

    const entries = buildPaletteEntries(mock.tools);
    const workbench = entries.filter((entry) => entry.id === "page:workbench");
    const withProperty = plain(renderToString(<PaletteResults results={workbench} property="site-a" />));
    expect(withProperty).toContain('href="/workbench?p=site-a"');
  });
});
