import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";

/**
 * Module: qos. A read-only view of the pod's quality-of-service state: active
 * work, the circuit breaker, and the current limits. Changes stay on the pod
 * host; this page never writes.
 */

const TOOL = "qos_status";

const INTRO =
  "Quality of service keeps the pod from taking too much work at once. This page shows current activity, the circuit breaker, and the limits.";

const HEADER_HELP =
  "QoS limits how much work the pod takes at once and pauses failing upstream calls with a circuit breaker. This page reads the pod's state when it loads; limits change on the pod host.";

export interface QosCircuit {
  open: boolean | null;
  failures: number | null;
  lastFailure: number | null;
}

export interface QosLimits {
  maxConcurrent: number | null;
  failureThreshold: number | null;
  failureWindowMs: number | null;
  defaultTimeoutMs: number | null;
}

export interface QosStatus {
  active: number | null;
  canProceed: boolean | null;
  circuit: QosCircuit;
  maxInputSize: number | null;
  limits: QosLimits;
}

type Load =
  | { s: "loading" }
  | { s: "ok"; data: QosStatus }
  | { s: "down"; error: ApiError | { message: string } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrap(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    const inner = value.result;
    if (inner === undefined) break;
    value = inner;
  }
  return value;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Show a count, keeping honest blanks when the pod omits it. */
export function formatCount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "not reported";
  return Math.round(value).toLocaleString("en-US");
}

/** Human duration for timeouts and windows; blanks stay blank. */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "not reported";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) {
    const n = Math.round(seconds * 10) / 10;
    return `${n} second${n === 1 ? "" : "s"}`;
  }
  const minutes = seconds / 60;
  if (minutes < 60) {
    const n = Math.round(minutes * 10) / 10;
    return `${n} minute${n === 1 ? "" : "s"}`;
  }
  const hours = minutes / 60;
  const n = Math.round(hours * 10) / 10;
  return `${n} hour${n === 1 ? "" : "s"}`;
}

/** Human byte size for input caps. */
export function formatBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return "not reported";
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ["KiB", "MiB", "GiB"];
  let n = value / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit += 1;
  }
  const shown = n >= 100 ? Math.round(n) : Math.round(n * 10) / 10;
  return `${shown} ${units[unit]}`;
}

/** A stable, readable time; 0 or no value means never. */
export function formatTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return "never";
  try {
    return new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return "unknown";
  }
}

/** Read the pod's QoS status answer, or null when the shape is not readable. */
export function readQosStatus(raw: unknown): QosStatus | null {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  const circuitRaw = isRecord(value.circuit) ? value.circuit : {};
  const limitsRaw = isRecord(value.limits) ? value.limits : {};
  const known = ["active", "canProceed", "circuit", "maxInputSize", "limits"];
  if (!known.some((key) => key in value)) return null;

  return {
    active: numberOrNull(value.active),
    canProceed: boolOrNull(value.canProceed),
    maxInputSize: numberOrNull(value.maxInputSize),
    circuit: {
      open: boolOrNull(
        "open" in circuitRaw
          ? circuitRaw.open
          : "circuitOpen" in value
            ? value.circuitOpen
            : undefined,
      ),
      failures: numberOrNull(
        "failures" in circuitRaw ? circuitRaw.failures : value.failures,
      ),
      lastFailure: numberOrNull(
        "lastFailure" in circuitRaw ? circuitRaw.lastFailure : value.lastFailure,
      ),
    },
    limits: {
      maxConcurrent: numberOrNull(
        "maxConcurrent" in limitsRaw ? limitsRaw.maxConcurrent : value.maxConcurrent,
      ),
      failureThreshold: numberOrNull(
        "failureThreshold" in limitsRaw ? limitsRaw.failureThreshold : value.failureThreshold,
      ),
      failureWindowMs: numberOrNull(
        "failureWindowMs" in limitsRaw ? limitsRaw.failureWindowMs : value.failureWindowMs,
      ),
      defaultTimeoutMs: numberOrNull(
        "defaultTimeoutMs" in limitsRaw ? limitsRaw.defaultTimeoutMs : value.defaultTimeoutMs,
      ),
    },
  };
}

