import { useEffect, useRef, useState } from "react";
import { actions, getState, readPropertyFromUrl, useApp, type DashRole } from "../state";
import { Help } from "./Tooltip";
import { Lander } from "./Lander";
import { AppLink } from "./AppLink";
import { timeoutSignal } from "../api";
import {
  NO_API_NOTICE,
  type AuthApiProbe,
  probeAuthApiStatus,
  shouldShowNoApiNotice,
  signInFailureMessage,
} from "./signin-failure";

/**
 * Login gate (prd-web.md 3.5, P2): email + one-time code is THE
 * entry - no token path is offered here (wave 19.17, owner call:
 * identity is verified by email first, the vguest_ paste moves inside
 * to Settings -> Connect your pod). The paste survives at the gate ONLY
 * when this deploy has no email/store config at all - the honest local
 * fallback that keeps Mode B installable. The session itself is
 * server-side (`bsess_` HttpOnly cookie) - the browser never holds the
 * pod token or the email. On load we PROBE /api/auth/session so a live
 * session is restored without flashing the login screen.
 *
 * (wave 19.28, owner) the signed-out page is the LANDER now: a real
 * landing page (header + right-side Sign in CTA + gloss/flow) whose CTA
 * opens the SAME sign-in component in a modal. The gate itself shrinks
 * to the session probe + the swap: live session -> children (the board);
 * none -> <Lander/>; probing -> a quiet splash, never a flash of either.
 */

