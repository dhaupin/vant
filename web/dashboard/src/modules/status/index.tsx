import { useEffect, useState } from "react";
import { health, tools, breakers, exec, ApiError } from "../../api";

/**
 * Module: status (catalog #3). Checks for this app, the bridge, and the
 * selected pod. Every failed card says why it failed: unreachable or not
 * allowed. No card turns green unless its check succeeds.
 */

type CardKind =
  | { s: "checking" }
  | { s: "up"; detail: string }
  | { s: "offline" }
  | { s: "refused"; status?: number; why: string };

function useProbe(_name: string, fn: () => Promise<unknown>): CardKind {
  const [state, setState] = useState<CardKind>({ s: "checking" });
  useEffect(() => {
    let alive = true;
    setState({ s: "checking" });
    const t0 = performance.now();
    fn()
      .then(() => alive && setState({ s: "up", detail: `${Math.round(performance.now() - t0)}ms` }))
      .catch((err: ApiError) => {
        if (!alive) return;
        setState(
          err.kind === "network"
            ? { s: "offline" }
            : { s: "refused", status: err.status, why: err.message },
        );
      });
    return () => {
      alive = false;
    };
  }, []);
  return state;
}

function useEdgeBreakers(): CardKind {
  const [state, setState] = useState<CardKind>({ s: "checking" });
  useEffect(() => {
    let alive = true;
    breakers()
      .then((b) => {
        if (!alive) return;
        const entries = Object.entries(b.breakers ?? {});
        if (entries.length === 0) setState({ s: "up", detail: "no recent failures" });
        else if (entries.some(([, v]) => v.state === "open")) {
          setState({ s: "up", detail: "paused after recent failures" });
        } else {
          const fails = entries.reduce((n, [, v]) => n + v.fails, 0);
          setState({ s: "up", detail: `${fails} recent failure${fails === 1 ? "" : "s"}` });
        }
      })
      .catch(() => alive && setState({ s: "offline" }));
    return () => {
      alive = false;
    };
  }, []);
  return state;
}

function Card({
  name,
  kind,
  offlineText = "Cannot reach the pod right now",
}: {
  name: string;
  kind: CardKind;
  offlineText?: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-line bg-surface px-3 py-2 text-sm">
      <span className="font-medium">{name}</span>
      {kind.s === "checking" ? (
        <span className="text-xs text-ink-soft">Checking…</span>
      ) : kind.s === "up" ? (
        <span className="max-w-full break-words rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-xs text-moss">
          OK - {kind.detail}
        </span>
      ) : kind.s === "offline" ? (
        <span className="max-w-full break-words rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-xs text-err">
          {offlineText}
        </span>
      ) : (
        <span className="max-w-full break-words rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-xs text-err">
          Not allowed{kind.status ? ` (${kind.status})` : ""} - {kind.why}
        </span>
      )}
    </div>
  );
}

/**
 * The safety check card: the pod scans its own modules for safety-check
 * wiring and reports the result. This page shows that report only. The
 * action is admin-only, so a guest identity sees its typed refusal here.
 */
type PipelineReport = {
  v: number;
  scanned: number;
  modules: Array<{ name: string; wired: string[] }>;
  unwired: string[];
  exempt: string[];
};

function usePipeline():
  | { s: "checking" }
  | { s: "up"; r: PipelineReport }
  | { s: "offline" }
  | { s: "refused"; why: string } {
  const [state, setState] = useState<
    { s: "checking" } | { s: "up"; r: PipelineReport } | { s: "offline" } | { s: "refused"; why: string }
  >({ s: "checking" });
  useEffect(() => {
    let alive = true;
    setState({ s: "checking" });
    exec("security_pipeline_report", {})
      .then((raw) => {
        // The door owns shapes; this cast is the one honest boundary the
        // typed report crosses (the typed refusal path needs no cast).
        const r = raw as PipelineReport;
        if (alive && r && typeof r.scanned === "number" && Array.isArray(r.unwired)) setState({ s: "up", r });
        else if (alive) setState({ s: "refused", why: "the pod sent an invalid safety report" });
      })
      .catch((err: ApiError) => {
        if (!alive) return;
        if (err.kind === "network") setState({ s: "offline" });
        else setState({ s: "refused", why: err.message });
      });
    return () => {
      alive = false;
    };
  }, []);
  return state;
}

function PipelineScanCard() {
  const state = usePipeline();
  if (state.s === "checking") return null;
  const wiredCount = state.s === "up" ? state.r.modules.filter((m) => m.wired.length > 0).length : 0;
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">Safety check</span>
        {state.s === "up" ? (
          <div className="flex flex-wrap gap-1.5 text-xs">
            <span className="rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-moss">
              {wiredCount} of {state.r.scanned} have checks
            </span>
            <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-ink-soft">
              {state.r.unwired.length} without
            </span>
            <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-ink-soft">
              {state.r.exempt.length} exempt
            </span>
          </div>
        ) : state.s === "offline" ? (
          <span className="max-w-full break-words rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-xs text-err">Cannot reach the pod</span>
        ) : (
          <span className="max-w-full break-words rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-xs text-err">Not allowed - {state.why}</span>
        )}
      </div>
      {state.s === "up" && state.r.unwired.length > 0 ? (
        <details className="mt-2 text-xs text-ink-soft">
          <summary className="cursor-pointer font-medium text-ink">
            Show {state.r.unwired.length} module{state.r.unwired.length === 1 ? "" : "s"} without safety checks
          </summary>
          <p className="mt-1.5 break-words">{state.r.unwired.join(", ")}</p>
          <p className="mt-1">
            The pod supplied these names. Exempt modules are allowed exceptions.
          </p>
        </details>
      ) : null}
      {state.s === "up" && state.r.unwired.length === 0 ? (
        <p className="mt-2 text-xs text-ink-soft">Every checked module has its safety checks.</p>
      ) : null}
    </div>
  );
}

export default function Status() {
  const healthProbe = useProbe("pod health", health);
  const toolsProbe = useProbe("pod actions", tools);
  const edgeProbe = useEdgeBreakers();

  return (
    <div>
      <h1 className="text-lg font-semibold">Status</h1>
      <p className="mt-1 text-sm text-ink-soft">
        See what works right now: this page, the site's connection, and the
        selected pod. A card turns green only when its check passes.
      </p>
      <div className="mt-6 space-y-2">
        <Card
          name="This app"
          kind={{ s: "up", detail: "page loaded" }}
        />
        <Card
          name="Site connection"
          kind={edgeProbe}
          offlineText="Cannot reach this site's server right now"
        />
        <Card name="Pod health" kind={healthProbe} />
        <Card name="Pod actions" kind={toolsProbe} />
      </div>
      <div className="mt-2 space-y-2">
        <PipelineScanCard />
      </div>
      <p className="mt-3 text-xs text-ink-soft">
        A red card means the check could not run, or the pod did not allow it.
      </p>
    </div>
  );
}
