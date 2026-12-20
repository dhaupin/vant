import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";

/**
 * Module: runtime. Read-only view of the pod's compute runtimes: status,
 * connectors, and the functions the pod reports. Running code stays on the
 * pod host and needs sudo authority; this page never calls eval or invoke.
 */

const TOOLS = {
  status: "compute_status",
  list: "compute_list",
} as const;

const INTRO =
  "See which code runtimes this pod can use. This page only reads status; running code needs sudo authority and stays on the pod host.";

const HEADER_HELP =
  "The compute layer reports which language runtimes and connectors are available. This page is read-only; it never runs code.";

export interface ComputeConnector {
  language: string;
  loaded: boolean;
  version: string | null;
  methods: string[];
  error: string | null;
}

export interface ComputeStatus {
  name: string | null;
  type: string | null;
  version: string | null;
  available: string[];
  connectors: ComputeConnector[];
  raw: Record<string, unknown>;
}

type Load<T> =
  | { s: "loading" }
  | { s: "absent" }
  | { s: "ok"; data: T }
  | { s: "down"; error: ApiError | { message: string; status?: number } };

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

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const label = text(item);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

function asError(error: unknown): ApiError | { message: string; status?: number } {
  if (error instanceof ApiError) return error;
  return { message: error instanceof Error ? error.message : "The pod did not answer." };
}

/** Read the real compute_status answer; null when the shape is not a status. */
export function normalizeComputeStatus(raw: unknown): ComputeStatus | null {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  if (
    !["name", "type", "version", "available", "connectors"].some((key) => key in value)
  ) {
    return null;
  }
  const available = stringList(value.available);
  const connectors: ComputeConnector[] = [];
  if (isRecord(value.connectors)) {
    for (const [language, info] of Object.entries(value.connectors)) {
      if (!isRecord(info)) continue;
      connectors.push({
        language,
        loaded: info.loaded === true,
        version: text(info.version),
        methods: stringList(info.methods),
        error: text(info.error),
      });
    }
    connectors.sort((a, b) => a.language.localeCompare(b.language));
  }
  return {
    name: text(value.name),
    type: text(value.type),
    version: text(value.version),
    available,
    connectors,
    raw: value,
  };
}

/** Read compute_list (`{ functions: string[] }`, or a bare list). */
export function normalizeComputeList(raw: unknown): string[] | null {
  const value = unwrap(raw);
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    const out: string[] = [];
    for (const item of items) {
      if (typeof item === "string" && item.trim() && !out.includes(item.trim())) {
        out.push(item.trim());
      } else if (isRecord(item)) {
        const label = text(item.name) ?? text(item.language) ?? text(item.id);
        if (label && !out.includes(label)) out.push(label);
      }
    }
    return out;
  }
  if (!isRecord(value) || !Array.isArray(value.functions)) return null;
  const items: unknown[] = value.functions;
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim() && !out.includes(item.trim())) {
      out.push(item.trim());
    } else if (isRecord(item)) {
      const label = text(item.name) ?? text(item.language) ?? text(item.id);
      if (label && !out.includes(label)) out.push(label);
    }
  }
  return out;
}

