import type { ReactNode } from "react";
import { useApp } from "../state";

/** Build an in-app link that keeps the active property (?p=) on custom installs. */
export function propertyHref(to: string, property: string): string {
  const path = to.startsWith("/") ? to : `/${to}`;
  if (!property || property === "local") return path;
  return `${path}${path.includes("?") ? "&" : "?"}p=${encodeURIComponent(property)}`;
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
