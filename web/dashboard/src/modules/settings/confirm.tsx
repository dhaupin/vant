import { useState } from "react";
import { Help, Modal } from "../../frame/Tooltip";
import { signOutSession } from "../../frame/sign-out";
import { useApp } from "../../state";

/**
 * The ONE modal system in use (Base UI Dialog behind the frame, 10):
 * an escalation-grade action always confirms with a typed modal.
 * Sign-out (prd-web.md 3.5): with a live email-OTP account, the
 * SERVER-SIDE session is destroyed (best-effort; the cookie is cleared
 * by the response either way) and bound tokens drop with it - the
 * session WAS their server home. The pasted-token-fallback mode keeps
 * its old tab-only sign-out.
 */
export function ConfirmationModal() {
  const [open, setOpen] = useState(false);
  const property = useApp((s) => s.property);
  const account = useApp((s) => s.account);

  const signOut = async () => {
    await signOutSession({ signedIn: !!account, property });
    setOpen(false);
  };

  return (
    <>
      <Help text="With an account session, sign-out ends the session on the server and removes pod tokens saved with it. Without an account, it forgets the tab-only token. You return to the sign-in screen.">
        <button
          onClick={() => setOpen(true)}
          className="rounded-md border border-err/40 px-3 py-1.5 text-sm text-err hover:bg-err/5"
        >
          {account ? "Sign out (end session)" : "Sign out (forget token)"}
        </button>
      </Help>
      <Modal
        title="Sign out?"
        open={open}
        onClose={() => setOpen(false)}
        detail={
          account
            ? "This ends your account session and removes any pod tokens saved with it."
            : "This token lives only in this tab. Closing the tab also removes it."
        }
      >
        <p className="text-sm text-ink-soft">
          {account ? (
            <>
              End your account session? Any pod tokens saved on the server
              will be removed too, and you will return to the sign-in screen.
            </>
          ) : (
            <>
              Forget the token for site{" "}
              <span className="font-mono">{property}</span>? You will return
              to the sign-in screen.
            </>
          )}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Help text="Closes this dialog and keeps your current session and tokens.">
            <button
              onClick={() => setOpen(false)}
              className="rounded-md border border-line px-3 py-1.5 text-sm hover:bg-ink/5"
            >
              Stay signed in
            </button>
          </Help>
          <Help text="Ends the account session or forgets the tab-only token now, then returns you to the sign-in screen.">
            <button
              onClick={() => void signOut()}
              className="rounded-md bg-err px-3 py-1.5 text-sm text-paper hover:opacity-90"
            >
              Sign out
            </button>
          </Help>
        </div>
      </Modal>
    </>
  );
}
