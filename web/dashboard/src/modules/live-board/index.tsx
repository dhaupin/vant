import { useEffect, useMemo, useState } from "react";
import { tools, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { Spinner, EmptyState } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { MODULES } from "../../frame/registry";
import { useEvents } from "../../frame/events";
import { useApp } from "../../state";
import { useDoorOpen } from "../../frame/conn";

/**
 * Module: live-board (catalog #1). Renders off the frame's ONE SSE
 * fanout - it never opens its own EventSource (prd-web.md 3.3 resp. 3).
 * Dead-board state is HONEST (6): it says which surface is missing.
 */
const manifest = MODULES.find((m) => m.id === "live-board")!;

const FAMILY_LABELS: Record<string, string> = {
  era: "eras",
  agent: "agents",
  task: "work",
  escrow: "budget holds and spending",
  market: "market",
  forum: "forum",
  msg: "messages",
};

function familyLabel(family: string): string {
  return FAMILY_LABELS[family] ?? family;
}

export default function LiveBoard() {
  const fan = useEvents();
  const property = useApp((s) => s.property);
  const open = useDoorOpen();
  const [attempt, setAttempt] = useState(0);
  const [bridge, setBridge] = useState<
    { kind: "loading" } | { kind: "ok"; count: number } | { kind: "down"; err: ApiError }
  >({ kind: "loading" });

  useEffect(() => {
    let alive = true;
    setBridge({ kind: "loading" });
    if (!open) {
      return () => {
        alive = false;
      };
    }
    tools()
      .then((t) => {
        if (alive) setBridge({ kind: "ok", count: t.tools?.length ?? 0 });
      })
      .catch((e: ApiError) => {
        if (alive) setBridge({ kind: "down", err: e });
      });
    return () => {
      alive = false;
    };
  }, [open, property, attempt]);

  const visible = useMemo(() => {
    const wanted = new Set<string>(manifest.families);
    return fan.ring.filter((e) => wanted.has(e.family)).slice(-25).reverse();
  }, [fan.ring]);

  const statusChip =
    fan.status === "live"
      ? { cls: "border-moss/40 bg-moss/10 text-moss", txt: "Live" }
      : fan.status === "connecting"
        ? { cls: "border-accent/40 bg-accent/10 text-accent", txt: "Connecting" }
        : fan.status === "down"
          ? { cls: "border-err/40 bg-err/10 text-err", txt: "Stream stopped" }
          : { cls: "border-line text-ink-soft", txt: "Not connected" };

  return (
    <div>
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold">Live board</h1>
        <span role="status" className={`rounded-full border px-2 py-0.5 text-xs ${statusChip.cls}`}>
          {fan.status === "connecting" ? <Spinner size={10} /> : null} {statusChip.txt}
        </span>
      </div>
      <p className="mt-1 text-sm text-ink-soft">
        Watch live events from this pod in one place. New events appear at the top.
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Help text="Events for these groups appear here as the pod works.">
          <span className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
            Event types
          </span>
        </Help>
        {manifest.families.map((f) => (
          <span
            key={f}
            className="rounded-full border border-line px-2.5 py-0.5 text-xs text-ink-soft"
          >
            {familyLabel(f)}
          </span>
        ))}
      </div>

      <div className="mt-6" aria-live="polite">
        {bridge.kind === "down" ? (
          <Refusal error={bridge.err} onRetry={() => setAttempt((n) => n + 1)} />
        ) : null}
        {fan.status === "live" && visible.length === 0 ? (
          <EmptyState
            title="Connected. No events yet"
            detail={
              <p className="mt-1 text-ink-soft">
                The stream is open. New events appear here as the pod works.
              </p>
            }
          />
        ) : null}
        {fan.status !== "live" && bridge.kind !== "down" ? (
          <EmptyState
            title={fan.status === "down" ? "Stream stopped" : fan.status === "connecting" ? "Connecting" : "Not connected"}
            detail={
              <p className="mt-1 text-ink-soft">
                {fan.status === "down"
                  ? "The event stream stopped. Open Status to check the connection."
                  : fan.status === "connecting"
                    ? "Connecting to the live stream…"
                    : "Sign in or connect a pod seat in Settings to start the live stream."}
              </p>
            }
          />
        ) : null}
        {visible.length > 0 ? (
          <ul className="space-y-1.5">
            {visible.map((e, i) => (
              <li
                key={`${e.at}-${i}`}
                className="flex items-baseline gap-2 rounded-md border border-line bg-surface px-3 py-1.5 text-xs"
              >
                <span className="font-mono text-accent">{familyLabel(e.family)}</span>
                <span className="min-w-0 flex-1 truncate text-ink-soft">
                  {summarize(e.raw)}
                </span>
                <span className="font-mono text-[10px] text-ink-soft">
                  {new Date(e.at).toLocaleTimeString()}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

function summarize(raw: unknown): string {
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    const agent = typeof r.agentId === "string" ? r.agentId : undefined;
    const text = typeof r.text === "string" ? r.text : undefined;
    const parts = [agent, text].filter(Boolean);
    if (parts.length > 0) return parts.join(": ");
    const extra = ["summary", "title", "kind", "type", "message"]
      .map((key) => (typeof r[key] === "string" ? (r[key] as string).trim() : ""))
      .filter(Boolean);
    if (extra.length > 0) return extra.join(": ").slice(0, 140);
    return "New event";
  }
  return String(raw ?? "New event");
}
