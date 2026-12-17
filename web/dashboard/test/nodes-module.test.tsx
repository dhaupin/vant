import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";

/**
 * Nodes & mesh module pins: real node/mesh/sync data normalization,
 * honest absent-tool and unconfigured-bus states, tool dedupe, search
 * filtering, and safe server rendering of every modular section.
 */

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => true,
    useOperatorSeat: () => true,
    useToolsQuery: () => ({
      isPending: false,
      isError: false,
      isSuccess: true,
      isFetching: false,
      data: {
        tools: [
          { name: "nodes_list", description: "List known peer nodes", guestClass: "read" },
          { name: "agora_nodes", description: "List crew-bus peers", guestClass: "write" },
          { name: "agora_sync_status", description: "Sync surface status", guestClass: "read" },
          { name: "nodes_probe", description: "Extra node probe", guestClass: "write" },
          { name: "registry_stats", description: "Extra registry stats", guestClass: "write" },
          { name: "agent_list", description: "Unrelated tool", guestClass: "read" },
        ],
      },
      refetch: vi.fn(),
    }),
  };
});

const {
  default: Nodes,
  normalizeNodes,
  nodeStats,
  nodeAddress,
  normalizePeers,
  normalizeSelf,
  normalizeSyncStatus,
  normalizeProperties,
  filterBySearch,
  remainingMeshTools,
  healthSummary,
  failureOf,
  InstanceSection,
  NodeRegistrySection,
  MeshSection,
  SyncSection,
} = await import("../src/modules/nodes");

describe("node normalization, stats, and addresses", () => {
  it("normalizes valid node rows and tolerates malformed input", () => {
    const nodes = normalizeNodes({
      nodes: [
        { id: "n1", name: "alpha", status: "ALIVE", host: "10.0.0.1", port: 4000 },
        { name: "beta", status: "joining", host: "", port: "4001" },
        { id: "n3", status: "dead" }, // no name: skipped
        null,
        "junk",
      ],
    });
    expect(nodes).toEqual([
      { id: "n1", name: "alpha", status: "alive", host: "10.0.0.1", port: 4000 },
      { id: "beta", name: "beta", status: "joining", host: null, port: "4001" },
    ]);
    expect(normalizeNodes(null)).toEqual([]);
    expect(normalizeNodes({ nodes: "not-an-array" })).toEqual([]);
    expect(normalizeNodes([{ id: "only-id", name: "Only" }])).toEqual([
      { id: "only-id", name: "Only", status: null, host: null, port: null },
    ]);
  });

  it("computes total/alive/joining/dead and leaves unknown statuses out of named buckets", () => {
    const nodes = normalizeNodes([
      { id: "a", name: "a", status: "alive" },
      { id: "b", name: "b", status: "alive" },
      { id: "c", name: "c", status: "joining" },
      { id: "d", name: "d", status: "dead" },
      { id: "e", name: "e" },
    ]);
    expect(nodeStats(nodes)).toEqual({ total: 5, alive: 2, joining: 1, dead: 1 });
    expect(nodeStats([])).toEqual({ total: 0, alive: 0, joining: 0, dead: 0 });
  });

  it("formats only reported address fields and never invents host or port", () => {
    expect(nodeAddress({ host: "127.0.0.1", port: 4100 })).toBe("127.0.0.1:4100");
    expect(nodeAddress({ host: "node.local", port: null })).toBe("node.local");
    expect(nodeAddress({ host: null, port: 4100 })).toBe("port 4100");
    expect(nodeAddress({ host: null, port: null })).toBeNull();
  });
});

describe("mesh self and peers normalization", () => {
  it("normalizes self identity with honest booleans and nulls", () => {
    expect(
      normalizeSelf({
        self: { name: "alpha", agentId: "agent-1", configured: true, listening: false },
      }),
    ).toEqual({ name: "alpha", agentId: "agent-1", configured: true, listening: false });
    expect(normalizeSelf(null)).toEqual({
      name: null,
      agentId: null,
      configured: false,
      listening: false,
    });
  });

  it("normalizes string-name peers and object peers, deduping and skipping junk", () => {
    const peers = normalizePeers({
      peers: [
        "beta",
        " beta ",
        "",
        { name: "gamma", id: "g1", url: "http://gamma:4000", status: "alive", pinned: true },
        { name: "delta", address: "http://delta:4000", status: "joining" },
        { id: "id-only", url: "http://id-only:4000" },
        { nothing: true },
        null,
      ],
    });
    expect(peers.map((p) => p.name)).toEqual(["beta", "gamma", "delta", "id-only"]);
    expect(peers[0]).toMatchObject({ id: null, url: null, status: null, pinned: null });
    expect(peers[1]).toMatchObject({
      id: "g1",
      url: "http://gamma:4000",
      status: "alive",
      pinned: true,
    });
    expect(peers[2]).toMatchObject({ id: null, url: "http://delta:4000", status: "joining", pinned: null });
    expect(normalizePeers({ peers: [] })).toEqual([]);
    expect(normalizePeers(undefined)).toEqual([]);
  });
});

