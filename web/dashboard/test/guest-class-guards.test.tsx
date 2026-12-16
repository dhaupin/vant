import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Guest-class guard pins for the remaining dashboard modules: non-operator
 * guests see only read-class tools, write-class reads fail closed, and
 * write/admin forms are replaced by an operator gate.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: false,
  tools: [] as Array<{ name: string; guestClass?: string; allowed?: boolean; description?: string }>,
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
      isFetching: false,
      data: { tools: mock.tools },
      refetch: vi.fn(),
    }),
  };
});

const { default: Brains } = await import("../src/modules/brains");
const { default: Organizations } = await import("../src/modules/organizations");
const { default: Consensus } = await import("../src/modules/consensus");
const { default: Nodes } = await import("../src/modules/nodes");
const { default: Chat } = await import("../src/modules/chat");
const { default: Audit } = await import("../src/modules/audit");
const { default: Nature } = await import("../src/modules/nature");
const { default: Config } = await import("../src/modules/config");
const { default: Pairing } = await import("../src/modules/pairing");
const { default: Work } = await import("../src/modules/work");
const { default: Status } = await import("../src/modules/status");
const { default: Carriers } = await import("../src/modules/carriers");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = false;
  mock.tools = [];
});

describe("guestClass guards across dashboard modules", () => {
  it("Brains root hides write-class corpus, search, and address reads from guests", () => {
    mock.tools = [
      { name: "brain_corpus", guestClass: "write" },
      { name: "brain_list", guestClass: "read" },
      { name: "vant_search_semantic", guestClass: "write" },
      { name: "vant_search", guestClass: "read" },
      { name: "vant_geometry_recall", guestClass: "write" },
    ];
    const corpus = plain(renderToString(<Brains initialTab="corpus" />));
    expect(corpus).toContain("Refresh notes");
    expect(corpus).not.toContain("cannot list notes");

    const search = plain(renderToString(<Brains initialTab="search" />));
    expect(search).toContain("Search your notes");
    expect(search).not.toContain("cannot search notes");

    const ids = plain(renderToString(<Brains initialTab="ids" />));
    expect(ids).toContain("cannot use address actions");
  });

  it("Brains root fails closed when only write-class reads are offered", () => {
    mock.tools = [
      { name: "brain_corpus", guestClass: "write" },
      { name: "vant_search_semantic", guestClass: "write" },
      { name: "vant_geometry_recall", guestClass: "write" },
    ];
    expect(plain(renderToString(<Brains initialTab="corpus" />))).toContain("cannot list notes");
    expect(plain(renderToString(<Brains initialTab="search" />))).toContain("cannot search notes");
    expect(plain(renderToString(<Brains initialTab="ids" />))).toContain("cannot use address actions");
  });

  it("Organizations gates all teams actions for guests", () => {
    mock.tools = [
      { name: "teams_listOrgs", guestClass: "admin" },
      { name: "teams_getOrg", guestClass: "write" },
      { name: "teams_createOrg", guestClass: "admin" },
    ];
    const html = plain(renderToString(<Organizations />));
    expect(html).toContain('data-testid="org-operator-gate"');
    expect(html).toContain("Organizations need an operator seat");
    expect(html).not.toContain("Create organization");
  });

  it("Consensus gates create and vote controls for guests", () => {
    mock.tools = [
      { name: "consensus_list", guestClass: "read" },
      { name: "consensus_get", guestClass: "read" },
      { name: "consensus_create", guestClass: "write" },
      { name: "consensus_vote", guestClass: "write" },
      { name: "consensus_tally", guestClass: "write" },
    ];
    const html = plain(renderToString(<Consensus />));
    expect(html).toContain('data-testid="consensus-operator-gate"');
    expect(html).not.toContain('data-testid="consensus-create-form"');
  });

  it("Nodes keeps read-class node and sync reads but gates mesh writes", () => {
    mock.tools = [
      { name: "nodes_list", guestClass: "read" },
      { name: "agora_nodes", guestClass: "write" },
      { name: "agora_sync_status", guestClass: "read" },
      { name: "nodes_probe", guestClass: "write" },
    ];
    const html = plain(renderToString(<Nodes />));
    expect(html).toContain('data-testid="node-registry"');
    expect(html).toContain('data-testid="sync-status"');
    expect(html).toContain('data-testid="mesh-operator-gate"');
    expect(html).toContain("Crew bus needs an operator seat");
    expect(html).not.toContain('data-testid="other-mesh-tools"');
    expect(html).not.toContain("nodes_probe");
  });

  it("Chat fails closed when msg_list is write-class", () => {
    mock.tools = [
      { name: "msg_list", guestClass: "write" },
      { name: "msg_send", guestClass: "write" },
    ];
    const html = plain(renderToString(<Chat />));
    expect(html).toContain("cannot read chat messages");
  });

  it("Audit hides a write-class ledger reader from guests", () => {
    mock.tools = [
      { name: "vant_audit_list", guestClass: "write" },
      { name: "vant_audit_log", guestClass: "write" },
    ];
    const html = plain(renderToString(<Audit />));
    expect(html).toContain("No pod audit reader available");
    expect(html).not.toContain("Pod audit ledger");
    expect(html).not.toContain("More audit actions");
  });

  it("Nature keeps read-class status reads and gates actions for guests", () => {
    mock.tools = [
      { name: "nature_status", guestClass: "read" },
      { name: "leisure_status", guestClass: "read" },
      { name: "tempo_status", guestClass: "read" },
      { name: "tempo_receipts", guestClass: "read" },
      { name: "consciousness_status", guestClass: "read" },
      { name: "nature_flick", guestClass: "admin" },
    ];
    const html = plain(renderToString(<Nature />));
    expect(html).toContain("Flywheel");
    expect(html).toContain("Nature controls need an operator seat");
    expect(html).not.toContain("Review flick");
  });

  it("Config reads safe settings only when vant_config_get is read-class", () => {
    mock.tools = [{ name: "vant_config_get", guestClass: "write" }];
    expect(plain(renderToString(<Config />))).toContain('data-testid="config-safe-unavailable"');

    mock.tools = [{ name: "vant_config_get", guestClass: "read" }];
    expect(plain(renderToString(<Config />))).toContain('data-testid="config-safe-panel"');
  });

  it("Pairing gates both voucher writes for guests", () => {
    mock.tools = [
      { name: "pairing_voucher_generate", guestClass: "write" },
      { name: "pairing_voucher_redeem", guestClass: "write" },
    ];
    const html = plain(renderToString(<Pairing />));
    expect(html).toContain('data-testid="pairing-operator-gate"');
    expect(html).not.toContain("Redeem a voucher");
    expect(html).not.toContain("Create pairing voucher");
  });

  it("Work gates work_assign for guests", () => {
    mock.tools = [{ name: "work_assign", guestClass: "write" }];
    const html = plain(renderToString(<Work />));
    expect(html).toContain('data-testid="work-operator-gate"');
    expect(html).not.toContain("Assign work");
  });

  it("Status gates the admin safety scan for guests", () => {
    const html = plain(renderToString(<Status />));
    expect(html).toContain('data-testid="status-pipeline-gate"');
    expect(html).not.toContain("Entry points");
  });

  it("Carriers gates stamp and share writes for guests", () => {
    mock.tools = [
      { name: "carrier_lane_list", guestClass: "read" },
      { name: "traveler_list", guestClass: "read" },
      { name: "traveler_status", guestClass: "read" },
      { name: "traveler_stamp", guestClass: "write" },
      { name: "carrier_encode", guestClass: "write" },
      { name: "traveler_audit", guestClass: "write" },
    ];
    const html = plain(renderToString(<Carriers />));
    expect(html).toContain('data-testid="carriers-stamp-gate"');
    expect(html).toContain('data-testid="carriers-share-gate"');
    expect(html).not.toContain("Build share preview");
  });
});
