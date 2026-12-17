import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { actions, useApp } from "../../state";
import { Help } from "../../frame/Tooltip";
import { timeoutSignal } from "../../api";

/**
 * Module: onboarding (wave 19.25). THE CONNECT-your-vant walk: three
 * typed steps, live verdicts at each — no faked greens anywhere.
 *
 *   1. Start the pod door — vant mcp, address check against /health and
 *                           /mcp/tools (same truth the Settings card pins)
 *   2. Add a guest token  — the vguest_ paste, right here (same bind law
 *                           as Settings: server-side with a session,
 *                           tab storage without)
 *   3. Open your board    — the live board, already riding the lane
 *
 * Nothing here calls a relay or a bridge it did not verify; every
 * refusal names why (the pass-217 honesty directive).
 */

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="mt-6 rounded-lg border border-line bg-surface p-4">
      <div className="mb-2 flex items-center gap-2">
        <span className="rounded-full border border-line px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
          Step {n}
        </span>
        <h2 className="text-base font-semibold">{title}</h2>
      </div>
      {children}
    </section>
  );
}

/** Count tools from the /mcp/tools answer; null when the response is not a usable tools list. */
export function readToolsCount(ok: boolean, body: unknown): number | null {
  if (!ok || !body || typeof body !== "object" || Array.isArray(body)) return null;
  const tools = (body as { tools?: unknown }).tools;
  return Array.isArray(tools) ? tools.length : null;
}

