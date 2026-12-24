import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { exec, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { useApp, actions as stateActions } from "../../state";
import { Help } from "../../frame/Tooltip";

/**
 * Module: pairing (catalog #14, Tier S) — P3 rung two (H6 un-holds here).
 * The door REALLY registers (added pass/#axolotl 2026-10-16, live-probed):
 *   pairing_voucher_generate {} -> { ok, code, shownOnce, expiresInHours }
 *     — admin-only; the code is random, shown ONCE; the guest ledger keeps
 *     only its SHA-256 hash (the token-in-ledger precedent).
 *   pairing_voucher_redeem { code } -> { ok, token, guest } or
 *     { ok:false, reason } — single-use, timing-safe compare, 24h expiry.
 * The redeem view is the deep-link target: /pairing?code=vhpair-…
 * redeeming a scanned voucher lands EXACTLY here, typed refusal states
 * rendered verbatim. Admin-only generate and redeem controls show only with
 * an active operator seat; other seats get a plain notice.
 */

interface RedeemResult {
  ok?: boolean;
  code?: string;
  shownOnce?: boolean;
  expiresInHours?: number;
  token?: string;
  guest?: { id?: string; name?: string; role?: string };
  reason?: string;
  error?: string;
  /** (P6b, the binding moment) the RAW e2e channel key, delivered ONCE
   *  beside the token when the pod's ride face is armed; never again
   *  readable from any door or caps surface. */
  channelKey?: string;
  e2e?: "bound" | "unbound";
}

export function deepLink(code: string, currentHref: string = window.location.href): string {
  const current = new URL(currentHref);
  const activeProperty = current.searchParams.get("p");
  const u = new URL(currentHref);
  u.pathname = "/pairing";
  u.search = "";
  u.searchParams.set("code", code);
  // Keep the active property on the deep link: dropping ?p= sent the
  // scanning/clicking device to "local" instead of this pod.
  if (activeProperty) u.searchParams.set("p", activeProperty);
  return u.toString();
}

/** One plain sentence from a pod refusal, never a raw object rendered by React. */
export function refusalMessage(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as { error?: unknown; reason?: unknown; message?: unknown };
    for (const key of ["error", "reason", "message"] as const) {
      const text = rec[key];
      if (typeof text === "string" && text.trim()) return text.trim();
    }
  }
  return fallback;
}

/** Shape-gate a voucher answer before it reaches state or the DOM: a
 *  non-string token, reason, or guest field can neither render nor bind. */
export function normalizeRedeemResult(raw: unknown): RedeemResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const out: RedeemResult = {};
  if (rec.ok === true) out.ok = true;
  if (typeof rec.code === "string" && rec.code) out.code = rec.code;
  if (typeof rec.shownOnce === "boolean") out.shownOnce = rec.shownOnce;
  if (typeof rec.expiresInHours === "number" && Number.isFinite(rec.expiresInHours)) {
    out.expiresInHours = rec.expiresInHours;
  }
  if (typeof rec.token === "string" && rec.token.trim().length > 0) out.token = rec.token;
  if (typeof rec.channelKey === "string" && rec.channelKey) out.channelKey = rec.channelKey;
  if (rec.e2e === "bound" || rec.e2e === "unbound") out.e2e = rec.e2e;
  if (rec.guest && typeof rec.guest === "object" && !Array.isArray(rec.guest)) {
    const g = rec.guest as Record<string, unknown>;
    const guest: { id?: string; name?: string; role?: string } = {};
    if (typeof g.id === "string" && g.id) guest.id = g.id;
    if (typeof g.name === "string" && g.name) guest.name = g.name;
    if (typeof g.role === "string" && g.role) guest.role = g.role;
    out.guest = guest;
  }
  const why = refusalMessage(rec, "");
  if (why) out.reason = why;
  if (rec.ok === true && !out.token && !out.reason) out.reason = "The pod did not return a guest token.";
  return out;
}

