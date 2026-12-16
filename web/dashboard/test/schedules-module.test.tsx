import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Schedules pins: the page is read-only, a guest seat gets a plain admin
 * notice with no controls, and the pod's cron_list shape is parsed without
 * inventing an interval or next-run time it does not return.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: ["cron_list"] as string[],
  pending: false,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => mock.doorOpen,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () => ({
      isSuccess: !mock.pending,
      isPending: mock.pending,
      isError: false,
      data: { tools: mock.tools.map((name) => ({ name })) },
      refetch: vi.fn(),
    }),
  };
});

const {
  default: Schedules,
  normalizeJobs,
  formatInterval,
  formatWhen,
  authoritySummary,
  leaseSummary,
} = await import("../src/modules/schedules");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.tools = ["cron_list"];
  mock.pending = false;
});

describe("schedules page gate", () => {
  it("shows a plain admin notice and no controls for a guest seat", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Schedules />));
    expect(html).toContain("Schedules");
    expect(html).toContain("Reading schedules needs admin access");
    expect(html).not.toContain("schedules-refresh");
    expect(html).not.toContain("vant cron add");
  });

  it("shows the loading state for an operator seat", () => {
    const html = plain(renderToString(<Schedules />));
    expect(html).toContain("Schedules");
    expect(html).toContain("data-skeleton");
    expect(html).toContain("schedules-refresh");
  });
});

describe("schedule parsing and plain wording", () => {
  it("reads the pod's { jobs } answer and keeps only real fields", () => {
    const jobs = normalizeJobs({
      jobs: [
        {
          id: "nightly",
          enabled: false,
          runs: 3,
          failures: 1,
          lastRun: 1_700_000_000_000,
          lastOutcome: "ok",
          brain: "vant",
          skips: 2,
          lease: { held: true, holder: { pid: 42 }, expiresAt: 1_700_000_100_000 },
          authority: {
            creator: "operator",
            capabilities: ["read"],
            expiresAt: 1_700_000_200_000,
          },
        },
      ],
    });
    expect(jobs).toHaveLength(1);
    expect(jobs?.[0]).toMatchObject({
      id: "nightly",
      enabled: false,
      runs: 3,
      failures: 1,
      lastOutcome: "ok",
      brain: "vant",
      skips: 2,
    });
    expect(jobs?.[0].interval).toBeUndefined();
    expect(jobs?.[0].nextRun).toBeUndefined();
  });

  it("accepts a bare array and a result envelope, and refuses a non-list", () => {
    expect(normalizeJobs([{ id: "one" }])?.[0].id).toBe("one");
    expect(normalizeJobs({ result: { jobs: [{ id: "two" }] } })?.[0].id).toBe("two");
    expect(normalizeJobs({ jobs: "not-a-list" })).toBeNull();
    expect(normalizeJobs({ jobs: [] })).toEqual([]);
    expect(normalizeJobs({ jobs: [{ nope: true }] })).toEqual([]);
  });

  it("humanizes intervals and never invents a time", () => {
    expect(formatInterval(300_000)).toBe("every 5 minutes");
    expect(formatInterval(3_600_000)).toBe("every 1 hour");
    expect(formatInterval(90_000)).toBe("every 90 seconds");
    expect(formatInterval(0)).toBeNull();
    expect(formatInterval("bad")).toBeNull();
    expect(formatWhen(0)).toBe("never");
    expect(formatWhen(1_700_000_000_000)).toContain("2023-11-14");
  });

  it("writes authority and lease facts in plain words", () => {
    expect(
      authoritySummary({
        creator: "operator",
        capabilities: ["read"],
        expiresAt: 1_700_000_200_000,
      }),
    ).toContain("Created by operator with read");
    expect(authoritySummary({ legacy: true })).toContain("Legacy job");
    expect(leaseSummary({ held: true, holder: { pid: 42 } })).toContain("pid 42");
    expect(leaseSummary({ held: true, expired: true })).toContain("expired");
    expect(leaseSummary(null)).toBeNull();
  });
});
