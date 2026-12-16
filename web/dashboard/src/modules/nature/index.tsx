import { useMemo } from "react";
import { NotConnected, useDoorOpen } from "../../frame/conn";
import { useEvents, type BoardEvent } from "../../frame/events";
import { EmptyState } from "../../frame/ui";

/**
 * Module: nature (read-only).
 *
 * The pod has no MCP read actions for nature, leisure, tempo, or
 * consciousness. This page does not invent state. It shows the live
 * activity the pod already streams and names the real host commands
 * that change the engine.
 */

export const NATURE_FAMILIES = [
  "leisure",
  "tempo",
  "consciousness",
  "dream",
  "nature",
] as const;

const FAMILY_LABELS: Record<string, string> = {
  leisure: "Leisure",
  tempo: "Tempo",
  consciousness: "Consciousness",
  dream: "Dreams",
  nature: "Nature",
};

const SUMMARY_FIELDS = [
  "want",
  "label",
  "state",
  "from",
  "to",
  "budget",
  "remaining",
  "slicesFired",
  "slicesTotal",
  "momentum",
  "threshold",
  "lastSpark",
  "sessions",
  "totalChaos",
  "note",
  "reason",
  "duration",
  "sliceMs",
  "line",
  "kind",
  "id",
];

const FIELD_LABELS: Record<string, string> = {
  slicesFired: "slices fired",
  slicesTotal: "slices",
  lastSpark: "last spark",
  totalChaos: "total chaos",
  sliceMs: "slice",
};

export function natureFamilyLabel(family: string): string {
  return FAMILY_LABELS[family] ?? family;
}

/** Newest first, only the nature families, capped to a readable list. */
export function filterNatureEvents(ring: BoardEvent[], limit = 20): BoardEvent[] {
  const wanted = new Set<string>(NATURE_FAMILIES);
  return ring.filter((event) => wanted.has(event.family)).slice(-limit).reverse();
}

/** One plain line for a nature event, without hiding the raw answer. */
export function summarizeNatureEvent(raw: unknown): string {
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    const tapType = typeof record.tapType === "string" ? record.tapType : "";
    const parts: string[] = [];
    for (const key of SUMMARY_FIELDS) {
      const value = record[key];
      const label = FIELD_LABELS[key] ?? key;
      if (typeof value === "string" && value.trim()) {
        parts.push(`${label}: ${value.trim()}`);
      } else if (typeof value === "number" || typeof value === "boolean") {
        parts.push(`${label}: ${String(value)}`);
      }
    }
    const heading = tapType ? tapType.replace(/[:._-]+/g, " ").trim() : "";
    if (heading && parts.length > 0) return `${heading} - ${parts.join(" · ")}`;
    if (heading) return heading;
    if (parts.length > 0) return parts.join(" · ");
    return "New nature event";
  }
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return "New nature event";
}

/** Pretty raw answer for the fold; never throws on odd payloads. */
export function natureEventDetails(raw: unknown): string {
  try {
    const text = JSON.stringify(raw, null, 2);
    return text === undefined ? String(raw) : text;
  } catch {
    return String(raw);
  }
}

function Intro() {
  return (
    <>
      <h1 className="text-lg font-semibold">Nature</h1>
      <p className="mt-1 text-sm text-ink-soft">
        See the pod&apos;s needs, moods, leisure, and tempo in plain words. This
        page only reads live activity. It does not start, stop, or change the
        engine.
      </p>
    </>
  );
}

