import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Security module pins: defensive parsing for the five pod reads, honest
 * refusal/absent/empty states, security-event filtering, and server rendering
 * of every card and the page shell.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<string | { name: string; allowed?: boolean; guestClass?: string }>,
  doorOpen: true,
  operatorSeat: true,
  pending: false,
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

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");
const {
  default: Security,
  PipelineCard,
  GuestsCard,
  EventsCard,
  NodesCard,
  PeersCard,
  SecurityBody,
  unwrapResult,
  refusalOf,
  cardProblem,
  readPipelineReport,
  normalizeGuests,
  guestStatus,
  summarizeGuests,
  readGuestRoster,
  parseTime,
  securityAuditEntries,
  isSecurityEvent,
  formatTime,
  normalizeSecurityNodes,
  summarizeNodes,
  formatNodeAddress,
  readNodeRoster,
  normalizeSecurityPeers,
  normalizePeerSelf,
  readPeerRoster,
  AccessPosture,
  POSTURE_TOOL_NAMES,
  formatUptime,
  readSandboxStatus,
  readFrameworkStatus,
  readSudoTasks,
  readSudoScopes,
  readSudoLayer,
  readHabitatPosture,
  buildSudoArgs,
  runSudoAction,
  SUDO_ACTIONS,
} = await import("../src/modules/security");

const ALL_TOOLS = [
  "security_pipeline_report",
  "guest_list",
  "vant_audit_list",
  "nodes_list",
  "agora_nodes",
  "vant_sandbox_status",
  "vant_framework_status",
  "vant_sudo_listTasks",
  "vant_sudo_getScopes",
  "vant_sudo_getLayerStatus",
  "vant_habitat_status",
];

beforeEach(() => {
  mock.tools = [...ALL_TOOLS];
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.pending = false;
  vi.mocked(api.exec).mockReset();
});

const NOW = Date.parse("2026-12-15T12:00:00.000Z");