/** The REAL scannable QR (qrcode.react@4.2.0 — zero runtime deps,
 *  ISC, exact-pinned + integrity-locked; see package.json supply-chain
 *  policy). The deep link rides the QR: scanning it opens /pairing?code=…
 *  on the pairing device and pre-fills the redeem panel. */
function PairingQR({ link }: { link: string }) {
  return (
    <div
      role="img"
      className="rounded-lg border border-line bg-white p-3"
      aria-label="Pairing link QR code"
    >
      <QRCodeSVG value={link} size={168} level="M" includeMargin />
    </div>
  );
}

export default function Pairing() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const caps = toolsQ.isSuccess
    ? toolsByPrefix(toolsQ.data, "pairing_voucher_").filter((c) => c.allowed !== false)
    : [];
  const usable = (name: string): boolean =>
    caps.some((c) => c.name === name && (operatorSeat || c.guestClass === "read"));
  const hasGenerate = operatorSeat && usable("pairing_voucher_generate");
  const hasRedeem = usable("pairing_voucher_redeem");
  const locked = caps.some((c) => !(operatorSeat || c.guestClass === "read"));

  // The redeem panel pre-fills from a deep link (?code=vhpair-…)
  const [linkedCode, setLinkedCode] = useState<string>("");
  useEffect(() => {
    try {
      const q = new URLSearchParams(window.location.search);
      const c = q.get("code");
      if (c && /^vhpair-[A-Za-z0-9-]{6,49}$/.test(c)) setLinkedCode(c);
    } catch { /* SSR-ish edge: honestly absent */ }
  }, []);

  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to use pairing." />
    );
  }

  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Loading pairing options…</p>;
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">
        <Help text="Pairing adds a guest and links this profile's encryption key. A voucher works once and expires after 24 hours; the pod stores only a hash of its code.">
          Pairing
        </Help>
      </h1>
      <p className="mt-1 text-sm text-ink-soft">
        Use pairing to add a guest and link this profile&apos;s encryption key.
        Create a voucher to start; it works once and expires after 24 hours.
        The code is shown once; the pod stores only a hash of it.
      </p>

      {toolsQ.isError ? (
        (() => {
          const e = toolsQ.error as ApiError;
          return e.kind === "network"
            ? <NotConnected why="The pod cannot be reached, so pairing cannot load." />
            : (
              <div className="mt-4">
                <Refusal error={e} onRetry={() => toolsQ.refetch()} />
              </div>
            );
        })()
      ) : null}

      {toolsQ.isSuccess && caps.length === 0 ? (
        <NotConnected
          why="This account cannot use pairing vouchers on this pod. You can still pair from the pod with vant guest pair --code."
        />
      ) : null}

      {toolsQ.isSuccess && locked ? (
        <div
          className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="pairing-operator-gate"
        >
          <p className="font-medium">Pairing vouchers need an operator seat</p>
          <p className="mt-1 text-ink-soft">
            Creating and redeeming vouchers are write-class actions. Sign in with
            an admin account and bind an operator seat in Settings to use them.
          </p>
        </div>
      ) : null}
      {hasGenerate ? <IssuePanel /> : null}
      {hasRedeem ? <RedeemPanel prefill={linkedCode} /> : null}
    </div>
  );
}

/* ------------------------------------------------------ mint (admin) -- */

