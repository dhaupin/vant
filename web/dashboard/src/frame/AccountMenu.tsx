import { useEffect, useRef, useState } from "react";
import { UserRound } from "lucide-react";
import { useApp } from "../state";
import { AppLink } from "./AppLink";
import { Help, Modal } from "./Tooltip";
import { useFocusTrap } from "./focus";
import { signOutSession } from "./sign-out";

/** The short trigger label for the account menu. */
export function accountMenuLabel(account: { role: string } | null, hasToken: boolean): string {
  if (account) return account.role === "admin" ? "Admin" : "Viewer";
  return hasToken ? "Guest seat" : "Account";
}

/** Plain identity and seat status shown at the top of the account menu. */
export function accountMenuSummary(input: {
  account: { role: string } | null;
  property: string;
  bound: boolean;
  operator: boolean;
  hasToken: boolean;
}): { title: string; detail: string } {
  if (input.account) {
    const role = input.account.role === "admin" ? "Admin" : "Viewer";
    const detail = input.bound
      ? input.operator
        ? "Operator seat is active for this pod."
        : "Guest seat is saved on the server for this session."
      : "No pod seat for this pod yet.";
    return { title: `Signed in as ${role}`, detail };
  }
  if (input.hasToken) {
    return {
      title: "Tab-only guest seat",
      detail: "The token stays in this tab only and clears when the tab closes.",
    };
  }
  return { title: "Not signed in", detail: "Sign in to save your pod seat on the server." };
}

/**
 * Top-bar account and sign-out menu. It shows the account role, the current pod
 * seat, shortcuts to Settings and Connect, and the same confirmed sign-out flow
 * Settings uses.
 */
export function AccountMenu() {
  const property = useApp((s) => s.property);
  const account = useApp((s) => s.account);
  const bound = useApp((s) => s.boundFor.includes(s.property));
  const operator = useApp((s) => s.operatorFor.includes(s.property));
  const token = useApp((s) => s.tokens[s.property] ?? null);
  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(open, menuRef);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer);
    };
  }, [open]);

  const summary = accountMenuSummary({
    account,
    property,
    bound,
    operator,
    hasToken: !!token,
  });
  const label = accountMenuLabel(account, !!token);
  const signedIn = !!account || !!token;

  const doSignOut = async () => {
    setBusy(true);
    try {
      await signOutSession({ signedIn: !!account, property });
      setConfirmOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        data-testid="account-menu-button"
        aria-label="Account menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface px-2 text-xs text-ink-soft hover:bg-ink/5"
      >
        <UserRound size={15} />
        <span className="hidden max-w-16 truncate sm:inline">{label}</span>
      </button>
      {open ? (
        <div
          ref={menuRef}
          role="dialog"
          aria-label="Account menu"
          data-testid="account-menu"
          className="absolute right-0 z-50 mt-2 w-64 max-w-[calc(100vw-2rem)] rounded-lg border border-line bg-surface p-2 text-sm shadow-lg"
        >
          <div className="px-2 py-1.5">
            <p className="font-medium">{summary.title}</p>
            <p className="mt-0.5 text-xs text-ink-soft">
              Pod <span className="font-mono text-ink">{property}</span>
            </p>
            <p className="mt-1 text-xs text-ink-soft">
              <Help text="Shows whether this browser has an active pod seat for the current property. An operator seat comes from an admin account; a guest seat comes from a pasted vguest_ token.">
                {summary.detail}
              </Help>
            </p>
          </div>
          <div className="my-1 border-t border-line" />
          <div className="space-y-0.5">
            {signedIn ? (
              <AppLink
                to="/settings"
                onClick={() => setOpen(false)}
                className="block rounded px-2 py-1.5 text-sm text-ink-soft hover:bg-ink/5"
              >
                Settings
              </AppLink>
            ) : null}
            <AppLink
              to="/onboarding"
              onClick={() => setOpen(false)}
              className="block rounded px-2 py-1.5 text-sm text-ink-soft hover:bg-ink/5"
            >
              Connect page
            </AppLink>
            {!signedIn ? (
              <AppLink
                to="/"
                onClick={() => setOpen(false)}
                className="block rounded px-2 py-1.5 text-sm text-ink-soft hover:bg-ink/5"
              >
                Go to sign in
              </AppLink>
            ) : (
              <button
                type="button"
                data-testid="account-menu-signout"
                onClick={() => {
                  setOpen(false);
                  setConfirmOpen(true);
                }}
                className="block w-full rounded px-2 py-1.5 text-left text-sm text-err hover:bg-err/5"
              >
                {account ? "Sign out" : "Forget tab token"}
              </button>
            )}
          </div>
        </div>
      ) : null}
      <Modal
        title="Sign out?"
        open={confirmOpen}
        onClose={() => {
          if (!busy) setConfirmOpen(false);
        }}
        detail={
          account
            ? "This ends your account session and removes any pod tokens saved with it."
            : "This token lives only in this tab. Closing the tab also removes it."
        }
      >
        <p className="text-sm text-ink-soft">
          <Help text="This action takes effect for the current property or account session. It does not change anything on the pod; the pod keeps its own guest and operator records.">
            {account ? (
              <>
                End your account session? Any pod tokens saved on the server will be
                removed too, and you will return to the sign-in screen.
              </>
            ) : (
              <>
                Forget the token for pod <span className="font-mono">{property}</span>? It
                clears from this tab. Pages that need a seat will ask you to connect or
                sign in again.
              </>
            )}
          </Help>
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            data-testid="account-signout-cancel"
            onClick={() => setConfirmOpen(false)}
            disabled={busy}
            className="rounded-md border border-line px-3 py-1.5 text-sm hover:bg-ink/5 disabled:opacity-50"
          >
            Stay signed in
          </button>
          <button
            type="button"
            data-testid="account-signout-confirm"
            onClick={() => void doSignOut()}
            disabled={busy}
            className="rounded-md bg-err px-3 py-1.5 text-sm text-paper hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Signing out…" : account ? "Sign out" : "Forget token"}
          </button>
        </div>
      </Modal>
    </div>
  );
}
