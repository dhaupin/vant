import { useEffect, useState } from "react";
import { exec, travelerSend, bridgeRefusal, ApiError, type BridgeReply } from "../../api";
import { localShape, mintTraveler, TRAVEL_VERSION, TRAVEL_CODES, type Traveler } from "../../lib/travel";
import { Refusal } from "../../frame/Refusal";
import { Spinner } from "../../frame/ui";
import { LineageView, idRefusal, readLineage, type TravelerStatusOut } from "./lineage";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { AdvanceTravelerGate } from "./advance";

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

type TravelGate = "usable" | "locked" | "pending" | "error" | "absent";

function gateNote(tool: string, subject: string, gate: TravelGate): string {
  if (gate === "locked") return `${subject} needs an operator seat.`;
  if (gate === "pending") return `Checking access to ${tool}…`;
  if (gate === "error") return `Access to ${tool} could not be checked because the tools list did not load.`;
  return `This pod does not offer ${tool}.`;
}

function lawBadge(): string {
  return "format tr/1, steps match the count, and the ID is a 64-character hex address";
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
        body: `Created packet ${t.id} (step ${t.seq}). It is ready to send.`,
      });
    } catch (e) {
      setVerdict({ s: "refused", why: e instanceof Error ? e.message : "Could not create the packet." });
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
          body: `Packet sent. The pod accepted it${reply.event ? ` as ${reply.event}` : ""}.`,
        });
        onSent(minted);
      } else {
        setVerdict({ s: "refused", why: bridgeRefusal(reply) ?? "The pod did not accept the send." });
      }
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : e instanceof Error ? e.message : "Could not send the packet.";
      setVerdict({ s: "refused", why: msg });
    }
  }

  return (
    <section className="rounded-lg border border-line bg-surface p-4">
      <h2 className="font-semibold">Create and send a packet</h2>
      <p className="mt-1 text-xs text-ink-soft">
        This page builds the packet in your browser and gives it a content ID
        from its fields. When you send it, the pod stores it and keeps its
        history.
      </p>
      <div className="mt-3 grid gap-2">
        <label className="text-sm">
          From
          <input
            className="mt-1 w-full rounded border px-2 py-1 text-sm"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            placeholder="Your name or agent name"
          />
          <span className="mt-1 block text-[11px] text-ink-soft">
            Leave blank to use bolete-browser as the sender.
          </span>
        </label>
        <label className="text-sm">
          Title
          <input
            className="mt-1 w-full rounded border px-2 py-1 text-sm"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Short title for this packet"
          />
        </label>
        <label className="text-sm">
          Note (optional)
          <input
            className="mt-1 w-full rounded border px-2 py-1 text-sm"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Add a short note for the record"
          />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={mint} className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5">
            Create packet
          </button>
          <button
            type="button"
            onClick={send}
            disabled={verdict.s === "busy" || minted === null}
            className="rounded border border-line px-3 py-1 text-sm disabled:opacity-40"
          >
            {verdict.s === "busy" ? "Sending…" : "Send packet"}
          </button>
          {!minted ? (
            <span className="text-xs text-ink-soft">Create a packet first, then send it.</span>
          ) : null}
        </div>
      </div>
      {verdict.s === "ok" && (
        <p className="mt-3 rounded border border-moss/40 bg-moss/10 p-2 text-xs text-moss">
          {verdict.body}
        </p>
      )}
      {verdict.s === "refused" && (
        <p className="mt-3 rounded border border-err/40 bg-err/5 p-2 text-xs text-err">{verdict.why}</p>
      )}
      {minted && (
        <details className="mt-2 text-xs text-ink-soft">
          <summary className="cursor-pointer">Packet check before you send</summary>
          <p className="mt-1">
            Checked in this tab: {lawBadge()}. Error codes:{" "}
            {Object.values(TRAVEL_CODES).join(", ")}.
          </p>
        </details>
      )}
    </section>
  );
}

