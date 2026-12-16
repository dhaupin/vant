import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";

const mock = vi.hoisted(() => ({
  operatorSeat: true,
  doorOpen: true,
  error: null as unknown,
  tools: [
    { name: "consensus_list", guestClass: "read" },
    { name: "consensus_get", guestClass: "read" },
    { name: "consensus_create", guestClass: "write" },
    { name: "consensus_vote", guestClass: "write" },
    { name: "consensus_tally", guestClass: "write" },
  ] as Array<{ name: string; guestClass?: string; allowed?: boolean }>,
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
            error: mock.error,
            data: undefined,
            refetch: vi.fn(),
          }
        : {
            isSuccess: true,
            isPending: false,
            isError: false,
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

import Consensus, {
  enrichTopic,
  ballotError,
  consensusCreateArgs,
  displayedTopicStatus,
  expiredOpenTopic,
  extractTopicSummaries,
  filterTopics,
  formatConsensusTime,
  formatDeadlineRelative,
  formatPct,
  ledgerVoters,
  parseBallot,
  refusalOf,
  statusBadgeClass,
  statusLabel,
  tallyRows,
  voteArgs,
  type ConsensusLedger,
  type TallyResult,
  type TopicSummary,
} from "../src/modules/consensus";

describe("consensus pure helpers", () => {
  it("parseBallot trims, drops empties and de-duplicates choices", () => {
    expect(parseBallot(" yes, no ,yes,, rev ")).toEqual(["yes", "no", "rev"]);
    expect(parseBallot("")).toEqual([]);
    expect(parseBallot("only-one")).toEqual(["only-one"]);
  });

  it("ballotError gives a hint only when a non-empty ballot has fewer than 2 choices", () => {
    expect(ballotError("")).toBe("");
    expect(ballotError("yes")).toContain("at least 2 distinct choices");
    expect(ballotError("yes, yes")).toContain("at least 2 distinct");
    expect(ballotError("yes, no")).toBe("");
  });

  it("refusalOf detects returned door refusals and ignores success shapes", () => {
    expect(refusalOf({ error: "Scope denied", code: "E_SCOPE" })).toEqual({
      message: "Scope denied",
      code: "E_SCOPE",
    });
    expect(refusalOf({ valid: false, error: "Invalid topic", code: "E_VAF_CHARS" })).toEqual({
      message: "Invalid topic",
      code: "E_VAF_CHARS",
    });
    expect(refusalOf({ valid: false })).toEqual({ message: "The pod refused this request.", code: undefined });
    expect(refusalOf([{ topic: "a" }])).toBeNull();
    expect(refusalOf({ topic: "a", status: "open" })).toBeNull();
    expect(refusalOf(null)).toBeNull();
  });

  it("consensusCreateArgs builds scope, deadline, quorum and trust options deterministically", () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    expect(
      consensusCreateArgs(
        {
          topic: "  release-plan-v1  ",
          ballot: "yes, no, yes",
          minQuorum: "3",
          deadlineHours: "2",
          scopeOwner: " team:core ",
          scopeVisibility: "public",
          useTrustWeight: false,
        },
        now,
      ),
    ).toEqual({
      topic: "release-plan-v1",
      ballot: ["yes", "no"],
      minQuorum: 3,
      deadline: now + 2 * 3_600_000,
      scope: { owner: "team:core", visibility: "public" },
      useTrustWeight: false,
    });

    expect(
      consensusCreateArgs(
        { topic: "plain-vote", ballot: ["a", "b"], minQuorum: "", deadlineHours: "", scopeOwner: "  " },
        now,
      ),
    ).toEqual({ topic: "plain-vote", ballot: ["a", "b"] });

    expect(
      consensusCreateArgs(
        { topic: "scoped", ballot: ["a", "b"], scopeOwner: "org:main", scopeVisibility: "bogus" },
        now,
      ).scope,
    ).toEqual({ owner: "org:main", visibility: "scope" });
  });

  it("voteArgs trims topic, outcome and agentId", () => {
    expect(voteArgs(" topic-a ", " yes ", " ada ")).toEqual({
      topic: "topic-a",
      outcome: "yes",
      agentId: "ada",
    });
  });

  it("filterTopics filters by status (with optional status resolver) and topic query", () => {
    const topics: TopicSummary[] = [
      { topic: "release-plan", status: "open" },
      { topic: "budget-cut", status: "passed" },
      { topic: "team-event", status: "rejected" },
    ];
    expect(filterTopics(topics, "all", "").map((t) => t.topic)).toEqual([
      "release-plan",
      "budget-cut",
      "team-event",
    ]);
    expect(filterTopics(topics, "passed", "").map((t) => t.topic)).toEqual(["budget-cut"]);
    expect(filterTopics(topics, "all", "TEAM").map((t) => t.topic)).toEqual(["team-event"]);
    expect(filterTopics(topics, "open", "budget")).toEqual([]);
    expect(
      filterTopics(
        [{ topic: "a", status: "open", ledger: { status: "passed" } }],
        "passed",
        "",
        (t) => t.ledger?.status ?? t.status ?? "unknown",
      ),
    ).toHaveLength(1);
  });

  it("extractTopicSummaries keeps real records and skips malformed entries", () => {
    const summaries = extractTopicSummaries([
      { topic: "alpha", status: "open", votes: 2, deadline: 100, scoped: true },
      { topic: "", status: "passed" },
      null,
      { id: "not-a-topic" },
    ]);
    expect(summaries).toEqual([
      {
        topic: "alpha",
        status: "open",
        votes: 2,
        deadline: 100,
        syncedFrom: null,
        localOrigin: undefined,
        scoped: true,
        ledger: null,
      },
    ]);
    expect(extractTopicSummaries({ topics: [{ topic: "wrapped", status: "quorum" }] })).toHaveLength(1);
    expect(extractTopicSummaries({ error: "Nope", code: "E_X" })).toEqual([]);
  });

  it("status labels and badge tones map real ledger statuses", () => {
    expect(statusLabel("open")).toBe("Open");
    expect(statusLabel("quorum")).toBe("Waiting for quorum");
    expect(statusLabel("passed")).toBe("Passed");
    expect(statusLabel("rejected")).toBe("Rejected");
    expect(statusLabel("expired")).toBe("Expired");
    expect(statusLabel(undefined)).toBe("Unknown");
    expect(statusBadgeClass("passed")).toContain("text-moss");
    expect(statusBadgeClass("rejected")).toContain("text-err");
    expect(statusBadgeClass("quorum")).toContain("text-accent");
  });

  it("formats times, relative deadlines and percentages deterministically", () => {
    expect(formatConsensusTime(Date.UTC(2026, 11, 15, 12, 34))).toBe("2026-12-15 12:34 UTC");
    expect(formatConsensusTime(undefined)).toBe("—");

    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    expect(formatDeadlineRelative(now + 30 * 60_000, now)).toBe("in 30m");
    expect(formatDeadlineRelative(now + 3 * 3_600_000, now)).toBe("in 3h");
    expect(formatDeadlineRelative(now - 2 * 3_600_000, now)).toBe("ended 2h ago");
    expect(formatDeadlineRelative(now + 20_000, now)).toBe("in <1m");
    expect(formatDeadlineRelative(undefined, now)).toBe("no deadline");

    expect(formatPct(0.51)).toBe("51%");
    expect(formatPct(0.666)).toBe("66.6%");
    expect(formatPct(null)).toBe("—");
    expect(formatPct(2)).toBe("100%");
  });

  it("detects open topics whose deadline has passed", () => {
    expect(expiredOpenTopic("open", 1_000, 2_000)).toBe(true);
    expect(expiredOpenTopic("quorum", 1_000, 1_000)).toBe(true);
    expect(expiredOpenTopic("open", 3_000, 2_000)).toBe(false);
    expect(expiredOpenTopic("passed", 1_000, 2_000)).toBe(false);
    expect(expiredOpenTopic("open", undefined, 2_000)).toBe(false);
    expect(expiredOpenTopic("open", Number.NaN, 2_000)).toBe(false);
  });

  it("shows expired open topics as Expired when this seat cannot tally", () => {
    expect(displayedTopicStatus("open", 1_000, false, 2_000)).toBe("expired");
    expect(displayedTopicStatus("quorum", 1_000, false, 2_000)).toBe("expired");
    expect(displayedTopicStatus("open", 3_000, false, 2_000)).toBe("open");
    expect(displayedTopicStatus("open", 1_000, true, 2_000)).toBe("open");
    expect(displayedTopicStatus("rejected", 1_000, false, 2_000)).toBe("rejected");
    expect(displayedTopicStatus(undefined, 1_000, false, 2_000)).toBe("unknown");
  });

  it("tallyRows follows ballot order, merges counts, and marks void outcomes", () => {
    const ledger: ConsensusLedger = {
      ballot: ["yes", "no", "abstain"],
      outcomes: { maybe: 1 },
    };
    const tally: TallyResult = {
      counts: { yes: 2, no: 1, maybe: 1 },
      headCounts: { yes: 2, no: 1, maybe: 1 },
      percentages: { yes: 0.5, no: 0.25, maybe: 0.25 },
      weightedPercentages: { yes: 0.6, no: 0.3, maybe: 0.1 },
      voidOutcomes: ["abstain", "maybe"],
      totalVotes: 4,
    };
    expect(tallyRows(ledger, tally)).toEqual([
      { outcome: "yes", count: 2, heads: 2, pct: 0.5, weightedPct: 0.6, isVoid: false },
      { outcome: "no", count: 1, heads: 1, pct: 0.25, weightedPct: 0.3, isVoid: false },
      { outcome: "abstain", count: 0, heads: 0, pct: null, weightedPct: null, isVoid: true },
      { outcome: "maybe", count: 1, heads: 1, pct: 0.25, weightedPct: 0.1, isVoid: true },
    ]);
    expect(tallyRows(ledger, null)).toEqual([]);
    expect(tallyRows(null, { counts: {} })).toEqual([]);
  });

  it("ledgerVoters handles object and legacy string votes", () => {
    const ledger: ConsensusLedger = {
      votes: {
        ada: { outcome: "yes", verified: true, ts: 100, signature: "sig-ada" },
        bob: "no",
        broken: { verified: true },
      },
    };
    expect(ledgerVoters(ledger)).toEqual([
      { agentId: "ada", outcome: "yes", verified: true, ts: 100, signature: "sig-ada" },
      { agentId: "bob", outcome: "no", verified: null, ts: null, signature: null },
    ]);
    expect(ledgerVoters(null)).toEqual([]);
  });
});

describe("consensus module rendering", () => {
  it("renders header, viewer control, loading skeleton, detail prompt and create form", () => {
    const html = renderToString(<Consensus />);
    expect(html).toContain("Consensus");
    expect(html).toContain("The pod checks who can see a topic");
    expect(html).toContain('data-testid="consensus-refresh"');
    expect(html).toContain('data-testid="consensus-viewer-input"');
    expect(html).toContain("Public view");
    expect(html).toContain("shows only public topics");
    expect(html).toContain("data-skeleton");
    expect(html).toContain('data-testid="consensus-detail"');
    expect(html).toContain("No topic selected");
    expect(html).toContain('data-testid="consensus-create-form"');
    expect(html).toContain("Create topic");
    expect(html).toContain('placeholder="release-plan-v1"');
    expect(html).toContain('name="ballot"');
    expect(html).toContain("Topic names use 1–100 letters");
    expect(html).toContain("Scope takes a prefix and an ID");
    expect(html).toContain("Public (no scope owner)");
    expect(html).toContain("the visibility choice applies only when you set a scope owner");
    expect(html).toContain("Trust-weighted votes");
  });

  it("hides create and vote controls for a guest while keeping read-class topics", () => {
    mock.operatorSeat = false;
    try {
      const html = renderToString(<Consensus />);
      expect(html).toContain('data-testid="consensus-operator-gate"');
      expect(html).toContain("Creating topics and voting need an operator seat");
      expect(html).not.toContain('data-testid="consensus-create-form"');
      expect(html).not.toContain("Create topic");
    } finally {
      mock.operatorSeat = true;
    }
  });

  it("shows Not connected instead of a loading skeleton when no seat is signed in", () => {
    mock.doorOpen = false;
    try {
      const html = renderToString(<Consensus />);
      expect(html).toContain("Not connected");
      expect(html).toContain("add a guest token in Settings to read consensus topics");
      expect(html).not.toContain("data-skeleton");
      expect(html).not.toContain('data-testid="consensus-create-form"');
    } finally {
      mock.doorOpen = true;
    }
  });

  it("shows a tools-query error instead of a loading skeleton", () => {
    mock.error = new ApiError("unreachable", "network");
    try {
      const html = renderToString(<Consensus />);
      expect(html).toContain('data-testid="consensus-tools-error"');
      expect(html).toContain("The dashboard cannot reach the pod");
      expect(html).not.toContain("data-skeleton");
    } finally {
      mock.error = null;
    }
  });

  it("does not enrich a guest topic list with detail or tally calls", async () => {
    vi.mocked(api.exec).mockReset();
    const summary = { topic: "t1", status: "open", deadline: 1 };
    const out = await enrichTopic(summary, "", false, false);
    expect(out).toEqual(summary);
    expect(api.exec).not.toHaveBeenCalled();
  });

  it("reads detail but skips tally when tally is gated", async () => {
    vi.mocked(api.exec).mockReset();
    vi.mocked(api.exec).mockResolvedValue({ topic: "t1", status: "open", deadline: 1 });
    const summary = { topic: "t1", status: "open", deadline: 1 };
    const out = await enrichTopic(summary, "", true, false);
    expect(api.exec).toHaveBeenCalledTimes(1);
    expect(api.exec).toHaveBeenCalledWith("consensus_get", { topic: "t1" });
    expect(out.ledger).toBeTruthy();
  });
});
