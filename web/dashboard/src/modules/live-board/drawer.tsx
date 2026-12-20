import { useEffect, useRef } from "react";
import { AppLink } from "../../frame/AppLink";
import { useFocusTrap } from "../../frame/focus";
import type { BoardEvent } from "../../frame/events";
import { Help } from "../../frame/Tooltip";

/**
 * Focused event detail drawer. It stays a plain side panel with a close
 * button, Escape support, and an explicit pin control.
 */
export function EventDetailDrawer({
  event,
  familyLabel,
  summary,
  details,
  status,
  route,
  pinned,
  onTogglePin,
  onClose,
}: {
  event: BoardEvent;
  familyLabel: string;
  summary: string;
  details: string;
  status?: string;
  route?: string;
  pinned: boolean;
  onTogglePin: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLElement | null>(null);
  useFocusTrap(true, dialogRef);

  useEffect(() => {
    const onKey = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  let timeText = "";
  try {
    timeText = new Date(event.at).toLocaleString();
  } catch {
    timeText = String(event.at);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      data-testid="live-board-drawer"
    >
      <button
        type="button"
        aria-label="Close event details"
        onClick={onClose}
        className="absolute inset-0 bg-ink/30"
      />
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Event details"
        className="relative z-10 flex h-full w-full max-w-md flex-col overflow-y-auto border-l border-line bg-surface p-4 shadow-xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
              Event details
            </p>
            <h2 className="mt-0.5 text-base font-semibold">{familyLabel}</h2>
            <p className="mt-0.5 font-mono text-[10px] text-ink-soft">{timeText}</p>
          </div>
          <Help text="Close the event drawer and return to the row that opened it.">
            <button
              type="button"
              onClick={onClose}
              data-testid="live-board-drawer-close"
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Close
            </button>
          </Help>
        </div>

        <p className="mt-3 break-words text-sm text-ink-soft">{summary}</p>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {status ? (
            <span
              data-testid="live-board-drawer-status"
              className="rounded-full border border-line bg-paper px-2 py-0.5 text-[10px] text-ink-soft"
            >
              {`Status: ${status}`}
            </span>
          ) : null}
          <Help text="Pin keeps this event at the top of the live board list, even when filters change. Unpin removes it from the pinned set.">
            <button
              type="button"
              onClick={onTogglePin}
              aria-pressed={pinned}
              data-testid="live-board-drawer-pin"
              className={`rounded-md border px-2.5 py-1 text-xs ${
                pinned
                  ? "border-accent/50 bg-accent/10 text-accent hover:bg-accent/15"
                  : "border-line text-ink-soft hover:bg-ink/5"
              }`}
            >
              {pinned ? "Unpin event" : "Pin event"}
            </button>
          </Help>
          {route ? (
            <AppLink
              to={route}
              className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-ink/5"
            >
              {`Open ${familyLabel} page`}
            </AppLink>
          ) : null}
        </div>

        <Help text="The complete event payload the pod sent, shown as received. Long values wrap inside this panel.">
          <p className="mt-4 text-xs font-medium text-ink-soft">Full event data</p>
        </Help>
        <pre className="mt-1 flex-1 overflow-x-auto whitespace-pre-wrap break-words rounded border border-line bg-paper p-3 font-mono text-[10px] [overflow-wrap:anywhere]">
          {details}
        </pre>
      </section>
    </div>
  );
}
