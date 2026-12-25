import { useEffect, useRef, useState } from "react";
import { exec, travelerSend, bridgeRefusal, ApiError, type BridgeReply } from "../../api";
import { localShape, mintTraveler, TRAVEL_VERSION, TRAVEL_CODES, type Traveler } from "../../lib/travel";
import { Refusal } from "../../frame/Refusal";
import { Spinner } from "../../frame/ui";
import { LineageView, idRefusal, readLineage, type TravelerStatusOut } from "./lineage";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { AdvanceTravelerGate } from "./advance";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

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

/** True when a lineage or audit answer still describes the packet ID on
 *  screen and no newer read has started since it was asked for. */
export function readAnswerApplies(
  asked: { id: string; ticket: number },
  current: { id: string; ticket: number },
): boolean {
  return asked.ticket === current.ticket && asked.id === current.id;
}

/** A packet belongs to the draft fields it was minted from: editing From,
 *  Title, or Note after minting clears the packet, and a mint that answers
 *  after an edit is dropped instead of becoming sendable. */
export function draftMatches(
  mintedFrom: { from: string; title: string; note: string },
  current: { from: string; title: string; note: string },
): boolean {
  return (
    mintedFrom.from === current.from &&
    mintedFrom.title === current.title &&
    mintedFrom.note === current.note
  );
}

