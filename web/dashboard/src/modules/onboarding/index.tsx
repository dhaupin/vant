import { useEffect, useRef, useState } from "react";
import { actions, useApp } from "../../state";
import { ApiError, health, timeoutSignal, tools } from "../../api";
import { AppLink } from "../../frame/AppLink";
import { useDoorOpen, useOperatorSeat } from "../../frame/conn";
import { EmptyState, Progress } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { isLocalPodHost } from "../../lib/profile";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: onboarding. The first-run connect walk: three typed steps, live
 * verdicts at each, no faked greens anywhere.
 *
 *   1. Connection      — this site's built-in pod link, or a direct pod door
 *                        address verified against /health and /mcp/tools
 *   2. Guest token     — the vguest_ paste, with pairing and operator links
 *   3. Open your board — the live board once a seat is active
 *
 * A user who signs in with email lands on the board with a setup banner; this
 * page turns that banner into a short, honest checklist.
 */

/** Count tools from the /mcp/tools answer; null when the response is not a usable tools list. */
export function readToolsCount(ok: boolean, body: unknown): number | null {
  if (!ok || !body || typeof body !== "object" || Array.isArray(body)) return null;
  const tools = (body as { tools?: unknown }).tools;
  return Array.isArray(tools) ? tools.length : null;
}

export type NormalizedEndpoint =
  | { ok: true; origin: string }
  | { ok: false; why: string };

/** Accept only an http(s) origin; a wrong scheme or junk text never gets saved. */
export function normalizePodEndpoint(raw: string): NormalizedEndpoint {
  const value = raw.trim().replace(/\/+$/, "");
  if (!value) {
    return { ok: false, why: "Enter a pod address with http:// or https://." };
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, why: "Enter a valid URL with http:// or https://." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, why: "Use an http:// or https:// address." };
  }
  // The same reach law the state and the direct call enforce: a plain http
  // address is for a loopback or private-LAN pod only, never a public host.
  if (parsed.protocol === "http:" && !isLocalPodHost(parsed.hostname)) {
    return {
      ok: false,
      why: "Plain http:// only works for a pod on your local network. Use https:// for any other address.",
    };
  }
  return { ok: true, origin: parsed.origin };
}

export type SiteProbe =
  | { ok: true; tools: number }
  | { ok: false; why: string };

type HealthRead = () => Promise<{ status?: string | number; ok?: boolean }>;
type ToolsRead = () => Promise<unknown>;

/** Turn a bridge failure into plain words a first-time user can act on. */
function probeError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.kind === "shape") {
      return "This site did not answer like a Vant pod. The site connection may not be set up. Choose Direct pod address to connect directly.";
    }
    if (error.kind === "network") {
      return "This site's pod connection did not answer. Check the site connection, or choose Direct pod address.";
    }
    return error.message;
  }
  return error instanceof Error ? error.message : fallback;
}

/** Probe the site bridge's health and tool list; a half answer is not a pass. */
export async function probeSiteConnection(
  readHealth: HealthRead = health,
  readTools: ToolsRead = tools,
): Promise<SiteProbe> {
  let h: { status?: string | number; ok?: boolean } | null;
  try {
    h = await readHealth();
  } catch (error) {
    return { ok: false, why: probeError(error, "The site connection did not answer.") };
  }
  if (!h || (h.status !== "ok" && h.ok !== true)) {
    return {
      ok: false,
      why: "Something answered, but it is not a healthy Vant pod. Check the site connection.",
    };
  }
  let list: unknown;
  try {
    list = await readTools();
  } catch (error) {
    return { ok: false, why: probeError(error, "The site connection did not return the action list.") };
  }
  const count = readToolsCount(true, list);
  if (count === null) {
    return {
      ok: false,
      why: "The pod health check passed, but its action list did not answer correctly.",
    };
  }
  return { ok: true, tools: count };
}

export type SetupProgress = {
  done: number;
  total: number;
  complete: boolean;
  steps: Array<{ key: "connection" | "seat" | "board"; label: string; done: boolean }>;
};

