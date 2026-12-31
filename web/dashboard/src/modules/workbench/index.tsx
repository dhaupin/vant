import { useState, type ReactNode } from "react";
import { ApiError } from "../../api";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { useToolRead } from "../../frame/ToolRead";
import { Refusal } from "../../frame/Refusal";
import { PermissionExplainer } from "../../frame/PermissionExplainer";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { AppLink } from "../../frame/AppLink";
import { Help } from "../../frame/Tooltip";
import { useEvents, type BoardEvent } from "../../frame/events";
import type { PodAuditEntry } from "../audit";
import { readAuditLedger } from "../audit";
import type { RosterAgent } from "../agents";
import { extractRoster } from "../agents";
import { AssignForm } from "../work/assign-form";
import {
  agentSeatSummaries,
  eventMatchesTask,
  eventSummary,
  eventTime,
  normalizeWorkTasks,
  parseBranchList,
  parseChangedBrains,
  parseDirty,
  parseSyncStatus,
  taskAgentSeat,
  toolAccess,
  workbenchEvents,
  workRefusalText,
  WORKBENCH_EVENT_FAMILIES,
  type AccessTool,
  type PodReadState,
  type SyncStatusModel,
  type WorkTask,
} from "./model";

export type { PodReadState } from "./model";

/**
 * Module: workbench (/workbench, prd-web.md C5 / §4.1).
 *
 * Task trees come from the pod's work:assigned / work:refused audit rows.
 * Per-task agent seats join the real agent_list roster. Pod session events
 * come from the frame's one SSE fanout. Branch, changed-brain, and sync cards
 * read the pod's guided sync/branch tools; a pull request has no pod tool and
 * stays an explicit unavailable card. No state is invented.
 */

const AUDIT_ARGS = { limit: 200 };
const EMPTY_ARGS = {};

interface AuditData {
  total: number;
  entries: PodAuditEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseAudit(raw: unknown): AuditData | null {
  const parsed = readAuditLedger(raw);
  return parsed.ok ? { total: parsed.total, entries: parsed.entries } : null;
}

function parseRoster(raw: unknown): RosterAgent[] | null {
  if (Array.isArray(raw)) return extractRoster(raw);
  if (isRecord(raw) && Array.isArray(raw.agents)) return extractRoster(raw);
  return null;
}

function Notice({ testId, title, detail }: { testId: string; title: string; detail: ReactNode }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4 text-sm" data-testid={testId}>
      <p className="font-medium">{title}</p>
      <p className="mt-1 text-ink-soft">{detail}</p>
    </div>
  );
}

function AccessNotice({
  tool,
  access,
  testId,
}: {
  tool: string;
  access: "locked" | "refused" | "absent";
  testId: string;
}) {
  if (access === "locked") {
    return (
      <Notice
        testId={testId}
        title={`${tool} needs an operator seat`}
        detail={
          <>
            <span>This tool is not available to guests as a read action. Sign in with an admin account and bind an operator seat in Settings to use it.</span>
            <PermissionExplainer testId={`${testId}-explainer`} />
          </>
        }
      />
    );
  }
  if (access === "refused") {
    return (
      <Notice
        testId={testId}
        title={`${tool} is refused for this seat`}
        detail={
          <>
            <span>The pod&apos;s seat allowlist refuses {tool} for this seat.</span>
            <PermissionExplainer testId={`${testId}-explainer`} />
          </>
        }
      />
    );
  }
  return (
    <Notice
      testId={testId}
      title={`${tool} is not offered`}
      detail={`This pod does not offer ${tool}.`}
    />
  );
}

function StateBody<T>({
  tool,
  state,
  onRetry,
  loadingText,
  testId,
  children,
}: {
  tool: string;
  state: PodReadState<T>;
  onRetry: () => void;
  loadingText?: string;
  testId: string;
  children: (data: T) => ReactNode;
}) {
  if (state.s === "loading") {
    return (
      <p role="status" className="text-sm text-ink-soft" data-testid={`${testId}-loading`}>
        {loadingText ?? `Reading ${tool}…`}
      </p>
    );
  }
  if (state.s === "down") {
    return (
      <div data-testid={`${testId}-error`}>
        <Refusal error={state.err} onRetry={onRetry} />
      </div>
    );
  }
  if (state.s !== "ok") {
    return (
      <div data-testid={`${testId}-${state.s}`}>
        <AccessNotice tool={tool} access={state.s} testId={`${testId}-notice`} />
      </div>
    );
  }
  return <>{children(state.data)}</>;
}

