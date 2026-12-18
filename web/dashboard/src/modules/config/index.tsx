import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { actionErrorText } from "../../lib/action-result";
import { EmptyState } from "../../frame/ui";

/**
 * Module: config (catalog #16, Tier S). The dashboard reads a fixed small
 * allowlist of non-secret settings and states plainly that changes stay on
 * the pod host. The pod door is still the authority: an operator seat can
 * call vant_config_get only for this same safe key set.
 *
 * Owner decision (Round 161): `vant_config_set` stays host-only. It is not
 * on the operator-seat allowlist and can target keys outside SAFE_SETTINGS,
 * so the dashboard exposes no config write form.
 */

export const SAFE_SETTINGS = [
  { key: "server.port", label: "Server port" },
  { key: "mcp.port", label: "MCP port" },
  { key: "mcp.requireKey", label: "MCP key required" },
  { key: "log.level", label: "Log level" },
  { key: "storage.type", label: "Storage type" },
  { key: "agents.maxAgents", label: "Max agents" },
  { key: "market.skillsEnabled", label: "Skills market" },
  { key: "msg.encrypted", label: "Message encryption" },
  { key: "escrow.dailyCap", label: "Daily spend cap" },
  { key: "escrow.defaultBudget", label: "Default task budget" },
] as const;

export function formatConfigValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "Not set";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "Not set";
  if (typeof value === "string") {
    if (value === "true") return "On";
    if (value === "false") return "Off";
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

type SafeRow = { key: string; label: string; value: string };

function readValue(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.error === "string") {
    throw new ApiError(record.error, "refused", undefined, {
      ...(typeof record.code === "string" && record.code ? { code: record.code } : {}),
    });
  }
  return record.value;
}

function SafeConfigPanel() {
  const [rows, setRows] = useState<SafeRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr("");
    Promise.all(
      SAFE_SETTINGS.map(async (item) => {
        const raw = await exec("vant_config_get", { key: item.key });
        return {
          key: item.key,
          label: item.label,
          value: formatConfigValue(readValue(raw)),
        };
      }),
    )
      .then((next) => {
        if (alive) setRows(next);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setErr(actionErrorText(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [attempt]);

  return (
    <section
      className="mt-4 rounded-lg border border-line bg-surface p-4"
      data-testid="config-safe-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Safe settings to read</h2>
          <p className="mt-1 text-xs text-ink-soft">
            A fixed list of non-secret settings. Secret values and relay keys are
            not included.
          </p>
        </div>
        <button
          type="button"
          data-testid="config-refresh"
          onClick={() => setAttempt((n) => n + 1)}
          disabled={loading}
          className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink disabled:opacity-50"
        >
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>
      {err ? (
        <p
          role="alert"
          data-testid="config-safe-error"
          className="mt-2 break-words rounded border border-err/40 bg-err/5 p-3 text-xs text-err"
        >
          Safe settings could not load: {err}
        </p>
      ) : null}
      {rows && rows.length === 0 ? (
        <div className="mt-3" data-testid="config-safe-empty">
          <EmptyState
            title="No safe settings to show"
            detail="The pod returned no safe settings for this seat."
          />
        </div>
      ) : rows ? (
        <dl className="mt-3 grid gap-2 sm:grid-cols-2" data-testid="config-safe-rows">
          {rows.map((row) => (
            <div
              key={row.key}
              className="min-w-0 rounded border border-line bg-paper px-3 py-2"
              data-testid="config-safe-row"
            >
              <dt className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                {row.label}
              </dt>
              <dd className="mt-0.5 break-words font-mono text-xs">{row.value}</dd>
              <dd className="mt-0.5 break-all font-mono text-[10px] text-ink-soft">
                {row.key}
              </dd>
            </div>
          ))}
        </dl>
      ) : loading && !err ? (
        <p className="mt-3 text-sm text-ink-soft">Loading safe settings…</p>
      ) : null}
    </section>
  );
}

export default function Config() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return <NotConnected why="You are not connected yet. Sign in to view pod settings." />;
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The dashboard cannot reach the pod, so settings cannot load." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Loading pod settings…</p>;
  }

  const tools = toolsQ.data?.tools ?? [];
  const canReadSafe = tools.some(
    (t) =>
      typeof t.name === "string" &&
      t.name === "vant_config_get" &&
      t.allowed !== false &&
      (operatorSeat || t.guestClass === "read"),
  );

  return (
    <div>
      <h1 className="text-lg font-semibold">Config</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Read a few safe settings for this pod. Changes stay on the pod host.
      </p>
      <section className="mt-4" data-testid="config-actions">
        <div
          className="rounded-lg border border-line bg-surface p-4"
          data-testid="config-host-only"
        >
          <h2 className="text-sm font-semibold">Changes stay on the pod host</h2>
          <p className="mt-1 text-sm text-ink-soft">
            This dashboard does not change pod settings, even under an operator
            seat. Run{" "}
            <code className="break-all font-mono text-xs">
              vant config set &lt;key&gt; &lt;value&gt;
            </code>{" "}
            in a terminal on the pod host. Use{" "}
            <code className="break-all font-mono text-xs">
              vant config get &lt;key&gt;
            </code>{" "}
            there to read any other value.
          </p>
          <p className="mt-2 text-xs text-ink-soft">
            Secret values and relay keys are never shown here. Rotation stays on
            the host.
          </p>
        </div>
      </section>
      {canReadSafe ? (
        <SafeConfigPanel />
      ) : (
        <section className="mt-4" data-testid="config-safe-unavailable">
          <EmptyState
            title="Safe settings are not available for this seat"
            detail={
              <p className="mt-1 text-ink-soft">
                This account cannot read safe settings on this pod. Use{" "}
                <code className="break-all font-mono text-xs">
                  vant config get &lt;key&gt;
                </code>{" "}
                or{" "}
                <code className="break-all font-mono text-xs">
                  vant config set &lt;key&gt; &lt;value&gt;
                </code>{" "}
                in a terminal on the pod host.
              </p>
            }
          />
        </section>
      )}
    </div>
  );
}