function DoorStep() {
  const saved = useApp((s) => s.podEndpoint);
  const [draft, setDraft] = useState(saved);
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "checking" }
    | { kind: "ok"; origin: string; tools: number }
    | { kind: "bad"; why: string }
  >({ kind: "idle" });

  const verify = () => {
    const ep = draft.trim().replace(/\/+$/, "");
    if (!ep) {
      actions.setPodEndpoint("");
      setState({ kind: "bad", why: "Address cleared. The dashboard will use this site's built-in connection again." });
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(ep);
    } catch {
      setState({ kind: "bad", why: "Enter a valid URL with http:// or https://." });
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      setState({ kind: "bad", why: "Use an http:// or https:// address." });
      return;
    }
    const origin = parsed.origin;
    setState({ kind: "checking" });
    fetch(origin + "/health", { signal: timeoutSignal(8_000) })
      .then((r) => (r.ok ? r.json().then((j: { status?: unknown }) => j) : undefined))
      .then(async (health) => {
        if (!health || health.status !== "ok") {
          setState({ kind: "bad", why: "Something answered, but it is not a Vant pod. The health check failed, so the address was not saved." });
          return;
        }
        try {
          const t = await fetch(origin + "/mcp/tools", { signal: timeoutSignal(8_000) });
          const j: unknown = await t.json().catch(() => null);
          const n = readToolsCount(t.ok, j);
          if (n === null) {
            setState({ kind: "bad", why: "The pod health check passed, but its action list did not load from this browser." });
            return;
          }
          actions.setPodEndpoint(origin);
          setState({ kind: "ok", origin, tools: n });
        } catch {
          setState({ kind: "bad", why: "The pod health check passed, but its action list did not load from this browser." });
        }
      })
      .catch(() => {
        setState({ kind: "bad", why: "This browser cannot reach that address. Check that the pod is running and the URL is right. An https page can reach http://localhost but not another http:// address on your network." });
      });
  };

  return (
    <Step n={1} title="Start the MCP door and enter its address">
      <p className="text-sm text-ink-soft">
        Run the MCP door on the computer that hosts your pod, then enter its
        address below. The default local address is{" "}
        <span className="font-mono text-ink">http://localhost:3457</span>.
        The <span className="font-mono text-ink">vant all</span> command also
        serves the REST API on 3456.
      </p>
      <pre className="mt-2 overflow-x-auto rounded-md border border-line bg-paper px-3 py-2 font-mono text-xs text-ink">
        vant mcp
      </pre>
      <label className="mt-3 block">
        <span className="text-xs text-ink-soft">Pod address</span>
        <div className="mt-1 flex flex-col gap-2 sm:flex-row">
          <input
            type="url"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") verify(); }}
            placeholder="http://localhost:3457"
            className="min-w-0 w-full rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs sm:flex-1"
          />
          <button
            type="button"
            onClick={verify}
            disabled={state.kind === "checking"}
            className="w-full shrink-0 rounded-md border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50 sm:w-auto"
          >
            {state.kind === "checking" ? "Checking…" : "Check connection"}
          </button>
        </div>
      </label>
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
          <span>No pod address set. The dashboard uses this site&apos;s built-in connection.</span>
        )}
        {state.kind === "bad" && <span className="text-accent">✗ {state.why}</span>}
        {state.kind === "ok" && (
          <span>
            ✓ Connected to <span className="font-mono text-ink">{state.origin}</span>.
            {" "}This pod offers {state.tools} action{state.tools === 1 ? "" : "s"}. The dashboard
            now uses this address. If the pod needs a key, some calls from another site may
            still be refused; the pod&apos;s own checks apply.
          </span>
        )}
      </p>
    </Step>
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

  const bound = boundFor.includes(property);
  const operatorActive = bound && operatorFor.includes(property);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const pasted = value.trim();
    if (!pasted.startsWith("vguest_") || pasted.length > 512) {
      setErr("That does not look like a guest token. Guest tokens start with vguest_ and are at most 512 characters.");
      return;
    }
    setErr(null);
    if (account) {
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
      }
    }
    setNote("No email session on this tab, so the token stays in this tab's session storage. It clears when the tab closes and is not logged.");
    actions.setToken(property, pasted);
  };

  return (
    <Step n={2} title="Add a guest token">
      <p className="text-sm text-ink-soft">
        Create a guest token on the pod, then paste it below:
      </p>
      <pre className="mt-2 overflow-x-auto rounded-md border border-line bg-paper px-3 py-2 font-mono text-xs text-ink">
        vant guest issue
      </pre>
      <form onSubmit={submit} className="mt-3 flex flex-col items-stretch gap-2 sm:flex-row sm:items-end">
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
          className="block min-w-0 w-full rounded-md border border-line bg-paper px-2 py-1 font-mono text-xs outline-none focus:border-accent sm:w-56"
        />
        <button
          type="submit"
          className="w-full rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep sm:w-auto"
        >
          Add guest token
        </button>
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
    </Step>
  );
}

function BoardStep() {
  const where = useApp((s) => !!s.podEndpoint);
  return (
    <Step n={3} title="Open your board">
      <p className="text-sm text-ink-soft">
        {where
          ? "Your pod address is set. The live board connects to it directly, and calls use the same path. Chain shows that path."
          : "No pod address is set. The board uses this site's built-in connection and its attached properties."}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Link
          to="/"
          className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep"
        >
          Open the live board
        </Link>
        <Link
          to="/chain"
          className="rounded-md border border-line px-3 py-1.5 text-xs hover:bg-ink/5"
        >
          View the route
        </Link>
      </div>
      <p className="mt-3 text-xs text-ink-soft">
        Step 1 checks the pod address from this browser. An https page can
        reach <span className="font-mono">http://localhost</span> but not
        another http address. Step 2 keeps the guest token on the server when
        you are signed in, or in this tab when you are not.
      </p>
    </Step>
  );
}

export default function Onboarding() {
  return (
    <div>
      <h1 className="text-lg font-semibold">Connect your Vant</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Connect this dashboard to your pod in three steps: start the pod and
        enter its address, add a guest token, and open your board.
      </p>
      <Help text="Each step checks a real answer from the pod. Nothing turns green unless the check passed.">
        <DoorStep />
      </Help>
      <TokenStep />
      <BoardStep />
    </div>
  );
}
