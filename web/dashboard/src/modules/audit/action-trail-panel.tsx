import { useEffect, useState } from "react";
import {
  classifyActionError,
  classifyActionResult,
  loadActionTrail,
  recordBrowserAction,
  saveActionTrail,
  type ActionTrailEntry,
} from "../../lib/action-trail";
import { Help } from "../../frame/Tooltip";

/**
 * Operator-only list of tool calls made from this browser (prd-web.md §13).
 * The trail is stored in this browser only, with tool name, time, and outcome
 * code — never arguments or results.
 */
export function formatActionTime(at: number): string {
  if (!Number.isFinite(at)) return "time not reported";
  try {
    return new Date(at).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return String(at);
  }
}

export function ActionTrailPanel({
  entries,
  onRefresh,
  onClear,
}: {
  entries: ActionTrailEntry[];
  onRefresh?: () => void;
  onClear?: () => void;
}) {
  return (
    <section
      className="mt-6 rounded-lg border border-line bg-surface p-4"
      data-testid="dashboard-action-trail"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <Help text="Tool calls made from this browser, with tool name, time, and outcome code. This list is local to this browser and holds no arguments or results.">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
              Dashboard action trail
            </h2>
          </Help>
          <p className="mt-1 text-xs text-ink-soft">
            Tool calls made from this browser. Stored in this browser only: tool name, time,
            and outcome code. Arguments and results are not kept.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {onRefresh ? (
            <Help text="Reads the browser's local action trail again.">
              <button
                type="button"
                onClick={onRefresh}
                data-testid="action-trail-refresh"
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
              >
                Refresh
              </button>
            </Help>
          ) : null}
          {entries.length > 0 && onClear ? (
            <Help text="Deletes the stored action trail from this browser. The pod's audit ledger is not changed.">
              <button
                type="button"
                onClick={onClear}
                data-testid="action-trail-clear"
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
              >
                Clear trail
              </button>
            </Help>
          ) : null}
        </div>
      </div>
      {entries.length === 0 ? (
        <p className="mt-3 text-sm text-ink-soft" data-testid="action-trail-empty">
          No dashboard tool calls recorded in this browser yet.
        </p>
      ) : (
        <ul className="mt-3 space-y-1.5" data-testid="action-trail-list">
          {entries.map((entry, index) => (
            <li
              key={`${entry.at}-${entry.tool}-${index}`}
              className="flex flex-wrap items-center gap-2 rounded border border-line px-2 py-1.5 text-xs"
            >
              <span className="font-mono text-[10px] text-ink-soft">
                {formatActionTime(entry.at)}
              </span>
              <span className="break-all font-mono font-medium">{entry.tool}</span>
              <span className={entry.ok ? "text-moss" : "text-err"}>
                {entry.ok ? "ok" : "refused"}
              </span>
              {entry.code ? (
                <span className="break-all font-mono text-[10px] text-err">{entry.code}</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function DashboardActionTrail() {
  const [entries, setEntries] = useState<ActionTrailEntry[]>([]);
  const refresh = () => setEntries(loadActionTrail());
  useEffect(() => {
    refresh();
  }, []);
  return (
    <ActionTrailPanel
      entries={entries}
      onRefresh={refresh}
      onClear={() => {
        saveActionTrail([]);
        setEntries([]);
      }}
    />
  );
}

export { classifyActionError, classifyActionResult, recordBrowserAction };
