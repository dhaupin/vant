import { useEffect, useRef, useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { Help } from "../../frame/Tooltip";

/**
 * Module: guests (catalog #12, Tier S) — P3 owner-seat rung.
 * The door's REAL guest surface is the contract (probed live 2026-10-16):
 *   guest_issue  { name, role?, scopeOwner?, trustLevel?, expires? }
 *                -> { token, guest }  (the raw token rides ONE response —
 *                hashed at rest — so this page shows it once and then
 *                honestly forgets it; a reload cannot bring it back)
 *   guest_list   {} -> { guests: [<public projections>] }
 *   guest_revoke { id } (denylist-backed: dead at once in every process)
 * Guest-issue/list/revoke are ADMIN-ONLY at the door. The controls show
 * only with an active operator seat; other seats get a plain notice. Any
 * pod refusal still renders verbatim. No sample roster is ever drawn.
 */

interface Guest {
  id: string;
  name?: string;
  role?: string;
  scopeOwner?: string | null;
  trustLevel?: string;
  createdAt?: number;
  expiresAt?: number | null;
  lastSeenAt?: number | null;
  revokedAt?: number | string | null;
}

const ROLES = ["observer", "human", "agent"] as const;
const TRUSTS = ["high", "medium", "low", "none"] as const;

export type GuestRowStatus = "active" | "expired" | "removed";

/** Status for one guest row; removed wins over expired, expired wins over active. */
export function guestRowStatus(
  guest: Pick<Guest, "revokedAt" | "expiresAt">,
  now: number = Date.now(),
): GuestRowStatus {
  if (guest.revokedAt) return "removed";
  if (
    typeof guest.expiresAt === "number" &&
    Number.isFinite(guest.expiresAt) &&
    guest.expiresAt <= now
  ) {
    return "expired";
  }
  return "active";
}

export function guestSummary(rows: Guest[], now: number = Date.now()) {
  let active = 0;
  let expired = 0;
  let removed = 0;
  for (const row of rows) {
    const status = guestRowStatus(row, now);
    if (status === "removed") removed += 1;
    else if (status === "expired") expired += 1;
    else active += 1;
  }
  return { total: rows.length, active, expired, removed };
}

/** One-line guest list summary that keeps expired guests apart from active ones. */
export function guestSummaryText(rows: Guest[], now: number = Date.now()): string {
  const counts = guestSummary(rows, now);
  const base = `${counts.total} ${counts.total === 1 ? "guest" : "guests"} on this pod`;
  if (counts.expired === 0 && counts.removed === 0) return base;
  return (
    `${base} · ${counts.active} active` +
    (counts.expired > 0 ? `, ${counts.expired} expired` : "") +
    (counts.removed > 0 ? `, ${counts.removed} removed` : "")
  );
}

/** One gate for the roster's async loads: only the newest `start()` ticket
 *  may paint its rows, so a slow refresh that answers after a revoke's
 *  reload cannot bring a removed guest back; `cancel()` (unmount) makes
 *  pending loads stale. */
export function rosterGate() {
  let latest = 0;
  return {
    start(): number {
      latest += 1;
      return latest;
    },
    current(ticket: number): boolean {
      return ticket === latest;
    },
    cancel(): void {
      latest += 1;
    },
  };
}

export default function Guests() {
  const [rosterVersion, setRosterVersion] = useState(0);
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to manage guests." />
    );
  }
  if (!operatorSeat) {
    return (
      <div>
        <Help text="Guest management needs an active operator seat. An admin account can bind one in Settings after minting a seat token on the pod.">
          <h1 className="text-lg font-semibold">Guests</h1>
        </Help>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Managing guests needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot view, create, or remove guests. Sign in
            with an admin account and bind an operator seat in Settings to
            manage guests.
          </p>
        </div>
      </div>
    );
  }

  const caps = toolsQ.isSuccess ? toolsByPrefix(toolsQ.data, "guest_") : [];
  const has = (n: string) => caps.some((c) => c.name === n);

  return (
    <div>
      <Help text="Guest tokens let people or agents use this pod with a role and trust level. The pod shows a new token once; it stores only a hash and cannot recover the token later.">
        <h1 className="text-lg font-semibold">Guests</h1>
      </Help>
      <p className="mt-1 text-sm text-ink-soft">
        Invite people or agents to use this pod. A new guest token appears
        once. Copy it before you reload or hide it.
      </p>

      {toolsQ.isPending ? <p className="mt-4 text-sm text-ink-soft">Loading guests…</p> : null}
      {toolsQ.isError ? (
        (() => {
          const e = toolsQ.error as ApiError;
          return e.kind === "network"
            ? <NotConnected why="The pod cannot be reached, so guest access cannot load." />
            : <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
        })()
      ) : null}
      {toolsQ.isSuccess && caps.length === 0 ? (
        <NotConnected why="This account cannot manage guests on this pod. Use vant guest issue, vant guest list, or vant guest revoke on the pod instead." />
      ) : null}

      {has("guest_list") ? <Roster version={rosterVersion} /> : null}
      {has("guest_issue") ? <IssueForm onIssued={() => setRosterVersion((v) => v + 1)} /> : null}
    </div>
  );
}

