import { AppLink } from "../../frame/AppLink";
import { Help } from "../../frame/Tooltip";

export const LIVE_BOARD_TOUR_KEY = "bolete-tour-live-board-v1";

export interface LiveBoardTourStep {
  id: string;
  title: string;
  body: string;
  links?: Array<{ to: string; label: string }>;
}

/** The first-run tour steps for the live board. Pod today is visible to every
 *  connected seat; a guest sees which cards need an operator seat there. */
export function liveBoardTourSteps(operatorSeat: boolean): LiveBoardTourStep[] {
  const steps: LiveBoardTourStep[] = [
    {
      id: "stream",
      title: "Live status",
      body: "The badge at the top right shows the stream state. Live means this page is receiving events from the pod. New events appear at the top of the list. Use Pause to hold the list while you read, then Resume to catch up. Copy link copies the page link with your current filters.",
    },
    {
      id: "pod-today",
      title: "Pod today",
      body: operatorSeat
        ? "These five cards show the current era, agents, open votes, budgets, and recent audit. Each card opens its page. Use Refresh to read them again."
        : "These cards show the quick reads your seat can use. Cards that need an operator seat say so. Each readable card opens its page, and Refresh reads them again.",
    },
    {
      id: "filters",
      title: "Narrow by event type",
      body: "Use the chips to show one event group. All event types shows every group. Search by text and pick a status to narrow the list more. Saved views keep a filter set for this property and seat. The chosen view stays in the page link, so reloading keeps it. A chip appears only after the pod sends an event from that group.",
    },
    {
      id: "events",
      title: "Read an event",
      body: "Each row shows the group, a plain summary, and the time. Open Details to see the full event data in a side drawer. Pin an event to keep it at the top, even when filters change. Open the group label to go to the page that owns it.",
    },
    {
      id: "next",
      title: "Keep going",
      body: "Open your board pages to act on what you see. Status checks the connection. Settings changes your seat or theme.",
      links: [
        { to: "/agents", label: "Open Agents" },
        { to: "/status", label: "Check Status" },
        { to: "/settings", label: "Open Settings" },
      ],
    },
  ];
  return steps;
}

export function readTourDone(): boolean {
  try {
    return globalThis.localStorage?.getItem(LIVE_BOARD_TOUR_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeTourDone(done = true): void {
  try {
    if (done) globalThis.localStorage?.setItem(LIVE_BOARD_TOUR_KEY, "1");
    else globalThis.localStorage?.removeItem(LIVE_BOARD_TOUR_KEY);
  } catch {
    // Private mode: the tour still works for this page view.
  }
}

export function LiveBoardTour({
  steps,
  step,
  onBack,
  onNext,
  onSkip,
}: {
  steps: LiveBoardTourStep[];
  step: number;
  onBack: () => void;
  onNext: () => void;
  onSkip: () => void;
}) {
  if (steps.length === 0) return null;
  const current = steps[Math.min(Math.max(step, 0), steps.length - 1)];
  const last = step >= steps.length - 1;
  return (
    <section
      className="mt-4 rounded-lg border border-accent/40 bg-accent/5 p-4 text-sm"
      aria-label="Live board tour"
      data-testid="live-board-tour"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-wider text-accent">
            Live board tour
          </p>
          <h2 className="mt-0.5 text-sm font-semibold">{current.title}</h2>
        </div>
        <span className="text-xs text-ink-soft" data-testid="live-board-tour-step">
          Step {step + 1} of {steps.length}
        </span>
      </div>
      <p className="mt-1 text-xs text-ink-soft">{current.body}</p>
      {current.links ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {current.links.map((link) => (
            <AppLink
              key={link.to}
              to={link.to}
              className="rounded-md border border-line bg-surface px-2.5 py-1 text-xs hover:bg-ink/5"
            >
              {link.label}
            </AppLink>
          ))}
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Help text="Close the tour. You can reopen it from Tour in the board header, Settings, or /?tour=1.">
          <button
            type="button"
            onClick={onSkip}
            data-testid="live-board-tour-skip"
            className="text-xs text-ink-soft underline decoration-line hover:text-ink"
          >
            Skip tour
          </button>
        </Help>
        <div className="ml-auto flex gap-2">
          <Help text="Go back to the previous tour step.">
            <button
              type="button"
              onClick={onBack}
              disabled={step === 0}
              data-testid="live-board-tour-back"
              className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-ink/5 disabled:opacity-40"
            >
              Back
            </button>
          </Help>
          <Help text={last ? "Close the tour and mark it complete." : "Go to the next tour step."}>
            <button
              type="button"
              onClick={onNext}
              data-testid="live-board-tour-next"
              className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-paper hover:bg-accent-deep"
            >
              {last ? "Finish" : "Next"}
            </button>
          </Help>
        </div>
      </div>
    </section>
  );
}