export function setupProgress(input: {
  directSaved: boolean;
  siteOk: boolean;
  seatReady: boolean;
}): SetupProgress {
  const connection = input.directSaved || input.siteOk;
  const seat = input.seatReady;
  const board = connection && seat;
  const steps: SetupProgress["steps"] = [
    { key: "connection", label: "Connection", done: connection },
    { key: "seat", label: "Guest seat", done: seat },
    { key: "board", label: "Live board", done: board },
  ];
  const done = steps.filter((step) => step.done).length;
  return { done, total: steps.length, complete: done === steps.length, steps };
}

function Step({
  n,
  title,
  help,
  ready,
  children,
}: {
  n: number;
  title: string;
  help: string;
  ready?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section
      className="mt-4 rounded-lg border border-line bg-surface p-4"
      data-testid={`onboarding-step-${n}`}
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="rounded-full border border-line px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
          Step {n}
        </span>
        <h2 className="text-base font-semibold">
          <Help text={help}>{title}</Help>
        </h2>
        {ready ? (
          <span className="ml-auto rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-[10px] font-medium text-moss">
            Ready
          </span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function CommandBlock({ command }: { command: string }) {
  const [copyState, setCopyState] = useState<"idle" | "ok" | "fail">("idle");
  const copy = async () => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("Clipboard not available");
      }
      await navigator.clipboard.writeText(command);
      setCopyState("ok");
    } catch {
      setCopyState("fail");
    }
  };
  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-2">
        <pre className="min-w-0 flex-1 overflow-x-auto rounded-md border border-line bg-paper px-3 py-2 font-mono text-xs text-ink">
          {command}
        </pre>
        <Help text="Copies this command to your clipboard. If the browser blocks the clipboard, select the text and copy it yourself.">
          <button
            type="button"
            onClick={() => void copy()}
            className="rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            {copyState === "ok" ? "Copied" : "Copy"}
          </button>
        </Help>
      </div>
      {copyState === "fail" ? (
        <p role="status" className="mt-1 text-[10px] text-ink-soft">
          Could not copy. Select the command and copy it yourself.
        </p>
      ) : null}
    </div>
  );
}

type SiteState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "ok"; tools: number }
  | { kind: "bad"; why: string };

function SiteConnectionPanel({
  state,
  onCheck,
}: {
  state: SiteState;
  onCheck: () => void;
}) {
  return (
    <div data-testid="site-connection">
      <p className="text-sm text-ink-soft">
        If your site owner attached a Vant pod to this dashboard, use the
        built-in connection. No address is needed.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Help text="Asks this site's bridge for pod health and the tool list. Both must answer before the site connection counts as ready.">
          <button
            type="button"
            onClick={onCheck}
            disabled={state.kind === "checking"}
            className="rounded-md border border-line px-2.5 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {state.kind === "checking" ? "Checking…" : "Check this site's connection"}
          </button>
        </Help>
        <AppLink to="/status" className="text-xs">
          Open Status
        </AppLink>
      </div>
      <p className="mt-2 text-xs text-ink-soft" role={state.kind === "bad" ? "alert" : "status"}>
        {state.kind === "idle" && "The site connection has not been checked yet."}
        {state.kind === "checking" && "Checking this site's connection…"}
        {state.kind === "ok" && (
          <span className="text-moss">
            ✓ Connected through this site. This pod offers {state.tools} action
            {state.tools === 1 ? "" : "s"}.
          </span>
        )}
        {state.kind === "bad" && <span className="text-accent">✗ {state.why}</span>}
      </p>
      {state.kind === "bad" ? (
        <p className="mt-1 text-xs text-ink-soft">
          If you run the pod yourself, choose{" "}
          <span className="font-medium text-ink">Direct pod address</span> above
          and enter its address.
        </p>
      ) : null}
    </div>
  );
}

