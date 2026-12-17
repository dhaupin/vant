import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: [
    { name: "vant_remote_listProviders", guestClass: "write", allowed: true },
    { name: "vant_connector_list", guestClass: "read", allowed: true },
    { name: "vant_sync_status", guestClass: "read", allowed: true },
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

const { default: Connections, ConnectionsCards, rowsFrom } = await import(
  "../src/modules/connections"
);

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.tools = [
    { name: "vant_remote_listProviders", guestClass: "write", allowed: true },
    { name: "vant_connector_list", guestClass: "read", allowed: true },
    { name: "vant_sync_status", guestClass: "read", allowed: true },
  ];
});

describe("connections page", () => {
  it("parses provider and connector rows without inventing data", () => {
    expect(rowsFrom({ providers: ["gh", { id: "r2" }, ""] }, "providers")).toEqual([
      "gh",
      '{"id":"r2"}',
    ]);
    expect(rowsFrom({ providers: "bad" }, "providers")).toBeNull();
    expect(rowsFrom(["a"], "connectors")).toEqual(["a"]);
  });

  it("reads the real provider map as names and never echoes config fields", () => {
    expect(
      rowsFrom(
        {
          providers: {
            github: { name: "github", config: { token: "secret" } },
            gitlab: { type: "gitlab" },
            selfhosted: null,
          },
        },
        "providers",
      ),
    ).toEqual(["github", "gitlab", "selfhosted"]);
    expect(rowsFrom({ providers: {} }, "providers")).toEqual([]);
    expect(rowsFrom({ result: { providers: { github: "GitHub" } } }, "providers")).toEqual([
      "GitHub",
    ]);
    expect(
      JSON.stringify(
        rowsFrom({ providers: { github: { name: "github", token: "secret" } } }, "providers"),
      ),
    ).not.toContain("secret");
  });

  it("renders populated read cards and honest empty cards", () => {
    const html = plain(
      renderToString(
        <ConnectionsCards
          providersState={{ s: "ok", data: ["github"] }}
          connectorsState={{ s: "ok", data: ["slack"] }}
          syncState={{ s: "ok", data: { enabled: true, providerCount: 2 } }}
          onRetry={() => undefined}
        />,
      ),
    );
    expect(html).toContain("Remote providers");
    expect(html).toContain("github");
    expect(html).toContain("Connectors");
    expect(html).toContain("slack");
    expect(html).toContain("Sync enabled. Provider count: 2.");

    const empty = plain(
      renderToString(
        <ConnectionsCards
          providersState={{ s: "ok", data: [] }}
          connectorsState={{ s: "ok", data: [] }}
          syncState={{ s: "ok", data: { enabled: true, providerCount: 0 } }}
          onRetry={() => undefined}
        />,
      ),
    );
    expect(empty).toContain("No remote providers reported.");
    expect(empty).toContain("No connectors reported.");
    expect(empty).toContain("No sync providers configured on this pod.");
  });

  it("shows operator loading cards and gates write-class provider reads for guests", () => {
    const operator = plain(renderToString(<Connections />));
    expect(operator).toContain("Connections");
    expect(operator).toContain('data-testid="connections-providers-loading"');
    expect(operator).toContain("Connection and sync writes stay on the Tools explorer");
    expect(operator).not.toContain('data-testid="connections-guest-note"');

    mock.operatorSeat = false;
    const guest = plain(renderToString(<Connections />));
    expect(guest).toContain('data-testid="connections-guest-note"');
    expect(guest).toContain("Guest seat");
    expect(guest).toContain('data-testid="connections-providers-locked"');
    expect(guest).toContain("vant_remote_listProviders needs an operator seat.");
    expect(guest).toContain("It is not a read-class guest action.");
    expect(guest).not.toContain('data-testid="connections-connectors-locked"');
    expect(guest).not.toContain('data-testid="connections-sync-locked"');
  });

  it("shows a refusal card for tools the door marks allowed:false", () => {
    mock.tools = [
      { name: "vant_remote_listProviders", guestClass: "write", allowed: false },
      { name: "vant_connector_list", guestClass: "read", allowed: false },
      { name: "vant_sync_status", guestClass: "read", allowed: true },
    ];
    const html = plain(renderToString(<Connections />));
    expect(html).toContain('data-testid="connections-providers-refused"');
    expect(html).toContain("The pod refuses vant_remote_listProviders for this seat.");
    expect(html).toContain('data-testid="connections-connectors-refused"');
    expect(html).not.toContain('data-testid="connections-sync-refused"');
  });

  it("shows the tools-query error state", () => {
    mock.doorOpen = false;
    const html = plain(renderToString(<Connections />));
    expect(html).toContain("Not connected");
    expect(html).toContain("read connections");
  });
});