describe("security parsing helpers", () => {
  it("unwraps result envelopes and reads returned refusals", () => {
    expect(unwrapResult({ result: { ok: true } })).toEqual({ ok: true });
    expect(unwrapResult({ result: { result: { guests: [] } } })).toEqual({ guests: [] });
    expect(unwrapResult({ result: undefined })).toEqual({ result: undefined });
    expect(unwrapResult(7)).toBe(7);
    expect(refusalOf({ error: "Denied", code: "E_NOPE" })).toEqual({
      message: "Denied",
      code: "E_NOPE",
    });
    expect(refusalOf({ result: { error: "Nope" } })).toEqual({ message: "Nope" });
    expect(refusalOf({ ok: false })).toEqual({ message: "The pod said no to this request." });
    expect(refusalOf({ guests: [] })).toBeNull();
    expect(refusalOf({ reason: "not allowed" })).toEqual({ message: "not allowed" });
    expect(cardProblem({ error: "bad", code: "E_BAD" })).toEqual({
      message: "bad",
      code: "E_BAD",
    });
    expect(cardProblem(new Error("boom"))).toEqual({ message: "boom" });
    expect(cardProblem(undefined)).toEqual({ message: "The pod did not answer." });
  });

  it("reads the pipeline scan shape and derives missing counts honestly", () => {
    const read = readPipelineReport({
      result: {
        v: 1,
        generatedAt: "2026-12-15T10:00:00.000Z",
        scanned: 6,
        modules: [
          { name: "mcp", role: "entry", wired: ["sandbox", "vaf", "gate"], readable: true },
          { name: "a", role: "helper", wired: ["sandbox", "vaf"], readable: true },
          { name: "b", role: "helper", wired: [], readable: true },
          { name: "c", role: "helper", wired: ["qos"], readable: false },
          { bad: true },
        ],
        entryPoints: { scanned: 1, gated: 1, unwired: [] },
        helpers: { scanned: 3, gated: 2, unwired: ["b"] },
        unwired: ["b"],
        exempt: ["b.test"],
      },
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.report.scanned).toBe(6);
    expect(read.report.entryPoints).toEqual({ scanned: 1, gated: 1, unwired: [] });
    expect(read.report.helpers).toEqual({ scanned: 3, gated: 2, unwired: ["b"] });
    expect(read.report.unwired).toEqual(["b"]);
    expect(read.report.exempt).toEqual(["b.test"]);
    expect(read.report.generatedAt).toBe("2026-12-15T10:00:00.000Z");
    expect(read.report.modules.map((m) => m.name)).toEqual(["mcp", "a", "b", "c"]);
    expect(read.report.modules[0].role).toBe("entry");
    expect(read.report.modules[1].role).toBe("helper");

    const derived = readPipelineReport({
      scanned: 3,
      modules: [{ name: "a", wired: ["sandbox"] }, { name: "b" }],
      exempt: ["x"],
    });
    expect(derived.ok).toBe(true);
    if (derived.ok) {
      expect(derived.report.unwired).toEqual(["b"]);
      expect(derived.report.scanned).toBe(3);
      expect(derived.report.entryPoints).toEqual({ scanned: 0, gated: 0, unwired: [] });
      expect(derived.report.helpers).toEqual({ scanned: 2, gated: 1, unwired: ["b"] });
    }

    const fallbackScan = readPipelineReport({
      modules: [{ name: "a", wired: ["sandbox"] }],
      exempt: ["x"],
    });
    expect(fallbackScan.ok).toBe(true);
    if (fallbackScan.ok) expect(fallbackScan.report.scanned).toBe(2);
  });

  it("refuses malformed or refused pipeline answers", () => {
    expect(readPipelineReport({ error: "Admin only", code: "E_FORBIDDEN" })).toEqual({
      ok: false,
      error: "Admin only",
      code: "E_FORBIDDEN",
    });
    expect(readPipelineReport({ nope: true })).toEqual({
      ok: false,
      error: "The pod returned no pipeline report.",
    });
    expect(readPipelineReport(null)).toEqual({
      ok: false,
      error: "The pod returned no pipeline report.",
    });
  });

  it("normalizes guests, statuses, and role counts at a fixed time", () => {
    const guests = normalizeGuests({
      guests: [
        {
          id: "g1",
          name: "Alice",
          role: "human",
          trustLevel: "medium",
          tools: ["canRead", "canRead", "canWrite"],
          createdAt: 100,
          expiresAt: NOW + 5000,
          lastSeenAt: NOW - 5000,
        },
        {
          id: "g2",
          name: "Bob",
          role: "observer",
          trustLevel: "low",
          tools: null,
          revokedAt: NOW - 1000,
        },
        { id: "g3", name: "Old", role: "agent", expiresAt: NOW - 5000 },
        { name: "NameOnly", role: "human" },
        { id: "g1", name: "Duplicate" },
        null,
        "junk",
      ],
    });
    expect(guests.map((g) => g.id)).toEqual(["g1", "g2", "g3", "NameOnly"]);
    expect(guests[0]).toMatchObject({
      name: "Alice",
      role: "human",
      trustLevel: "medium",
      tools: ["canRead", "canWrite"],
      revoked: false,
      expiresAt: NOW + 5000,
      lastSeenAt: NOW - 5000,
    });
    expect(guests[1]).toMatchObject({ revoked: true, tools: null });
    expect(guests[3]).toMatchObject({ name: "NameOnly", role: "human" });

    expect(guestStatus(guests[0], NOW)).toBe("active");
    expect(guestStatus(guests[1], NOW)).toBe("revoked");
    expect(guestStatus(guests[2], NOW)).toBe("expired");
    expect(summarizeGuests(guests, NOW)).toEqual({
      total: 4,
      active: 2,
      revoked: 1,
      expired: 1,
      byRole: [
        { role: "agent", count: 1 },
        { role: "human", count: 2 },
        { role: "observer", count: 1 },
      ],
    });
    expect(parseTime("1700000000000")).toBe(1700000000000);
    expect(parseTime("not a time")).toBeNull();
  });

  it("reads guest list shapes and rejects errors or wrong shapes", () => {
    const ok = readGuestRoster({ result: { guests: [{ id: "g1", name: "Alice" }] } });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.guests[0].id).toBe("g1");
    expect(readGuestRoster([{ id: "g2", name: "Bob" }])).toMatchObject({
      ok: true,
      guests: [{ id: "g2", name: "Bob" }],
    });
    expect(readGuestRoster({ error: "E_GUEST_ADMIN: admin only", code: "E_GUEST_ADMIN" })).toEqual({
      ok: false,
      error: "E_GUEST_ADMIN: admin only",
      code: "E_GUEST_ADMIN",
    });
    expect(readGuestRoster({ guests: "nope" })).toEqual({
      ok: false,
      error: "The pod returned no guest list.",
    });
    expect(readGuestRoster(null)).toEqual({
      ok: false,
      error: "The pod returned no guest list.",
    });
  });

  it("filters security-related audit events newest-first and bounds the list", () => {
    const entries = [
      { timestamp: "2026-12-15T10:00:00.000Z", action: "forum.post", data: { topic: "hi" } },
      { timestamp: "2026-12-15T11:00:00.000Z", action: "security_pipeline_report", data: {} },
      {
        timestamp: "2026-12-15T12:00:00.000Z",
        action: "tool.refused",
        data: { code: "E_FORBIDDEN" },
      },
      { timestamp: "2026-12-15T09:00:00.000Z", action: "guest.issued", data: { name: "x" } },
    ];
    const read = securityAuditEntries({ count: 4, entries }, 2);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.result.total).toBe(4);
    expect(read.result.matched).toBe(3);
    expect(read.result.entries.map((e) => e.action)).toEqual([
      "tool.refused",
      "security_pipeline_report",
    ]);
    expect(isSecurityEvent({ at: null, timestamp: null, action: "deploy", data: null, seq: null, hash: null })).toBe(false);
    expect(
      isSecurityEvent({
        at: null,
        timestamp: null,
        action: "other",
        data: { msg: "auth token rejected" },
        seq: null,
        hash: null,
      }),
    ).toBe(true);
    expect(formatTime(null)).toBe("time unknown");
    expect(formatTime(NOW)).toBe("2026-12-15T12:00:00.000Z");
  });

  it("rejects refused or malformed audit ledgers", () => {
    expect(securityAuditEntries({ error: "boom", code: "E_AUDIT" })).toEqual({
      ok: false,
      error: "boom",
      code: "E_AUDIT",
    });
    expect(securityAuditEntries({ nothing: true })).toEqual({
      ok: false,
      error: "the pod returned no audit ledger shape (expected { count, entries })",
    });
  });

  it("normalizes nodes, counts, peers, and self with honest fallbacks", () => {
    const nodes = normalizeSecurityNodes({
      nodes: [
        { id: "n1", name: "alpha", status: "ALIVE", host: "10.0.0.1", port: 4000 },
        { name: "beta", status: "joining", host: "", port: "4001" },
        { id: "n3", status: "dead" },
        { id: "n1", name: "duplicate" },
        null,
      ],
    });
    expect(nodes).toEqual([
      { id: "n1", name: "alpha", status: "alive", host: "10.0.0.1", port: 4000 },
      { id: "beta", name: "beta", status: "joining", host: null, port: "4001" },
    ]);
    expect(summarizeNodes(nodes)).toEqual({ total: 2, alive: 1, joining: 1, dead: 0 });
    expect(formatNodeAddress({ host: "127.0.0.1", port: 4100 })).toBe("127.0.0.1:4100");
    expect(formatNodeAddress({ host: "node.local", port: null })).toBe("node.local");
    expect(formatNodeAddress({ host: null, port: 4100 })).toBe("port 4100");
    expect(formatNodeAddress({ host: null, port: null })).toBeNull();

    const peers = normalizeSecurityPeers({
      self: { name: "alpha", agentId: "agent-1", configured: true, listening: true },
      peers: [
        "beta",
        " beta ",
        { name: "gamma", id: "g1", url: "http://gamma:4000", status: "ALIVE", pinned: true },
        { name: "delta", address: "http://delta:4000", status: "joining" },
        { id: "id-only", url: "http://id-only:4000" },
        { nothing: true },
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
    expect(normalizePeerSelf({ self: { name: "alpha", configured: true } })).toEqual({
      name: "alpha",
      agentId: null,
      configured: true,
      listening: false,
    });
    expect(normalizePeerSelf({ peers: [] })).toBeNull();
    expect(normalizePeerSelf(null)).toBeNull();

    const read = readPeerRoster({
      result: { self: { name: "alpha" }, peers: ["beta"] },
    });
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.roster.peers.map((p) => p.name)).toEqual(["beta"]);
    expect(readNodeRoster({ error: "Denied", code: "E_NOPE" })).toEqual({
      ok: false,
      error: "Denied",
      code: "E_NOPE",
    });
    expect(readNodeRoster({ nodes: "bad" })).toEqual({
      ok: false,
      error: "The pod returned no node list.",
    });
    expect(readPeerRoster({})).toEqual({
      ok: false,
      error: "The pod returned no mesh peer list.",
    });
  });
});

describe("security cards rendering", () => {
  it("renders pipeline counts, outside names, and exempt names", () => {
    const html = renderToString(
      <PipelineCard
        state={{
          s: "ok",
          data: {
            scanned: 5,
            entryPoints: { scanned: 2, gated: 1, unwired: ["custom-door"] },
            helpers: { scanned: 2, gated: 1, unwired: ["b"] },
            unwired: ["custom-door", "b"],
            exempt: ["b.test"],
            generatedAt: null,
            modules: [
              { name: "mcp", role: "entry", wired: ["sandbox"], readable: true },
              { name: "custom-door", role: "entry", wired: [], readable: true },
              { name: "a", role: "helper", wired: ["gate"], readable: true },
              { name: "b", role: "helper", wired: [], readable: true },
            ],
          },
        }}
      />,
    );
    expect(html).toContain("Pipeline checks");
    expect(html).toContain("Entry points checked");
    expect(html).toContain("Helpers checked");
    expect(html).toMatch(/>1\/2</);
    expect(html).toContain('data-testid="security-pipeline-entry-unwired"');
    expect(html).toContain('data-testid="security-pipeline-helper-unwired"');
    expect(html).toMatch(/Show (?:<!-- -->)?1(?:<!-- -->)? entry point(?:<!-- -->)? without safety checks/);
    expect(html).toMatch(/custom-door(?:<!-- -->)?\.<\/p>/);
    expect(html).toMatch(/Show (?:<!-- -->)?1(?:<!-- -->)? helper(?:<!-- -->)? without safety checks/);
    expect(html).toMatch(/>b(?:<!-- -->)?\.<\/p>/);
    expect(html).toContain("The scan looks for direct imports of sandbox, vaf, qos, or escrow, and");
    expect(html).toContain("calls to the shared gate helper.");
    expect(html).toContain("helpers are shared modules that run inside the pod.");
    expect(html).not.toContain("Modules without checks: custom-door, b.");
    expect(html).toMatch(/Exempt by choice: (?:<!-- -->)?b\.test(?:<!-- -->)?\./);
    expect(html).toContain("security_pipeline_report");

    const clean = renderToString(
      <PipelineCard
        state={{
          s: "ok",
          data: {
            scanned: 3,
            entryPoints: { scanned: 1, gated: 1, unwired: [] },
            helpers: { scanned: 2, gated: 2, unwired: [] },
            unwired: [],
            exempt: [],
            generatedAt: null,
            modules: [
              { name: "mcp", role: "entry", wired: ["sandbox"], readable: true },
              { name: "a", role: "helper", wired: ["gate"], readable: true },
              { name: "b", role: "helper", wired: ["vaf"], readable: true },
            ],
          },
        }}
      />,
    );
    expect(clean).toContain("Every checked module has checks.");
  });

  it("renders guests with status, role counts, and capability truth", () => {
    const html = renderToString(
      <GuestsCard
        now={NOW}
        state={{
          s: "ok",
          data: [
            {
              id: "g1",
              name: "Alice",
              role: "human",
              trustLevel: "medium",
              scopeOwner: "team:alpha",
              tools: ["canRead", "canWrite"],
              revoked: false,
              expiresAt: NOW + 5000,
              lastSeenAt: null,
            },
            {
              id: "g2",
              name: "Bob",
              role: "observer",
              trustLevel: null,
              scopeOwner: null,
              tools: null,
              revoked: true,
              expiresAt: null,
              lastSeenAt: null,
            },
          ],
        }}
      />,
    );
    expect(html).toMatch(/Total: (?:<!-- -->)?2/);
    expect(html).toMatch(/Active: (?:<!-- -->)?1/);
    expect(html).toMatch(/Revoked: (?:<!-- -->)?1/);
    expect(html).toContain("Roles:");
    expect(html).toContain("human 1");
    expect(html).toContain("observer 1");
    expect(html).toContain("Alice");
    expect(html).toContain("Role:");
    expect(html).toContain("canRead");
    expect(html).toMatch(/Scope: (?:<!-- -->)?team:alpha/);
    expect(html).toContain("Revoked");
    expect(html).toContain("No permission list returned.");
  });

  it("renders events and empty event states", () => {
    const okHtml = renderToString(
      <EventsCard
        state={{
          s: "ok",
          data: {
            total: 10,
            matched: 1,
            entries: [
              {
                at: NOW,
                timestamp: "2026-12-15T12:00:00.000Z",
                action: "tool.refused",
                data: { code: "E_FORBIDDEN" },
                seq: 4,
                hash: "abc",
              },
            ],
          },
        }}
      />,
    );
    expect(okHtml).toMatch(/Audit log total: (?:<!-- -->)?10/);
    expect(okHtml).toMatch(/Security events: (?:<!-- -->)?1/);
    expect(okHtml).toContain("tool.refused");
    expect(okHtml).toContain("E_FORBIDDEN");

    const emptyHtml = renderToString(
      <EventsCard state={{ s: "ok", data: { total: 4, matched: 0, entries: [] } }} />,
    );
    expect(emptyHtml).toContain("No recent security events");
    const emptyLedger = renderToString(
      <EventsCard state={{ s: "ok", data: { total: 0, matched: 0, entries: [] } }} />,
    );
    expect(emptyLedger).toContain("The audit log is empty");
  });

  it("renders nodes and peers with empty states", () => {
    const nodesHtml = renderToString(
      <NodesCard
        state={{
          s: "ok",
          data: [
            { id: "n1", name: "alpha", status: "alive", host: "10.0.0.1", port: 4000 },
            { id: "n2", name: "beta", status: "dead", host: null, port: null },
          ],
        }}
      />,
    );
    expect(nodesHtml).toContain("alive");
    expect(nodesHtml).toContain("dead");
    expect(nodesHtml).toContain("alpha");
    expect(nodesHtml).toContain("10.0.0.1:4000");

    const peersHtml = renderToString(
      <PeersCard
        state={{
          s: "ok",
          data: {
            self: { name: "alpha", agentId: "agent-1", configured: true, listening: true },
            peers: [
              {
                key: "beta",
                name: "beta",
                id: "b1",
                url: "http://beta:4000",
                status: "alive",
                pinned: true,
              },
            ],
          },
        }}
      />,
    );
    expect(peersHtml).toMatch(/This node: (?:<!-- -->)?alpha/);
    expect(peersHtml).toContain("listening");
    expect(peersHtml).toContain("beta");
    expect(peersHtml).toContain("Pinned");

    const emptyNodes = renderToString(<NodesCard state={{ s: "ok", data: [] }} />);
    expect(emptyNodes).toContain("No nodes registered");
    const emptyPeers = renderToString(
      <PeersCard state={{ s: "ok", data: { self: null, peers: [] } }} />,
    );
    expect(emptyPeers).toContain("No mesh peers");
  });

  it("renders honest loading, absent, and refusal states on each card", () => {
    const loading = renderToString(<PipelineCard state={{ s: "loading" }} />);
    expect(loading).toContain("data-skeleton");
    const absent = renderToString(<GuestsCard state={{ s: "absent", tool: "guest_list" }} />);
    expect(absent).toContain("This section is not available");
    expect(absent).toContain('You cannot use <span class="font-mono">guest_list</span>');
    const refused = renderToString(
      <EventsCard
        state={{ s: "down", problem: { message: "Admin only", code: "E_FORBIDDEN" } }}
        onRetry={() => undefined}
      />,
    );
    expect(refused).toContain("This section could not load");
    expect(refused).toContain("Admin only");
    expect(refused).toContain("E_FORBIDDEN");
    expect(refused).not.toContain("Try again");
    const transient = renderToString(
      <EventsCard
        state={{ s: "down", problem: { message: "Pod busy", status: 500 } }}
        onRetry={() => undefined}
      />,
    );
    expect(transient).toContain("Try again");
    const offline = renderToString(
      <NodesCard state={{ s: "down", problem: { message: "unreachable", network: true } }} />,
    );
    expect(offline).toContain("Not connected");
    const missingPeer = renderToString(
      <PeersCard state={{ s: "absent", tool: "agora_nodes" }} />,
    );
    expect(missingPeer).toContain("This section is not available");
    expect(missingPeer).toContain('You cannot use <span class="font-mono">agora_nodes</span>');
  });
});

describe("security posture", () => {
  it("parses the real sandbox, framework, sudo, and habitat shapes", () => {
    expect(
      readSandboxStatus({ active: 2, reads: 10, writes: 3, uptime: 65000 }),
    ).toMatchObject({ active: 2, reads: 10, writes: 3, uptimeMs: 65000 });
    expect(formatUptime(65000)).toBe("1 minute");
    expect(formatUptime(3600000)).toBe("1 hour");
    expect(formatUptime(null)).toBe("not reported");

    expect(
      readFrameworkStatus({
        status: { agent: "vant", version: "0.8.6", enabled: true, brain: "vant", mcp: { tools: 358 }, config: "dev" },
      }),
    ).toMatchObject({ agent: "vant", version: "0.8.6", enabled: true, brain: "vant", mcpTools: 358, configMode: "dev" });

    expect(
      readSudoTasks({ tasks: [{ id: "default", scopes: ["read", "write"], level: 3, history: 2 }] }),
    ).toMatchObject({ tasks: [{ id: "default", scopes: ["read", "write"], level: 3, history: 2 }] });
    expect(readSudoScopes({ scopes: ["read", "write"] })).toMatchObject({ scopes: ["read", "write"] });
    expect(readSudoLayer({ name: "Sudo", type: "sudo", enabled: true })).toMatchObject({
      name: "Sudo",
      type: "sudo",
      enabled: true,
    });

    expect(
      readHabitatPosture({
        workspaces: [{ id: "main", name: "Main" }, "second"],
        currentWorkspace: "main",
        boundaries: 2,
        contexts: 1,
        inputs: 3,
      }),
    ).toMatchObject({
      workspaceCount: 2,
      workspaceNames: ["Main", "second"],
      currentWorkspace: "main",
      boundaryCount: 2,
      contextCount: 1,
      inputCount: 3,
    });
  });

  it("rejects malformed posture answers instead of inventing fields", () => {
    expect(readSandboxStatus({ nope: true })).toBeNull();
    expect(readFrameworkStatus({ status: { nope: true } })).toBeNull();
    expect(readSudoTasks({ nope: [] })).toBeNull();
    expect(readSudoScopes({ nope: [] })).toBeNull();
    expect(readSudoLayer({ nope: true })).toBeNull();
    expect(readHabitatPosture({ nope: true })).toBeNull();
  });

  it("shows the admin note and no posture controls for a guest seat", () => {
    mock.operatorSeat = false;
    const html = renderToString(<Security />);
    expect(html).toContain("Access posture");
    expect(html).toContain("Admin access is needed to read sandbox, sudo, and habitat status");
    expect(html).not.toContain('data-testid="security-sandbox"');
    expect(html).not.toContain('data-testid="security-posture-refresh"');
  });

  it("gates write-class mesh peers for a guest and keeps read-class cards", () => {
    mock.operatorSeat = false;
    mock.tools = [
      { name: "vant_audit_list", guestClass: "read" },
      { name: "nodes_list", guestClass: "read" },
      { name: "agora_nodes", guestClass: "write" },
    ];
    const html = renderToString(<Security />);
    expect(html).toContain("Recent security events");
    expect(html).toContain("Registered nodes");
    expect(html).toContain("Mesh peers");
    expect(html).toContain("Admin access is needed to read mesh peers");
    expect(html).not.toContain('You cannot use <span class="font-mono">agora_nodes</span>');
    expect(html).not.toContain("No mesh peers");
  });

  it("renders the posture cards for an operator seat", () => {
    const html = renderToString(
      <AccessPosture caps={[...POSTURE_TOOL_NAMES]} operatorSeat={true} />,
    );
    expect(html).toContain("Access posture");
    expect(html).toContain('data-testid="security-sandbox"');
    expect(html).toContain('data-testid="security-framework"');
    expect(html).toContain('data-testid="security-sudo"');
    expect(html).toContain('data-testid="security-habitat"');
    expect(html).toContain("Request validation, rate limits, and rules have no read action");
  });
});

describe("Security page shell", () => {
  it("renders the title, intro, and all cards when tools are listed", () => {
    const html = renderToString(<Security />);
    expect(html).toContain("Security");
    expect(html).toContain("Pipeline checks");
    expect(html).toContain("Guests");
    expect(html).toContain("Recent security events");
    expect(html).toContain("Registered nodes");
    expect(html).toContain("Mesh peers");
    expect(html).toContain('data-testid="security-pipeline"');
  });

  it("renders all cards absent when no tools are exposed", () => {
    mock.tools = [];
    const html = renderToString(<Security />);
    expect(html).toContain("This account cannot use any security sections on this pod.");
    expect(html).toContain('You cannot use <span class="font-mono">security_pipeline_report</span>');
    expect(html).toContain('You cannot use <span class="font-mono">agora_nodes</span>');
  });

  it("renders the Not connected state when no identity is active", () => {
    mock.doorOpen = false;
    const html = renderToString(<Security />);
    expect(html).toContain("Not connected");
    expect(html).toContain("No account is signed in yet");
  });

  it("renders the loading skeleton while the tool list is pending", () => {
    mock.pending = true;
    const html = renderToString(<Security />);
    expect(html).toContain("data-skeleton");
    expect(html).not.toContain("Pipeline checks");
  });

  it("SecurityBody marks absent tools without calling them", () => {
    const html = renderToString(<SecurityBody caps={["nodes_list"]} />);
    expect(html).toContain('data-testid="security-nodes"');
    expect(html).not.toContain('You cannot use <span class="font-mono">nodes_list</span>');
    expect(html).toContain('You cannot use <span class="font-mono">guest_list</span>');
    expect(html).toContain(
      'You cannot use <span class="font-mono">security_pipeline_report</span>',
    );
  });
});

describe("security C1 sudo controls", () => {
  it("builds exact canonical vant_sudo_* args", () => {
    expect(buildSudoArgs("createTask", { taskId: " task-1 ", scopes: "read, write" })).toEqual({
      ok: true,
      action: "createTask",
      tool: "vant_sudo_createTask",
      args: { taskId: "task-1", scopes: ["read", "write"] },
    });
    expect(buildSudoArgs("grant", { taskId: "task-1", scope: " write " })).toEqual({
      ok: true,
      action: "grant",
      tool: "vant_sudo_grant",
      args: { taskId: "task-1", scope: "write" },
    });
    expect(buildSudoArgs("revoke", { scope: "read" })).toEqual({
      ok: true,
      action: "revoke",
      tool: "vant_sudo_revoke",
      args: { scope: "read" },
    });
    expect(buildSudoArgs("escalate", { taskId: "task-1", scope: "exec", reason: "run test" })).toEqual({
      ok: true,
      action: "escalate",
      tool: "vant_sudo_escalate",
      args: { taskId: "task-1", scope: "exec", reason: "run test" },
    });
    expect(buildSudoArgs("can", { taskId: "task-1", scope: "read" })).toEqual({
      ok: true,
      action: "can",
      tool: "vant_sudo_can",
      args: { taskId: "task-1", scope: "read" },
    });
    expect(buildSudoArgs("getTask", {})).toEqual({
      ok: true,
      action: "getTask",
      tool: "vant_sudo_getTask",
      args: {},
    });
    expect(buildSudoArgs("suggest", { taskId: "task-1" })).toEqual({
      ok: true,
      action: "suggest",
      tool: "vant_sudo_suggest",
      args: { taskId: "task-1" },
    });
    expect(buildSudoArgs("grant", {})).toEqual({ ok: false, error: "Enter a permission scope." });
  });

  it("runs through exec and keeps typed refusals", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ allowed: true });
    const ok = await runSudoAction("can", { taskId: "task-1", scope: "read" });
    expect(api.exec).toHaveBeenCalledWith("vant_sudo_can", { taskId: "task-1", scope: "read" });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain('"allowed": true');

    vi.mocked(api.exec).mockResolvedValueOnce({ code: "E_SUDO", error: "denied" });
    const refused = await runSudoAction("grant", { taskId: "task-1", scope: "write" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_SUDO: denied");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("The pod refused this request: denied", "refused", 403, { code: "E_SUDO" }),
    );
    const thrown = await runSudoAction("grant", { taskId: "task-1", scope: "write" });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_SUDO: The pod refused this request: denied");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("The pod refused this request: denied", "refused", 403, { code: "E_OPERATOR_TOOL_DENIED" }),
    );
    const operatorDenied = await runSudoAction("grant", { taskId: "task-1", scope: "write" });
    expect(operatorDenied.bad).toBe(true);
    expect(operatorDenied.text).toContain("refused — E_OPERATOR_TOOL_DENIED");
    expect(operatorDenied.text).toContain("operator seat does not allow this tool");
  });

  it("renders the operator panel with confirmation and hides it for a guest seat", () => {
    expect(SUDO_ACTIONS.map((item) => item.tool)).toEqual([
      "vant_sudo_can",
      "vant_sudo_getTask",
      "vant_sudo_suggest",
      "vant_sudo_createTask",
      "vant_sudo_grant",
      "vant_sudo_revoke",
      "vant_sudo_escalate",
    ]);
    mock.tools = ["vant_sudo_createTask", "vant_sudo_grant"];
    mock.operatorSeat = true;
    const html = renderToString(<Security />);
    expect(html).toContain('data-testid="security-sudo-actions"');
    expect(html).toContain("Sudo actions");
    expect(html).toContain("vant_sudo_*");
    expect(html).toContain("Legacy");
    expect(html).toContain("sudo_*");
    expect(html).toContain("Review action");
    expect(html).toContain("This changes sudo permissions.");

    mock.operatorSeat = false;
    const hidden = renderToString(<Security />);
    expect(hidden).not.toContain('data-testid="security-sudo-actions"');
  });

  it("hides sudo actions the door marks refused", () => {
    mock.tools = [
      { name: "vant_sudo_createTask", allowed: false },
      { name: "vant_sudo_grant", allowed: true },
    ];
    mock.operatorSeat = true;
    const html = renderToString(<Security />);
    expect(html).toContain('data-testid="security-sudo-actions"');
    expect(html).not.toContain("Create a sudo task");
    expect(html).toContain("Grant a scope");
  });

  it("shows only seat-allowed sudo actions and points to the pod host CLI for changes", () => {
    mock.tools = [
      "vant_sudo_can",
      "vant_sudo_getTask",
      "vant_sudo_suggest",
      { name: "vant_sudo_createTask", allowed: false },
      { name: "vant_sudo_grant", allowed: false },
      { name: "vant_sudo_revoke", allowed: false },
      { name: "vant_sudo_escalate", allowed: false },
    ];
    mock.operatorSeat = true;
    const html = renderToString(<Security />);
    expect(html).toContain('data-testid="security-sudo-actions"');
    expect(html).toContain("Check if a task can use a scope");
    expect(html).not.toContain("Create a sudo task");
    expect(html).not.toContain("Grant a scope");
    expect(html).not.toContain("Review action");
    expect(html).not.toContain("This changes sudo permissions.");
    expect(html).toContain("not available to an operator seat");
    expect(html).toContain("use the pod host CLI for those changes");
  });
});
