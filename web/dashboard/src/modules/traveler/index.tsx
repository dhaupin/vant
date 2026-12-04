import { useEffect, useState } from "react";
import { exec, travelerSend, bridgeRefusal, ApiError, type BridgeReply } from "../../api";
import { localShape, mintTraveler, TRAVEL_VERSION, TRAVEL_CODES, type Traveler } from "../../lib/travel";
import { Refusal } from "../../frame/Refusal";
import { Spinner } from "../../frame/ui";
import { LineageView, idRefusal, readLineage, type TravelerStatusOut } from "./lineage";

/**
 * Module: traveler (the enterprise router object's front end, prd-web.md
 * §11 + pass 254/256's frontend lane). The honest surface the wire
 * actually carries:
 *   SEND  — mint a traveler client-side (WebCrypto content address, the
 *           sender's own hash layer) and emit it through the bridge lane
 *           (relay.travel; the edge translates onto the door's
 *           brain_write slot).
 *   READ  — the door's REAL traveler verbs (traveler_list /
 *           traveler_status / traveler_audit), rendered verbatim:
 *           nothing the pod did not hand over is shown. The status read
 *           asks for `lineage:true` and renders the recorded landings as a
 *           ledger with its GAPS in place (issue #463 — see ./lineage.tsx).
 * Typed E_TRAVELER_* / door refusals surface as-is — no decoration.
 */

type Verdict =
  | { s: "idle" }
  | { s: "busy" }
  | { s: "ok"; body: string }
  | { s: "refused"; why: string; status?: number };

function lawBadge(): string {
  return `tr/1 (ledger append-only, seq == length, opaque hex id) — refusal family: ${Object.values(
    TRAVEL_CODES,
  ).join(", ")}`;
}

/** The mint + send card: the browser IS the sender; the door lands it. */
function SendCard({ onSent }: { onSent: (t: Traveler) => void }) {
  const [from, setFrom] = useState("");
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [minted, setMinted] = useState<Traveler | null>(null);
  const [verdict, setVerdict] = useState<Verdict>({ s: "idle" });

  async function mint(): Promise<void> {
    setVerdict({ s: "busy" });
    try {
      const t = await mintTraveler({ from: from || "bolete-browser", slots: { title, note } });
      setMinted(t);
      setVerdict({
        s: "ok",
        body: `minted (content address ${t.id}, seq ${t.seq}) — not on the wire yet. Check the law verdict, then send as a pin.`,
      });
    } catch (e) {
      setVerdict({ s: "refused", why: e instanceof Error ? e.message : "mint failed" });
    }
  }

  async function send(): Promise<void> {
    if (!minted) return;
    setVerdict({ s: "busy" });
    try {
      const law = localShape(minted);
      if (law) {
        setVerdict({ s: "refused", why: `${law.code}: ${law.error}` });
        return;
      }
      const reply = (await travelerSend(minted)) as BridgeReply;
      if (reply.ok) {
        setVerdict({
          s: "ok",
          body: `letter landed ack: event ${reply.event ?? "relay.travel"}, dispatched ${
            reply.dispatched ?? "?"
          } — the door's answer: ${JSON.stringify(reply.answer ?? null)}`,
        });
        onSent(minted);
      } else {
        setVerdict({ s: "refused", why: bridgeRefusal(reply) ?? "the travel refused" });
      }
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : e instanceof Error ? e.message : "send failed";
      setVerdict({ s: "refused", why: msg });
    }
  }

  return (
    <section className="rounded-lg border border-line bg-surface p-4">
      <h2 className="font-semibold">Open a traveler (mint + send as a pin)</h2>
      <p className="mt-1 text-xs text-ink-soft">
        The mint rides THIS tab (sha-256 over the canonical {`{from, slots, steps}`} body); the send
        crosses the bridge lane <span className="font-mono">relay.travel</span> — the edge translates
        it onto the door's brain_write slot. Plaintext never rides a blind hop.
      </p>
      <div className="mt-3 grid gap-2">
        <label className="text-sm">
          From (sender label)
          <input
            className="mt-1 w-full rounded border px-2 py-1 text-sm"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            placeholder="bolete-browser"
          />
        </label>
        <label className="text-sm">
          Title (what carries)
          <input
            className="mt-1 w-full rounded border px-2 py-1 text-sm"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="the job pin travels as data"
          />
        </label>
        <label className="text-sm">
          Note (optional slot)
          <input
            className="mt-1 w-full rounded border px-2 py-1 text-sm"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        <div className="flex gap-2">
          <button type="button" onClick={mint} className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5">
            mint
          </button>
          <button
            type="button"
            onClick={send}
            disabled={verdict.s === "busy" || minted === null}
            className="rounded border border-line px-3 py-1 text-sm disabled:opacity-40"
          >
            send as a pin
          </button>
        </div>
      </div>
      {verdict.s === "ok" && (
        <pre className="mt-3 whitespace-pre-wrap rounded bg-surface p-2 text-xs">{verdict.body}</pre>
      )}
      {verdict.s === "refused" && (
        <p className="mt-3 rounded border border-err/40 bg-err/5 p-2 text-xs text-err">{verdict.why}</p>
      )}
      {minted && (
        <p className="mt-2 text-xs text-ink-soft">
          law: {lawBadge()} — packet law checked locally against the vendored kit before any wire.
        </p>
      )}
    </section>
  );
}

