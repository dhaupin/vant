import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Schedules pins: an operator can create, run, and cancel jobs; a guest seat
 * gets a plain admin notice with no controls; and the pod's cron_list shape is
 * parsed without inventing an interval or next-run time it does not return.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: ["cron_list"] as Array<string | { name: string; allowed?: boolean }>,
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
      data: { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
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
  scheduleArgs,
  jobArgs,
  actionOutcome,
  ScheduleForm,
  JobRow,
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

  it("hides schedules when the cron tools are marked allowed:false", () => {
    mock.tools = [
      { name: "cron_list", allowed: false },
      { name: "cron_schedule", allowed: false },
      { name: "cron_run", allowed: false },
    ];
    const html = plain(renderToString(<Schedules />));
    expect(html).toContain("cannot read schedules");
    expect(html).not.toContain("schedules-refresh");
    expect(html).not.toContain("Create a log-only timer");
  });
});

describe("schedule action helpers", () => {
  it("validates the create form before any wire call", () => {
    expect(scheduleArgs("nightly", "60000", true)).toEqual({
      ok: true,
      args: { id: "nightly", interval: 60000, enabled: true },
    });
    expect(scheduleArgs("  nightly  ", "1000", false)).toEqual({
      ok: true,
      args: { id: "nightly", interval: 1000, enabled: false },
    });
    expect(scheduleArgs("", "60000", true)).toMatchObject({ ok: false });
    expect(scheduleArgs("x".repeat(101), "60000", true)).toMatchObject({ ok: false });
    expect(scheduleArgs("nightly", "999", true)).toMatchObject({ ok: false });
    expect(scheduleArgs("nightly", "86400001", true)).toMatchObject({ ok: false });
    expect(scheduleArgs("nightly", "1.5", true)).toMatchObject({ ok: false });
    expect(scheduleArgs("nightly", "soon", true)).toMatchObject({ ok: false });
  });

  it("validates run and cancel ids", () => {
    expect(jobArgs("nightly")).toEqual({ ok: true, args: { id: "nightly" } });
    expect(jobArgs("  nightly  ")).toEqual({ ok: true, args: { id: "nightly" } });
    expect(jobArgs("   ")).toMatchObject({ ok: false });
  });

  it("turns true, false, and typed errors into plain outcomes", () => {
    expect(actionOutcome(true, "The job ran now.")).toEqual({
      text: "The job ran now.",
      bad: false,
    });
    expect(actionOutcome(false)).toEqual({
      text: "The pod did not find that job.",
      bad: true,
    });
    const refused = actionOutcome({ error: "Task not found", code: "NOT_FOUND" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — NOT_FOUND: Task not found");
    expect(actionOutcome({ id: "nightly" }).bad).toBe(false);
  });

  it("renders the create form and job controls for an operator", () => {
    const form = plain(renderToString(<ScheduleForm canSchedule onChanged={() => {}} />));
    expect(form).toContain("Create a log-only timer");
    expect(form).toContain("only writes a log line");
    expect(form).toContain("does not run a command or task");
    expect(form).toContain("Job ID");
    expect(form).toContain("Interval (ms)");
    expect(form).toContain("Start enabled");
    expect(form).toContain("Create log-only timer");
    expect(form).not.toContain("The job runs in this pod process");

    const row = plain(
      renderToString(
        <JobRow
          job={{
            id: "nightly",
            enabled: true,
            runs: 0,
            failures: 0,
            lastRun: 0,
            lastOutcome: null,
            brain: null,
            skips: 0,
            lease: null,
            authority: null,
            raw: { id: "nightly" },
          }}
          canRun
          canCancel
          onChanged={() => {}}
        />,
      ),
    );
    expect(row).toContain("Run now");
    expect(row).toContain("Cancel job");
    expect(row).not.toContain("Confirm cancel");
  });

  it("hides the create form when the pod does not offer cron_schedule", () => {
    const html = plain(renderToString(<ScheduleForm canSchedule={false} onChanged={() => {}} />));
    expect(html).toBe("");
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