function SummaryTile({ label, value, help }: { label: string; value: string | number; help?: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        {help ? <Help text={help}>{label}</Help> : label}
      </p>
      <p className="mt-1 break-words text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function ConnectorRow({ connector }: { connector: ComputeConnector }) {
  return (
    <li
      className="min-w-0 rounded-lg border border-line bg-surface p-3 text-sm"
      data-testid="runtime-connector"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="break-all font-mono text-xs font-medium">
          {connector.language}
        </span>
        <span
          className={
            connector.loaded
              ? "rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-[10px] text-moss"
              : "rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-[10px] text-err"
          }
        >
          <Help text={connector.loaded ? "This connector loaded and can receive work." : "This connector is installed but did not load, so its runtimes cannot run."}>
            {connector.loaded ? "Loaded" : "Not loaded"}
          </Help>
        </span>
        {connector.version ? (
          <span className="text-[10px] text-ink-soft">Version {connector.version}</span>
        ) : null}
        <span className="text-[10px] text-ink-soft">
          <Help text="The number of callable methods this connector reports for its language.">
            {connector.methods.length} method{connector.methods.length === 1 ? "" : "s"}
          </Help>
        </span>
      </div>
      {connector.error ? (
        <p className="mt-1 break-words text-xs text-err">{connector.error}</p>
      ) : null}
      {connector.methods.length > 0 ? (
        <p className="mt-1 break-words font-mono text-[10px] text-ink-soft">
          {connector.methods.join(", ")}
        </p>
      ) : null}
    </li>
  );
}

function RuntimeBody({ caps }: { caps: string[] }) {
  const has = (name: string) => caps.includes(name);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<Load<ComputeStatus>>(
    has(TOOLS.status) ? { s: "loading" } : { s: "absent" },
  );
  const [functions, setFunctions] = useState<Load<string[]>>(
    has(TOOLS.list) ? { s: "loading" } : { s: "absent" },
  );

  useEffect(() => {
    let alive = true;
    if (!has(TOOLS.status)) {
      setStatus({ s: "absent" });
    } else {
      setStatus({ s: "loading" });
      exec(TOOLS.status, {})
        .then((raw) => {
          if (!alive) return;
          const parsed = normalizeComputeStatus(raw);
          if (!parsed) {
            setStatus({
              s: "down",
              error: { message: "The pod sent a runtime status this page could not read." },
            });
          } else {
            setStatus({ s: "ok", data: parsed });
          }
        })
        .catch((err: unknown) => {
          if (alive) setStatus({ s: "down", error: asError(err) });
        });
    }
    if (!has(TOOLS.list)) {
      setFunctions({ s: "absent" });
    } else {
      setFunctions({ s: "loading" });
      exec(TOOLS.list, {})
        .then((raw) => {
          if (!alive) return;
          const parsed = normalizeComputeList(raw);
          if (!parsed) {
            setFunctions({
              s: "down",
              error: { message: "The pod sent a function list this page could not read." },
            });
          } else {
            setFunctions({ s: "ok", data: parsed });
          }
        })
        .catch((err: unknown) => {
          if (alive) setFunctions({ s: "down", error: asError(err) });
        });
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const refresh = () => setAttempt((n) => n + 1);
  const loading = status.s === "loading" || functions.s === "loading";
  const statusData = status.s === "ok" ? status.data : null;
  const loadedCount = statusData
    ? statusData.connectors.filter((connector) => connector.loaded).length
    : 0;
  const functionCount = functions.s === "ok" ? functions.data.length : null;

  return (
    <div className="min-w-0">
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>Runtime</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        </div>
        <Help text="Reads the runtime status and function list from the pod again.">
          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      <section className="mt-6 min-w-0" data-testid="runtime-status">
        <h2 className="text-base font-semibold">
          <Help text="What the pod's compute layer reports about itself: name, version, available runtimes, and loaded connectors.">
            Runtime status
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          What the pod&apos;s compute layer reports about itself.
        </p>
        {status.s === "absent" ? (
          <p className="mt-2 text-sm text-ink-soft">
            This pod does not offer a runtime status read.
          </p>
        ) : null}
        {status.s === "loading" ? (
          <div className="mt-3">
            <PanelSkeleton rows={2} />
          </div>
        ) : null}
        {status.s === "down" ? (
          <div className="mt-3">
            <Refusal error={status.error} onRetry={refresh} />
          </div>
        ) : null}
        {status.s === "ok" ? (
          <>
            <p className="mt-3 break-words text-xs text-ink-soft">
              {status.data.name ?? "Compute"}
              {status.data.type ? ` · ${status.data.type}` : ""}
              {status.data.version ? ` · version ${status.data.version}` : ""}
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
              <SummaryTile
                label="Available runtimes"
                help="Languages or runtimes the compute layer says it can run."
                value={status.data.available.length}
              />
              <SummaryTile
                label="Connectors loaded"
                help="Connectors that loaded successfully out of all connectors the pod reports."
                value={loadedCount}
              />
              <SummaryTile
                label="Functions"
                help="How many compute functions the pod reports in its function list. A dash means that list did not load."
                value={functionCount === null ? "—" : functionCount}
              />
            </div>
            {status.data.available.length > 0 ? (
              <p className="mt-2 break-words text-xs text-ink-soft">
                Available: {status.data.available.join(", ")}
              </p>
            ) : (
              <p className="mt-2 text-xs text-ink-soft">
                The pod reported no available runtimes.
              </p>
            )}
            {status.data.connectors.length > 0 ? (
              <ul className="mt-3 space-y-2">
                {status.data.connectors.map((connector) => (
                  <ConnectorRow key={connector.language} connector={connector} />
                ))}
              </ul>
            ) : (
              <div className="mt-3">
                <EmptyState
                  title="No connectors reported"
                  detail={
                    <p className="mt-1 text-ink-soft">
                      The pod sent no connector details with the runtime status.
                    </p>
                  }
                />
              </div>
            )}
            <details className="mt-3 min-w-0 text-[10px] text-ink-soft">
              <summary className="cursor-pointer">Raw status</summary>
              <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                {JSON.stringify(status.data.raw, null, 2)}
              </pre>
            </details>
          </>
        ) : null}
      </section>

      <section className="mt-6 min-w-0" data-testid="runtime-functions">
        <h2 className="text-base font-semibold">
          <Help text="Names of the compute functions the pod reports. Running one needs sudo authority on the pod host.">
            Functions available
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          What the pod reports for its compute list.
        </p>
        {functions.s === "absent" ? (
          <p className="mt-2 text-sm text-ink-soft">
            This pod does not offer a function list.
          </p>
        ) : null}
        {functions.s === "loading" ? (
          <div className="mt-3">
            <PanelSkeleton rows={2} />
          </div>
        ) : null}
        {functions.s === "down" ? (
          <div className="mt-3">
            <Refusal error={functions.error} onRetry={refresh} />
          </div>
        ) : null}
        {functions.s === "ok" && functions.data.length === 0 ? (
          <div className="mt-3">
            <EmptyState
              title="No functions listed"
              detail={
                <p className="mt-1 text-ink-soft">
                  The pod reported no compute functions right now.
                </p>
              }
            />
          </div>
        ) : null}
        {functions.s === "ok" && functions.data.length > 0 ? (
          <ul className="mt-3 flex flex-wrap gap-1.5" data-testid="runtime-function-list">
            {functions.data.map((name) => (
              <li
                key={name}
                className="max-w-full break-all rounded-full border border-line bg-surface px-2 py-0.5 font-mono text-[11px] text-ink-soft"
              >
                {name}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="font-semibold">
          <Help text="This page only reads status. The compute eval and invoke tools live on the pod host and require sudo authority.">
            Running code stays on the pod host
          </Help>
        </h2>
        <p className="mt-1 text-ink-soft">
          This page only reads runtime status and the function list. The pod&apos;s
          compute tools that run code need sudo authority and are not called here.
        </p>
      </section>
    </div>
  );
}

export default function Runtime() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>Runtime</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see runtimes." />
        </div>
      </div>
    );
  }
  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>Runtime</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Viewing runtimes needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot read the pod&apos;s runtime status. Sign in
            with an admin account and bind an operator seat in Settings to view it.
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
          <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>Runtime</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
          <div className="mt-4">
            <NotConnected why="The pod is not reachable, so runtime status cannot be shown." />
          </div>
        </div>
      );
    }
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>Runtime</Help></h1>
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
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>Runtime</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <PanelSkeleton rows={4} />
        </div>
      </div>
    );
  }

  const caps = (toolsQ.data?.tools ?? [])
    .filter(
      (tool): tool is { name: string } =>
        typeof tool.name === "string" &&
        tool.allowed !== false &&
        (tool.name === TOOLS.status || tool.name === TOOLS.list),
    )
    .map((tool) => tool.name);
  if (caps.length === 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text={HEADER_HELP}>Runtime</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="This account cannot read runtime status on this pod. Use the pod host CLI instead." />
        </div>
      </div>
    );
  }

  return <RuntimeBody caps={caps} />;
}