function SendGate() {
  return (
    <section
      className="rounded-lg border border-line bg-surface p-4"
      data-testid="traveler-send-gate"
    >
      <h2 className="font-semibold">Create and send a packet</h2>
      <p className="mt-1 text-sm font-medium">Sending a packet needs an operator seat</p>
      <p className="mt-1 text-xs text-ink-soft">
        A sent packet lands in the pod&apos;s record, so only an operator seat may
        send one from this page. Sign in with an admin account and bind an
        operator seat in Settings to send.
      </p>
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
function LedgerCard({
  prefillId,
  canAudit,
  auditLocked,
  auditPending,
  auditError,
  auditAbsent,
  canStatus,
  statusGate,
  canList,
  listGate,
}: {
  prefillId: string | null;
  canAudit: boolean;
  auditLocked: boolean;
  auditPending: boolean;
  auditError: boolean;
  auditAbsent: boolean;
  canStatus: boolean;
  statusGate: TravelGate;
  canList: boolean;
  listGate: TravelGate;
}) {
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
      refuse(e, "Could not read the packet history.");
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
      refuse(e, "Could not list packets.");
    }
  }

  async function copy(): Promise<void> {
    if (!canAudit) return;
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
      refuse(e, "Could not read the audit record.");
    }
  }

  return (
    <section className="rounded-lg border border-line bg-surface p-4">
      <h2 className="font-semibold">Packet history</h2>
      <p className="mt-1 text-xs text-ink-soft">
        Read a packet&apos;s history on the pod: every stop it verified, in
        order, with missing steps shown where they belong. Only data from the
        pod is shown.
      </p>
      <div className="mt-3 grid gap-2">
        <label className="text-sm">
          Packet ID (64-character hex address)
          <input
            className="mt-1 w-full rounded border border-line px-2 py-1 font-mono text-xs"
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="Paste or pick a packet ID"
          />
        </label>
        <div className="flex flex-wrap gap-2">
          {canStatus ? (
            <button
              type="button"
              onClick={ledger}
              disabled={verdict.s === "busy"}
              className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
            >
              Read history
            </button>
          ) : null}
          {canList ? (
            <button
              type="button"
              onClick={names}
              disabled={verdict.s === "busy"}
              className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
            >
              {roster ? "Refresh packet list" : "List packets"}
            </button>
          ) : null}
          {canAudit ? (
            <button
              type="button"
              onClick={copy}
              disabled={verdict.s === "busy"}
              className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
            >
              View audit record
            </button>
          ) : null}
        </div>
        {!canStatus ? (
          <p className="text-xs text-ink-soft" data-testid="traveler-status-gate">
            {gateNote("traveler_status", "Reading packet history", statusGate)}
          </p>
        ) : null}
        {!canList ? (
          <p className="text-xs text-ink-soft" data-testid="traveler-list-gate">
            {gateNote("traveler_list", "Listing packets", listGate)}
          </p>
        ) : null}
        {auditLocked ? (
          <p className="text-xs text-ink-soft" data-testid="traveler-audit-gate">
            The audit record needs an operator seat.
            {canStatus && canList ? " Read history and list packets stay available." : ""}
          </p>
        ) : null}
        {auditPending ? (
          <p className="text-xs text-ink-soft" data-testid="traveler-audit-checking">
            Checking audit access…
          </p>
        ) : null}
        {auditError ? (
          <p className="text-xs text-ink-soft" data-testid="traveler-audit-error">
            Audit access could not be checked because the tools list did not load.
          </p>
        ) : null}
        {auditAbsent ? (
          <p className="text-xs text-ink-soft" data-testid="traveler-audit-absent">
            This pod does not offer traveler_audit.
          </p>
        ) : null}
      </div>

      {verdict.s === "busy" && (
        <p className="mt-3 flex items-center gap-2 text-xs text-ink-soft">
          <Spinner label="reading the pod" /> Reading from the pod…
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
            {roster.length} packet ID{roster.length === 1 ? "" : "s"} on this pod (newest first).
            Pick one to read its history.
          </p>
          {roster.length === 0 ? (
            <p className="mt-1 text-sm text-ink-soft">
              No packets yet. Create one above or use the pod CLI to add one.
            </p>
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
            Audit record from the pod. Shown as the pod wrote it.
          </p>
          <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 font-mono text-[11px]">
            {audit}
          </pre>
        </div>
      )}

      {verdict.s === "idle" && !status && !audit && !roster && (
        <p className="mt-2 text-xs text-ink-soft">
          Packet format: {TRAVEL_VERSION}.
        </p>
      )}
    </section>
  );
}

export default function TravelerModule() {
  const [prefill, setPrefill] = useState<string | null>(null);
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const caps = toolsQ.isSuccess
    ? toolsByPrefix(toolsQ.data, "traveler_").filter((cap) => cap.allowed !== false)
    : [];
  const gateFor = (name: string): TravelGate => {
    if (operatorSeat) return "usable";
    if (toolsQ.isPending) return "pending";
    if (toolsQ.isError) return "error";
    const cap = caps.find((item) => item.name === name);
    if (!cap) return "absent";
    return cap.guestClass === "read" ? "usable" : "locked";
  };
  const auditGate = gateFor("traveler_audit");
  const statusGate = gateFor("traveler_status");
  const listGate = gateFor("traveler_list");
  const canAudit = auditGate === "usable";
  const auditLocked = auditGate === "locked";
  const auditPending = auditGate === "pending";
  const auditError = auditGate === "error";
  const auditAbsent = auditGate === "absent";
  const canStatus = statusGate === "usable";
  const canList = listGate === "usable";

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Traveler</h1>
        <p className="mt-1 text-sm text-ink-soft">
          Create and send a trackable packet from this tab. Then move a packet
          the pod holds, and read its history and audit record.
        </p>
        <div className="mt-4" data-testid="traveler-not-connected">
          <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to use traveler." />
        </div>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">Traveler</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Create and send a trackable packet from this tab. Then move a packet
        the pod holds, and read its history and audit record.
      </p>
      <div className="mt-4 grid gap-4">
        {operatorSeat ? (
          <SendCard
            onSent={(t) => {
              setPrefill(t.id);
            }}
          />
        ) : (
          <SendGate />
        )}
        <AdvanceTravelerGate
          operator={operatorSeat}
          onAdvanced={(newId) => {
            setPrefill(newId);
          }}
        />
        <LedgerCard
          prefillId={prefill}
          canAudit={canAudit}
          auditLocked={auditLocked}
          auditPending={auditPending}
          auditError={auditError}
          auditAbsent={auditAbsent}
          canStatus={canStatus}
          statusGate={statusGate}
          canList={canList}
          listGate={listGate}
        />
      </div>
    </div>
  );
}
