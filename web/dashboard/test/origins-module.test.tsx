import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Origins pins: the page is operator-seat gated, and the four pod answers
 * are read without inventing fields. The world read keeps its honest
 * no-session shape, and malformed answers become an error state.
 */

const mock = vi.hoisted(() => ({ operatorSeat: true }));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => true,
  useOperatorSeat: () => mock.operatorSeat,
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

const {
  default: Origins,
  formatUptime,
  parseBootStatus,
  parseSuccessionInfo,
  parseUniverseStatus,
  parseWorldStatus,
} = await import("../src/modules/origins");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.operatorSeat = true;
});

describe("origins page gate", () => {
  it("shows a plain admin notice and no controls for a guest seat", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Origins />));
    expect(html).toContain("Origins need admin access");
    expect(html).toContain("bind an operator seat");
    expect(html).not.toContain("Refreshing");
    expect(html).not.toContain("Raw answer");
  });

  it("renders the four origin cards for an operator seat", () => {
    const html = plain(renderToString(<Origins />));
    expect(html).toContain("Origins");
    expect(html).toContain("Boot");
    expect(html).toContain("Universe");
    expect(html).toContain("World session");
    expect(html).toContain("Succession");
    expect(html).toContain("Refreshing");
    expect(html).toContain("Eras");
    expect(html).toContain("Brains");
    expect(html).toContain("Trust");
    expect(html).not.toContain("Origins need admin access");
  });
});

describe("origins parsers", () => {
  it("reads boot state and layer names", () => {
    expect(
      parseBootStatus({
        initialized: true,
        taskId: "default",
        layers: ["sudo", { name: "sandbox" }, { layer: "qos" }, null],
        error: null,
        uptime: 65000,
      }),
    ).toEqual({
      initialized: true,
      taskId: "default",
      layers: ["sudo", "sandbox", "qos"],
      error: null,
      uptime: 65000,
    });
    expect(parseBootStatus({ initialized: false })).toMatchObject({
      initialized: false,
      layers: [],
      uptime: 0,
    });
    expect(parseBootStatus({ layers: [] })).toBeNull();
    expect(parseBootStatus(null)).toBeNull();
  });

  it("reads the universe source, world, and fingerprint", () => {
    expect(
      parseUniverseStatus({
        ok: true,
        universeSource: "default",
        defaultWorld: "vant",
        fingerprint: "abc123",
      }),
    ).toEqual({ source: "default", world: "vant", fingerprint: "abc123" });
    expect(parseUniverseStatus({ universeSource: "default" })).toBeNull();
  });

  it("keeps the world no-session answer separate from an open session", () => {
    expect(parseWorldStatus({ ok: false, reason: "world: no session" })).toEqual({
      open: false,
      reason: "world: no session",
    });
    expect(
      parseWorldStatus({
        ok: true,
        door: "http://127.0.0.1:9000",
        principal: "agent-1",
        cursor: 4,
        turns: 2,
        acts: 1,
        refusals: 0,
        connected: true,
      }),
    ).toEqual({
      open: true,
      door: "http://127.0.0.1:9000",
      principal: "agent-1",
      cursor: 4,
      turns: 2,
      acts: 1,
      refusals: 0,
      connected: true,
    });
    expect(parseWorldStatus({ ok: false })).toBeNull();
    expect(parseWorldStatus({ ok: true, turns: "two" })).toMatchObject({
      open: true,
      turns: 0,
    });
  });

  it("reads succession and formats the previous brain", () => {
    expect(
      parseSuccessionInfo({
        trustLevel: "medium",
        currentVersion: "0.8.6",
        previousBrain: { name: "vant" },
      }),
    ).toEqual({
      trustLevel: "medium",
      currentVersion: "0.8.6",
      previousBrain: "vant",
    });
    expect(parseSuccessionInfo({ trustLevel: "high", previousBrain: "old" })).toEqual({
      trustLevel: "high",
      currentVersion: null,
      previousBrain: "old",
    });
    expect(parseSuccessionInfo({ currentVersion: "0.8.6" })).toBeNull();
  });

  it("formats uptime in plain units", () => {
    expect(formatUptime(0)).toBe("0s");
    expect(formatUptime(65000)).toBe("1m 5s");
    expect(formatUptime(3661000)).toBe("1h 1m 1s");
  });
});