/** The mint + send card: the browser IS the sender; the door lands it. */
export function SendCard({ onSent }: { onSent: (t: Traveler) => void }) {
  const [from, setFrom] = useState("");
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [minted, setMinted] = useState<Traveler | null>(null);
  const [verdict, setVerdict] = useState<Verdict>({ s: "idle" });
  // the draft on screen NOW: gates a late mint answer and drops any packet
  // minted from older fields as soon as the fields change
  const draft = useRef({ from: "", title: "", note: "" });
  draft.current = { from, title, note };
  const editFrom = (value: string) => {
    setFrom(value);
    setMinted(null);
    setVerdict({ s: "idle" });
  };
  const editTitle = (value: string) => {
    setTitle(value);
    setMinted(null);
    setVerdict({ s: "idle" });
  };
  const editNote = (value: string) => {
    setNote(value);
    setMinted(null);
    setVerdict({ s: "idle" });
  };

  async function mint(): Promise<void> {
    const snapshot = { from, title, note };
    setVerdict({ s: "busy" });
    try {
      const t = await mintTraveler({ from: from || "bolete-browser", slots: { title, note } });
      if (!draftMatches(snapshot, draft.current)) return;
      setMinted(t);
      setVerdict({
        s: "ok",
        body: `Created packet ${t.id} (step ${t.seq}). It is ready to send.`,
      });
    } catch (e) {
      if (!draftMatches(snapshot, draft.current)) return;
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
      <h2 className="font-semibold">
        <Help text="Build a tr/1 packet in this browser, then send it through the bridge. The packet gets a content address from its fields; the pod stores it and keeps the history.">Create and send a packet</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        This page builds the packet in your browser and gives it a content ID
        from its fields. When you send it, the pod stores it and keeps its
        history.
      </p>
      <div className="mt-3 grid gap-2">
        <FieldLabel
          className="text-sm"
          label="From"
          help="Optional sender name stored in the packet. Leave blank to use bolete-browser."
          after={
            <span className="mt-1 block text-[11px] text-ink-soft">
              Leave blank to use bolete-browser as the sender.
            </span>
          }
        >
          <input
            className="mt-1 w-full rounded border px-2 py-1 text-sm"
            value={from}
            onChange={(e) => editFrom(e.target.value)}
            placeholder="Your name or agent name"
          />
        </FieldLabel>
        <FieldLabel
          className="text-sm"
          label={<>Title</>}
          help="Short title stored in the packet slots. It becomes part of the content address."
        >
          <input
            className="mt-1 w-full rounded border px-2 py-1 text-sm"
            value={title}
            onChange={(e) => editTitle(e.target.value)}
            placeholder="Short title for this packet"
          />
        </FieldLabel>
        <FieldLabel
          className="text-sm"
          label={<>Note (optional)</>}
          help="Optional short note stored in the packet slots. Leave blank to omit it."
        >
          <input
            className="mt-1 w-full rounded border px-2 py-1 text-sm"
            value={note}
            onChange={(e) => editNote(e.target.value)}
            placeholder="Add a short note for the record"
          />
        </FieldLabel>
        <div className="flex flex-wrap items-center gap-2">
          <Help text="Builds the packet locally and shows its content address. Nothing is sent to the pod yet.">
            <button
              type="button"
              onClick={mint}
              disabled={verdict.s === "busy"}
              className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
            >
              Create packet
            </button>
          </Help>
          <Help text="Sends the created packet through the relay travel bridge. The pod stores it and the sender card pre-fills its ID in the history section. A refusal keeps its code.">
            <button
              type="button"
              onClick={send}
              disabled={verdict.s === "busy" || minted === null}
              className="rounded border border-line px-3 py-1 text-sm disabled:opacity-40"
            >
              {verdict.s === "busy" ? "Sending…" : "Send packet"}
            </button>
          </Help>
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
          <summary className="cursor-pointer">
            <Help text="Local format check result and the traveler error codes this page can show. The pod runs its own checks when you send.">Packet check before you send</Help>
          </summary>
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
      <h2 className="font-semibold">
        <Help text="Only an operator seat can send a packet from this page, because the send writes a record to the pod.">Create and send a packet</Help>
      </h2>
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
  // the packet ID on screen NOW and a ticket per lineage/audit read: a late
  // answer must not paint under a different ID or beat a newer read
  const readGate = useRef({ id, ticket: 0 });
  readGate.current.id = id.trim();

  const editId = (next: string): void => {
    setId(next);
    setVerdict((v) => (v.s === "busy" ? { s: "idle" } : v));
  };

  // The mint+send card publishes the id it just landed; without this the id
  // sits in the sibling's state and the reader retypes it (the #463 walk).
  useEffect(() => {
    if (!prefillId) return;
    setId(prefillId);
    setVerdict((v) => (v.s === "busy" ? { s: "idle" } : v));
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
    const asked = { id: id.trim(), ticket: ++readGate.current.ticket };
    try {
      const answer = await readLineage(id);
      if (!readAnswerApplies(asked, readGate.current)) return;
      setStatus(answer);
      setRaw(JSON.stringify(answer, null, 2));
      setVerdict({ s: "idle" });
    } catch (e) {
      if (!readAnswerApplies(asked, readGate.current)) return;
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
    const asked = { id: id.trim(), ticket: ++readGate.current.ticket };
    try {
      const answer = (await exec("traveler_audit", { id: id.trim() })) as
        | { id?: string; report?: unknown }
        | string
        | null;
      if (!readAnswerApplies(asked, readGate.current)) return;
      const report =
        typeof answer === "string"
          ? answer
          : answer && typeof answer.report === "string"
            ? answer.report
            : JSON.stringify(answer, null, 2);
      setAudit(report);
      setVerdict({ s: "idle" });
    } catch (e) {
      if (!readAnswerApplies(asked, readGate.current)) return;
      refuse(e, "Could not read the audit record.");
    }
  }

  return (
    <section className="rounded-lg border border-line bg-surface p-4">
      <h2 className="font-semibold">
        <Help text="Reads traveler_status with lineage, traveler_list, and traveler_audit from the pod. The page shows only what the pod returned, including any missing steps.">Packet history</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Read a packet&apos;s history on the pod: every stop it verified, in
        order, with missing steps shown where they belong. Only data from the
        pod is shown.
      </p>
      <div className="mt-3 grid gap-2">
        <FieldLabel
          className="text-sm"
          label={<>Packet ID (64-character hex address)</>}
          help="Required. Paste the exact 64-character hex content address. A prefix, name, or blank field is refused before any door call."
        >
          <input
            className="mt-1 w-full rounded border border-line px-2 py-1 font-mono text-xs"
            value={id}
            onChange={(e) => editId(e.target.value)}
            placeholder="Paste or pick a packet ID"
          />
        </FieldLabel>
        <div className="flex flex-wrap gap-2">
          {canStatus ? (
            <Help text="Reads this packet's recorded lineage from the pod, with gaps shown in place.">
              <button
                type="button"
                onClick={ledger}
                disabled={verdict.s === "busy"}
                className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
              >
                Read history
              </button>
            </Help>
          ) : null}
          {canList ? (
            <Help text="Lists packet IDs the pod's pin ledger holds so you can pick one. This list can differ from packets sent through the browser card.">
              <button
                type="button"
                onClick={names}
                disabled={verdict.s === "busy"}
                className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
              >
                {roster ? "Refresh packet list" : "List packets"}
              </button>
            </Help>
          ) : null}
          {canAudit ? (
            <Help text="Reads traveler_audit for this packet ID and shows the pod's audit record as written. Needs an operator seat.">
              <button
                type="button"
                onClick={copy}
                disabled={verdict.s === "busy"}
                className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
              >
                View audit record
              </button>
            </Help>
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
            <Help text="Packet IDs from traveler_list, newest first. Pick one to fill the Packet ID field above.">
              {roster.length} packet ID{roster.length === 1 ? "" : "s"} on this pod (newest first).
              Pick one to read its history.
            </Help>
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
                  onClick={() => editId(rid)}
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
            <Help text="The traveler_audit answer from the pod, unedited and unformatted beyond this scroll box.">Audit record from the pod. Shown as the pod wrote it.</Help>
          </p>
          <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 font-mono text-[11px]">
            {audit}
          </pre>
        </div>
      )}

      {verdict.s === "idle" && !status && !audit && !roster && (
        <p className="mt-2 text-xs text-ink-soft">
          <Help text="The traveler wire format this page builds and reads. The format is tr/1.">Packet format: {TRAVEL_VERSION}.</Help>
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
        <h1 className="text-lg font-semibold">
        <Help text="Traveler mints and sends tr/1 packets from this tab, moves packets the pod holds, and reads their recorded history and audit.">Traveler</Help>
      </h1>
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
      <h1 className="text-lg font-semibold">
        <Help text="Traveler mints and sends tr/1 packets from this tab, moves packets the pod holds, and reads their recorded history and audit.">Traveler</Help>
      </h1>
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
