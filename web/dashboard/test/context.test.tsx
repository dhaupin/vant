import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: [
    { name: "context_inspect", guestClass: "read", allowed: true },
    { name: "context_layers", guestClass: "write", allowed: true },
    { name: "vant_get_islands", guestClass: "write", allowed: true },
  ] as Array<{ name: string; guestClass?: string; allowed?: boolean }>,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => mock.doorOpen,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () => ({
      isSuccess: true,
      isPending: false,
      isError: false,
      error: null,
      data: { tools: mock.tools },
      refetch: vi.fn(),
    }),
  };
});

const {
  default: Context,
  ContextCards,
  contextSummary,
  islandsFrom,
  layersFrom,
} = await import("../src/modules/context");

const plain = (html: string) => html.replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.tools = [
    { name: "context_inspect", guestClass: "read", allowed: true },
    { name: "context_layers", guestClass: "write", allowed: true },
    { name: "vant_get_islands", guestClass: "write", allowed: true },
  ];
});

describe("context page", () => {
  it("parses layers, islands, and context inspect fields only when reported", () => {
    expect(layersFrom({ layers: ["static", "tools"] })).toEqual(["static", "tools"]);
    expect(layersFrom({ layers: "bad" })).toBeNull();
    expect(islandsFrom({ islands: [{ name: "notes" }] })).toEqual(["notes"]);
    expect(
      islandsFrom({
        islands: [
          {
            key: "identity",
            name: "Identity",
            type: "static",
            source: "corpus",
            triggers: [],
          },
          {
            key: "github",
            name: "GitHub",
            type: "lazy",
            source: "storage",
            triggers: ["github", "pr"],
          },
        ],
      }),
    ).toEqual([
      "Identity (static, from corpus)",
      "GitHub (lazy, from storage) · triggers: github, pr",
    ]);
    expect(islandsFrom({ islands: [{ name: "notes" }] })?.[0]).not.toContain("{");
    expect(contextSummary({ cached: true, tokens: 42, cacheStates: [] })).toBe(
      "cached: yes · tokens: 42 · cache states: 0",
    );
    expect(
      contextSummary({
        current: { brain: "vant", layers: ["static", "tools", 7], cacheValid: true, lastBuild: 123 },
        cacheStates: [{}],
      }),
    ).toBe("cached: yes · brain: vant · layers: static, tools · cache states: 1");
    expect(contextSummary({ current: null, cacheStates: [] })).toBe(
      "no current context · cache states: 0",
    );
    expect(contextSummary({})).toContain("no named fields");
    expect(contextSummary(null)).toBeNull();
  });

  it("renders populated context cards and honest empty lists", () => {
    const html = plain(
      renderToString(
        <ContextCards
          inspectState={{ s: "ok", data: "cached: yes · tokens: 42" }}
          layersState={{ s: "ok", data: ["static", "tools"] }}
          islandsState={{ s: "ok", data: ["notes"] }}
          onRetry={() => undefined}
        />,
      ),
    );
    expect(html).toContain("Context state");
    expect(html).toContain("cached: yes · tokens: 42");
    expect(html).toContain("static");
    expect(html).toContain("tools");
    expect(html).toContain("notes");

    const empty = plain(
      renderToString(
        <ContextCards
          inspectState={{ s: "ok", data: "no named fields" }}
          layersState={{ s: "ok", data: [] }}
          islandsState={{ s: "ok", data: [] }}
          onRetry={() => undefined}
        />,
      ),
    );
    expect(empty).toContain("No context layers reported.");
    expect(empty).toContain("No islands reported.");
  });

  it("shows operator loading cards and gates write-class context reads for guests", () => {
    const operator = plain(renderToString(<Context />));
    expect(operator).toContain("Context");
    expect(operator).toContain('data-testid="context-inspect-loading"');
    expect(operator).toContain("Context builds, refreshes, heartbeat controls");
    expect(operator).not.toContain('data-testid="context-guest-note"');

    mock.operatorSeat = false;
    const guest = plain(renderToString(<Context />));
    expect(guest).toContain('data-testid="context-guest-note"');
    expect(guest).toContain("Guest seat");
    expect(guest).toContain('data-testid="context-layers-locked"');
    expect(guest).toContain("context_layers needs an operator seat.");
    expect(guest).toContain("It is not a read-class guest action.");
    expect(guest).toContain('data-testid="context-islands-locked"');
    expect(guest).not.toContain('data-testid="context-inspect-locked"');
  });

  it("shows a refusal card for context tools the door marks allowed:false", () => {
    mock.tools = [
      { name: "context_inspect", guestClass: "read", allowed: false },
      { name: "context_layers", guestClass: "write", allowed: false },
      { name: "vant_get_islands", guestClass: "write", allowed: true },
    ];
    const html = plain(renderToString(<Context />));
    expect(html).toContain('data-testid="context-inspect-refused"');
    expect(html).toContain("The pod refuses context_inspect for this seat.");
    expect(html).toContain('data-testid="context-layers-refused"');
    expect(html).not.toContain('data-testid="context-islands-refused"');
  });

  it("shows the not-connected state", () => {
    mock.doorOpen = false;
    const html = plain(renderToString(<Context />));
    expect(html).toContain("Not connected");
    expect(html).toContain("read context");
  });
});