/* ---------------------------------------------------------------- roster */

async function callGuests<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const r = (await exec(name, args)) as { result?: T } & Record<string, unknown>;
  // The pod wraps results in { result }; tolerate unwrapped too.
  return (r && typeof r === "object" && "result" in r ? (r.result as T) : (r as unknown as T));
}

function Roster({ version }: { version: number }) {
  const [rows, setRows] = useState<Guest[] | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "refused">("loading");
  const [refusal, setRefusal] = useState<{ message: string; status?: number } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [revokedName, setRevokedName] = useState("");
  const loadGate = useRef<ReturnType<typeof rosterGate> | null>(null);
  const gateNow = (loadGate.current ??= rosterGate());
  useEffect(() => () => gateNow.cancel(), [gateNow]);

  const load = async () => {
    const ticket = gateNow.start();
    setState("loading");
    try {
      const r = await callGuests<{ guests?: Guest[] }>("guest_list", {});
      // an older load that answers after a newer one must not paint its rows
      if (!gateNow.current(ticket)) return;
      setRows(Array.isArray(r?.guests) ? r.guests : []);
      setRefusal(null);
      setState("ok");
    } catch (err) {
      if (!gateNow.current(ticket)) return;
      setRefusal(err instanceof ApiError ? err : { message: "The pod did not answer." });
      setState("refused");
    }
  };

  // refresh after an issue in the sibling form (version bumps on success)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [version]);

  const revoke = async (id: string, label: string) => {
    setBusyId(id);
    try {
      const r = await callGuests<{ revoked?: boolean }>("guest_revoke", { id });
      // The door answers { revoked: false } for an unknown id — honor the
      // typed verdict instead of a blanket success (no fake confirmations).
      if (r?.revoked === false) {
        setRefusal({ message: `The pod did not remove ${id}. The ID is unknown or already gone.` });
        setState("refused");
      } else {
        setRevokedName(label);
        await load();
      }
    } catch (err) {
      setRefusal(err instanceof ApiError ? err : { message: "The request did not reach the pod." });
      setState("refused");
    } finally {
      setBusyId(null);
      setConfirmId(null);
    }
  };

  const refreshDisabled = busyId !== null || state === "loading";

  if (state === "refused") {
    return (
      <section className="mt-6">
        <h2 className="text-base font-semibold">Guest list</h2>
        <p className="mt-0.5 text-xs text-ink-soft">People and agents who can use this pod.</p>
        <div className="mt-2">
          <Refusal error={refusal ?? { message: "The pod did not answer." }} onRetry={() => void load()} />
        </div>
      </section>
    );
  }

  if (state === "loading" || rows === null) {
    return (
      <section className="mt-6">
        <h2 className="text-base font-semibold">Guest list</h2>
        <p className="mt-2 text-sm text-ink-soft">Loading guests…</p>
      </section>
    );
  }

  return (
    <section className="mt-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <Help text="Every guest the pod knows, including expired and removed entries. The pod returns public guest fields only, never token secrets.">
            <h2 className="text-base font-semibold">Guest list</h2>
          </Help>
          <p className="mt-0.5 text-xs text-ink-soft">
            {guestSummaryText(rows)}.
          </p>
        </div>
        <Help text="Reads the guest list from the pod again, including any new or revoked guests.">
          <button
            type="button"
            onClick={() => void load()}
            disabled={refreshDisabled}
            className="text-xs text-ink-soft underline hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
          >
            Refresh list
          </button>
        </Help>
      </div>
      {revokedName ? (
        <p
          role="status"
          aria-live="polite"
          className="mt-2 rounded-md border border-moss/40 bg-moss/10 px-3 py-1.5 text-xs text-moss"
        >
          Access removed for <span className="font-mono">{revokedName}</span>. The change
          takes effect right away.
        </p>
      ) : null}
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-ink-soft">No guests yet. Invite one below and it will appear here.</p>
      ) : (
        <ul className="mt-2 divide-y divide-line rounded-lg border border-line bg-surface">
          {rows.map((g) => {
            const status = guestRowStatus(g);
            return (
            <li key={g.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
              <span className="font-medium">{g.name ?? g.id}</span>
              <Help text="The guest role decides what the door allows: observer reads, human reads and writes, and agent can also run actions allowed to agents.">
                <span className="rounded-full border border-line px-2 py-0.5 text-[10px] uppercase tracking-wide text-ink-soft">
                  {g.role ?? "role not set"}
                </span>
              </Help>
              {g.trustLevel ? (
                <Help text="The trust level is the guest's autonomy level. Higher trust allows more actions within the role.">
                  <span className="text-[10px] text-ink-soft">Trust: {g.trustLevel}</span>
                </Help>
              ) : null}
              {g.scopeOwner ? (
                <Help text="Scope limits this guest to one owner, such as a team or habitat. Empty means the guest is not scoped.">
                  <span className="font-mono text-[10px] text-accent">Scope: {g.scopeOwner}</span>
                </Help>
              ) : null}
              {status === "removed" ? (
                <Help text="This guest was revoked. The denylist is checked by every process, so access stops right away.">
                  <span className="text-[10px] text-err">
                    Removed {typeof g.revokedAt === "number" ? new Date(g.revokedAt).toLocaleString() : g.revokedAt}
                  </span>
                </Help>
              ) : status === "expired" ? (
                <Help text="The guest token passed its expiry time and is no longer accepted.">
                  <span className="text-[10px] text-err">
                    Expired {new Date(g.expiresAt as number).toLocaleString()}
                  </span>
                </Help>
              ) : g.expiresAt ? (
                <Help text="The guest token stops working at this time.">
                  <span className="text-[10px] text-ink-soft">Expires {new Date(g.expiresAt).toLocaleString()}</span>
                </Help>
              ) : (
                <Help text="This guest can use the pod now. No expiry time was set.">
                  <span className="text-[10px] text-moss">Active</span>
                </Help>
              )}
              {g.lastSeenAt ? (
                <Help text="The last time the pod recorded activity from this guest.">
                  <span className="text-[10px] text-ink-soft">Last seen {new Date(g.lastSeenAt).toLocaleString()}</span>
                </Help>
              ) : null}
              <Help text="The guest ID used by guest_revoke and the guest ledger.">
                <span className="text-[10px] text-ink-soft" title={g.id}>
                  ID <span className="break-all font-mono">{g.id}</span>
                </span>
              </Help>
              {status === "active" ? (
                confirmId === g.id ? (
                  <span className="ml-auto flex flex-wrap items-center gap-1">
                    <Help text="Confirming revokes this guest now. The pod's denylist takes effect in every process and cannot be undone.">
                      <span className="text-[10px] text-ink-soft">Remove access?</span>
                    </Help>
                    <Help text="Revokes this guest token with guest_revoke. Access stops right away.">
                      <button
                        type="button"
                        onClick={() => void revoke(g.id, g.name ?? g.id)}
                        disabled={busyId === g.id}
                        className="rounded border border-err/50 bg-err/10 px-2 py-0.5 text-xs text-err hover:bg-err/20 disabled:opacity-50"
                      >
                        {busyId === g.id ? "Removing…" : "Confirm remove"}
                      </button>
                    </Help>
                    <button
                      type="button"
                      onClick={() => setConfirmId(null)}
                      disabled={busyId === g.id}
                      className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5 disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </span>
                ) : (
                  <Help text="Asks for confirmation, then revokes this guest token. Access stops for every process right away.">
                    <button
                      type="button"
                      onClick={() => setConfirmId(g.id)}
                      disabled={busyId === g.id}
                      className="ml-auto rounded border border-err/40 px-2 py-0.5 text-xs text-err hover:bg-err/5 disabled:opacity-50"
                    >
                      Remove access
                    </button>
                  </Help>
                )
              ) : null}
            </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/* ---------------------------------------------------------------- issuer */

function IssueForm({ onIssued }: { onIssued?: () => void }) {
  const [name, setName] = useState("");
  const [role, setRole] = useState<(typeof ROLES)[number]>("observer");
  const [trust, setTrust] = useState<(typeof TRUSTS)[number]>("medium");
  const [scope, setScope] = useState("");
  const [busy, setBusy] = useState(false);
  const [shownToken, setShownToken] = useState<string | null>(null);
  const [shownGuest, setShownGuest] = useState<string>("");
  const [refusal, setRefusal] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "ok" | "fail">("idle");
  const tokenRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!shownToken) return;
    const reveal = (takeFocus: boolean) => {
      const el = tokenRef.current;
      if (!el) return;
      if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
      if (!takeFocus) return;
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
    };
    reveal(true);
    // The guest list refreshes for the new row after this render; reveal
    // the one-time token again once that layout shift has settled.
    const timer = window.setTimeout(() => reveal(false), 250);
    return () => window.clearTimeout(timer);
  }, [shownToken]);

  const copyToken = async () => {
    if (!shownToken) return;
    try {
      if (!navigator.clipboard) throw new Error("Clipboard not available");
      await navigator.clipboard.writeText(shownToken);
      setCopyState("ok");
    } catch {
      setCopyState("fail");
    }
  };

  const issue = async () => {
    const clean = name.trim();
    if (!clean || busy) return;
    setBusy(true);
    setRefusal("");
    const args: Record<string, unknown> = { name: clean, role, trustLevel: trust };
    if (scope.trim()) args.scopeOwner = scope.trim();
    try {
      const r = await callGuests<{ token?: string; guest?: Guest; code?: string; error?: string }>(
        "guest_issue",
        args,
      );
      if (r?.error) {
        setRefusal(String(r.error));
      } else if (r?.token) {
        setShownToken(r.token); // shown ONCE; never stored in any state but this
        setShownGuest(r.guest?.name ?? clean);
        setCopyState("idle");
        setName("");
        setScope("");
        onIssued?.();
      } else {
        setRefusal("The pod did not return a guest token. Try again or check the guest list.");
      }
    } catch (err) {
      setRefusal(err instanceof ApiError ? err.message : "The pod did not answer.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6 rounded-lg border border-line bg-surface p-4">
      <Help text="guest_issue creates a new guest token. The token is returned once and stored only as a hash on the pod.">
        <h2 className="text-base font-semibold">Invite a guest</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Pick a name, then choose what this guest can do and how much to trust
        it. Scope is optional. Use it to limit the guest to one owner, such as
        team:alpha.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Help text="A label for this guest, shown in the list and in audit events. It is not the guest ID and is not secret.">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void issue(); }}
            placeholder="Guest name"
            aria-label="Guest name"
            spellCheck={false}
            className="min-w-40 flex-1 rounded border border-line bg-paper px-2 py-1 text-sm outline-none focus:border-accent"
          />
        </Help>
        <Help text="Observer can read. Human can read and write. Agent can read, write, and run actions allowed to agents. The pod door still enforces each tool's class.">
          <select value={role} onChange={(e) => setRole(e.target.value as (typeof ROLES)[number])}
            aria-label="Guest role"
            className="w-full rounded border border-line bg-paper px-2 py-1 text-sm sm:w-auto">
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r === "observer" ? "Observer (read only)" : r === "human" ? "Human (read and write)" : "Agent (read, write, run)"}
              </option>
            ))}
          </select>
        </Help>
        <Help text="Sets the guest's autonomy level. Higher trust allows more actions within the chosen role.">
          <select value={trust} onChange={(e) => setTrust(e.target.value as (typeof TRUSTS)[number])}
            aria-label="Trust level"
            className="w-full rounded border border-line bg-paper px-2 py-1 text-sm sm:w-auto">
            {TRUSTS.map((t) => <option key={t} value={t}>Trust: {t}</option>)}
          </select>
        </Help>
        <Help text="Optional owner scope, such as team:alpha. When set, the guest is limited to that owner's data. Leave empty for no scope.">
          <input
            value={scope}
            onChange={(e) => setScope(e.target.value)}
            placeholder="Scope (optional), e.g. team:alpha"
            aria-label="Scope owner (optional)"
            spellCheck={false}
            className="w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs outline-none focus:border-accent sm:w-64"
          />
        </Help>
        <Help text="Calls guest_issue with these fields. A pod refusal is shown above the token area and no token is issued.">
          <button
            type="button"
            onClick={issue}
            disabled={busy || !name.trim()}
            className="w-full rounded bg-accent px-3 py-1 text-sm text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
          >
            {busy ? "Creating…" : "Create guest"}
          </button>
        </Help>
      </div>
      {refusal ? (
        <p className="mt-2 break-words rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
          {refusal}
        </p>
      ) : null}
      {shownToken ? (
        <div
          ref={tokenRef}
          tabIndex={-1}
          role="region"
          aria-label="New guest token"
          className="mt-3 rounded-md border border-accent/40 bg-accent/5 p-3 outline-none"
        >
          <p className="text-xs font-medium text-accent">
            Copy the token for {shownGuest} now. It is shown once and cannot be
            recovered after you reload or hide it. The pod stores only a hash.
          </p>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded border border-line bg-paper p-2 font-mono text-xs">
            {shownToken}
          </pre>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Help text="Copies the guest token to the clipboard. If the browser blocks the clipboard, select the token and copy it by hand.">
              <button
                type="button"
                onClick={() => void copyToken()}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
              >
                {copyState === "ok" ? "Copied" : "Copy token"}
              </button>
            </Help>
            <Help text="Hides the one-time token now. The pod stores only a hash, so the token cannot be shown again. Make sure you copied it first.">
              <button
                type="button"
                onClick={() => {
                  setShownToken(null);
                  setCopyState("idle");
                }}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
              >
                Hide token
              </button>
            </Help>
            <span role="status" aria-live="polite" className="text-xs text-ink-soft">
              {copyState === "fail"
                ? "Could not copy. Select the token and copy it yourself."
                : copyState === "ok"
                  ? "Copied to the clipboard."
                  : ""}
            </span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
