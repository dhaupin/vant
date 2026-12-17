import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Config module pins: the dashboard shows only a fixed non-secret read-only
 * list, states that writes stay on the pod host, and renders no dead action
 * panels for config get/set.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<string | { name: string; guestClass?: string; allowed?: boolean }>,
  doorOpen: true,
  pending: false,
  operatorSeat: true,
}));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isSuccess: !mock.pending,
    isPending: mock.pending,
    isError: false,
    data: mock.pending
      ? undefined
      : { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
    refetch: vi.fn(),
  }),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

const { default: Config, SAFE_SETTINGS, formatConfigValue } = await import(
  "../src/modules/config"
);

beforeEach(() => {
  mock.tools = ["vant_config_get", "vant_config_set"];
  mock.doorOpen = true;
  mock.pending = false;
  mock.operatorSeat = true;
});

describe("config module safe reads", () => {
  it("uses only safe non-secret keys", () => {
    const keys = SAFE_SETTINGS.map((setting) => setting.key);
    expect(keys).toEqual([
      "server.port",
      "mcp.port",
      "mcp.requireKey",
      "log.level",
      "storage.type",
      "agents.maxAgents",
      "market.skillsEnabled",
      "msg.encrypted",
      "escrow.dailyCap",
      "escrow.defaultBudget",
    ]);
    expect(keys.every((key) => !/token|apikey|secret|gatekey|channelkey|path/i.test(key))).toBe(true);
    expect(keys).not.toContain("relay.gateKey");
    expect(keys).not.toContain("relay.channelKey");
    expect(keys).not.toContain("storage.path");
  });

  it("formats plain values for the read-only panel", () => {
    expect(formatConfigValue(null)).toBe("Not set");
    expect(formatConfigValue(undefined)).toBe("Not set");
    expect(formatConfigValue("")).toBe("Not set");
    expect(formatConfigValue(true)).toBe("On");
    expect(formatConfigValue(false)).toBe("Off");
    expect(formatConfigValue("true")).toBe("On");
    expect(formatConfigValue("false")).toBe("Off");
    expect(formatConfigValue(3456)).toBe("3456");
    expect(formatConfigValue("info")).toBe("info");
  });

  it("shows the host-only note and safe read panel instead of dead action panels", () => {
    const html = renderToString(<Config />);
    expect(html).toContain('data-testid="config-actions"');
    expect(html).toContain('data-testid="config-host-only"');
    expect(html).toContain("Changes stay on the pod host");
    expect(html).toContain("vant config set");
    expect(html).toContain('data-testid="config-safe-panel"');
    expect(html).toContain("Safe settings to read");
    expect(html).not.toContain("Settings actions");
    expect(html).not.toContain("Run action");
    expect(html).not.toContain('data-testid="config-safe-unavailable"');
  });

  it("explains when safe reads are unavailable without bringing back actions", () => {
    mock.tools = [];
    const html = renderToString(<Config />);
    expect(html).toContain('data-testid="config-host-only"');
    expect(html).toContain('data-testid="config-safe-unavailable"');
    expect(html).toContain("vant config get");
    expect(html).not.toContain('data-testid="config-safe-panel"');
    expect(html).not.toContain("Run action");
  });

  it("keeps config writes host-only even when vant_config_set is listed", () => {
    mock.tools = ["vant_config_set"];
    const html = renderToString(<Config />);
    expect(html).toContain("Changes stay on the pod host");
    expect(html).toContain('data-testid="config-safe-unavailable"');
    expect(html).not.toContain("Run action");
    expect(html).not.toContain("Save setting");
  });

  it("keeps safe reads for a read-class guest and hides them for write-class or refused tools", () => {
    mock.operatorSeat = false;
    mock.tools = [{ name: "vant_config_get", guestClass: "read" }];
    const guest = renderToString(<Config />);
    expect(guest).toContain('data-testid="config-safe-panel"');
    expect(guest).not.toContain('data-testid="config-safe-unavailable"');

    mock.tools = [{ name: "vant_config_get", guestClass: "write" }];
    const writeGuest = renderToString(<Config />);
    expect(writeGuest).toContain('data-testid="config-safe-unavailable"');
    expect(writeGuest).not.toContain('data-testid="config-safe-panel"');

    mock.operatorSeat = true;
    mock.tools = [{ name: "vant_config_get", guestClass: "read", allowed: false }];
    const refused = renderToString(<Config />);
    expect(refused).toContain('data-testid="config-safe-unavailable"');
    expect(refused).not.toContain('data-testid="config-safe-panel"');
  });

  it("keeps the disconnected state honest", () => {
    mock.doorOpen = false;
    const html = renderToString(<Config />);
    expect(html).toContain("Not connected");
    expect(html).toContain("Sign in to view pod settings.");
  });
});