/**
 * The read card: the job's recorded lineage, as a lineage.
 *
 * (issue #463, the read half) The old card printed `traveler_status`'s JSON,
 * which is the right bytes and the wrong surface: a ledger you have to
 * eyeball in a JSON blob cannot show that seq 3 never landed. The card now
 * asks the door for `{ id, lineage: true }` and renders
 * lib/traveler.lineage()'s own answer — landings in seq order, gaps IN
 * PLACE, unreadable bodies counted, and the verbatim answer still available
 * one disclosure down.
 */
function LedgerCard({ prefillId }: { prefillId: string | null }) {
  const [id, setId] = useState(prefillId ?? "");
  const [verdict, setVerdict] = useState<Verdict>({ s: "idle" });
  const [status, setStatus] = useState<TravelerStatusOut | null>(null);
  const [raw, setRaw] = useState<string | null>(null);
  const [roster, setRoster] = useState<string[] | null>(null);
  const [audit, setAudit] = useState<string | null>(null);

  // The mint+send card publishes the id it just landed; without this the id
  // sits in the sibling's state and the reader retypes it (the #463 walk).
  useEffect(() => {
    if (prefillId) setId(prefillId);
  }, [prefillId]);

  function refuse(e: unknown, fallback: string): void {
    const msg = e instanceof ApiError ? e.message : e instanceof Error ? e.message : fallback;
    const code = e instanceof ApiError ? e.status : undefined;
    setVerdict({ s: "refused", why: msg, status: code });
  }

  async function ledger(): Promise<void> {
    const bad = idRefusal(id);
    if (bad) {
      setVerdict({ s: "refused", why: bad });
      return;
    }
    setVerdict({ s: "busy" });
    try {
      const answer = await readLineage(id);
      setStatus(answer);
      setRaw(JSON.stringify(answer, null, 2));
      setVerdict({ s: "idle" });
    } catch (e) {
      setStatus(null);
      refuse(e, "traveler_status failed");
    }
  }

  async function names(): Promise<void> {
    setVerdict({ s: "busy" });
    try {
      const answer = (await exec("traveler_list", {})) as { ids?: unknown[]; count?: number } | null;
      const ids = Array.isArray(answer?.ids) ? answer!.ids.filter((x): x is string => typeof x === "string") : [];
      setRoster(ids);
      setVerdict({ s: "idle" });
    } catch (e) {
      refuse(e, "traveler_list failed");
    }
  }

  async function copy(): Promise<void> {
    const bad = idRefusal(id);
    if (bad) {
      setVerdict({ s: "refused", why: bad });
      return;
    }
    setVerdict({ s: "busy" });
    try {
      const answer = (await exec("traveler_audit", { id: id.trim() })) as
        | { id?: string; report?: unknown }
        | string
        | null;
      const report =
        typeof answer === "string"
          ? answer
          : answer && typeof answer.report === "string"
            ? answer.report
            : JSON.stringify(answer, null, 2);
      setAudit(report);
      setVerdict({ s: "idle" });
    } catch (e) {
      refuse(e, "traveler_audit failed");
    }
  }

  return (
    <section className="rounded-lg border border-line bg-surface p-4">
      <h2 className="font-semibold">The job&apos;s ledger (the lineage read)</h2>
      <p className="mt-1 text-xs text-ink-soft">
        The door&apos;s own lineage (<span className="font-mono">traveler_status</span> with{" "}
        <span className="font-mono">lineage:true</span>): every landing THIS brain verified for the job, in
        seq order, with gaps shown as gaps. The roster NAMES, the status VERIFIES — nothing shown that the
        pod did not hand over.
      </p>
      <div className="mt-3 grid gap-2">
        <label className="text-sm">
          Traveler id (64-hex content address)
          <input
            className="mt-1 w-full rounded border border-line px-2 py-1 font-mono text-xs"
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="the id the send card just landed"
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={ledger}
            disabled={verdict.s === "busy"}
            className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
          >
            read ledger (traveler_status + lineage)
          </button>
          <button
            type="button"
            onClick={names}
            disabled={verdict.s === "busy"}
            className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
          >
            roster (traveler_list)
          </button>
          <button
            type="button"
            onClick={copy}
            disabled={verdict.s === "busy"}
            className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
          >
            audit copy (traveler_audit)
          </button>
        </div>
      </div>

      {verdict.s === "busy" && (
        <p className="mt-3 flex items-center gap-2 text-xs text-ink-soft">
          <Spinner label="reading the door" /> reading the door…
        </p>
      )}
      {verdict.s === "refused" && (
        <div className="mt-3">
          {/* no onRetry: the button that failed is one line up, and a retry that
              silently re-ran a DIFFERENT verb would be worse than none */}
          <Refusal error={{ message: verdict.why, status: verdict.status }} />
        </div>
      )}

      {roster && (
        <div className="mt-3 rounded-lg border border-line p-2">
          <p className="text-xs text-ink-soft">
            {roster.length} address{roster.length === 1 ? "" : "es"} in this brain&apos;s pin ledger (newest
            first). Pick one to read its lineage.
          </p>
          {roster.length === 0 ? (
            <p className="mt-1 font-mono text-xs text-ink-soft">— the ledger is empty</p>
          ) : (
            <div className="mt-1 flex flex-wrap gap-1">
              {roster.slice(0, 12).map((rid) => (
                <button
                  key={rid}
                  type="button"
                  onClick={() => setId(rid)}
                  title={rid}
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] hover:bg-ink/5 ${
                    rid === id ? "border-accent" : "border-line"
                  }`}
                >
                  {rid.slice(0, 12)}…
                </button>
              ))}
              {roster.length > 12 ? (
                <span className="self-center font-mono text-[10px] text-ink-soft">
                  +{roster.length - 12} more
                </span>
              ) : null}
            </div>
          )}
        </div>
      )}

      {status && <LineageView status={status} raw={raw} />}

      {audit && (
        <div className="mt-3">
          <p className="text-xs text-ink-soft">
            the auditor&apos;s copy (verbatim ISO 9001 8.5.2 record, as the door wrote it)
          </p>
          <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 font-mono text-[11px]">
            {audit}
          </pre>
        </div>
      )}

      {verdict.s === "idle" && !status && !audit && !roster && (
        <p className="mt-2 text-xs text-ink-soft">
          pinned to the {TRAVEL_VERSION} kit law by the vendored contract.
        </p>
      )}
    </section>
  );
}

export default function TravelerModule() {
  const [prefill, setPrefill] = useState<string | null>(null);
  return (
    <div>
      <h1 className="text-lg font-semibold">Traveler</h1>
      <p className="mt-1 text-sm text-ink-soft">
        The auditable pin through the workflow (ISO 9001 8.5.2 at the door): mint + send from this
        tab, and read the ledger back through the door's real tools.
      </p>
      <div className="mt-4 grid gap-4">
        <SendCard
          onSent={(t) => {
            setPrefill(t.id);
          }}
        />
        <LedgerCard prefillId={prefill} />
      </div>
    </div>
  );
}
