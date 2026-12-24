import type { ReactNode } from "react";
import { useApp } from "../state";

/** Build an in-app link that keeps the active property (?p=) on custom installs.
 *  The query goes BEFORE a route hash: `/tools#name` becomes `/tools?p=work#name`,
 *  never `/tools#name?p=work` (which would hide ?p= inside the fragment and
 *  silently switch the tab back to the default property). */
export function propertyHref(to: string, property: string): string {
  const raw = to.startsWith("/") ? to : `/${to}`;
  if (!property || property === "local") return raw;
  const hashAt = raw.indexOf("#");
  const path = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const hash = hashAt >= 0 ? raw.slice(hashAt) : "";
  return `${path}${path.includes("?") ? "&" : "?"}p=${encodeURIComponent(property)}${hash}`;
}

/** Plain anchor link that preserves ?p=; renders without a router in SSR tests. */
export function AppLink({
  to,
  children,
  className = "underline decoration-line hover:decoration-ink-soft",
  onClick,
}: {
  to: string;
  children: ReactNode;
  className?: string;
  onClick?: () => void;
}) {
  const property = useApp((s) => s.property);
  return (
    <a href={propertyHref(to, property)} className={className} onClick={onClick}>
      {children}
    </a>
  );
}
