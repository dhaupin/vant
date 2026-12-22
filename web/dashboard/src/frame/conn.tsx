import { useQuery } from "@tanstack/react-query";
import { tools } from "../api";
import { useApp } from "../state";
import { AppLink } from "./AppLink";

/**
 * The honest-connection layer (owner directive: NO fake data, NO bloat -
 * if it is not connected, SAY so, plainly). Every module renders through
 * these; nobody invents list-shaped filler while a bridge is down.
 */

/**
 * The ONE "may I call the door" verdict: a pasted token OR a live account
 * session whose pod token is bound SERVER-SIDE (prd-web.md 3.5 - the
 * HttpOnly cookie carries it, the browser holds no copy). `useToolsQuery`
 * already honours both lanes, so a module that gates on the PASTED token
 * alone says "Not connected" to a server-bound session while the rest of
 * the dashboard works. Measured 2026-12-14 on a local pod: /work, /brain,
 * /budgets and /config refused; /agents, /chat, /forum and /market were
 * live. Four copies of the wrong gate, one rule.
 */
export function useDoorOpen(): boolean {
  const token = useApp((s) => s.tokens[s.property] ?? null);
  const account = useApp((s) => s.account);
  const bound = useApp((s) => s.boundFor.includes(s.property));
  return !!token || (!!account && bound);
}

/** Admin-only dashboard controls need an active operator seat for this pod.
 *  A guest seat or viewer account never counts, even when the pod's tool
 *  list still advertises admin tools. */
export function useOperatorSeat(): boolean {
  const account = useApp((s) => s.account);
  const bound = useApp((s) => s.boundFor.includes(s.property));
  const operator = useApp((s) => s.operatorFor.includes(s.property));
  return !!account && account.role === "admin" && bound && operator;
}

/** The cache key for the per-seat tool list. The seat revision rides the
 *  key so swapping a pasted token or seat status refetches at once instead
 *  of showing the previous seat's allowlist for up to staleTime. */
export function toolsQueryKey(input: {
  property: string;
  token: boolean;
  account: boolean;
  bound: boolean;
  operator: boolean;
  seatRevision: number;
}): readonly [string, string, "tokened" | "bound" | "anon", "seat" | "noseat", number] {
  return [
    "tools",
    input.property,
    input.token ? "tokened" : input.account && input.bound ? "bound" : "anon",
    input.operator ? "seat" : "noseat",
    input.seatRevision,
  ];
}

export function useToolsQuery() {
  const property = useApp((s) => s.property);
  const token = useApp((s) => s.tokens[s.property] ?? null);
  const account = useApp((s) => s.account);
  const bound = useApp((s) => s.boundFor.includes(s.property));
  const operator = useApp((s) => s.operatorFor.includes(s.property));
  const seatRevision = useApp((s) => s.seatRevision);
  // authed = pasted token OR a live account session (pod tokens bound
  // SERVER-SIDE ride the HttpOnly cookie; prd-web.md 3.5)
  const authed = !!token || (!!account && bound);
  return useQuery({
    queryKey: toolsQueryKey({
      property,
      token: !!token,
      account: !!account,
      bound,
      operator,
      seatRevision,
    }),
    queryFn: tools,
    enabled: authed,
    staleTime: 60_000,
    retry: false,
  });
}

export interface ToolCap {
  name: string;
  description?: string;
  allowed?: boolean;
  /** The door's guest classification: only `read` works for a non-operator guest. */
  guestClass?: "read" | "write" | "admin";
}

export function toolsByPrefix(
  data: { tools?: Array<{ name: string; description?: string; allowed?: boolean; guestClass?: "read" | "write" | "admin" }> } | undefined,
  prefix: string,
): ToolCap[] {
  if (!data || !Array.isArray(data.tools)) return [];
  return data.tools.filter((t) => typeof t.name === "string" && t.name.startsWith(prefix));
}

/** The ONE plain refusal-of-connection statement. One short paragraph,
 *  the reason, the recoveries. No decoration, no fake list items. */
export function NotConnected({ why }: { why: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4 text-sm">
      <p className="font-medium">Not connected</p>
      <p className="mt-1 text-ink-soft">{why}</p>
      <p className="mt-2 text-xs text-ink-soft">What to do next:</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <AppLink
          to="/onboarding"
          className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-paper hover:bg-accent-deep"
        >
          Connect your pod
        </AppLink>
        <AppLink
          to="/settings"
          className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-ink/5"
        >
          Open Settings
        </AppLink>
        <AppLink
          to="/status"
          className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-ink/5"
        >
          Check Status
        </AppLink>
      </div>
    </div>
  );
}
