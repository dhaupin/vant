import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Resolution page pins: the parsers keep real resolution and citation fields
 * without inventing values, malformed answers are refused, the explicit
 * citation check calls one read door verb, and only an operator seat sees
 * the ledger or verification controls.
 */

const mock = vi.hoisted(() => ({
  tools: [] as string[],
  denied: [] as string[],
  doorOpen: true,
  operatorSeat: true,
}));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isSuccess: true,
    isPending: false,
    isError: false,
    data: { tools: mock.tools.map((name) => ({ name, ...(mock.denied.includes(name) ? { allowed: false } : {}) })) },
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
  return { ...actual, exec: vi.fn(async () => ({})) };
});

const {
  default: ResolutionModule,
  ResolutionView,
  normalizeResolution,
  normalizeCitations,
  citationArgs,
  citationResult,
  verifyCitation,
  formatWhen,
  answerError,
} = await import("../src/modules/resolution");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

const TOOLS = ["resolution_status", "vant_citations_list", "vant_citations_format"];

beforeEach(() => {
  mock.tools = [...TOOLS];
  mock.denied = [];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

const base = {
  citations: { s: "absent" } as const,
  canVerify: false,
  commit: "",
  verifyState: { s: "idle" } as const,
  refreshing: false,
  onCommitChange: () => {},
  onVerify: () => {},
  onRefresh: () => {},
};

describe("resolution helpers", () => {
  it("normalizes resolutions and layer status without inventing rows", () => {
    const ledger = normalizeResolution({
      result: {
        resolutions: [
          {
            file: "identity.md",
            entry: "old rule",
            status: "resolved",
            reason: "superseded",
            createdAt: "2026-12-15T10:00:00.000Z",
            expiresAt: 1700000000000,
          },
          null,
          {},
          { file: "only-file.md" },
        ],
        layer: { name: "Resolution", type: "storage", enabled: true, config: {}, state: { uptime: 0 } },
      },
    });
    expect(ledger).not.toBeNull();
    expect(ledger?.resolutions.map((row) => row.entry)).toEqual(["old rule", ""]);
    expect(ledger?.resolutions[0]).toMatchObject({
      file: "identity.md",
      status: "resolved",
      reason: "superseded",
    });
    expect(ledger?.resolutions[0].createdAt).toBe("2026-12-15T10:00:00.000Z");
    expect(ledger?.resolutions[0].expiresAt).toBe("2023-11-14T22:13:20.000Z");
    expect(ledger?.layer).toMatchObject({
      name: "Resolution",
      type: "storage",
      enabled: true,
    });

    expect(normalizeResolution({ resolutions: [] })).toEqual({ resolutions: [], layer: null });
    expect(normalizeResolution({ layer: { name: "Resolution" } })).toBeNull();
    expect(normalizeResolution(null)).toBeNull();
    expect(normalizeResolution("junk")).toBeNull();
  });

  it("uses the pod's resolved_at timestamp when createdAt is absent", () => {
    const ledger = normalizeResolution({
      result: {
        resolutions: [
          {
            file: "welcome.md",
            entry: "Notes are plain markdown files",
            status: "resolved",
            resolved_at: "2026-12-16T03:58:35.482Z",
            expiresAt: "2026-12-23T03:58:35.482Z",
          },
        ],
      },
    });
    expect(ledger?.resolutions[0]?.createdAt).toBe("2026-12-16T03:58:35.482Z");
    expect(ledger?.resolutions[0]?.expiresAt).toBe("2026-12-23T03:58:35.482Z");
  });

  it("normalizes citation sources and keeps the pod's count", () => {
    const list = normalizeCitations({
      result: {
        count: 2,
        sources: [
          { id: 1, commit: "abc1234567", context: "why it matters", timestamp: "2026-12-15T10:00:00.000Z" },
          { commit: "def7654321", context: null },
          { context: "no commit" },
          null,
        ],
      },
    });
    expect(list).not.toBeNull();
    expect(list?.count).toBe(2);
    expect(list?.sources).toHaveLength(2);
    expect(list?.sources[0]).toMatchObject({ id: "1", commit: "abc1234567", context: "why it matters" });
    expect(list?.sources[1]).toMatchObject({ commit: "def7654321", context: "" });
    expect(normalizeCitations([{ commit: "top-level" }])).toEqual({
      count: 1,
      sources: [{ id: "1", commit: "top-level", context: "", timestamp: null, raw: { commit: "top-level" } }],
    });
    expect(normalizeCitations("junk")).toBeNull();
    expect(normalizeCitations({ count: 0 })).toBeNull();
  });

  it("reads citation checks and trims form arguments", () => {
    expect(citationArgs("  abc1234 ")).toEqual({ commit: "abc1234" });
    expect(citationArgs("   ")).toBeNull();
    expect(citationResult({ cited: true, citation: "[Source: abc1234] (note)" })).toEqual({
      cited: true,
      citation: "[Source: abc1234] (note)",
      error: null,
    });
    expect(citationResult({ result: { cited: false, error: "not found" } })).toEqual({
      cited: false,
      citation: null,
      error: "not found",
    });
    expect(citationResult(null)).toEqual({ cited: false, citation: null, error: null });
  });

  it("formats timestamps without inventing a date", () => {
    expect(formatWhen("2026-12-15T10:00:00.000Z")).toBe("2026-12-15 10:00:00 UTC");
    expect(formatWhen(1700000000000)).toBe("2023-11-14 22:13:20 UTC");
    expect(formatWhen(null)).toBe("not reported");
    expect(formatWhen("yesterday")).toBe("yesterday");
  });

  it("surfaces a returned ledger refusal instead of a shape error", () => {
    expect(answerError({ code: "RLS_DENIED", error: "no access" })).toBe("refused — RLS_DENIED: no access");
    expect(answerError({ result: { code: "E_LEDGER", error: "store unreadable" } })).toBe(
      "refused — E_LEDGER: store unreadable",
    );
    expect(answerError({ error: "plain failure" })).toBe("refused — plain failure");
    expect(answerError({ result: { resolutions: [] } })).toBeNull();
  });

  it("checks a citation through one read call and keeps failures typed", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const found = await verifyCitation("  abc1234 ", async (name, args) => {
      calls.push({ name, args });
      return { cited: true, citation: "[Source: abc1234] (note)" };
    });
    expect(calls).toEqual([{ name: "vant_citations_format", args: { commit: "abc1234" } }]);
    expect(found).toEqual({ cited: true, citation: "[Source: abc1234] (note)", error: null });

    let called = false;
    const blank = await verifyCitation("   ", async () => {
      called = true;
      return {};
    });
    expect(called).toBe(false);
    expect(blank).toEqual({ cited: false, citation: null, error: "Enter a commit hash to check." });

    const thrown = await verifyCitation("abc", async () => {
      throw new Error("E_GUEST_CAP: this seat cannot read citations");
    });
    expect(thrown).toEqual({
      cited: false,
      citation: null,
      error: "E_GUEST_CAP: this seat cannot read citations",
    });
  });
});

describe("Resolution view rendering", () => {
  const ledger = {
    resolutions: [
      {
        file: "identity.md",
        entry: "old rule",
        status: "resolved",
        reason: "superseded",
        createdAt: "2026-12-15T10:00:00.000Z",
        expiresAt: null,
        raw: { file: "identity.md", entry: "old rule", status: "resolved" },
      },
    ],
    layer: { name: "Resolution", type: "storage", enabled: true, config: {}, state: {} },
  };

  const citations = {
    count: 1,
    sources: [
      {
        id: "1",
        commit: "abc1234567",
        context: "why it matters",
        timestamp: "2026-12-15T10:00:00.000Z",
        raw: { commit: "abc1234567" },
      },
    ],
  };

  it("shows a loading skeleton while the ledger is being read", () => {
    const html = plain(
      renderToString(<ResolutionView {...base} refreshing ledger={{ s: "loading" }} />),
    );
    expect(html).toContain("resolution-loading");
    expect(html).toContain("data-skeleton");
    expect(html).toContain("Refreshing…");
  });

  it("renders resolutions, layer status, citations, and the raw answer fold", () => {
    const html = plain(
      renderToString(
        <ResolutionView
          {...base}
          canVerify
          commit="abc1234"
          ledger={{ s: "ok", data: ledger, raw: ledger }}
          citations={{ s: "ok", data: citations, raw: citations }}
        />,
      ),
    );
    expect(html).toContain("Layer status");
    expect(html).toContain("Resolution");
    expect(html).toContain("storage");
    expect(html).toContain("Resolutions (1)");
    expect(html).toContain("old rule");
    expect(html).toContain("identity.md");
    expect(html).toContain("resolved");
    expect(html).toContain("superseded");
    expect(html).toContain("Citation sources");
    expect(html).toContain("abc1234567");
    expect(html).toContain("why it matters");
    expect(html).toContain("1 source recorded.");
    expect(html).toContain("Raw answer");
    expect(html).toContain("Check a citation");
    expect(html).toContain("Check citation");
  });

  it("shows honest empty states for both ledgers", () => {
    const html = plain(
      renderToString(
        <ResolutionView
          {...base}
          ledger={{
            s: "ok",
            data: { resolutions: [], layer: null },
            raw: { resolutions: [] },
          }}
          citations={{ s: "ok", data: { count: 0, sources: [] }, raw: { count: 0, sources: [] } }}
        />,
      ),
    );
    expect(html).toContain("No resolutions recorded");
    expect(html).toContain("No citation sources recorded");
    expect(html).toContain("The pod did not report a layer status.");
  });

  it("renders a refusal when the ledger read fails", () => {
    const html = plain(
      renderToString(
        <ResolutionView
          {...base}
          ledger={{ s: "down", problem: { message: "resolution store refused", status: 500 } }}
        />,
      ),
    );
    expect(html).toContain("The pod hit an error");
    expect(html).toContain("resolution store refused");
    expect(html).toContain("Try again");
  });

  it("shows absent citations and hides verification when the pod lacks those tools", () => {
    const html = plain(
      renderToString(
        <ResolutionView
          {...base}
          ledger={{ s: "ok", data: { resolutions: [], layer: null }, raw: {} }}
          citations={{ s: "absent" }}
        />,
      ),
    );
    expect(html).toContain("Citation sources are not available");
    expect(html).toContain("This pod does not offer citation sources.");
    expect(html).toContain("This pod does not offer citation verification.");
    expect(html).not.toContain("Check citation");
  });

  it("renders a found citation and a missing citation result", () => {
    const found = plain(
      renderToString(
        <ResolutionView
          {...base}
          ledger={{ s: "ok", data: { resolutions: [], layer: null }, raw: {} }}
          canVerify
          commit="abc1234"
          verifyState={{
            s: "done",
            commit: "abc1234",
            result: { cited: true, citation: "[Source: abc1234] (note)", error: null },
          }}
        />,
      ),
    );
    expect(found).toContain("Citation found for abc1234.");
    expect(found).toContain("[Source: abc1234] (note)");

    const missing = plain(
      renderToString(
        <ResolutionView
          {...base}
          ledger={{ s: "ok", data: { resolutions: [], layer: null }, raw: {} }}
          canVerify
          commit="deadbeef"
          verifyState={{
            s: "done",
            commit: "deadbeef",
            result: { cited: false, citation: null, error: null },
          }}
        />,
      ),
    );
    expect(missing).toContain("No citation found for deadbeef.");

    const refused = plain(
      renderToString(
        <ResolutionView
          {...base}
          ledger={{ s: "ok", data: { resolutions: [], layer: null }, raw: {} }}
          canVerify
          commit="deadbeef"
          verifyState={{
            s: "done",
            commit: "deadbeef",
            result: { cited: false, citation: null, error: "E_GUEST_CAP: denied" },
          }}
        />,
      ),
    );
    expect(refused).toContain("E_GUEST_CAP: denied");
  });
});

describe("Resolution page gate", () => {
  it("shows a plain admin notice to a guest seat with no controls", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<ResolutionModule />));
    expect(html).toContain("Resolution");
    expect(html).toContain("Viewing resolution records needs admin access");
    expect(html).toContain("bind an operator seat");
    expect(html).not.toContain("Refreshing");
    expect(html).not.toContain("Check citation");
  });

  it("says plainly when no seat is signed in", () => {
    mock.doorOpen = false;
    const html = plain(renderToString(<ResolutionModule />));
    expect(html).toContain("Not connected");
    expect(html).toContain("No account is signed in yet");
    expect(html).not.toContain("Refreshing");
  });

  it("says plainly when the pod offers no resolution ledger tool", () => {
    mock.tools = ["agent_list"];
    const html = plain(renderToString(<ResolutionModule />));
    expect(html).toContain("Not connected");
    expect(html).toContain("does not offer the resolution ledger");
    expect(html).not.toContain("Refreshing");
  });

  it("renders the page shell and source actions for an operator seat", () => {
    mock.tools = [...TOOLS, "vant_citations_add", "vant_resolution_track"];
    const html = plain(renderToString(<ResolutionModule />));
    expect(html).toContain("<h1");
    expect(html).toContain("Resolution");
    expect(html).toContain("operator writes are below");
    expect(html).toContain("Refreshing…");
    expect(html).toContain("resolution-loading");
    expect(html).toContain("Citation sources");
    expect(html).toContain("Source actions");
    expect(html).toContain("Review action");
    expect(html).not.toContain("Viewing resolution records needs admin access");
  });

  it("hides source actions when the door marks their tools refused", () => {
    mock.tools = [...TOOLS, "vant_citations_add", "vant_resolution_track"];
    mock.denied = ["vant_citations_add", "vant_resolution_track"];
    const html = plain(renderToString(<ResolutionModule />));
    expect(html).not.toContain("Source actions");
    expect(html).not.toContain("Review action");
  });
});