function asError(error: unknown): ApiError | { message: string } {
  return error instanceof ApiError
    ? error
    : { message: error instanceof Error ? error.message : "The pod did not answer." };
}

function SummaryTile({ label, value, help }: { label: string; value: string; help?: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        {help ? <Help text={help}>{label}</Help> : label}
      </p>
      <p className="mt-1 break-words text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function Fact({ label, value, help }: { label: string; value: string; help?: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
      <dt className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        {help ? <Help text={help}>{label}</Help> : label}
      </dt>
      <dd className="mt-1 break-words text-sm font-medium">{value}</dd>
    </div>
  );
}

function circuitLabel(open: boolean | null): string {
  if (open === true) return "Open";
  if (open === false) return "Closed";
  return "not reported";
}

function proceedLabel(canProceed: boolean | null): string {
  if (canProceed === true) return "Yes";
  if (canProceed === false) return "No";
  return "not reported";
}

function QosBody() {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<Load>({ s: "loading" });

  useEffect(() => {
    let alive = true;
    setState({ s: "loading" });
    exec(TOOL, {})
      .then((raw) => {
        if (!alive) return;
        const data = readQosStatus(raw);
        if (!data) {
          setState({
            s: "down",
            error: { message: "The pod sent a QoS status this page could not read." },
          });
          return;
        }
        setState({ s: "ok", data });
      })
      .catch((err: unknown) => {
        if (alive) setState({ s: "down", error: asError(err) });
      });
    return () => {
      alive = false;
    };
  }, [attempt]);

  const refresh = () => setAttempt((n) => n + 1);
  const data = state.s === "ok" ? state.data : null;

  return (
    <div>
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
        <p className="min-w-0 flex-1 text-xs text-ink-soft">
          <Help text="These values describe the pod process right now. They are not a log or a count of past refusals.">
            This is the pod process's current rate and circuit state. It is not a
            history of past refusals.
          </Help>
        </p>
        <Help text="Reads the current QoS state from the pod again.">
          <button
            type="button"
            data-testid="qos-refresh"
            onClick={refresh}
            disabled={state.s === "loading"}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {state.s === "loading" ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      {state.s === "loading" ? (
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      ) : null}

      {state.s === "down" ? (
        state.error instanceof ApiError && state.error.kind === "network" ? (
          <div className="mt-4">
            <NotConnected why="The pod is not reachable, so quality-of-service status cannot be shown." />
          </div>
        ) : (
          <div className="mt-4">
            <Refusal error={state.error} onRetry={refresh} />
          </div>
        )
      ) : null}

      {state.s === "ok" && data ? (
        <div className="mt-4 grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-4">
          <SummaryTile
            label="Active operations"
            help="Operations running in the pod process right now."
            value={formatCount(data.active)}
          />
          <SummaryTile
            label="Can take work"
            help="Yes means the concurrency limit and circuit breaker allow a new operation right now."
            value={proceedLabel(data.canProceed)}
          />
          <SummaryTile
            label="Circuit"
            help="Closed lets calls pass. Open means the pod paused failing upstream calls until the breaker closes again."
            value={circuitLabel(data.circuit.open)}
          />
          <SummaryTile
            label="Recent failures"
            help="Failures counted in the current breaker window before the breaker opens."
            value={formatCount(data.circuit.failures)}
          />
        </div>
      ) : null}

      <section className="mt-6 min-w-0" data-testid="qos-circuit">
        <h2 className="text-base font-semibold">
          <Help text="The breaker counts failures inside a time window. At the threshold it opens and refuses new upstream calls until the window passes.">
            Circuit breaker
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          When too many calls fail in the window, the pod pauses upstream calls
          until the breaker closes again.
        </p>
        {data ? (
          <dl className="mt-3 grid min-w-0 gap-2 sm:grid-cols-3">
            <Fact
              label="State"
              help="Open means the breaker is pausing calls. Closed means calls are allowed."
              value={circuitLabel(data.circuit.open)}
            />
            <Fact
              label="Failures in window"
              help="Failures recorded since the breaker window started."
              value={formatCount(data.circuit.failures)}
            />
            <Fact
              label="Last failure"
              help="When the pod last recorded a failure for the breaker. Never means none is recorded."
              value={formatTime(data.circuit.lastFailure)}
            />
          </dl>
        ) : (
          <p className="mt-2 text-sm text-ink-soft">Circuit state is not loaded yet.</p>
        )}
      </section>

      <section className="mt-6 min-w-0" data-testid="qos-limits">
        <h2 className="text-base font-semibold">
          <Help text="These caps come from the pod host configuration. Change them on the host, then refresh this page.">
            Limits
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Current caps for at once work, failure count, timeout, and input size.
        </p>
        {data ? (
          <dl className="mt-3 grid min-w-0 gap-2 sm:grid-cols-3">
            <Fact
              label="Max concurrent operations"
              help="How many operations the pod will run at the same time before new work waits."
              value={formatCount(data.limits.maxConcurrent)}
            />
            <Fact
              label="Failure threshold"
              help="The number of failures inside the window that opens the circuit breaker."
              value={formatCount(data.limits.failureThreshold)}
            />
            <Fact
              label="Failure window"
              help="How long failures stay in the breaker count."
              value={formatDuration(data.limits.failureWindowMs)}
            />
            <Fact
              label="Default timeout"
              help="How long the pod waits for one operation before it stops waiting."
              value={formatDuration(data.limits.defaultTimeoutMs)}
            />
            <Fact
              label="Max input size"
              help="The largest input payload the pod accepts for one call."
              value={formatBytes(data.maxInputSize)}
            />
          </dl>
        ) : (
          <p className="mt-2 text-sm text-ink-soft">Limits are not loaded yet.</p>
        )}
      </section>

      <section className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="font-semibold">
          <Help text="This page is read-only on purpose. Edit the pod host configuration, then refresh here.">
            Changes stay on the pod host
          </Help>
        </h2>
        <p className="mt-1 text-ink-soft">
          This page only reads the current quality-of-service state. Change limits
          in the pod host configuration, then refresh this page.
        </p>
      </section>

      <section className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="font-semibold">
          <Help text="The Creadev QoS library is published on npm as @creadev.org/qos. Its workbench runs retry, timeout, circuit breaker, bulkhead, and throttling examples in your browser.">
            Shared open-source QoS tools
          </Help>
        </h2>
        <p className="mt-1 text-ink-soft">
          The Creadev QoS library packages retry, timeout, circuit breaker, bulkhead,
          and throttling primitives on their own.{" "}
          <a
            href="https://qos.creadev.org/workbench"
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent hover:underline"
          >
            Open the Creadev QoS workbench
          </a>{" "}
          to try them in your browser.
        </p>
      </section>
    </div>
  );
}

export default function QosModule() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>QoS</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see quality-of-service status." />
        </div>
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>QoS</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Viewing QoS status needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot read quality-of-service state. Sign in with an
            admin account and bind an operator seat in Settings to view it.
          </p>
        </div>
      </div>
    );
  }

  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    if (error.kind === "network") {
      return (
        <div>
          <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>QoS</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
          <div className="mt-4">
            <NotConnected why="The pod is not reachable, so quality-of-service status cannot be shown." />
          </div>
        </div>
      );
    }
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>QoS</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <Refusal error={error} onRetry={() => toolsQ.refetch()} />
        </div>
      </div>
    );
  }

  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>QoS</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      </div>
    );
  }

  const names = (toolsQ.data?.tools ?? [])
    .filter((tool) => typeof tool.name === "string" && tool.allowed !== false)
    .map((tool) => tool.name);
  if (!names.includes(TOOL)) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>QoS</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4" data-testid="qos-unavailable">
          <EmptyState
            title="No QoS status for this seat"
            detail={
              <p className="mt-1 text-ink-soft">
                This pod does not offer quality-of-service status for this seat.
                Use the pod host configuration instead.
              </p>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>QoS</Help></h1>
      <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
      <QosBody />
    </div>
  );
}