describe("sync status, properties, health, failure, filter, and tool dedupe helpers", () => {
  it("normalizes sync status buses and keeps missing fields as null", () => {
    expect(
      normalizeSyncStatus({
        installedBuses: 1,
        buses: [
          { bus: "primary", name: "alpha", agentId: "a1", configured: true, listening: true, peers: 2 },
          { bus: "secondary", name: null, agentId: null, configured: false, listening: false, peers: 0 },
        ],
        pending: 3,
        msgPending: 1,
      }),
    ).toEqual({
      installedBuses: 1,
      buses: [
        { bus: "primary", name: "alpha", agentId: "a1", configured: true, listening: true, peers: 2 },
        { bus: "secondary", name: null, agentId: null, configured: false, listening: false, peers: 0 },
      ],
      pending: 3,
      msgPending: 1,
    });
    expect(normalizeSyncStatus(undefined)).toEqual({
      installedBuses: null,
      buses: [],
      pending: null,
      msgPending: null,
    });
  });

  it("normalizes the attached-property registry and rejects invalid ids", () => {
    expect(
      normalizeProperties({
        properties: [
          { id: "local", name: "Local pod" },
          { id: "eu-west", name: "" },
          { id: "Bad ID", name: "Bad" },
          { id: "local", name: "Duplicate" },
        ],
      }),
    ).toEqual([
      { id: "local", name: "Local pod" },
      { id: "eu-west", name: "eu-west" },
    ]);
    expect(normalizeProperties(null)).toEqual([]);
  });

  it("summarizes health answers without greenwashing unknown shapes", () => {
    expect(healthSummary({ ok: true }).tone).toBe("ok");
    expect(healthSummary({ ok: false }).tone).toBe("warn");
    expect(healthSummary({ status: "ok" }).tone).toBe("ok");
    expect(healthSummary({ status: "degraded" }).tone).toBe("warn");
    expect(healthSummary({ status: "odd" }).tone).toBe("unknown");
    expect(healthSummary({}).tone).toBe("unknown");
    expect(healthSummary(null).tone).toBe("unknown");
  });

  it("detects returned refusal objects without mistaking normal results for failures", () => {
    expect(failureOf({ error: "denied", code: "E_FORBIDDEN" })).toEqual({
      message: "denied",
      code: "E_FORBIDDEN",
    });
    expect(failureOf({ code: "E_ONLY_CODE" })).toEqual({
      message: "the pod returned an error code without a message",
      code: "E_ONLY_CODE",
    });
    expect(failureOf({ nodes: [] })).toBeNull();
    expect(failureOf(null)).toBeNull();
    expect(failureOf([])).toBeNull();
  });

  it("filters case-insensitively and returns the original list when the query is blank", () => {
    const items = [{ name: "Alpha" }, { name: "beta" }];
    expect(filterBySearch(items, " ALP ", (x) => x.name)).toEqual([items[0]]);
    expect(filterBySearch(items, "", (x) => x.name)).toBe(items);
  });

  it("keeps only remaining mesh tools and removes the three dedicated panels", () => {
    const tools = [
      { name: "nodes_list" },
      { name: "agora_nodes" },
      { name: "agora_sync_status" },
      { name: "nodes_probe" },
      { name: "node_ping" },
      { name: "mesh_scan" },
      { name: "registry_stats" },
      { name: "agora_vote" },
      { name: "agent_list" },
    ];
    expect(remainingMeshTools(tools).map((t) => t.name)).toEqual([
      "nodes_probe",
      "node_ping",
      "mesh_scan",
      "registry_stats",
    ]);
  });
});

