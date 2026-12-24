import type { ReactNode } from "react";

/** The single spinner accent - no module ships an ad-hoc spinner (prd-web.md 10). */
export function Spinner({ size = 16, label }: { size?: number; label?: string }) {
  return (
    <span
      role="status"
      aria-live="polite"
      aria-label={label ?? "Loading"}
      style={{ width: size, height: size }}
      className="inline-block animate-spin rounded-full border-2 border-accent/25 border-t-accent"
    />
  );
}

/** Skeleton shimmer for panels - shapes, not decoration. */
export function Skeleton({ className = "" }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={`animate-pulse rounded bg-ink/10 dark:bg-ink/15 ${className}`}
    />
  );
}

/** Panel skeleton: the standard shape every async view initially renders. */
export function PanelSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div data-skeleton className="space-y-3">
      <Skeleton className="h-5 w-48" />
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-9 w-full" />
      ))}
    </div>
  );
}

/** Long-operation progress bar (one accent). */
export function Progress({
  value,
  max = 100,
  label = "Progress",
}: {
  value: number;
  max?: number;
  label?: string;
}) {
  const pct = Math.max(0, Math.min(100, (value / max) * 100));
  const rounded = Math.round(pct);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={rounded}
      aria-valuetext={`${rounded}%`}
      className="h-1.5 w-full overflow-hidden rounded-full bg-ink/10"
    >
      <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Honest empty state - sibling to the loading system. */
export function EmptyState({ title, detail }: { title: string; detail?: ReactNode }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4 text-sm">
      <p className="font-medium">{title}</p>
      {detail ? detail : <p className="mt-1 text-ink-soft">Nothing to show yet.</p>}
    </div>
  );
}