export function AuthGate({ children }: { children: React.ReactNode }) {
  const token = useApp((s) => s.tokens[s.property] ?? null);
  const account = useApp((s) => s.account);
  const [probeState, setProbeState] = useState<"probing" | "done">("probing");

  // Restore a live server-side session before rendering anything.
  // First: rehydrate THIS TAB's pasted token from sessionStorage (a full
  // page load used to drop the in-memory token and flash the login gate —
  // live-caught on the preview). One-shot, not part of the probe loop.
  useEffect(() => {
    actions.restoreToken(getProperty());
    // (P6b gap fix) the pairwise-bound e2e channel key shares the token's
    // one-tab scope: rehydrate it alongside the token or a reload would
    // silently downgrade every door call to the direct bridge with a key
    // sitting unrestored in sessionStorage.
    actions.restoreChannelKey(getProperty());
    // (pass 274, §2.2 storage rung) then the DEVICE PROFILE: the sovereign
    // profile sealed in IndexedDB under the non-extractable device key
    // survives tab resets — possession IS the unlock, so this runs on
    // every mount and binds only what this tab is missing.
    void actions.restoreDeviceProfile();
  }, []);

  useEffect(() => {
    if (account) {
      setProbeState("done");
      return;
    }
    let alive = true;
    // Probe even when a tab token was restored: the live account session
    // still supplies the dashboard role and the server-side bound seat.
    fetch(`/api/auth/session?p=${encodeURIComponent(getProperty())}`, { signal: timeoutSignal() })
      .then(async (res) => {
        if (!alive) return;
        if (res.ok) {
          const data = (await res.json()) as { role?: string; bound?: boolean; operator?: boolean };
          const role: DashRole = data.role === "admin" ? "admin" : "viewer";
          const loaded = getProperty();
          actions.setAccount(
            { role },
            data.bound ? [loaded] : [],
            data.bound && data.operator ? [loaded] : [],
          );
        }
      })
      .catch(() => undefined) // undeployed functions: the login screen is honest
      .finally(() => {
        if (alive) setProbeState("done");
      });
    return () => {
      alive = false;
    };
  }, [account]);

  // `bound` is per property and the probe above only asked for the
  // property the tab LOADED on: after a switch, ask the server whether a
  // token is bound for the new one too, or a bound property reads as
  // unauthenticated (no stream, no tools) until a reload at its ?p=.
  const property = useApp((s) => s.property);
  useEffect(() => {
    if (!account || getState().boundFor.includes(property)) return;
    let alive = true;
    fetch(`/api/auth/session?p=${encodeURIComponent(property)}`, { signal: timeoutSignal() })
      .then(async (res) => {
        if (!alive || !res.ok) return;
        const data = (await res.json()) as { bound?: boolean; operator?: boolean };
        if (alive && data.bound) actions.markBound(property, !!data.operator);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [account, property]);

  if (token === null && account === null) {
    if (probeState === "probing") {
      return (
        <div className="grid min-h-screen place-items-center p-6">
          <p role="status" aria-live="polite" className="text-sm text-ink-soft">
            Checking for a live session...
          </p>
        </div>
      );
    }
    // Onboarding is the one page a visitor can read before sign-in: it can
    // connect a pod with a tab-only seat, and it offers a sign-in link.
    if (isOnboardingPath()) return children;
    return <Lander />;
  }
  return children;
}

/** The ?p= property the gate probes and rehydrates. The SAME strict charset
 *  as state.property and the router: an invalid value (for example ?p=Work)
 *  is "local" everywhere, never a raw key that probes the wrong property. */
export function getProperty(): string {
  return readPropertyFromUrl();
}

/** True only on /onboarding (trailing slash allowed); other routes stay gated. */
export function isOnboardingPath(pathname?: string): boolean {
  let p = pathname;
  if (p === undefined) {
    try {
      p = window.location.pathname;
    } catch {
      return false;
    }
  }
  return String(p || "").replace(/\/+$/, "") === "/onboarding";
}

type Step =
  | { s: "email" }
  | { s: "sent"; email: string; resendIn: number };

/**
 * THE sign-in component (wave 19.28): the email-code flow + the honest
 * paste-token fallback, hoisted so the lander's header CTA can open it
 * in a modal. Same internals the old gate rendered (email request/verify,
 * cooldowns, typed refusals); only the mount point changed - module scope
 * stays name-typed (the panels above are module-scope for focus law).
 */
export function SignInPanel() {
  const [step, setStep] = useState<Step>({ s: "email" });
  const [mode, setMode] = useState<"email" | "token">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  // null = not probed yet, -1 = answered, else the probe's status. Only a
  // definite "no handler" status raises the notice (see signin-failure.ts).
  const [apiProbe, setApiProbe] = useState<AuthApiProbe | null>(null);
  const resendTimer = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    void probeAuthApiStatus(
      (input, init) => fetch(input, init),
      timeoutSignal(8_000),
    ).then((probe) => {
      if (alive && probe !== null) setApiProbe(probe);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (step.s !== "sent") return;
    const interval = window.setInterval(() => {
      setStep((current) =>
        current.s === "sent" && current.resendIn > 0
          ? { ...current, resendIn: current.resendIn - 1 }
          : current,
      );
    }, 1000);
    resendTimer.current = interval;
    return () => window.clearInterval(interval);
  }, [step.s]);

  const request = async () => {
    const clean = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
      setErr("Enter a valid email address.");
      return;
    }
    setErr(null);
    try {
      const res = await fetch("/api/auth/request-otp", {
        method: "POST",
        signal: timeoutSignal(10_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: clean }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
      if (res.ok) {
        setStep({ s: "sent", email: clean, resendIn: 60 });
      } else if (data.error === "E_EMAIL_UNCONFIGURED" || data.error === "E_STORE_UNCONFIGURED") {
        setErr("Email sign-in is not set up on this site yet. Use the pod token option below.");
        setMode("token");
      } else if (data.error === "E_OTP_COOLDOWN") {
        setErr("A code was sent to that address recently. Wait a minute, then try again.");
      } else {
        setErr(signInFailureMessage({ status: res.status, body: data }));
      }
    } catch {
      setErr(signInFailureMessage({ status: 0, body: null }));
    }
  };

  const verify = async () => {
    if (step.s !== "sent") return;
    setErr(null);
    try {
      const res = await fetch("/api/auth/verify-otp", {
        method: "POST",
        signal: timeoutSignal(10_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: step.email, code: code.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        role?: string;
        error?: string;
        detail?: string;
      };
      if (res.ok && data.ok) {
        const role: DashRole = data.role === "admin" ? "admin" : "viewer";
        actions.setAccount({ role }, []);
        return;
      }
      const shaped =
        data.error === "E_OTP_MISMATCH"
          ? "That code is not correct. You have a limited number of tries."
          : data.error === "E_OTP_BURNED"
            ? "Too many wrong attempts; the code was burned. Request a fresh one."
            : data.error === "E_OTP_EXPIRED"
              ? "No active code for that address. Request a new one."
              : signInFailureMessage({ status: res.status, body: data });
      setErr(shaped);
      if (data.error === "E_OTP_BURNED" || data.error === "E_OTP_EXPIRED") setStep({ s: "email" });
    } catch {
      setErr(signInFailureMessage({ status: 0, body: null }));
    }
  };

  return mode === "email" ? (
    <EmailMode
      step={step}
      email={email}
      code={code}
      err={err}
      setEmail={setEmail}
      setCode={setCode}
      request={request}
      verify={verify}
      onResetEmail={() => setStep({ s: "email" })}
      noApiNotice={shouldShowNoApiNotice(apiProbe) ? NO_API_NOTICE : null}
    />
  ) : (
    <TokenMode err={err} setErr={setErr} />
  );
}

/**
 * The two panels are MODULE-scope components on purpose: while they were
 * inner functions of Login, every render minted a NEW component identity
 * and React unmounted/remounted the whole form. With the resend countdown
 * re-rendering Login every second, the code input lost focus (and the
 * mobile keyboard) exactly when the seconds changed - live-caught on a
 * phone during the first admin bootstrap. Hoisted, the DOM persists and
 * reconciliation keeps the input mounted.
 */

/** Wave 19.16 (owner): refusal text that carries a support mailbox
 *  renders it as a clickable mailto - the address arrives via JS from
 *  the typed-refusal JSON (EMAIL_SUPPORT env), never baked into a
 *  static asset. No mailto present = plain error line, unchanged. */
const SUPPORT_EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;

function SupportErr({ err }: { err: string }) {
  const m = SUPPORT_EMAIL_RE.exec(err);
  if (!m) return <p role="alert" className="mt-3 text-xs text-err">{err}</p>;
  const at = m.index;
  return (
    <p role="alert" className="mt-3 text-xs text-err">
      {err.slice(0, at)}
      <a href={`mailto:${m[0]}`} className="underline hover:text-ink">
        {m[0]}
      </a>
      {err.slice(at + m[0].length)}
    </p>
  );
}

type EmailModeProps = {
  step: Step;
  email: string;
  code: string;
  err: string | null;
  setEmail: (value: string) => void;
  setCode: (value: string) => void;
  request: () => Promise<void>;
  verify: () => Promise<void>;
  onResetEmail: () => void;
  /** Set when the site serves the app without its API at all. */
  noApiNotice?: string | null;
};

function EmailMode({
  step,
  email,
  code,
  err,
  setEmail,
  setCode,
  request,
  verify,
  onResetEmail,
  noApiNotice,
}: EmailModeProps) {
    const sent = step.s === "sent";
    return (
      <div className="mt-6 rounded-lg border border-line bg-surface p-4">
        <p className="text-sm font-medium">
          <Help text="Sign in to this dashboard site with an email one-time code. The code is single use, expires in 10 minutes, and the server stores only a hash of your email.">
            Sign in with a one-time code
          </Help>
        </p>
        {noApiNotice ? (
          <p
            role="status"
            data-testid="signin-no-api-notice"
            className="mt-3 rounded-md border border-line bg-paper px-3 py-2 text-xs text-ink-soft"
          >
            {noApiNotice}
          </p>
        ) : null}
        {!sent ? (
          <>
            <p className="mt-1 text-xs text-ink-soft">
              <Help text="Enter the email address for your dashboard account. A 6-digit code is sent only when an email sender is configured on this site.">
                Enter your dashboard email and we will send a single-use code.
                The server stores only a hash of your email.
              </Help>
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void request();
              }}
              className="mt-4 space-y-3"
            >
              <input
                type="email"
                aria-label="Email address"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="operator@example.com"
                className="w-full rounded-md border border-line bg-paper px-3 py-2 text-sm outline-none focus:border-accent"
              />
              <button
                type="submit"
                className="w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-paper hover:bg-accent-deep"
              >
                Send code
              </button>
            </form>
          </>
        ) : (
          <>
            <p className="mt-1 text-xs text-ink-soft">
              <Help text="Enter the 6-digit code from the email. The code is single use, expires in 10 minutes, and too many wrong tries burn it.">
                A code was sent to <span className="font-mono">{step.email}</span>.
                It expires in 10 minutes and works once.
              </Help>
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void verify();
              }}
              className="mt-4 space-y-3"
            >
              <input
                type="text"
                aria-label="One-time code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={8}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                placeholder="000000"
                className="w-full rounded-md border border-line bg-paper px-3 py-2 text-center font-mono text-lg tracking-widest outline-none focus:border-accent"
              />
              <button
                type="submit"
                className="w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-paper hover:bg-accent-deep"
              >
                Verify
              </button>
              <div className="flex items-center justify-between text-xs">
                <button
                  type="button"
                  disabled={step.resendIn > 0}
                  onClick={() => void request()}
                  className="text-ink-soft hover:text-ink disabled:opacity-50"
                >
                  Send a new code{step.resendIn > 0 ? ` (wait ${step.resendIn}s)` : ""}
                </button>
                <button
                  type="button"
                  onClick={onResetEmail}
                  className="text-ink-soft hover:text-ink"
                >
                  Use another email
                </button>
              </div>
            </form>
          </>
        )}
        {err ? <SupportErr err={err} /> : null}
        <p className="mt-4 text-xs text-ink-soft">
          After sign-in, follow the setup steps on the{" "}
          <AppLink to="/onboarding">Connect page</AppLink> to link your pod seat.
        </p>
      </div>
    );
  }

/** Only reachable when the deploy answered E_EMAIL_UNCONFIGURED /
 *  E_STORE_UNCONFIGURED: the honest local fallback, stated as what it
 *  is. Email-configured deploys never see this card (wave 19.17). */
function TokenMode({ err, setErr }: { err: string | null; setErr: (value: string | null) => void }) {
    const [value, setValue] = useState("");
    const property = useApp((s) => s.property);
    const account = useApp((s) => s.account);
    const [note, setNote] = useState<string | null>(null);

    const submit = async (e: React.FormEvent) => {
      e.preventDefault();
      const pasted = value.trim();
      if (!pasted.startsWith("vguest_")) {
        setErr("That is not a guest token. It starts with vguest_.");
        return;
      }
      setErr(null);
      if (account) {
        // live account session: bind the pod token SERVER-SIDE; the
        // browser never holds it (prd-web.md 3.5 session binding)
        try {
          const res = await fetch(`/api/session?p=${encodeURIComponent(property)}`, {
            method: "POST",
            signal: timeoutSignal(10_000),
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: pasted }),
          });
          const data = (await res.json().catch(() => ({}))) as { bound?: boolean };
          if (res.ok && data.bound) {
            actions.markBound(property);
            setNote("Saved to this session on the server.");
            setValue("");
            return;
          }
          setNote("The server did not save the token, so it stays only in this tab.");
        } catch {
          setNote("Could not reach the server, so the token stays only in this tab.");
        }
      }
      actions.setToken(property, pasted);
    };

    return (
      <div className="mt-6 rounded-lg border border-line bg-surface p-4">
        <p className="text-sm font-medium">
          <Help text="Fallback sign-in when this site has no email sender or account store configured. Paste a guest token from the pod host; a server session saves it, otherwise it stays in this tab only.">
            Use a pod token
          </Help>
        </p>
        <p className="mt-1 text-xs text-ink-soft">
          <Help text="A guest token starts with vguest_ and is issued on the pod host with vant guest issue. The guest role and tool allowlist decide what it can do.">
            Email sign-in is not set up here, so this site uses a pasted guest
            token. With an account session, the server saves it for this
            session. Without one, it stays in this tab's session storage,
            clears when the tab closes, and is never logged.
          </Help>
        </p>
        <form onSubmit={submit} className="mt-4 space-y-3">
          <input
            type="password"
            aria-label="Pod guest token"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="vguest_..."
            className="w-full rounded-md border border-line bg-paper px-3 py-2 font-mono text-sm outline-none focus:border-accent"
          />
          <button
            type="submit"
            className="w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-paper hover:bg-accent-deep"
          >
            Use token
          </button>
        </form>
        <Help text="Make a token on the pod host with `vant guest issue --name <seat>`. The guest role decides what the token can do.">
          <span className="mt-2 inline-block text-xs text-ink-soft">Where do tokens come from?</span>
        </Help>
        {note ? (
          <p role="status" aria-live="polite" className="mt-3 text-xs text-ink-soft">
            {note}
          </p>
        ) : null}
        {err ? <SupportErr err={err} /> : null}
      </div>
    );
}
