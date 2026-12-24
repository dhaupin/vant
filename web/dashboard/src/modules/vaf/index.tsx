import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";

/**
 * Module: vaf. A read-only view of the pod's input-validation limits and live
 * check counters. Changes stay on the pod host; this page never writes.
 */

const TOOL = "vant_vaf_status";

const INTRO =
  "Input checks guard the pod from hostile or oversized values. This page shows the current limits and how many checks are live.";

const HEADER_HELP =
  "VAF checks every input before the pod acts on it: size caps, nesting depth, blocked file types, and per-address rate limits. This page reads the pod's current limits and counters and never changes them.";

export interface VafConfig {
  maxRequestsPerMinute: number | null;
  maxStringLength: number | null;
  maxDepth: number | null;
  blockedExtensions: string[];
}

export interface VafState {
  activeIPs: number | null;
  blockedIPs: number | null;
  failedAttempts: number | null;
}

export interface VafStatus {
  config: VafConfig;
  state: VafState;
}

type Load =
  | { s: "loading" }
  | { s: "ok"; data: VafStatus }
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

/** Keep a clean list of blocked file extensions. */
export function normalizeExtensions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Show a limit or count, keeping honest blanks when the pod omits it. */
export function formatCount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "not reported";
  return Math.round(value).toLocaleString("en-US");
}

