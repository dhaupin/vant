import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Traveler ledger guestClass pins: read-labeled history/list tools stay
 * available to a guest, while the audit record is write-class at the guest
 * door and must be hidden or gated rather than offered as a dead button.
 */

const mock = vi.hoisted(() => ({
  operatorSeat: false,
  doorOpen: true,
  tools: [] as Array<{ name: string; allowed?: boolean; guestClass?: string }>,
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
      data: { tools: mock.tools },
      refetch: vi.fn(),
    }),
    toolsByPrefix: (
      data: { tools?: Array<{ name: string; allowed?: boolean; guestClass?: string }> } | undefined,
      prefix: string,
    ) => (data?.tools ?? []).filter((tool) => tool.name.startsWith(prefix)),
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const { default: TravelerModule, draftMatches, readAnswerApplies } = await import("../src/modules/traveler");

beforeEach(() => {
  mock.operatorSeat = false;
  mock.doorOpen = true;
  mock.tools = [
    { name: "traveler_status", guestClass: "read" },
    { name: "traveler_list", guestClass: "read" },
    { name: "traveler_audit", guestClass: "write" },
  ];
});

describe("Traveler ledger guestClass gating", () => {
  it("keeps read-class history and list for a guest but hides and gates the write-class audit", () => {
    const html = renderToString(<TravelerModule />);
    expect(html).toContain("Read history");
    expect(html).toContain("List packets");
    expect(html).not.toContain("View audit record");
    expect(html).toContain('data-testid="traveler-audit-gate"');
    expect(html).toContain("The audit record needs an operator seat.");
  });

  it("fails closed when traveler_audit has no guestClass", () => {
    mock.tools = [
      { name: "traveler_status", guestClass: "read" },
      { name: "traveler_list", guestClass: "read" },
      { name: "traveler_audit" },
    ];
    const html = renderToString(<TravelerModule />);
    expect(html).not.toContain("View audit record");
    expect(html).toContain('data-testid="traveler-audit-gate"');
  });

  it("shows the audit control when the door marks it read and for an operator", () => {
    mock.tools = [
      { name: "traveler_status", guestClass: "read" },
      { name: "traveler_audit", guestClass: "read" },
    ];
    const guestRead = renderToString(<TravelerModule />);
    expect(guestRead).toContain("View audit record");
    expect(guestRead).not.toContain('data-testid="traveler-audit-gate"');

    mock.operatorSeat = true;
    mock.tools = [{ name: "traveler_audit", guestClass: "write" }];
    const operator = renderToString(<TravelerModule />);
    expect(operator).toContain("View audit record");
    expect(operator).not.toContain('data-testid="traveler-audit-gate"');
  });

  it("gates send and write-class history/list controls for a guest", () => {
    mock.tools = [
      { name: "traveler_status", guestClass: "write" },
      { name: "traveler_list", guestClass: "write" },
      { name: "traveler_audit", guestClass: "write" },
    ];
    const html = renderToString(<TravelerModule />);
    expect(html).toContain('data-testid="traveler-send-gate"');
    expect(html).toContain("Sending a packet needs an operator seat");
    expect(html).not.toContain("Create packet");
    expect(html).not.toContain("Send packet");
    expect(html).not.toContain("Read history");
    expect(html).not.toContain("List packets");
    expect(html).toContain('data-testid="traveler-status-gate"');
    expect(html).toContain('data-testid="traveler-list-gate"');
    expect(html).toContain('data-testid="traveler-audit-gate"');
  });

  it("shows one honest NotConnected card when no seat is open", () => {
    mock.doorOpen = false;
    const html = renderToString(<TravelerModule />);
    expect(html).toContain('data-testid="traveler-not-connected"');
    expect(html).toContain("Not connected");
    expect(html).not.toContain("Send packet");
    expect(html).not.toContain('data-testid="traveler-audit-gate"');
    expect(html).not.toContain("Checking access");
  });
});

describe("Traveler send card draft rule", () => {
  it("treats a minted packet as stale once From, Title, or Note changes", () => {
    const draft = { from: "ada", title: "hello", note: "n" };
    expect(draftMatches(draft, { ...draft })).toBe(true);
    expect(draftMatches(draft, { ...draft, from: "grace" })).toBe(false);
    expect(draftMatches(draft, { ...draft, title: "hello!" })).toBe(false);
    expect(draftMatches(draft, { ...draft, note: "" })).toBe(false);
  });

  it("keeps a lineage or audit answer only for the packet ID on screen and the newest read", () => {
    const asked = { id: "a".repeat(64), ticket: 1 };
    expect(readAnswerApplies(asked, { ...asked })).toBe(true);
    expect(readAnswerApplies(asked, { id: "b".repeat(64), ticket: 1 })).toBe(false);
    expect(readAnswerApplies(asked, { id: asked.id, ticket: 2 })).toBe(false);
  });
});