function LoopState<T>({
  tool,
  state,
  onRetry,
  testId,
  children,
}: {
  tool: string;
  state: PodReadState<T>;
  onRetry: () => void;
  testId: string;
  children: (data: T) => ReactNode;
}) {
  if (state.s === "loading") {
    return (
      <p role="status" className="text-xs text-ink-soft" data-testid={`${testId}-loading`}>
        Reading {tool}…
      </p>
    );
  }
  if (state.s === "down") {
    return (
      <div data-testid={`${testId}-error`}>
        <p role="alert" className="break-words text-xs text-err">
          {state.err.message}
        </p>
        <Help text="Read this pod tool again. A refusal or missing tool is repeated until the pod allows it or offers it.">
          <button
            type="button"
            onClick={onRetry}
            className="mt-1 rounded border border-line px-2 py-0.5 text-[10px] hover:bg-ink/5"
          >
            Try again
          </button>
        </Help>
      </div>
    );
  }
  if (state.s === "locked") {
    return (
      <p className="text-xs text-ink-soft" data-testid={`${testId}-gate`}>
        Needs an operator seat. {tool} is not a read-class guest action.
      </p>
    );
  }
  if (state.s === "refused") {
    return (
      <p role="alert" className="break-words text-xs text-err" data-testid={`${testId}-refused`}>
        The pod refuses {tool} for this seat.
      </p>
    );
  }
  if (state.s === "absent") {
    return (
      <p className="text-xs text-ink-soft" data-testid={`${testId}-absent`}>
        This pod does not offer {tool}.
      </p>
    );
  }
  return <>{children(state.data)}</>;
}

function truncate(text: string, max = 96): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function dataPretty(data: unknown): string {
  try {
    return JSON.stringify(data, null, 2) ?? "null";
  } catch {
    return String(data);
  }
}

function statusChip(ok: boolean): string {
  return ok
    ? "rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-moss"
    : "rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-err";
}

/** Summary for the per-task Diff card, from real branch state only. */
export function describeDiffCard(
  dirtyState: PodReadState<boolean>,
  brainsState: PodReadState<string[]>,
): string {
  const dirty =
    dirtyState.s === "ok"
      ? `Working tree: ${dirtyState.data ? "dirty" : "clean"}.`
      : dirtyState.s === "loading"
        ? "Working tree: reading…"
        : dirtyState.s === "locked"
          ? "Working tree: needs an operator seat."
          : dirtyState.s === "refused"
            ? "Working tree: refused for this seat."
            : dirtyState.s === "absent"
              ? "Working tree: tool not offered."
              : `Working tree: ${dirtyState.err.message}`;
  const brains =
    brainsState.s === "ok"
      ? brainsState.data.length > 0
        ? `Changed brain files: ${brainsState.data.join(", ")}.`
        : "Changed brain files: none reported."
      : brainsState.s === "loading"
        ? "Changed brain files: reading…"
        : brainsState.s === "locked"
          ? "Changed brain files: needs an operator seat."
          : brainsState.s === "refused"
            ? "Changed brain files: refused for this seat."
            : brainsState.s === "absent"
              ? "Changed brain files: tool not offered."
              : `Changed brain files: ${brainsState.err.message}`;
  return `${dirty} ${brains}`;
}