/** Read the pod's VAF status answer, or null when the shape is not readable. */
export function readVafStatus(raw: unknown): VafStatus | null {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  const configRaw = isRecord(value.config) ? value.config : {};
  const stateRaw = isRecord(value.state) ? value.state : {};
  const known = [
    "maxRequestsPerMinute",
    "maxStringLength",
    "maxDepth",
    "blockedExtensions",
    "activeIPs",
    "blockedIPs",
    "failedAttempts",
  ];
  const hasKnown = known.some(
    (key) => key in value || key in configRaw || key in stateRaw,
  );
  if (!hasKnown) return null;

  return {
    config: {
      maxRequestsPerMinute: numberOrNull(
        "maxRequestsPerMinute" in configRaw ? configRaw.maxRequestsPerMinute : value.maxRequestsPerMinute,
      ),
      maxStringLength: numberOrNull(
        "maxStringLength" in configRaw ? configRaw.maxStringLength : value.maxStringLength,
      ),
      maxDepth: numberOrNull("maxDepth" in configRaw ? configRaw.maxDepth : value.maxDepth),
      blockedExtensions: normalizeExtensions(
        "blockedExtensions" in configRaw ? configRaw.blockedExtensions : value.blockedExtensions,
      ),
    },
    state: {
      activeIPs: numberOrNull("activeIPs" in stateRaw ? stateRaw.activeIPs : value.activeIPs),
      blockedIPs: numberOrNull("blockedIPs" in stateRaw ? stateRaw.blockedIPs : value.blockedIPs),
      failedAttempts: numberOrNull(
        "failedAttempts" in stateRaw ? stateRaw.failedAttempts : value.failedAttempts,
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

function VafBody() {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<Load>({ s: "loading" });

  useEffect(() => {
    let alive = true;
    setState({ s: "loading" });
    exec(TOOL, {})
      .then((raw) => {
        if (!alive) return;
        const data = readVafStatus(raw);
        if (!data) {
          setState({
            s: "down",
            error: { message: "The pod sent a VAF status this page could not read." },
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
          <Help text="Limits come from the pod process configuration. Counters reset when the pod process restarts.">
            Limits are read from the pod process. Counters show checks since the
            process started.
          </Help>
        </p>
        <Help text="Reads the current input-check limits and counters from the pod again.">
          <button
            type="button"
            data-testid="vaf-refresh"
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
            <NotConnected why="The pod is not reachable, so input-check status cannot be shown." />
          </div>
        ) : (
          <div className="mt-4">
            <Refusal error={state.error} onRetry={refresh} />
          </div>
        )
      ) : null}

      {state.s === "ok" && data ? (
        <div className="mt-4 grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3">
          <SummaryTile
            label="Requests per minute"
            help="The most requests one caller may send to the pod each minute before the input check refuses more."
            value={formatCount(data.config.maxRequestsPerMinute)}
          />
          <SummaryTile
            label="Max string length"
            help="Strings longer than this many characters are refused by the input check."
            value={formatCount(data.config.maxStringLength)}
          />
          <SummaryTile
            label="Max depth"
            help="Nested values deeper than this level are refused, which limits recursive payloads."
            value={formatCount(data.config.maxDepth)}
          />
          <SummaryTile
            label="Active addresses"
            help="Caller addresses the pod has seen since this process started."
            value={formatCount(data.state.activeIPs)}
          />
          <SummaryTile
            label="Blocked addresses"
            help="Caller addresses the pod currently refuses after repeated failed checks."
            value={formatCount(data.state.blockedIPs)}
          />
          <SummaryTile
            label="Failed attempts"
            help="Input checks that failed since this process started, such as bad types, size, or depth."
            value={formatCount(data.state.failedAttempts)}
          />
        </div>
      ) : null}

      <section className="mt-6 min-w-0" data-testid="vaf-limits">
        <h2 className="text-base font-semibold">
          <Help text="These are the active input caps for this pod process. Change them in the pod host configuration.">
            Input limits
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          The largest input the pod accepts and how often a caller may ask.
        </p>
        {data ? (
          <dl className="mt-3 grid min-w-0 gap-2 sm:grid-cols-3">
            <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
              <dt className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                <Help text="The per-caller request rate allowed each minute.">Requests per minute</Help>
              </dt>
              <dd className="mt-1 break-words text-sm font-medium tabular-nums">
                {formatCount(data.config.maxRequestsPerMinute)}
              </dd>
            </div>
            <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
              <dt className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                <Help text="The longest string value the input check accepts.">Max string length</Help>
              </dt>
              <dd className="mt-1 break-words text-sm font-medium tabular-nums">
                {formatCount(data.config.maxStringLength)}
              </dd>
            </div>
            <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
              <dt className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                <Help text="The deepest nesting level accepted in an object or array.">Max depth</Help>
              </dt>
              <dd className="mt-1 break-words text-sm font-medium tabular-nums">
                {formatCount(data.config.maxDepth)}
              </dd>
            </div>
          </dl>
        ) : (
          <p className="mt-2 text-sm text-ink-soft">Limits are not loaded yet.</p>
        )}
      </section>

      <section className="mt-6 min-w-0" data-testid="vaf-extensions">
        <h2 className="text-base font-semibold">
          <Help text="Uploads or file arguments with these extensions are refused before the pod stores or opens them.">
            Blocked extensions
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          File names ending with these types are refused by the input check.
        </p>
        {!data ? (
          <p className="mt-2 text-sm text-ink-soft">The blocked list is not loaded yet.</p>
        ) : data.config.blockedExtensions.length === 0 ? (
          <p className="mt-2 text-sm text-ink-soft">No blocked extensions reported.</p>
        ) : (
          <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Blocked file extensions">
            {data.config.blockedExtensions.map((ext) => (
              <li
                key={ext}
                className="max-w-full break-all rounded-full border border-line bg-paper px-2 py-0.5 font-mono text-[11px] text-ink-soft"
              >
                {ext}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="font-semibold">
          <Help text="This page is read-only on purpose. Edit the pod configuration file on the host, then refresh here.">
            Changes stay on the pod host
          </Help>
        </h2>
        <p className="mt-1 text-ink-soft">
          This page only reads input-check limits and counters. Change them in the
          pod host configuration, then refresh this page.
        </p>
      </section>

      <section className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="font-semibold">
          <Help text="The Creadev security library is published on npm as @creadev.org/security. Its workbench runs the shared firewall and sanitizers in your browser.">
            Shared open-source input checks
          </Help>
        </h2>
        <p className="mt-1 text-ink-soft">
          The Creadev security library packages input checks, sanitizers, rate limits,
          and validation on their own.{" "}
          <a
            href="https://security.creadev.org/workbench"
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent hover:underline"
          >
            Open the Creadev Security workbench
          </a>{" "}
          to try the firewall and sanitizers in your browser.
        </p>
      </section>
    </div>
  );
}

export default function VafModule() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>VAF</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see input-check status." />
        </div>
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>VAF</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Viewing VAF status needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot read input-check limits or counters. Sign in
            with an admin account and bind an operator seat in Settings to view
            them.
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
          <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>VAF</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
          <div className="mt-4">
            <NotConnected why="The pod is not reachable, so input-check status cannot be shown." />
          </div>
        </div>
      );
    }
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>VAF</Help></h1>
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
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>VAF</Help></h1>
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
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>VAF</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="This pod does not offer input-check status for this seat. Use the pod host configuration instead." />
        </div>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>VAF</Help></h1>
      <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
      <VafBody />
    </div>
  );
}