function IssuePanel() {
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "ok" | "fail">("idle");

  const copyCode = async () => {
    if (!code) return;
    try {
      if (!navigator.clipboard) throw new Error("Clipboard not available");
      await navigator.clipboard.writeText(code);
      setCopyState("ok");
    } catch {
      setCopyState("fail");
    }
  };

  const mint = async () => {
    setBusy(true);
    setRefusal("");
    setCode(null);
    setCopyState("idle");
    try {
      const r = (await exec("pairing_voucher_generate", {})) as unknown;
      // The pod wraps results in { result }.
      const raw = r && typeof r === "object" && "result" in r ? (r as { result: unknown }).result : r;
      const v = normalizeRedeemResult(raw);
      if (v?.ok && v.code) setCode(v.code);
      else setRefusal(v ? refusalMessage(v, "The pod did not return a voucher code.") : "The pod did not answer.");
    } catch (err) {
      setRefusal(err instanceof ApiError ? err.message : "The pod did not answer.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6 rounded-lg border border-line bg-surface p-4">
      <h2 className="text-base font-semibold">
        <Help text="Create a one-time voucher you can share with someone you want to add as a guest. The code is shown once and cannot be recovered from the pod.">
          Create a voucher
        </Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Make a one-time voucher for someone you want to add as a guest. Share
        it in person or through a trusted channel.
      </p>
      <Help text="Ask the pod to mint a new pairing voucher. The pod returns the code once; copy it now because it cannot be read again.">
        <button
          type="button"
          onClick={mint}
          disabled={busy}
          className="mt-3 w-full rounded bg-accent px-3 py-1 text-sm text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
        >
          {busy ? "Creating…" : "Create pairing voucher"}
        </button>
      </Help>
      {refusal ? (
        <p role="alert" className="mt-2 break-words rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
          {refusal}
        </p>
      ) : null}
      {code ? (
        <div className="mt-3 rounded-md border border-accent/40 bg-accent/5 p-3">
          <p className="text-xs font-medium text-accent">
            Copy or scan this voucher code now. It is shown once. It expires
            after first use or 24 hours. The pod stores only a hash.
          </p>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded border border-line bg-paper p-2 font-mono text-xs">
            {code}
          </pre>
          <div className="mt-2 flex flex-wrap items-start gap-3">
            <Help text="Copy the voucher code to the clipboard. Paste it only into a trusted channel; anyone with the code can redeem it once.">
              <button
                type="button"
                onClick={() => void copyCode()}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
              >
                {copyState === "ok" ? "Copied" : "Copy code"}
              </button>
            </Help>
            <Help text="Open the redeem page for this voucher on this device with the code filled in. Use it to test the voucher or to redeem it yourself.">
              <a
                href={deepLink(code)}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
              >
                Open redeem page
              </a>
            </Help>
            <PairingQR link={deepLink(code)} />
            <Help text="Hide the voucher code on this page. It will not be shown again, so copy it first if you still need it.">
              <button
                type="button"
                onClick={() => {
                  setCode(null);
                  setCopyState("idle");
                }}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
              >
                Hide code
              </button>
            </Help>
            <span role="status" aria-live="polite" className="text-xs text-ink-soft">
              {copyState === "fail"
                ? "Could not copy. Select the code and copy it yourself."
                : copyState === "ok"
                  ? "Copied to the clipboard."
                  : ""}
            </span>
          </div>
          <p className="mt-2 text-[10px] text-ink-soft">
            Scan this QR code on another device to open the pairing page for
            this pod with the code already filled in.
          </p>
        </div>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------- redeem -- */

function RedeemPanel({ prefill }: { prefill: string }) {
  const [code, setCode] = useState(prefill);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RedeemResult | null>(null);
  const [refusal, setRefusal] = useState("");
  const property = useApp((s) => s.property);
  const stateTokens = useApp((s) => s.tokens);

  const redeem = async () => {
    const clean = code.trim();
    if (!clean || busy) return;
    setBusy(true);
    setRefusal("");
    setResult(null);
    try {
      const r = (await exec("pairing_voucher_redeem", { code: clean })) as unknown;
      const raw = r && typeof r === "object" && "result" in r ? (r as { result: unknown }).result : r;
      const v = normalizeRedeemResult(raw);
      setResult(v);
      // (P6b, prd-relay.md §5) THE BINDING MOMENT'S CLIENT HALF: the reply
      // carried the RAW e2e channelKey — bind it into the sovereign
      // profile HERE, this tab, this scope (the same one-tab law as the
      // pasted token). It will never be delivered again by any surface.
      if (v && v.ok && v.channelKey) {
        stateActions.bindChannelKey(property, v.channelKey);
      }
    } catch (err) {
      setRefusal(err instanceof ApiError ? err.message : "The pod did not answer.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6 rounded-lg border border-line bg-surface p-4">
      <h2 className="text-base font-semibold">
        <Help text="Redeem a pairing voucher for a guest token and, when enabled, an encryption key. The voucher is single-use; the token is shown only once.">
          Redeem a voucher
        </Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Paste the voucher code here, or open the pairing link on your phone.
        Keep it private: anyone who has it can add a guest.
      </p>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row">
        <Help text="Paste the voucher code from the other device or from the create panel. A label is not shown; use the field placeholder as your guide.">
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void redeem(); }}
            placeholder="vhpair-…"
            aria-label="Voucher code"
          spellCheck={false}
          className="min-w-0 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs outline-none focus:border-accent sm:flex-1"
          />
        </Help>
        <Help text="Send the voucher code to the pod. On success the pod returns a guest token once; a used, expired, or wrong code returns a refusal.">
          <button
            type="button"
            onClick={redeem}
            disabled={busy || !code.trim()}
            className="w-full shrink-0 rounded bg-accent px-3 py-1 text-sm text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
          >
            {busy ? "Redeeming…" : "Redeem voucher"}
          </button>
        </Help>
      </div>
      {refusal ? (
        <p role="alert" className="mt-2 break-words rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
          {refusal}
        </p>
      ) : null}
      {result ? (
        result.ok && typeof result.token === "string" && result.token ? (
          <div className="mt-3 rounded-md border border-moss/40 bg-moss/10 p-3">
            <p className="text-xs font-medium text-moss">
              Redeemed. Copy your new guest token now: it is shown only once.
            </p>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded border border-line bg-paper p-2 font-mono text-xs">
              {result.token}
            </pre>
            <p className="mt-1 text-xs text-ink-soft">
              Guest ID: <span className="font-mono">{result.guest?.id ?? "not reported"}</span>
              {result.guest?.role ? ` · Role: ${result.guest.role}` : ""}
              {" · This code cannot be used again."}
            </p>
            {result.channelKey ? (
              <p className="mt-2 rounded-md border border-moss/40 bg-moss/10 px-2 py-1.5 text-xs text-moss">
                Encryption key linked. The key was sent only in this one-time
                reply. It is now saved for this profile and tab, clears when
                you sign out, and will not be shown again.
              </p>
            ) : null}
            {result.token ? (
              <div className="mt-2 rounded-md border border-line bg-surface px-2 py-1.5">
                <Help text="Use the new guest token for this property in this tab. It stays in this tab until you sign out or close the tab, and replaces any token already set here.">
                  <button
                    type="button"
                    onClick={() => stateActions.setToken(property, result.token as string)}
                    disabled={!result.token}
                    className="rounded border border-accent/50 px-2 py-1 text-xs text-accent hover:bg-accent/10 disabled:opacity-50"
                  >
                    Use this guest on this pod
                  </button>
                </Help>
                <p className="mt-1 text-[10px] text-ink-soft">
                  {stateTokens[property]
                    ? "This tab already has a guest for this pod. Using this one replaces it."
                    : "Adds the guest to this tab. Signing out clears it."}
                </p>
              </div>
            ) : null}
            {result.e2e === "unbound" ? (
              <p className="mt-2 rounded-md border border-line bg-surface px-2 py-1.5 text-xs text-ink-soft">
                No encryption key was linked. The pod does not have relay
                encryption enabled, so no key was sent. Sealed calls will fail
                until it is turned on.
              </p>
            ) : null}
          </div>
        ) : (
          <p role="alert" className="mt-3 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
            {result.reason ?? "The voucher could not be redeemed."}
          </p>
        )
      ) : null}
    </section>
  );
}