function DirectDoorStep() {
  const saved = useApp((s) => s.podEndpoint);
  const [draft, setDraft] = useState(saved);
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "checking" }
    | { kind: "ok"; origin: string; tools: number }
    | { kind: "bad"; why: string }
  >({ kind: "idle" });

  // One probe at a time: the ticket drops a stale answer after a newer check,
  // a property change, or unmount. Enter calls the same guard as the button.
  const checkSeq = useRef(0);
  useEffect(() => () => {
    checkSeq.current += 1;
  }, []);

  const verify = () => {
    if (state.kind === "checking") return;
    const restored = normalizePodEndpoint(draft);
    if (!draft.trim()) {
      checkSeq.current += 1;
      actions.setPodEndpoint("");
      setState({
        kind: "bad",
        why: "Address cleared. The dashboard will use this site's connection again.",
      });
      return;
    }
    if (!restored.ok) {
      checkSeq.current += 1;
      setState({ kind: "bad", why: restored.why });
      return;
    }
    const origin = restored.origin;
    const seq = ++checkSeq.current;
    setState({ kind: "checking" });
    fetch(origin + "/health", { signal: timeoutSignal(8_000) })
      .then((r) => (r.ok ? r.json().then((j: { status?: unknown }) => j) : undefined))
      .then(async (healthBody) => {
        if (checkSeq.current !== seq) return;
        if (!healthBody || healthBody.status !== "ok") {
          setState({
            kind: "bad",
            why: "Something answered, but it is not a Vant pod. The health check failed, so the address was not saved.",
          });
          return;
        }
        try {
          const t = await fetch(origin + "/mcp/tools", { signal: timeoutSignal(8_000) });
          const j: unknown = await t.json().catch(() => null);
          if (checkSeq.current !== seq) return;
          const n = readToolsCount(t.ok, j);
          if (n === null) {
            setState({
              kind: "bad",
              why: "The pod health check passed, but its action list did not load from this browser.",
            });
            return;
          }
          actions.setPodEndpoint(origin);
          setState({ kind: "ok", origin, tools: n });
        } catch {
          if (checkSeq.current !== seq) return;
          setState({
            kind: "bad",
            why: "The pod health check passed, but its action list did not load from this browser.",
          });
        }
      })
      .catch(() => {
        if (checkSeq.current !== seq) return;
        setState({
          kind: "bad",
          why: "This browser cannot reach that address. Check that the pod is running and the URL is right. An https page can reach http://localhost but not another http:// address on your network.",
        });
      });
  };

  return (
    <div data-testid="direct-connection">
      <h3 className="text-sm font-semibold">
        <Help text="Connects this browser straight to a pod you run. The address is checked against the pod's health and tool list before it is saved.">Start the MCP door and enter its address</Help>
      </h3>
      <p className="mt-1 text-sm text-ink-soft">
        Run the MCP door on the computer that hosts your pod, then enter its
        address below. The default local address is{" "}
        <span className="font-mono text-ink">http://localhost:3457</span>. The{" "}
        <span className="font-mono text-ink">vant headless</span> command starts
        the MCP door and a health-only REST listener on port 3456.
      </p>
      <p className="mt-2 text-xs text-ink-soft">
        No pod yet? Install Vant with{" "}
        <span className="font-mono text-ink">npm install -g vant-os</span>, or pull{" "}
        <span className="font-mono text-ink">dhaupin/vant:0.8.6</span> from Docker Hub.
        See the{" "}
        <a
          href="https://vant.creadev.org/install"
          target="_blank"
          rel="noopener"
          className="text-accent underline"
        >
          install guide
        </a>{" "}
        for setup steps.
      </p>
      <CommandBlock command="vant mcp" />
      <div className="mt-3">
        <FieldLabel
          htmlFor="onboarding-pod-address"
          className="block text-xs text-ink-soft"
          label="Pod address"
          help="The HTTP or HTTPS origin of your pod's MCP door, for example http://localhost:3457. Leave it empty and check to clear a saved address."
        />
        <div className="mt-1 flex flex-col gap-2 sm:flex-row">
          <input
            id="onboarding-pod-address"
            type="url"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                verify();
              }
            }}
            placeholder="http://localhost:3457"
            className="min-w-0 w-full rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs sm:flex-1"
          />
          <Help text="Verifies the address from this browser against the pod's health and action list. The address is saved only after both pass.">
            <button
              type="button"
              onClick={verify}
              disabled={state.kind === "checking"}
              className="w-full shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50 sm:w-auto"
            >
              {state.kind === "checking" ? "Checking…" : "Check connection"}
            </button>
          </Help>
        </div>
      </div>
      <p className="mt-2 text-xs text-ink-soft">
        {state.kind === "checking" && <span>Checking the pod address…</span>}
        {state.kind === "idle" && saved && (
          <span>
            Pod address saved: <span className="font-mono text-ink">{saved}</span>. The
            dashboard and live board use it directly from this browser. Select Check
            connection to test it.
          </span>
        )}
        {state.kind === "idle" && !saved && (
          <span>No pod address set. Enter one above, or use this site&apos;s connection.</span>
        )}
        {state.kind === "bad" && <span className="text-accent">✗ {state.why}</span>}
        {state.kind === "ok" && (
          <span>
            ✓ Connected to <span className="font-mono text-ink">{state.origin}</span>.{" "}
            This pod offers {state.tools} action{state.tools === 1 ? "" : "s"}. The dashboard
            now uses this address. If the pod needs a key, some calls from another site may
            still be refused; the pod&apos;s own checks apply.
          </span>
        )}
      </p>
    </div>
  );
}

