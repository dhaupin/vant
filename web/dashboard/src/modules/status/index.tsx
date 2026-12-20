import { useEffect, useState } from "react";
import { health, tools, breakers, exec, ApiError } from "../../api";
import { useOperatorSeat } from "../../frame/conn";
import { CoverageStatusCard } from "./coverage-card";
import { Help } from "../../frame/Tooltip";
import {
  normalizePipelineReport,
  pipelineGroups,
  probeFailure,
  type CardKind,
  type PipelineReport,
} from "./model";

/**
 * Module: status (catalog #3). Checks for this app, the bridge, and the
 * selected pod. Every failed card says why it failed: unreachable or not
 * allowed. No card turns green unless its check succeeds.
 */

function useProbe(_name: string, fn: () => Promise<unknown>): CardKind {
  const [state, setState] = useState<CardKind>({ s: "checking" });
  useEffect(() => {
    let alive = true;
    setState({ s: "checking" });
    const t0 = performance.now();
    fn()
      .then(() => alive && setState({ s: "up", detail: `${Math.round(performance.now() - t0)}ms` }))
      .catch((err: unknown) => {
        if (alive) setState(probeFailure(err));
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
      .catch((err: unknown) => {
        if (alive) setState(probeFailure(err));
      });
    return () => {
      alive = false;
    };
  }, []);
  return state;
}

function Card({
  name,
  kind,
  help,
  offlineText = "Cannot reach the pod right now",
}: {
  name: string;
  kind: CardKind;
  help: string;
  offlineText?: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-line bg-surface px-3 py-2 text-sm">
      <Help text={help}>
        <span className="font-medium">{name}</span>
      </Help>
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
        const r = normalizePipelineReport(raw);
        if (!alive) return;
        if (r) setState({ s: "up", r });
        else setState({ s: "refused", why: "the pod sent an invalid safety report" });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        if (err instanceof ApiError && err.kind === "network") setState({ s: "offline" });
        else setState({ s: "refused", why: err instanceof Error ? err.message : "the pod refused the safety report" });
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
  const groups = state.s === "up" ? pipelineGroups(state.r) : null;
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Help text="Reads the pod's own module scan for safety-check wiring. Entry points are outward actions; helpers are shared modules that run inside the pod.">
        <span className="font-medium">Safety check</span>
      </Help>
        {state.s === "up" && groups ? (
          <div className="flex flex-wrap gap-1.5 text-xs">
            {groups.entryPoints.scanned > 0 ? (
              <Help text="Outward-facing actions that import a safety layer or call the shared gate helper, out of all entry points scanned.">
                <span className="rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-moss">
                  Entry points {groups.entryPoints.gated}/{groups.entryPoints.scanned} checked
                </span>
              </Help>
            ) : null}
            <Help text="Shared modules behind the pod's doors that import a safety layer or call the shared gate helper, out of all helpers scanned.">
              <span className="rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-moss">
                Helpers {groups.helpers.gated}/{groups.helpers.scanned} checked
              </span>
            </Help>
            <Help text="Modules the scan found without a safety-check import or gate call. Expand the lists above to see their names.">
              <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-ink-soft">
                {groups.helpers.unwired.length + groups.entryPoints.unwired.length} without
              </span>
            </Help>
            <Help text="Modules the operator exempted on purpose through the security.pipelineAllow config key. An exemption is a stated choice, not a failure.">
              <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-ink-soft">
                {state.r.exempt.length} exempt
              </span>
            </Help>
          </div>
        ) : state.s === "offline" ? (
          <span className="max-w-full break-words rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-xs text-err">Cannot reach the pod</span>
        ) : state.s === "refused" ? (
          <span className="max-w-full break-words rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-xs text-err">Not allowed - {state.why}</span>
        ) : null}
      </div>
      {state.s === "up" && groups ? (
        <>
          {groups.entryPoints.unwired.length > 0 ? (
            <details className="mt-2 text-xs text-ink-soft">
              <summary className="cursor-pointer font-medium text-ink">
                Show {groups.entryPoints.unwired.length} entry point{groups.entryPoints.unwired.length === 1 ? "" : "s"} without safety checks
              </summary>
              <p className="mt-1.5 break-words">{groups.entryPoints.unwired.join(", ")}</p>
            </details>
          ) : null}
          {groups.helpers.unwired.length > 0 ? (
            <details className="mt-2 text-xs text-ink-soft">
              <summary className="cursor-pointer font-medium text-ink">
                Show {groups.helpers.unwired.length} helper{groups.helpers.unwired.length === 1 ? "" : "s"} without safety checks
              </summary>
              <p className="mt-1.5 break-words">{groups.helpers.unwired.join(", ")}</p>
            </details>
          ) : null}
          {groups.helpers.unwired.length + groups.entryPoints.unwired.length > 0 ? (
            <p className="mt-1.5 text-xs text-ink-soft">
              The scan checks direct imports of sandbox, vaf, qos, or escrow, and
              calls to the shared gate helper. Entry points are actions other
              tools can call; helpers are shared modules that run inside the pod.
            </p>
          ) : (
            <p className="mt-2 text-xs text-ink-soft">Every checked module has its safety checks.</p>
          )}
        </>
      ) : null}
    </div>
  );
}

export default function Status() {
  const operatorSeat = useOperatorSeat();
  const healthProbe = useProbe("pod health", health);
  const toolsProbe = useProbe("pod actions", tools);
  const edgeProbe = useEdgeBreakers();

  return (
    <div>
      <Help text="Each row runs one live check and shows the pod's real answer. A green row means that check passed; a red row names the failure or refusal.">
        <h1 className="text-lg font-semibold">Status</h1>
      </Help>
      <p className="mt-1 text-sm text-ink-soft">
        See what works right now: this page, the site's connection, and the
        selected pod. A card turns green only when its check passes.
      </p>
      <div className="mt-6 space-y-2">
        <Card
          name="This app"
          help="The dashboard page itself loaded. This check does not call the pod."
          kind={{ s: "up", detail: "page loaded" }}
        />
        <Card
          name="Site connection"
          help="Reads this site's edge breaker view for the attached properties. It reports recent failures and whether a breaker paused calls."
          kind={edgeProbe}
          offlineText="Cannot reach this site's server right now"
        />
        <Card
          name="Pod health"
          help="Calls the pod's health read through the active route. It passes only when the pod answers with a healthy status."
          kind={healthProbe}
        />
        <Card
          name="Pod actions"
          help="Reads the pod's tool list through the active route. It passes only when the door returns a usable actions list for this seat."
          kind={toolsProbe}
        />
      </div>
      <div className="mt-2 space-y-2">
        {operatorSeat ? (
          <>
            <CoverageStatusCard />
            <PipelineScanCard />
          </>
        ) : (
          <div
            className="rounded-lg border border-line bg-surface px-3 py-3 text-sm"
            data-testid="status-pipeline-gate"
          >
            <Help text="The safety report is an admin-only read. Bind an operator seat in Settings to view it.">
              <p className="font-medium">Safety check needs an operator seat</p>
            </Help>
            <p className="mt-1 text-xs text-ink-soft">
              Reading the pod safety report is an admin action. Sign in with an
              admin account and bind an operator seat in Settings to view it.
            </p>
          </div>
        )}
      </div>
      <p className="mt-3 text-xs text-ink-soft">
        A red card means the check could not run, or the pod did not allow it.
      </p>
    </div>
  );
}
