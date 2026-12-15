import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { exec, ApiError } from "../../api";
import { NotConnected, useDoorOpen, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { useApp, actions as stateActions } from "../../state";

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
 * rendered verbatim (a guest seat answers the admin-only refusal for
 * generate — by design, never a fake mint).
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

/** The REAL scannable QR (qrcode.react@4.2.0 — zero runtime deps,
 *  ISC, exact-pinned + integrity-locked; see package.json supply-chain
 *  policy). The deep link rides the QR: scanning it opens /pairing?code=…
 *  on the pairing device and pre-fills the redeem panel. */
function PairingQR({ link }: { link: string }) {
  return (
    <div className="rounded-lg border border-line bg-white p-3" aria-label="pairing deep link QR code">
      <QRCodeSVG value={link} size={168} level="M" includeMargin />
    </div>
  );
}

export default function Pairing() {
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();
  const caps = toolsQ.isSuccess ? toolsByPrefix(toolsQ.data, "pairing_voucher_") : [];
  const hasGenerate = caps.some((c) => c.name === "pairing_voucher_generate");
  const hasRedeem = caps.some((c) => c.name === "pairing_voucher_redeem");

  // The redeem panel pre-fills from a deep link (?code=vhpair-…)
  const [linkedCode, setLinkedCode] = useState<string>("");
  useEffect(() => {
    try {
      const q = new URLSearchParams(window.location.search);
      const c = q.get("code");
      if (c && /^vhpair-[A-Za-z0-9-]{6,49}$/.test(c)) setLinkedCode(c);
    } catch { /* SSR-ish edge: honestly absent */ }
  }, []);

  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Asking the door for its tool list...</p>;
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">Pairing</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Pairing vouchers, end to end — mint (admin), scan-or-click redeem.
        The code is shown ONCE; the ledger keeps only its hash; redemption
        is single-use and 24-hour-limited into the default human guest.
      </p>

      {toolsQ.isError ? (
        (() => {
          const e = toolsQ.error as ApiError;
          return e.kind === "network"
            ? <NotConnected why="The bridge is unreachable, so the pairing surface cannot load." />
            : <p className="mt-4 text-sm text-err">{e.message}</p>;
        })()
      ) : null}

      {toolsQ.isSuccess && caps.length === 0 ? (
        <NotConnected
          why="The door answered but carries no pairing_voucher_ tools — this pod predates the pairing-on-door rung. The CLI flow (vant guest pair --code) still works and remains stated as what it is."
        />
      ) : null}

      {hasGenerate ? <IssuePanel admin={!open} /> : null}
      {hasRedeem ? <RedeemPanel prefill={linkedCode} /> : null}
    </div>
  );
}

/* ------------------------------------------------------ mint (admin) -- */

