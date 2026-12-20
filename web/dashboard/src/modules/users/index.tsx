import { useEffect, useState } from "react";
import { ApiError, setUserStatus, users } from "../../api";
import { Help, Modal } from "../../frame/Tooltip";
import { useApp } from "../../state";

/**
 * Module: users (catalog #13 at /users, Tier S, phase P3 - now REAL).
 * The dashboard's OWN account admin (prd-web.md 3.5), distinct from pod
 * guests: the roster rides /api/users (admin-only), mutations ride
 * /api/users/set-status with the door's self-disable guard. The email
 * is stored HASHED server-side; the roster shows the hash and never
 * expands it. Viewer identities get the typed 403 stated verbatim.
 */

interface AccountRow {
  emailHash: string;
  role: "admin" | "viewer";
  status: "active" | "disabled";
  created: number;
}

type State =
  | { s: "loading" }
  | { s: "ok"; rows: AccountRow[] }
  | { s: "down"; msg: string };

/** Render a stored creation timestamp without crashing on bad rows. */
export function formatCreated(created: unknown): string {
  if (typeof created === "number" && Number.isFinite(created)) {
    const date = new Date(created);
    if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  }
  return "date not reported";
}

export default function Users() {
  const account = useApp((s) => s.account);
  const isAdmin = account?.role === "admin";
  const [state, setState] = useState<State>({ s: "loading" });
  const [confirm, setConfirm] = useState<{ row: AccountRow; next: "active" | "disabled" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = () => {
    setState({ s: "loading" });
    users()
      .then((data: { users?: AccountRow[] }) => setState({ s: "ok", rows: data.users ?? [] }))
      .catch((err: ApiError) =>
        setState({
          s: "down",
          msg: err.message,
        }),
      );
  };

  useEffect(() => {
    if (isAdmin) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  const applyStatus = async () => {
    if (!confirm) return;
    setBusy(true);
    setNotice(null);
    try {
      await setUserStatus(confirm.row.emailHash, confirm.next);
      setConfirm(null);
      load();
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : String(err));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };

  if (!isAdmin) {
    return (
      <div>
        <Help text="Dashboard accounts are separate from pod guest tokens. Accounts sign in with an email code, and the roster shows only a short email hash.">
          <h1 className="text-lg font-semibold">Users</h1>
        </Help>
        <p className="mt-1 text-sm text-ink-soft">
          Manage accounts for this dashboard. These are separate from pod guests.
          People sign in with an email code. We show only a short hash of each
          email address, never the address itself. The first account to sign in
          becomes an admin.
        </p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Managing accounts needs admin access</p>
          <p className="mt-1 text-ink-soft">
            {account
              ? "Only dashboard admins can see or change accounts. Ask an operator to make your account an admin, then sign in again."
              : "Only dashboard admins can see or change accounts. Sign in with the admin account first."}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div>
      <Help text="Dashboard accounts are separate from pod guest tokens. Accounts sign in with an email code, and the roster shows only a short email hash. The first account to sign in becomes an admin.">
        <h1 className="text-lg font-semibold">Users</h1>
      </Help>
      <p className="mt-1 text-sm text-ink-soft">
        Manage accounts for this dashboard. These are separate from pod guests.
        People sign in with an email code. We show only a short hash of each
        email address, never the address itself. The first account to sign in
        becomes an admin.
      </p>

      <div className="mt-6 rounded-lg border border-line bg-surface p-4">
        <Help text="This list comes from the dashboard's own account store. Only admins can see it; other accounts get an error, not an empty list. Disabling an account blocks sign-in and ends its sessions until an admin enables it again.">
          <h2 className="mb-2 text-base font-semibold">Dashboard accounts</h2>
        </Help>

        {state.s === "loading" ? (
          <p role="status" aria-live="polite" className="text-sm text-ink-soft">
            Loading dashboard accounts…
          </p>
        ) : null}
        {state.s === "down" ? (
          <p role="alert" className="rounded-md border border-err/40 bg-err/5 px-3 py-2 text-sm text-err">
            {state.msg.includes("E_FORBIDDEN")
              ? "Only dashboard admins can see accounts. You are signed in, but your account is not an admin. Ask an operator to make it an admin, then sign in again."
              : state.msg.includes("E_NO_SESSION")
                ? "You are signed out or your session ended. Sign in with your email code first. Only admins can see this page."
                : state.msg}
          </p>
        ) : null}
        {state.s === "ok" && state.rows.length === 0 ? (
          <p className="text-sm text-ink-soft">No accounts yet. The first person to sign in with an email code becomes the admin.</p>
        ) : null}
        {state.s === "ok" && state.rows.length > 0 ? (
          <ul className="space-y-1.5">
            {state.rows.map((row) => (
              <li
                key={row.emailHash}
                className="flex flex-wrap items-center gap-2 rounded-md border border-line px-3 py-1.5 text-xs"
              >
                <Help text="A one-way hash of the account email. The address itself is never sent to this page.">
                  <span className="font-mono text-[11px]">{row.emailHash.slice(0, 12)}...</span>
                </Help>
                <RoleChip role={row.role} />
                <Help text={row.status === "active" ? "This account can sign in now." : "This account is blocked and its sessions have ended."}>
                  <span
                    className={`rounded border px-1.5 py-0.5 ${
                      row.status === "active"
                        ? "border-line text-ink-soft"
                        : "border-err/50 bg-err/5 text-err"
                    }`}
                  >
                    {row.status === "active" ? "Active" : "Disabled"}
                  </span>
                </Help>
                <Help text="The date this account first signed in and was created in the dashboard store.">
                  <span className="ml-auto font-mono text-[10px] text-ink-soft">
                    Created {formatCreated(row.created)}
                  </span>
                </Help>
                <Help text={row.status === "active" ? "Asks for confirmation, then blocks sign-in and ends this account's sessions until an admin enables it again." : "Asks for confirmation, then lets this account sign in again right away."}>
                  <button
                    type="button"
                    onClick={() => setConfirm({ row, next: row.status === "active" ? "disabled" : "active" })}
                    className="rounded border border-line px-2 py-0.5 hover:bg-ink/5"
                  >
                    {row.status === "active" ? "Disable account" : "Enable account"}
                  </button>
                </Help>
              </li>
            ))}
          </ul>
        ) : null}

        {notice ? (
          <p role="alert" className="mt-3 break-words text-xs text-err">
            Could not update this account: {notice}
          </p>
        ) : null}
        <Help text="Reads the dashboard account store again. Disabled and enabled states update from the server.">
          <button
            type="button"
            onClick={load}
            disabled={state.s === "loading"}
            className="mt-3 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {state.s === "loading" ? "Refreshing…" : "Refresh list"}
          </button>
        </Help>
      </div>

      <Modal
        title={confirm?.next === "disabled" ? "Disable this account?" : "Enable this account?"}
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        detail={
          confirm?.next === "disabled"
            ? "All sign-ins and sessions stop until an admin enables this account again."
            : "This account can sign in again right away."
        }
      >
        <p className="text-sm text-ink-soft">
          Account <span className="font-mono">{confirm?.row.emailHash.slice(0, 12)}...</span> will be{" "}
          {confirm?.next === "disabled" ? "disabled" : "enabled"}.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Help text="Closes this dialog and leaves the account as it is.">
            <button
              type="button"
              onClick={() => setConfirm(null)}
              className="rounded-md border border-line px-3 py-1.5 text-sm hover:bg-ink/5"
            >
              Cancel
            </button>
          </Help>
          <Help text={confirm?.next === "disabled" ? "Blocks this account's sign-in and ends its sessions now. An admin can enable it again later." : "Lets this account sign in again now."}>
            <button
              type="button"
              onClick={() => void applyStatus()}
              disabled={busy}
              className={`rounded-md px-3 py-1.5 text-sm text-paper disabled:opacity-50 ${
                confirm?.next === "disabled" ? "bg-err hover:opacity-90" : "bg-accent hover:bg-accent-deep"
              }`}
            >
              {busy ? "Saving…" : confirm?.next === "disabled" ? "Disable account" : "Enable account"}
            </button>
          </Help>
        </div>
      </Modal>
    </div>
  );
}

function RoleChip({ role }: { role: "admin" | "viewer" }) {
  return (
    <Help text={role === "admin" ? "An admin can manage dashboard accounts, the signed-out page, and dashboard display settings." : "A viewer can sign in and use the dashboard, but cannot manage accounts or admin settings."}>
      <span
        className={`rounded border px-1.5 py-0.5 font-medium ${
          role === "admin" ? "border-accent/50 bg-accent/5 text-accent" : "border-line text-ink-soft"
        }`}
      >
        {role === "admin" ? "Admin" : "Viewer"}
      </span>
    </Help>
  );
}
