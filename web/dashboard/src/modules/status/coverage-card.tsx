import { AppLink } from "../../frame/AppLink";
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
        <span className="font-medium">Tool coverage</span>
        <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-xs text-ink-soft">
          {summary.total} pod tools
        </span>
      </div>
      <p className="mt-1 text-xs text-ink-soft">
        {summary.guided} guided · {summary.explorerOnly} explorer-only · {summary.cliOnly} CLI-only
      </p>
      <p className="mt-1 text-xs text-ink-soft">
        Last preview walk: {summary.lastPreviewWalk ?? "not recorded"}
      </p>
      <p className="mt-2 text-xs text-ink-soft">
        <AppLink to="/tools">Open Tools explorer</AppLink> ·{" "}
        <AppLink to="/workbench">Open Workbench</AppLink>
      </p>
    </div>
  );
}