export default function Nature() {
  const open = useDoorOpen();
  const fan = useEvents();
  const events = useMemo(() => filterNatureEvents(fan.ring), [fan.ring]);

  if (!open) {
    return (
      <div>
        <Intro />
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see nature activity." />
        </div>
      </div>
    );
  }

  return (
    <div>
      <Intro />

      <section className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="text-sm font-semibold">What runs here</h2>
        <p className="mt-1 text-ink-soft">
          Nature is the pod&apos;s slow engine: it gathers small changes, holds
          free-time wants, and spreads attention across a wall-clock window.
          Consciousness reports state changes, leisure keeps the want-list, and
          tempo keeps the time budget. These are pod-side engines, not dashboard
          settings.
        </p>
      </section>

      <section className="mt-6" data-testid="nature-activity">
        <h2 className="text-sm font-semibold">Recent nature activity</h2>
        <p className="mt-1 text-xs text-ink-soft">
          Live events from leisure, tempo, consciousness, dreams, and nature.
          Newest first.
        </p>

        {fan.status === "live" && events.length === 0 ? (
          <div className="mt-3">
            <EmptyState
              title="Connected. No nature activity yet"
              detail={
                <p className="mt-1 text-ink-soft">
                  The stream is open. Nature events appear here when the pod
                  works.
                </p>
              }
            />
          </div>
        ) : null}

        {fan.status !== "live" ? (
          <div className="mt-3">
            <EmptyState
              title={
                fan.status === "down"
                  ? "Stream stopped"
                  : fan.status === "connecting"
                    ? "Connecting"
                    : "Not connected"
              }
              detail={
                <p className="mt-1 text-ink-soft">
                  {fan.status === "down"
                    ? "The event stream stopped. Open Status to check the connection."
                    : fan.status === "connecting"
                      ? "Connecting to the live stream…"
                      : "Sign in or connect a pod seat in Settings to see nature activity."}
                </p>
              }
            />
          </div>
        ) : null}

        {events.length > 0 ? (
          <ul className="mt-3 space-y-1.5">
            {events.map((event, index) => (
              <li
                key={`${event.at}-${index}`}
                className="rounded-md border border-line bg-surface px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="shrink-0 font-mono text-accent">
                    {natureFamilyLabel(event.family)}
                  </span>
                  <span className="min-w-0 flex-1 break-words text-ink-soft">
                    {summarizeNatureEvent(event.raw)}
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-[10px] text-ink-soft">
                    {new Date(event.at).toLocaleTimeString()}
                  </span>
                </div>
                <details className="mt-1 text-[10px] text-ink-soft">
                  <summary className="cursor-pointer">Details</summary>
                  <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                    {natureEventDetails(event.raw)}
                  </pre>
                </details>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="mt-6" data-testid="nature-controls">
        <h2 className="text-sm font-semibold">Where to change it</h2>
        <p className="mt-1 text-xs text-ink-soft">
          These controls stay on the pod host. This page does not run them.
        </p>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border border-line bg-surface p-3 text-sm">
            <h3 className="font-medium">Nature</h3>
            <p className="mt-1 text-xs text-ink-soft">
              Flywheel momentum, threshold, decay, and cosmic entropy.
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-ink-soft">
              <li>vant nature status</li>
              <li>vant nature config</li>
              <li>vant config set nature.threshold 100</li>
              <li>vant config set nature.decay 0.5</li>
              <li>vant config set nature.tickIntervalMs 60000</li>
              <li>vant config set entropy.cosmic true</li>
            </ul>
          </div>

          <div className="rounded-lg border border-line bg-surface p-3 text-sm">
            <h3 className="font-medium">Leisure</h3>
            <p className="mt-1 text-xs text-ink-soft">
              The persistent want-list for free time.
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-ink-soft">
              <li>vant leisure status</li>
              <li>vant leisure list</li>
              <li>vant leisure want &quot;read for pleasure&quot;</li>
              <li>vant leisure pursue &quot;read for pleasure&quot; --duration &quot;30 minutes&quot;</li>
            </ul>
          </div>

          <div className="rounded-lg border border-line bg-surface p-3 text-sm">
            <h3 className="font-medium">Tempo</h3>
            <p className="mt-1 text-xs text-ink-soft">
              Wall-clock budgets that spread attention across the window.
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-ink-soft">
              <li>vant tempo status</li>
              <li>vant tempo begin &quot;30 minutes&quot; --label exploring</li>
              <li>vant tempo receipts</li>
              <li>vant tempo end &lt;budgetId&gt;</li>
            </ul>
          </div>

          <div className="rounded-lg border border-line bg-surface p-3 text-sm">
            <h3 className="font-medium">Consciousness</h3>
            <p className="mt-1 text-xs text-ink-soft">
              The pod&apos;s state and awareness reports.
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-ink-soft">
              <li>vant consciousness status</li>
              <li>vant consciousness journal</li>
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}