describe("presentational sections", () => {
  it("shows real node cards plus stats and honest missing address text", () => {
    const data = normalizeNodes({
      nodes: [
        { id: "n1", name: "alpha", status: "alive", host: "10.0.0.1", port: 4000 },
        { id: "n2", name: "beta", status: "joining" },
        { id: "n3", name: "gamma", status: "dead", host: "10.0.0.3", port: 4001 },
      ],
    });
    const html = renderToString(<NodeRegistrySection state={{ s: "ok", data }} />);
    expect(html).toContain("Node registry");
    expect(html).toContain("alpha");
    expect(html).toContain("10.0.0.1:4000");
    expect(html).toContain("beta");
    expect(html).toContain("address not reported");
    expect(html).toContain("alive");
    expect(html).toContain("joining");
    expect(html).toContain("dead");
    expect(html).toContain("3 nodes");
  });

  it("shows honest absent-tool and returned-refusal states", () => {
    const absentNode = renderToString(
      <NodeRegistrySection state={{ s: "absent", tool: "nodes_list" }} />,
    );
    expect(absentNode).toContain("Node list is not available");
    expect(absentNode).toContain("nodes_list");
    expect(absentNode).not.toContain("No registered nodes");

    const absentMesh = renderToString(
      <MeshSection state={{ s: "absent", tool: "agora_nodes" }} />,
    );
    expect(absentMesh).toContain("Crew bus is not available");
    expect(absentMesh).toContain("agora_nodes");

    const absentSync = renderToString(
      <SyncSection state={{ s: "absent", tool: "agora_sync_status" }} />,
    );
    expect(absentSync).toContain("Sync status is not available");
    expect(absentSync).toContain("agora_sync_status");

    const refused = renderToString(
      <NodeRegistrySection state={{ s: "down", err: { message: "denied", code: "E_FORBIDDEN" } }} />,
    );
    expect(refused).toContain("Refused by the pod (E_FORBIDDEN)");
    expect(refused).toContain("denied");
  });

  it("states an unconfigured crew bus honestly and renders name-only peers without invented fields", () => {
    const html = renderToString(
      <MeshSection
        state={{
          s: "ok",
          data: {
            self: normalizeSelf({
              self: { name: "alpha", agentId: "a1", configured: false, listening: false },
            }),
            peers: normalizePeers({ peers: ["beta"] }),
          },
        }}
      />,
    );
    expect(html).toContain('data-testid="mesh-unconfigured"');
    expect(html).toContain("Crew bus is not configured");
    expect(html).toContain("not listening");
    expect(html).toContain("alpha");
    expect(html).toContain("a1");
    expect(html).toContain("beta");
    expect(html).toContain("1 peer");
    expect(html).toContain("Only peer names");
  });

  it("renders only the peer fields that actually exist for object peers", () => {
    const html = renderToString(
      <MeshSection
        state={{
          s: "ok",
          data: {
            self: { name: "alpha", agentId: "a1", configured: true, listening: true },
            peers: [
              {
                key: "gamma|http://gamma:4000",
                name: "gamma",
                id: "g1",
                url: "http://gamma:4000",
                status: "alive",
                pinned: true,
              },
            ],
          },
        }}
      />,
    );
    expect(html).toContain("gamma");
    expect(html).toContain("g1");
    expect(html).toContain("http://gamma:4000");
    expect(html).toContain("alive");
    expect(html).toContain("pinned");
    expect(html).not.toContain("Only peer names");
  });

  it("renders sync buses and an honest empty-dispatcher state", () => {
    const loaded = renderToString(
      <SyncSection
        state={{
          s: "ok",
          data: normalizeSyncStatus({
            installedBuses: 1,
            buses: [
              {
                bus: "primary",
                name: "alpha",
                agentId: "a1",
                configured: true,
                listening: true,
                peers: 2,
              },
            ],
            pending: 1,
            msgPending: 0,
          }),
        }}
      />,
    );
    expect(loaded).toContain("Agora sync");
    expect(loaded).toContain("Installed buses");
    expect(loaded).toContain("Pending pulls");
    expect(loaded).toContain("Pending message pushes");
    expect(loaded).toContain("alpha");
    expect(loaded).toContain("primary");
    expect(loaded).toContain("a1");

    const empty = renderToString(
      <SyncSection
        state={{
          s: "ok",
          data: normalizeSyncStatus({ installedBuses: 0, buses: [], pending: 0, msgPending: 0 }),
        }}
      />,
    );
    expect(empty).toContain("No sync buses installed");
  });

  it("renders the active instance, attached property list, and honest health states", () => {
    const ok = renderToString(
      <InstanceSection
        activeProperty="local"
        propsState={{
          s: "ok",
          data: normalizeProperties({
            properties: [
              { id: "local", name: "Local pod" },
              { id: "eu", name: "EU pod" },
            ],
          }),
        }}
        healthState={{ s: "ok", data: { ok: true, status: "ok" } }}
      />,
    );
    expect(ok).toContain("Active instance");
    expect(ok).toContain("Local pod");
    expect(ok).toContain("EU pod");
    expect(ok).toContain("Healthy");
    expect(ok).toContain("Full health answer");

    const down = renderToString(
      <InstanceSection
        activeProperty="local"
        propsState={{ s: "ok", data: [] }}
        healthState={{ s: "down", err: new ApiError("unreachable", "network") }}
      />,
    );
    expect(down).toContain("not reachable");
    expect(down).toContain("unreachable");
  });
});

describe("Nodes default page", () => {
  it("renders the heading, all section landmarks, and only remaining mesh tools as call panels", () => {
    const html = renderToString(<Nodes />);
    expect(html).toContain("Nodes &amp; mesh");
    expect(html).toContain('data-testid="instance-card"');
    expect(html).toContain('data-testid="node-registry"');
    expect(html).toContain('data-testid="crew-bus-mesh"');
    expect(html).toContain('data-testid="sync-status"');
    expect(html).toContain('data-testid="other-mesh-tools"');
    expect(html).toContain("nodes_probe");
    expect(html).toContain("registry_stats");
    expect(html).not.toContain(">nodes_list</summary>");
    expect(html).not.toContain(">agora_nodes</summary>");
    expect(html).not.toContain(">agora_sync_status</summary>");
    expect(html).not.toContain("agent_list");
  });
});
