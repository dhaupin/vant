import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";

/**
 * Agora page pins: real node/sync normalization, analytics only from reported
 * fields, operator-only remote actions with review/confirm, guest read-class
 * sync data with gates for write-class node/action surfaces, and tools-query
 * error handling.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  error: null as unknown,
  tools: [] as Array<{ name: string; guestClass?: string; allowed?: boolean }>,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => mock.doorOpen,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () =>
      mock.error
        ? {
            isSuccess: false,
            isPending: false,
            isError: true,
            isFetching: false,
            error: mock.error,
            data: undefined,
            refetch: vi.fn(),
          }
        : {
            isSuccess: true,
            isPending: false,
            isError: false,
            isFetching: false,
            data: { tools: mock.tools },
            refetch: vi.fn(),
          },
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");
const {
  default: Agora,
  normalizeAgoraPeers,
  agoraAnalytics,
  buildAgoraArgs,
  runAgoraAction,
  NodeMap,
  SyncPanel,
} = await import("../src/modules/agora");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

const ALL_TOOLS = [
  { name: "agora_nodes", guestClass: "write" },
  { name: "agora_sync_status", guestClass: "read" },
  { name: "agora_pull", guestClass: "write" },
  { name: "agora_push", guestClass: "write" },
  { name: "agora_vote", guestClass: "write" },
];

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.error = null;
  mock.tools = [...ALL_TOOLS];
  vi.mocked(api.exec).mockReset();
});

describe("Agora helpers", () => {
  it("normalizes peer rows and keeps missing fields null", () => {
    const peers = normalizeAgoraPeers({
      peers: [
        { name: "alpha", url: "http://alpha", status: "alive", reachable: true, lastSeen: 1000, pinned: true },
        "beta",
        { id: "gamma-id", url: "http://gamma" },
        null,
      ],
    });
    expect(peers.map((peer) => peer.name)).toEqual(["alpha", "beta", "gamma-id"]);
    expect(peers[0]).toMatchObject({
      url: "http://alpha",
      status: "alive",
      reachable: true,
      pinned: true,
    });
    expect(peers[0].lastSeen).toBe(new Date(1000).toISOString());
    expect(peers[1]).toMatchObject({ status: null, reachable: null, lastSeen: null });
    expect(peers[2]).toMatchObject({ url: "http://gamma", status: null });
  });

  it("reads analytics only from reported fields", () => {
    const analytics = agoraAnalytics(
      {
        self: { name: "self", agentId: "a1", configured: true, listening: true },
        peers: [{ name: "alpha" }, { name: "beta" }],
        totalVotes: 7,
      },
      {
        installedBuses: 1,
        buses: [],
        pending: 2,
        msgPending: 3,
        lastSyncAt: 5000,
        pullCount: 4,
        lastPush: "just now",
      },
    );
    expect(analytics).toMatchObject({
      knownNodes: 3,
      peers: 2,
      voteTotals: 7,
      pullActivity: "4",
      pushActivity: "just now",
      pending: 2,
      msgPending: 3,
    });
    expect(analytics.syncFreshness).toBe(new Date(5000).toISOString());

    const empty = agoraAnalytics(null, null);
    expect(empty).toMatchObject({
      knownNodes: null,
      syncFreshness: null,
      voteTotals: null,
      pullActivity: null,
      pushActivity: null,
    });
  });

  it("builds exact action args and omits an empty agentId", () => {
    expect(buildAgoraArgs("pull", { node: " alpha ", topic: " t1 ", outcome: "", agentId: "" })).toEqual({
      ok: true,
      args: { node: "alpha", topic: "t1" },
    });
    expect(
      buildAgoraArgs("vote", { node: "alpha", topic: "t1", outcome: " yes ", agentId: " agent-1 " }),
    ).toEqual({
      ok: true,
      args: { node: "alpha", topic: "t1", outcome: "yes", agentId: "agent-1" },
    });
    expect(buildAgoraArgs("vote", { node: "alpha", topic: "t1", outcome: "", agentId: "" }).ok).toBe(false);
    expect(buildAgoraArgs("push", { node: "", topic: "t1", outcome: "", agentId: "" }).ok).toBe(false);
  });

  it("treats pulled:false as a refusal and keeps thrown errors typed", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ pulled: false, reason: "timeout" });
    const refused = await runAgoraAction("pull", {
      node: "alpha",
      topic: "t1",
      outcome: "",
      agentId: "",
    });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("timeout");

    vi.mocked(api.exec).mockResolvedValueOnce({ pulled: true, merged: { adopted: 1 } });
    const ok = await runAgoraAction("pull", {
      node: "alpha",
      topic: "t1",
      outcome: "",
      agentId: "",
    });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain("pulled");

    vi.mocked(api.exec).mockRejectedValueOnce(new ApiError("E_BUS", "refused"));
    const thrown = await runAgoraAction("push", {
      node: "alpha",
      topic: "t1",
      outcome: "",
      agentId: "",
    });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("E_BUS");
  });
});

describe("Agora rendering", () => {
  it("renders the operator page with action forms and review buttons", () => {
    const html = plain(renderToString(<Agora />));
    expect(html).toContain("Agora");
    expect(html).toContain("Node map");
    expect(html).toContain("Sync state");
    expect(html).toContain("Analytics");
    expect(html).toContain("Known nodes");
    expect(html).toContain("Pull a topic");
    expect(html).toContain("Push a topic");
    expect(html).toContain("Vote on a peer topic");
    expect(html).toContain("Review pull");
    expect(html).not.toContain('data-testid="agora-operator-gate"');
  });

  it("gives a guest read-class sync data and gates node map and actions", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Agora />));
    expect(html).toContain('data-testid="agora-nodes-gate"');
    expect(html).toContain("Node map needs an operator seat");
    expect(html).toContain('data-testid="agora-operator-gate"');
    expect(html).toContain("Agora actions need an operator seat");
    expect(html).not.toContain("Pull a topic");
    expect(html).not.toContain("Review pull");
    expect(html).not.toContain('data-testid="agora-sync-gate"');
  });

  it("shows refusal notices when the pod refuses node and action tools", () => {
    mock.tools = ALL_TOOLS.map((tool) =>
      tool.name === "agora_nodes" ||
      (tool.name.startsWith("agora_") && tool.name !== "agora_sync_status")
        ? { ...tool, allowed: false }
        : tool,
    );
    const html = plain(renderToString(<Agora />));
    expect(html).toContain('data-testid="agora-nodes-refusal"');
    expect(html).toContain('data-testid="agora-actions-refusal"');
    expect(html).toContain("The pod refuses agora_nodes for this seat.");
    expect(html).toContain("The pod refuses agora_pull, agora_push, and agora_vote for this seat.");
    expect(html).not.toContain("This pod does not offer agora_pull");
  });

  it("shows a tools-query error instead of loading forever", () => {
    mock.error = new ApiError("unreachable", "network");
    const html = plain(renderToString(<Agora />));
    expect(html).toContain('data-testid="agora-tools-error"');
    expect(html).toContain("The dashboard cannot reach the pod");
    expect(html).not.toContain("data-skeleton");
  });

  it("renders populated node map rows and empty states", () => {
    const html = plain(
      renderToString(
        <NodeMap
          self={{ name: "self", agentId: "a1", configured: true, listening: true }}
          peers={[
            {
              key: "alpha|http://alpha",
              name: "alpha",
              id: null,
              url: "http://alpha",
              status: "alive",
              reachable: true,
              lastSeen: "2026-12-16T00:00:00.000Z",
              pinned: true,
            },
            {
              key: "beta|",
              name: "beta",
              id: null,
              url: null,
              status: null,
              reachable: null,
              lastSeen: null,
              pinned: null,
            },
          ]}
        />,
      ),
    );
    expect(html).toContain("self");
    expect(html).toContain("alpha");
    expect(html).toContain("Reachable");
    expect(html).toContain("last seen: 2026-12-16T00:00:00.000Z");
    expect(html).toContain("last seen: not reported");
    expect(html).toContain("pinned");

    const empty = plain(
      renderToString(
        <NodeMap
          self={{ name: null, agentId: null, configured: false, listening: false }}
          peers={[]}
        />,
      ),
    );
    expect(empty).toContain("No nodes reported");
  });

  it("renders sync buses and an honest empty sync state", () => {
    const html = plain(
      renderToString(
        <SyncPanel
          model={{
            installedBuses: 1,
            pending: 2,
            msgPending: 3,
            buses: [
              {
                bus: "default",
                name: "self",
                agentId: "a1",
                configured: true,
                listening: true,
                peers: 2,
              },
            ],
          }}
        />,
      ),
    );
    expect(html).toContain("Installed buses");
    expect(html).toContain("Pending syncs");
    expect(html).toContain("self");
    expect(html).toContain("Peers:");

    const empty = plain(
      renderToString(
        <SyncPanel model={{ installedBuses: 0, pending: 0, msgPending: 0, buses: [] }} />,
      ),
    );
    expect(empty).toContain("No sync buses reported");
  });
});