function IssuePanel({ admin }: { admin?: boolean }) {
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState("");

  const mint = async () => {
    setBusy(true);
    setRefusal("");
    setCode(null);
    try {
      const r = (await exec("pairing_voucher_generate", {})) as unknown as RedeemResult;
      // The door wraps tool payloads in { result }.
      const v = (r && typeof r === "object" && "result" in r ? (r as { result: RedeemResult }).result : r);
      if (v?.ok && typeof v.code === "string") setCode(v.code);
      else setRefusal(v?.error ?? v?.reason ?? "the mint did not answer");
    } catch (err) {
      setRefusal(err instanceof ApiError ? err.message : "the door did not answer");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-3">
      <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">mint voucher (admin)</p>
      <button
        type="button"
        onClick={mint}
        disabled={busy}
        className="mt-2 rounded bg-accent px-3 py-1 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
      >
        {busy ? "minting…" : "Mint pairing voucher"}
      </button>
      {admin ? (
        <p className="mt-2 text-xs text-ink-soft">
          Heads-up: minting is admin-only at the door — a guest seat reading
          the typed refusal here is the honest answer, not a bug.
        </p>
      ) : null}
      {refusal ? (
        <p className="mt-2 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">{refusal}</p>
      ) : null}
      {code ? (
        <div className="mt-3 rounded-md border border-accent/40 bg-accent/5 p-3">
          <p className="text-xs font-medium text-accent">
            Voucher — SHOWN ONCE. The ledger keeps only its SHA-256 hash.
            Copy or scan now; it dies after first redemption or 24h.
          </p>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded border border-line bg-paper p-2 font-mono text-xs">
            {code}
          </pre>
          <div className="mt-2 flex flex-wrap items-start gap-3">
            <button
              type="button"
              onClick={() => { void navigator.clipboard?.writeText(code); }}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Copy code
            </button>
            <a
              href={deepLink(code)}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Open redeem deep link
            </a>
            <PairingQR link={deepLink(code)} />
            <button
              type="button"
              onClick={() => setCode(null)}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              I saved it — hide forever
            </button>
          </div>
          <p className="mt-2 text-[10px] text-ink-soft">
            Scanning this QR on another device opens this property's
            <span className="font-mono"> /pairing </span>page with the code
            pre-filled. The QR encoder (qrcode.react 4.2.0) is exact-pinned
            with a lockfile integrity hash — see the manifest's
            supply-chain policy.
          </p>
        </div>
      ) : null}
    </div>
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
      const r = (await exec("pairing_voucher_redeem", { code: clean })) as unknown as RedeemResult;
      const v = (r && typeof r === "object" && "result" in r ? (r as { result: RedeemResult }).result : r);
      setResult(v ?? null);
      // (P6b, prd-relay.md §5) THE BINDING MOMENT'S CLIENT HALF: the reply
      // carried the RAW e2e channelKey — bind it into the sovereign
      // profile HERE, this tab, this scope (the same one-tab law as the
      // pasted token). It will never be delivered again by any surface.
      if (v && typeof v === "object" && v.ok && typeof v.channelKey === "string") {
        stateActions.bindChannelKey(property, v.channelKey);
      }
    } catch (err) {
      setRefusal(err instanceof ApiError ? err.message : "the door did not answer");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-3">
      <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">redeem voucher</p>
      <p className="mt-1 text-xs text-ink-soft">
        Paste or scan — the code itself is the credential. A redeeming phone
        lands here from the deep link <span className="font-mono">/pairing?code=…</span>
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <input
          value={code}
          onChange={(e) => setCode(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void redeem(); }}
          placeholder="vhpair-…"
          spellCheck={false}
          className="min-w-56 flex-1 rounded border border-line bg-paper px-2 py-1 font-mono text-xs outline-none focus:border-accent"
        />
        <button
          type="button"
          onClick={redeem}
          disabled={busy || !code.trim()}
          className="rounded bg-accent px-3 py-1 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "redeeming…" : "Redeem"}
        </button>
      </div>
      {refusal ? (
        <p className="mt-2 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">{refusal}</p>
      ) : null}
      {result ? (
        result.ok && result.token ? (
          <div className="mt-3 rounded-md border border-moss/40 bg-moss/10 p-3">
            <p className="text-xs font-medium text-moss">
              Redeemed — token SHOWN ONCE. Paste it into settings for this
              property to become the human guest it just minted.
            </p>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded border border-line bg-paper p-2 font-mono text-xs">
              {result.token}
            </pre>
            <p className="mt-1 text-xs text-ink-soft">
              guest id: <span className="font-mono">{result.guest?.id ?? "?"}</span>
              {result.guest?.role ? ` · role ${result.guest.role}` : ""}
              {" · single-use: this code can never redeem again"}
            </p>
            {result.channelKey ? (
              <p className="mt-2 rounded-md border border-moss/40 bg-moss/10 px-2 py-1.5 text-xs text-moss">
                e2e channel bound — the pairing key rides THIS one-time reply
                only; it is now held in this profile and this tab (cleared on
                sign-out), never again handed out by any door or caps surface.
              </p>
            ) : null}
            {result.token ? (
              <div className="mt-2 rounded-md border border-line bg-surface px-2 py-1.5">
                <button
                  onClick={() => stateActions.setToken(property, result.token as string)}
                  disabled={!result.token}
                  className="rounded border border-accent/50 px-2 py-1 text-xs text-accent hover:bg-accent/10 disabled:opacity-50"
                >
                  adopt this identity for this property
                </button>
                <p className="mt-1 text-[10px] text-ink-soft">
                  {stateTokens[property]
                    ? "this tab already holds an identity for this property — adopt only if you intend to replace it (clears the earlier seat)"
                    : "drops the redeemed guest straight into THIS tab's sovereign profile (the paste step, done) — the seat clears on sign-out"}
                </p>
              </div>
            ) : null}
            {result.e2e === "unbound" ? (
              <p className="mt-2 rounded-md border border-line bg-surface px-2 py-1.5 text-xs text-ink-soft">
                e2e honestly unbound: this pod's ride face is not armed
                (relay.enabled + relay.channelKey) — no e2e key was
                delivered; the ride corridor refuses until it is.
              </p>
            ) : null}
          </div>
        ) : (
          <p className="mt-3 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
            {result.reason ?? "the redeem was refused"}
          </p>
        )
      ) : null}
    </div>
  );
}