export function AgentSeatsPanel({
  rosterState,
  tasks,
  onRetry,
}: {
  rosterState: PodReadState<RosterAgent[]>;
  tasks: WorkTask[];
  onRetry: () => void;
}) {
  return (
    <section className="mt-4" data-testid="workbench-agent-seats">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
        <Help text="The pod's crew roster joined to the tasks in the audit window. A task count only includes tasks returned in this ledger window.">
          Agent seats
        </Help>
      </h3>
      <p className="mt-1 text-xs text-ink-soft">
        The pod&apos;s crew roster. Task counts come from the work ledger returned below.
      </p>
      <div className="mt-2">
        <StateBody
          tool="agent_list"
          state={rosterState}
          onRetry={onRetry}
          loadingText="Reading agent roster…"
          testId="workbench-roster"
        >
          {(roster) => {
            const seats = agentSeatSummaries(tasks, roster);
            if (seats.length === 0) {
              return <p className="text-sm text-ink-soft">No agents reported by agent_list.</p>;
            }
            return (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" data-testid="workbench-seat-list">
                {seats.map((seat) => (
                  <div key={seat.agentId} className="rounded border border-line bg-surface p-2.5 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <p className="font-medium">{seat.name}</p>
                      <span className="text-[10px] uppercase tracking-wide text-ink-soft">
                        {seat.state ?? "state not reported"}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-ink-soft">{seat.role ?? "role not reported"}</p>
                    <p className="mt-1 font-mono text-[10px] break-all text-ink-soft">{seat.agentId}</p>
                    <p className="mt-1 text-xs text-ink-soft">
                      {seat.taskCount === 1 ? "1 task" : `${seat.taskCount} tasks`} in this ledger window
                    </p>
                  </div>
                ))}
              </div>
            );
          }}
        </StateBody>
      </div>
      <p className="mt-2 text-xs text-ink-soft">
        <AppLink to="/agents">Open Agents</AppLink> for roster details and operator-only agent controls.
      </p>
    </section>
  );
}

