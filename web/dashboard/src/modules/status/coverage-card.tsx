import { AppLink } from "../../frame/AppLink";
import { Help } from "../../frame/Tooltip";
import coverage from "../../generated/dashboard-coverage-status.json";

/**
 * Operator-only coverage status card (prd-web.md §13). The counts come from
 * labs/dashboard-coverage.json through the generated summary, checked by
 * `scripts/gen-dashboard-coverage-status.js --check`.
 */
export interface CoverageSummary {
  schema: number;
  source: string;
  total: number;
  guided: number;
  explorerOnly: number;
  cliOnly: number;
  lastPreviewWalk: string | null;
}

export function CoverageStatusCard({ summary = coverage }: { summary?: CoverageSummary }) {
  return (
    <div
      className="rounded-lg border border-line bg-surface px-3 py-3 text-sm"
      data-testid="status-coverage-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Help text="How the dashboard covers the pod's tool catalog: guided pages, explorer-only tools, and CLI-only tools.">
          <span className="font-medium">Tool coverage</span>
        </Help>
        <Help text="The number of tools in the live pod catalog covered by this dashboard's map.">
          <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-xs text-ink-soft">
            {summary.total} pod tools
          </span>
        </Help>
      </div>
      <Help text="Guided tools have a dedicated page here. Explorer-only tools are available through the Tools page. CLI-only tools stay on the pod host.">
        <p className="mt-1 text-xs text-ink-soft">
          {summary.guided} guided · {summary.explorerOnly} explorer-only · {summary.cliOnly} CLI-only
        </p>
      </Help>
      <Help text="The date of the last recorded dashboard preview walk. Not recorded means no walk is logged yet.">
        <p className="mt-1 text-xs text-ink-soft">
          Last preview walk: {summary.lastPreviewWalk ?? "not recorded"}
        </p>
      </Help>
      <p className="mt-2 text-xs text-ink-soft">
        <AppLink to="/tools">Open Tools explorer</AppLink> ·{" "}
        <AppLink to="/workbench">Open Workbench</AppLink>
      </p>
    </div>
  );
}