function TokenStep() {
  const property = useApp((s) => s.property);
  const account = useApp((s) => s.account);
  const boundFor = useApp((s) => s.boundFor);
  const operatorFor = useApp((s) => s.operatorFor);
  const carried = useApp((s) => s.tokens[property] ?? null);
  const [value, setValue] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  const bound = boundFor.includes(property);
  const operatorActive = bound && operatorFor.includes(property);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlight.current) return;
    const pasted = value.trim();
    if (!pasted.startsWith("vguest_") || pasted.length > 512) {
      setErr("That does not look like a guest token. Guest tokens start with vguest_ and are at most 512 characters.");
      return;
    }
    setErr(null);
    if (account) {
      inFlight.current = true;
      setBusy(true);
      try {
        const res = await fetch(`/api/session?p=${encodeURIComponent(property)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: pasted }),
          signal: timeoutSignal(10_000),
        });
        const data = (await res.json().catch(() => ({}))) as {
          bound?: boolean;
          error?: string;
          detail?: string;
        };
        if (res.ok && data.bound) {
          actions.setToken(property, null);
          actions.markBound(property);
          setNote("Guest seat saved on the server for this session. The browser holds no copy.");
          setValue("");
          return;
        }
        const why = data.detail ?? data.error ?? "The server did not accept this token.";
        setErr(`The guest seat was not saved. ${why}`);
        return;
      } catch {
        setErr("The server is not reachable. The guest seat was not saved. Try again.");
        return;
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    }
    setNote("No email session on this tab, so the token stays in this tab's session storage. It clears when the tab closes and is not logged.");
    actions.setToken(property, pasted);
    setValue("");
  };

  return (
    <>
      <p className="text-sm text-ink-soft">
        <Help text="Guest tokens start with vguest_ and decide what this seat can read or write. The pod checks the token on every call.">Create a guest token</Help> on the pod, then paste it below:
      </p>
      <CommandBlock command="vant guest issue --name dashboard" />
      <form onSubmit={submit} className="mt-3 flex flex-col items-stretch gap-2 sm:flex-row sm:items-end">
        <Help text="Paste a vguest_ token issued on the pod. A signed-in account saves it on the server; a signed-out tab keeps it only until close.">
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              if (err) setErr(null);
            }}
            placeholder="vguest_..."
            aria-label="Guest token"
            title="Paste a vguest_ token issued on the pod. It is never logged."
            className="block min-w-0 w-full rounded-md border border-line bg-paper px-2 py-1 font-mono text-xs outline-none focus:border-accent sm:w-56"
          />
        </Help>
        <Help text="Saves the pasted token on the server when you are signed in, or in this tab's session storage when you are not.">
          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
          >
            {busy ? "Adding…" : "Add guest token"}
          </button>
        </Help>
      </form>
      <p className="mt-2 text-xs text-ink-soft">
        {operatorActive
          ? "An operator seat is saved on the server for this session."
          : bound
            ? "A guest token is saved on the server for this session."
            : carried
              ? "A guest token is kept for this tab only. It clears when the tab closes."
              : "No guest token added yet."}
      </p>
      {note ? <p role="status" className="mt-2 text-xs text-ink-soft">{note}</p> : null}
      {err ? <p role="alert" className="mt-2 text-xs text-err">{err}</p> : null}
      <p className="mt-3 text-xs text-ink-soft">
        Have a pairing code? <AppLink to="/pairing">Redeem it on Pairing</AppLink> to
        get a guest token and an encryption key in one step.
      </p>
      {account?.role === "admin" && !operatorActive ? (
        <p className="mt-1 text-xs text-ink-soft">
          Admin? Bind a short-lived operator seat in{" "}
          <AppLink to="/settings">Settings</AppLink> to use admin actions.
        </p>
      ) : null}
    </>
  );
}

function BoardStep({ ready, operatorSeat }: { ready: boolean; operatorSeat: boolean }) {
  const where = useApp((s) => !!s.podEndpoint);
  return (
    <>
      <p className="text-sm text-ink-soft">
        {where
          ? "Your pod address is set. The live board connects to it directly, and calls use the same path. Chain shows that path."
          : "No pod address is set. The board uses this site's built-in connection and its attached properties."}
      </p>
      {!ready ? (
        <div className="mt-3">
          <EmptyState
            title="No seat is connected yet"
            detail={
              <p className="mt-1 text-ink-soft">
                Add a guest token in step 2 first. The live board opens when a seat
                can reach this pod.
              </p>
            }
          />
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <AppLink
          to="/"
          className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep"
        >
          Open the live board
        </AppLink>
        <AppLink
          to="/chain"
          className="rounded-md border border-line px-3 py-1.5 text-xs hover:bg-ink/5"
        >
          View the route
        </AppLink>
        {ready ? (
          <AppLink
            to="/agents"
            className="rounded-md border border-line px-3 py-1.5 text-xs hover:bg-ink/5"
          >
            See agents
          </AppLink>
        ) : null}
        {ready && operatorSeat ? (
          <AppLink
            to="/work"
            className="rounded-md border border-line px-3 py-1.5 text-xs hover:bg-ink/5"
          >
            Assign work
          </AppLink>
        ) : null}
      </div>
      <p className="mt-3 text-xs text-ink-soft">
        Step 1 checks the connection from this browser. An https page can reach{" "}
        <span className="font-mono">http://localhost</span> but not another http
        address. Step 2 keeps the guest token on the server when you are signed
        in, or in this tab when you are not.
      </p>
    </>
  );
}

export default function Onboarding() {
  const property = useApp((s) => s.property);
  const savedEndpoint = useApp((s) => s.podEndpoint);
  const account = useApp((s) => s.account);
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const [mode, setMode] = useState<"site" | "direct">(savedEndpoint ? "direct" : "site");
  const [site, setSite] = useState<SiteState>({ kind: "idle" });

  // Ticket for the site probe: a property change or a newer check makes any
  // answer still in flight stale, so it can never overwrite the current state.
  const siteSeq = useRef(0);
  const checkSite = () => {
    const seq = ++siteSeq.current;
    setSite({ kind: "checking" });
    probeSiteConnection()
      .then((result) => {
        if (siteSeq.current !== seq) return;
        setSite(result.ok ? { kind: "ok", tools: result.tools } : { kind: "bad", why: result.why });
      })
      .catch((error: unknown) => {
        if (siteSeq.current !== seq) return;
        setSite({
          kind: "bad",
          why: error instanceof Error ? error.message : "The site connection did not answer.",
        });
      });
  };

  useEffect(() => {
    if (savedEndpoint) return;
    const seq = ++siteSeq.current;
    setSite({ kind: "checking" });
    probeSiteConnection()
      .then((result) => {
        if (siteSeq.current !== seq) return;
        setSite(result.ok ? { kind: "ok", tools: result.tools } : { kind: "bad", why: result.why });
      })
      .catch((error: unknown) => {
        if (siteSeq.current !== seq) return;
        setSite({
          kind: "bad",
          why: error instanceof Error ? error.message : "The site connection did not answer.",
        });
      });
    return () => {
      if (siteSeq.current === seq) siteSeq.current += 1;
    };
  }, [savedEndpoint, property]);

  const progress = setupProgress({
    directSaved: !!savedEndpoint,
    siteOk: site.kind === "ok",
    seatReady: open,
  });
  const connectionReady = progress.steps[0].done;

  return (
    <div>
      <h1 className="text-lg font-semibold">
        <Help text="Connects this dashboard to a pod in three steps: choose a connection, add a guest token, then open the live board.">Connect your Vant</Help>
      </h1>
      <p className="mt-1 text-sm text-ink-soft">
        Set up this dashboard in three steps: connect to a pod, add a guest seat,
        and open your board. Each step shows a real answer from the pod.
      </p>
      {!account && !open ? (
        <p className="mt-2 text-xs text-ink-soft" data-testid="onboarding-signin-hint">
          Have an account? <AppLink to="/">Go to sign in</AppLink> to save your
          seat on the server instead of this tab.
        </p>
      ) : null}

      <section
        className="mt-4 rounded-lg border border-line bg-surface p-4"
        data-testid="setup-progress"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">
            <Help text="Counts the three setup steps as ready: a saved connection, an active seat, and the live board.">Setup progress</Help>
          </h2>
          <span className="text-xs text-ink-soft">
            {progress.done} of {progress.total} ready
          </span>
        </div>
        <div className="mt-2">
          <Progress label="Setup progress" value={progress.done} max={progress.total} />
        </div>
        <ul className="mt-2 grid gap-1 text-xs sm:grid-cols-3">
          {progress.steps.map((step) => (
            <li key={step.key} className={step.done ? "text-moss" : "text-ink-soft"}>
              {step.done ? "✓" : "○"} {step.label}
            </li>
          ))}
        </ul>
        {progress.complete ? (
          <p className="mt-2 text-xs font-medium text-moss" data-testid="setup-complete">
            Setup complete. Your pod connection and seat are ready.
          </p>
        ) : null}
      </section>

      <Step
        n={1}
        title="Connect to your pod"
        help="Choose this site's attached pod link or enter a direct pod address. The page checks real answers before it saves the address."
        ready={connectionReady}
      >
        <div
          role="tablist"
          aria-label="Connection method"
          className="mb-3 flex flex-wrap gap-1 rounded-md border border-line bg-paper p-1"
        >
          <Help text="Use the pod origin the site owner attached as VANT_PROPERTY_<ID>_ORIGIN. No address is needed from you.">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "site"}
              onClick={() => setMode("site")}
              className={`rounded px-2.5 py-1 text-xs ${
                mode === "site" ? "bg-surface font-medium text-ink shadow-sm" : "text-ink-soft hover:bg-ink/5"
              }`}
            >
              This site&apos;s connection
            </button>
          </Help>
          <Help text="Connect this browser straight to a pod you run or can reach on your network. The address is verified live before it is saved.">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "direct"}
              onClick={() => setMode("direct")}
              className={`rounded px-2.5 py-1 text-xs ${
                mode === "direct" ? "bg-surface font-medium text-ink shadow-sm" : "text-ink-soft hover:bg-ink/5"
              }`}
            >
              Direct pod address
            </button>
          </Help>
        </div>
        {mode === "site" ? (
          <SiteConnectionPanel state={site} onCheck={checkSite} />
        ) : (
          <DirectDoorStep />
        )}
      </Step>

      <Step
        n={2}
        title="Add a guest token"
        help="Issue a vguest_ token on the pod and paste it here. A saved account keeps the seat on the server; a signed-out tab keeps it only until close."
        ready={open}
      >
        <TokenStep />
      </Step>

      <Step
        n={3}
        title="Open your board"
        help="Once a connection and seat are ready, jump to the live board, inspect the route, or open agent and work pages."
        ready={progress.steps[2].done}
      >
        <BoardStep ready={progress.steps[2].done} operatorSeat={operatorSeat} />
      </Step>
    </div>
  );
}