export function TaskDetail({
  task,
  roster,
  events,
  fanStatus,
  diffSummary,
}: {
  task: WorkTask;
  roster: RosterAgent[];
  events: BoardEvent[];
  fanStatus: string;
  diffSummary: string;
}) {
  const seat = taskAgentSeat(task, roster);
  const matched = events.filter((event) => eventMatchesTask(event, task)).slice(0, 10);
  return (
    <div className="rounded-lg border border-line bg-surface p-4" data-testid="workbench-task-detail">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">
            <Help text="Details for the task chosen in the task tree. The values come from the pod's audit ledger and roster; missing fields stay reported as missing.">
              Selected task
            </Help>
          </h3>
          <p className="mt-1 break-words text-sm">{task.task ?? "No task text reported."}</p>
        </div>
        <span className={statusChip(task.status === "assigned")} data-testid="workbench-task-status">
          {task.status}
        </span>
      </div>
      <p className="mt-2 break-all font-mono text-[11px] text-ink-soft">
        {task.workId}
        {task.timestamp ? ` · ${task.timestamp}` : ""}
        {task.seq !== null ? ` · seq ${task.seq}` : ""}
        {task.code ? ` · ${workRefusalText(task.code)}` : ""}
      </p>

      <div className="mt-4" data-testid="workbench-agent-seat">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
          <Help text="The agent seat inferred from the task's audit record and matched against the current roster. A note appears when the roster does not list the agent.">
            Agent seat
          </Help>
        </h4>
        <p className="mt-1 text-sm">
          {seat.label}
          {seat.role ? ` · ${seat.role}` : ""}
          {seat.state ? ` · ${seat.state}` : ""}
        </p>
        {seat.agentId ? <p className="mt-0.5 break-all font-mono text-[10px] text-ink-soft">{seat.agentId}</p> : null}
        {!seat.inRoster ? (
          <p className="mt-1 text-xs text-ink-soft">
            The pod&apos;s current roster does not list this agent. The seat values above come from the audit record only.
          </p>
        ) : null}
      </div>

      <div className="mt-4" data-testid="workbench-run-log">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
          <Help text="Audit rows for this work ID in the returned ledger window, newest first. Open Show row data to read the raw audit payload.">
            Run log
          </Help>
        </h4>
        <p className="mt-1 text-xs text-ink-soft">
          Audit rows for this work ID in the returned ledger window, newest first.
        </p>
        <ul className="mt-2 space-y-2">
          {task.entries.map((entry, index) => (
            <li key={`${entry.seq ?? "x"}-${index}`} className="rounded border border-line bg-paper p-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-mono font-medium">{entry.action}</span>
                <span className="text-[10px] text-ink-soft">{entry.timestamp ?? "time not reported"}</span>
              </div>
              <p className="mt-0.5 text-[10px] text-ink-soft">
                {entry.seq !== null ? `seq ${entry.seq}` : "seq not reported"}
                {entry.hash ? ` · hash ${entry.hash}` : ""}
              </p>
              <details className="mt-1">
                <summary className="cursor-pointer text-[10px] text-ink-soft">Show row data</summary>
                <pre className="mt-1 overflow-auto rounded border border-line bg-surface p-2 font-mono text-[10px] whitespace-pre-wrap">
                  {dataPretty(entry.data)}
                </pre>
              </details>
            </li>
          ))}
        </ul>
      </div>

      <div className="mt-4" data-testid="workbench-refusal-log">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
          <Help text="Refusal rows for this task in the returned ledger window. Each line names the refusal reason and timestamp when the pod recorded one.">
            Refusal log
          </Help>
        </h4>
        {task.refusals.length === 0 ? (
          <p className="mt-1 text-xs text-ink-soft">
            No refusal record for this task in the returned ledger window.
          </p>
        ) : (
          <ul className="mt-2 space-y-1">
            {task.refusals.map((entry, index) => {
              const data = isRecord(entry.data) ? entry.data : {};
              const code = typeof data.code === "string" && data.code ? data.code : null;
              return (
                <li key={`${entry.seq ?? "r"}-${index}`} className="rounded border border-err/40 bg-err/5 px-2 py-1 text-xs text-err">
                  {workRefusalText(code)} · {entry.timestamp ?? "time not reported"}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="mt-4" data-testid="workbench-session-events">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
          <Help text="Pod events from the frame's event stream matched to this task by a reported work ID or task ID. Only events the pod itself emits appear here; CLI commands and other processes do not. No match means no event is shown.">
            Pod session events for this task
          </Help>
        </h4>
        <p className="mt-1 text-xs text-ink-soft">
          Pod event stream: {fanStatus}. Events are matched only by a reported work ID or task ID.
        </p>
        {matched.length === 0 ? (
          <p className="mt-1 text-xs text-ink-soft">
            {fanStatus === "live"
              ? "No pod session events for this task yet."
              : "The pod event stream is not connected, so no session events are shown yet."}
          </p>
        ) : (
          <ul className="mt-2 space-y-1">
            {matched.map((event, index) => (
              <li key={`${event.at}-${index}`} className="break-words rounded border border-line bg-paper px-2 py-1 text-xs">
                <span className="font-mono text-[10px] text-ink-soft">{event.family}</span>{" "}
                {eventSummary(event.raw)}
                <span className="ml-2 text-[10px] text-ink-soft">{eventTime(event.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-4 grid gap-2 sm:grid-cols-2" data-testid="workbench-artifacts">
        <div className="rounded border border-line bg-paper p-3" data-testid="workbench-diff-card">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
            <Help text="A workspace summary from the pod's branch manager: whether the tree is dirty and which brain files changed. It is not a GitHub code diff and not mapped to one task.">
              Diff card
            </Help>
          </h4>
          <p className="mt-1 break-words text-xs">{diffSummary}</p>
          <p className="mt-1 text-[10px] text-ink-soft">
            Workspace report from the pod&apos;s branch manager, not mapped per task and not a GitHub code diff.
          </p>
        </div>
        <div className="rounded border border-line bg-paper p-3" data-testid="workbench-pr-card">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
            <Help text="Pull request status for this task. This pod has no PR tool, so the card stays unavailable instead of inventing one.">
              PR card
            </Help>
          </h4>
          <p className="mt-1 text-xs">
            No pull request reported. This pod has no PR tool, so PR cards stay unavailable instead of invented.
          </p>
        </div>
      </div>
    </div>
  );
}

export function TaskTree({
  tasks,
  roster,
  selectedId,
  onSelect,
  events,
  fanStatus,
  diffSummary,
  emptyNote,
}: {
  tasks: WorkTask[];
  roster: RosterAgent[];
  selectedId: string | null;
  onSelect: (workId: string) => void;
  events: BoardEvent[];
  fanStatus: string;
  diffSummary: string;
  emptyNote?: string;
}) {
  if (tasks.length === 0) {
    return (
      <div data-testid="workbench-tasks-empty">
        <EmptyState
          title="No work tasks reported"
          detail={
            <p className="mt-1 text-ink-soft">
              {emptyNote ?? "The pod's audit ledger returned no work:assigned or work:refused rows. Nothing is invented to fill this tree."}
            </p>
          }
        />
      </div>
    );
  }
  const selected = tasks.find((task) => task.workId === selectedId) ?? tasks[0];
  return (
    <div className="grid gap-3 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]" data-testid="workbench-task-tree">
      <ul className="space-y-2" data-testid="workbench-task-list">
        {tasks.map((task) => {
          const active = task.workId === selected.workId;
          const seat = taskAgentSeat(task, roster);
          return (
            <li key={task.workId}>
              <button
                type="button"
                onClick={() => onSelect(task.workId)}
                aria-pressed={active}
                className={`w-full rounded-lg border p-3 text-left text-sm ${
                  active ? "border-accent/60 bg-accent/5" : "border-line bg-surface hover:bg-ink/5"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="font-medium">{truncate(task.task ?? task.workId)}</span>
                  <span className={statusChip(task.status === "assigned")}>{task.status}</span>
                </div>
                <p className="mt-1 text-xs text-ink-soft">
                  Agent seat: {seat.label}
                  {task.code ? ` · ${workRefusalText(task.code)}` : ""}
                </p>
                <p className="mt-0.5 break-all font-mono text-[10px] text-ink-soft">{task.workId}</p>
              </button>
            </li>
          );
        })}
      </ul>
      <TaskDetail
        task={selected}
        roster={roster}
        events={events}
        fanStatus={fanStatus}
        diffSummary={diffSummary}
      />
    </div>
  );
}

export function LiveSessionStream({
  events,
  status,
}: {
  events: BoardEvent[];
  status: string;
}) {
  return (
    <section className="mt-8" data-testid="workbench-live-stream">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">
            <Help text="Newest agent, task, message, and stream events the pod itself emits on the dashboard's event connection. CLI commands and other processes do not appear here. The stream status chip names the current connection state.">
              Pod session events
            </Help>
          </h2>
          <p className="mt-1 text-xs text-ink-soft">
            Newest {WORKBENCH_EVENT_FAMILIES.join(", ")} events the pod itself emits on the dashboard&apos;s event connection.
          </p>
        </div>
        <span className="rounded-full border border-line px-2 py-0.5 text-[10px] uppercase tracking-wide text-ink-soft">
          Stream: {status}
        </span>
      </div>
      {events.length === 0 ? (
        <p className="mt-2 text-sm text-ink-soft" data-testid="workbench-live-empty">
          {status === "live"
            ? "No pod session events yet."
            : `No pod session events yet. The stream is ${status}.`}
        </p>
      ) : (
        <ul className="mt-2 space-y-1" data-testid="workbench-live-list">
          {events.map((event, index) => (
            <li key={`${event.at}-${index}`} className="break-words rounded border border-line bg-surface px-3 py-1.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span>
                  <span className="font-mono text-[10px] uppercase tracking-wide text-ink-soft">{event.family}</span>{" "}
                  {eventSummary(event.raw)}
                </span>
                <span className="text-[10px] text-ink-soft">{eventTime(event.at)}</span>
              </div>
              <details className="mt-1">
                <summary className="cursor-pointer text-[10px] text-ink-soft">Show event data</summary>
                <pre className="mt-1 overflow-auto rounded border border-line bg-paper p-2 font-mono text-[10px] whitespace-pre-wrap">
                  {dataPretty(event.raw)}
                </pre>
              </details>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function LoopCard({ testId, title, help, children }: { testId: string; title: string; help?: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3 text-sm" data-testid={testId}>
      <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
        {help ? <Help text={help}>{title}</Help> : title}
      </h3>
      <div className="mt-2 space-y-1.5 text-xs">{children}</div>
    </div>
  );
}

export function DeliveryLoop({
  selected,
  taskCount,
  branchState,
  dirtyState,
  brainsState,
  syncState,
  operatorSeat,
  onRetry,
}: {
  selected: WorkTask | null;
  taskCount: number;
  branchState: PodReadState<string[]>;
  dirtyState: PodReadState<boolean>;
  brainsState: PodReadState<string[]>;
  syncState: PodReadState<SyncStatusModel>;
  operatorSeat: boolean;
  onRetry: () => void;
}) {
  return (
    <section className="mt-8" data-testid="workbench-delivery">
      <h2 className="text-sm font-semibold">
        <Help text="The delivery loop from issue to review. Each card reads one pod tool; a missing, refused, or locked tool stays visible as unavailable instead of showing invented data.">
          Delivery loop
        </Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Issue → assign → branch → diff → pull request → review, reported only from pod tools.
        Missing tools stay unavailable instead of showing invented cards.
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <LoopCard testId="workbench-loop-issue" title="Issue & assignment" help="The selected task text and work ID act as the issue record. This pod records no GitHub issue.">
          {selected ? (
            <>
              <p className="break-words">{selected.task ?? "No task text reported."}</p>
              <p className="break-all font-mono text-[10px] text-ink-soft">{selected.workId}</p>
              <p className="text-ink-soft">
                Status: {selected.status}
                {selected.code ? ` — ${workRefusalText(selected.code)}` : ""}
              </p>
            </>
          ) : (
            <p className="text-ink-soft">
              {taskCount === 0
                ? "No work task reported by the pod's audit ledger yet."
                : "Choose a task from the task tree."}
            </p>
          )}
          <p className="text-[10px] text-ink-soft">
            The work order text is the issue record. No GitHub issue tool is registered on this pod.
          </p>
        </LoopCard>

        <LoopCard testId="workbench-loop-branch" title="Branch" help="Brain branches reported by the pod's branch manager, not GitHub code branches. At most 16 names are shown.">
          <LoopState tool="vant_list_branches" state={branchState} onRetry={onRetry} testId="workbench-branch">
            {(branches) =>
              branches.length === 0 ? (
                <p className="text-ink-soft">No brain branches reported.</p>
              ) : (
                <>
                  <p>{branches.length === 1 ? "1 brain branch:" : `${branches.length} brain branches:`}</p>
                  <div className="flex flex-wrap gap-1">
                    {branches.slice(0, 16).map((branch) => (
                      <span key={branch} className="rounded border border-line bg-paper px-1.5 py-0.5 font-mono text-[10px]">
                        {branch}
                      </span>
                    ))}
                    {branches.length > 16 ? (
                      <span className="text-[10px] text-ink-soft">+{branches.length - 16} more</span>
                    ) : null}
                  </div>
                </>
              )
            }
          </LoopState>
          <p className="text-[10px] text-ink-soft">
            Brain branches from the pod&apos;s branch manager, not GitHub code branches.
          </p>
        </LoopCard>

        <LoopCard testId="workbench-loop-diff" title="Changed brain files (diff)" help="Whether the pod's working tree is dirty and which brain files changed. This is a pod brain-file report, not a GitHub code diff and not mapped per task.">
          <div data-testid="workbench-diff-dirty">
            <LoopState tool="vant_branch_is_dirty" state={dirtyState} onRetry={onRetry} testId="workbench-dirty">
              {(dirty) => <p>Working tree: {dirty ? "dirty" : "clean"}.</p>}
            </LoopState>
          </div>
          <div data-testid="workbench-diff-brains">
            <LoopState tool="vant_branch_changed_brains" state={brainsState} onRetry={onRetry} testId="workbench-brains">
              {(brains) =>
                brains.length === 0 ? (
                  <p className="text-ink-soft">No changed brain files reported.</p>
                ) : (
                  <ul className="list-inside list-disc break-all">
                    {brains.slice(0, 12).map((brain) => (
                      <li key={brain} className="font-mono text-[10px]">
                        {brain}
                      </li>
                    ))}
                    {brains.length > 12 ? (
                      <li className="text-[10px] text-ink-soft">+{brains.length - 12} more</li>
                    ) : null}
                  </ul>
                )
              }
            </LoopState>
          </div>
          <p className="text-[10px] text-ink-soft">
            Pod brain-file diff surface. Not a GitHub code diff and not mapped per task.
          </p>
        </LoopCard>

        <LoopCard testId="workbench-loop-sync" title="Sync providers" help="Whether sync is enabled and how many providers the pod reports. Provider names and connection details are not reported here; no sync write runs here.">
          <LoopState tool="vant_sync_status" state={syncState} onRetry={onRetry} testId="workbench-sync">
            {(sync) => {
              if (sync.providerCount === 0) {
                return (
                  <p className="text-ink-soft">
                    {sync.enabled === false
                      ? "Sync is disabled on this pod."
                      : "No sync providers configured on this pod."}
                  </p>
                );
              }
              return (
                <>
                  {sync.enabled !== null ? <p>Sync {sync.enabled ? "enabled" : "disabled"}.</p> : null}
                  <p>Provider count: {sync.providerCount}.</p>
                  <p className="text-ink-soft">
                    This pod reports the provider count only; provider names and connection details
                    are not reported.
                  </p>
                </>
              );
            }}
          </LoopState>
          <p className="text-[10px] text-ink-soft">
            Provider status reported by the pod&apos;s sync status. No sync write runs here.
          </p>
        </LoopCard>

        <LoopCard testId="workbench-loop-pr" title="Pull request" help="This pod does not expose a pull request tool, so the PR stage stays unavailable instead of showing an invented or inferred pull request.">
          <p>Unavailable: this pod does not expose a pull request tool.</p>
          <p className="text-ink-soft">
            PR cards stay empty instead of showing an invented or inferred pull request.
          </p>
        </LoopCard>

        <LoopCard testId="workbench-loop-review" title="Review & approvals" help="Approvals stay with the human seat. No approval queue tool is registered on this pod; write actions ask for review and confirm.">
          <p>
            {operatorSeat
              ? "Operator seat bound. Writes in this workbench ask for review and confirm."
              : "Guest seat. Write actions are gated behind an operator seat."}
          </p>
          <p className="text-ink-soft">
            Approvals stay with the human seat. No approval queue tool is registered on this pod.
          </p>
        </LoopCard>
      </div>
    </section>
  );
}

export function WorkbenchBody({ tools }: { tools: AccessTool[] }) {
  const operatorSeat = useOperatorSeat();
  const fan = useEvents();
  const [attempt, setAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const auditState = useToolRead(
    "vant_audit_list",
    toolAccess(tools, "vant_audit_list", operatorSeat),
    parseAudit,
    attempt,
    AUDIT_ARGS,
  );
  const rosterState = useToolRead(
    "agent_list",
    toolAccess(tools, "agent_list", operatorSeat),
    parseRoster,
    attempt,
    EMPTY_ARGS,
  );
  const branchState = useToolRead(
    "vant_list_branches",
    toolAccess(tools, "vant_list_branches", operatorSeat),
    parseBranchList,
    attempt,
    EMPTY_ARGS,
  );
  const dirtyState = useToolRead(
    "vant_branch_is_dirty",
    toolAccess(tools, "vant_branch_is_dirty", operatorSeat),
    parseDirty,
    attempt,
    EMPTY_ARGS,
  );
  const brainsState = useToolRead(
    "vant_branch_changed_brains",
    toolAccess(tools, "vant_branch_changed_brains", operatorSeat),
    parseChangedBrains,
    attempt,
    EMPTY_ARGS,
  );
  const syncState = useToolRead(
    "vant_sync_status",
    toolAccess(tools, "vant_sync_status", operatorSeat),
    parseSyncStatus,
    attempt,
    EMPTY_ARGS,
  );

  const refresh = () => setAttempt((n) => n + 1);
  const tasks = auditState.s === "ok" ? normalizeWorkTasks(auditState.data.entries) : [];
  const roster = rosterState.s === "ok" ? rosterState.data : [];
  const live = workbenchEvents(fan.ring);
  const selected = tasks.find((task) => task.workId === selectedId) ?? tasks[0] ?? null;
  const diffSummary = describeDiffCard(dirtyState, brainsState);
  const auditWindowNote =
    auditState.s === "ok"
      ? `The pod's audit ledger returned ${auditState.data.entries.length} of ${auditState.data.total} entries; none were work:assigned or work:refused. Nothing is filled in.`
      : undefined;

  const assignRaw = toolAccess(tools, "work_assign", operatorSeat);
  const assignOffered = tools.some((tool) => tool.name === "work_assign" && tool.allowed !== false);
  const canAssign = operatorSeat && assignRaw === "usable";

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold"><Help text="Workbench joins the pod's task ledger, events the pod itself emits, agent seats, branch and diff reports, sync status, and the work assignment gate in one place. Every card reports only what the pod returns. CLI commands and other processes do not appear in its event stream.">Workbench</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">
            Task trees, pod session events, branch and run artifacts, and the human approval gate.
            Every card reports what the pod returns; unreported stages stay empty.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Help text="The seat this page is using. An operator seat unlocks write actions and operator-only reads; a guest seat shows reads the pod allows for this token.">
            <span
              className="rounded-full border border-line px-2 py-0.5 text-[10px] uppercase tracking-wide text-ink-soft"
              data-testid="workbench-seat"
            >
              {operatorSeat ? "Operator seat" : "Guest seat"}
            </span>
          </Help>
          <Help text="Read the task ledger, roster, branches, diff, and sync status again from the pod. It changes nothing.">
            <button
              type="button"
              onClick={refresh}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Refresh
            </button>
          </Help>
        </div>
      </div>

      <p className="mt-3 text-xs text-ink-soft">
        Related: <AppLink to="/work">Work</AppLink> · <AppLink to="/chat">Chat</AppLink> ·{" "}
        <AppLink to="/agents">Agents</AppLink> · <AppLink to="/audit">Audit</AppLink> ·{" "}
        <AppLink to="/tools">Tools</AppLink>
      </p>

      <section className="mt-6" data-testid="workbench-tasks">
        <h2 className="text-sm font-semibold">
          <Help text="Tasks come from work:assigned and work:refused rows in the pod audit ledger. Choose a task to read its agent seat, run log, refusal log, pod session events, and artifact cards.">
            Task tree
          </Help>
        </h2>
        <p className="mt-1 text-xs text-ink-soft">
          Tasks come from the pod&apos;s work:assigned and work:refused audit records. Each task keeps
          its reported agent seat, run log, refusal log, and pod session events.
        </p>
        <div className="mt-3">
          <StateBody
            tool="vant_audit_list"
            state={auditState}
            onRetry={refresh}
            loadingText="Reading work tasks from the pod audit ledger…"
            testId="workbench-tasks"
          >
            {() => (
              <TaskTree
                tasks={tasks}
                roster={roster}
                selectedId={selected?.workId ?? null}
                onSelect={setSelectedId}
                events={live}
                fanStatus={fan.status}
                diffSummary={diffSummary}
                emptyNote={auditWindowNote}
              />
            )}
          </StateBody>
        </div>
        <AgentSeatsPanel rosterState={rosterState} tasks={tasks} onRetry={refresh} />
      </section>

      <LiveSessionStream events={live} status={fan.status} />

      <DeliveryLoop
        selected={selected}
        taskCount={tasks.length}
        branchState={branchState}
        dirtyState={dirtyState}
        brainsState={brainsState}
        syncState={syncState}
        operatorSeat={operatorSeat}
        onRetry={refresh}
      />

      <section className="mt-8" data-testid="workbench-assign">
        <h2 className="text-sm font-semibold">
          <Help text="Send one work order to an agent. The human seat reviews the order before the pod runs it; assignment needs an operator seat.">
            Issue → assign
          </Help>
        </h2>
        <p className="mt-1 text-xs text-ink-soft">
          Send one work order to an agent. The human seat reviews the work order before the pod runs it.
        </p>
        <div className="mt-3">
          {canAssign ? (
            <AssignForm />
          ) : assignRaw === "refused" ? (
            <AccessNotice tool="work_assign" access="refused" testId="workbench-assign-refused" />
          ) : assignRaw === "absent" ? (
            <AccessNotice tool="work_assign" access="absent" testId="workbench-assign-absent" />
          ) : !operatorSeat && assignOffered ? (
            <Notice
              testId="workbench-operator-gate"
              title="Assigning work needs an operator seat"
              detail="Work assignment is a write action. Sign in with an admin account and bind an operator seat in Settings to assign work."
            />
          ) : (
            <Notice
              testId="workbench-assign-gate"
              title="Work assignment needs an operator seat"
              detail="The pod did not offer a work assignment action for this seat."
            />
          )}
        </div>
      </section>
    </div>
  );
}

export default function Workbench() {
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to open the workbench." />
    );
  }
  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Workbench joins the pod's task ledger, events the pod itself emits, agent seats, branch and diff reports, sync status, and the work assignment gate in one place. Every card reports only what the pod returns. CLI commands and other processes do not appear in its event stream.">Workbench</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">
          Task trees, pod session events, branch and run artifacts, and the human approval gate.
        </p>
        <div className="mt-6">
          <PanelSkeleton rows={4} />
        </div>
      </div>
    );
  }
  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Workbench joins the pod's task ledger, events the pod itself emits, agent seats, branch and diff reports, sync status, and the work assignment gate in one place. Every card reports only what the pod returns. CLI commands and other processes do not appear in its event stream.">Workbench</Help></h1>
        <div className="mt-4" data-testid="workbench-tools-error">
          {error.kind === "network" ? (
            <NotConnected why="The dashboard cannot reach the pod, so the workbench cannot load." />
          ) : (
            <Refusal error={error} onRetry={() => toolsQ.refetch()} />
          )}
        </div>
      </div>
    );
  }
  return <WorkbenchBody tools={toolsQ.data?.tools ?? []} />;
}
