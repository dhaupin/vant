import { useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { Spinner } from "../../frame/ui";
import { idRefusal } from "./lineage";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * THE WRITE HALF (prd-web.md T3): move a traveler that the pod's pin ledger
 * holds, behind an explicit action.
 *
 *   HOP   — `traveler_hop` appends one station landing. Any edit moves the
 *           content address, so the answer names the new address and whether
 *           it was readdressed.
 *   CARRY — `traveler_carry` routes one station through the pod's certified
 *           letter walk (checks, assimilates, signs off, audits). A refused
 *           stage is answered by the door as a refused carry, rendered here
 *           as a refusal — never as a success.
 *
 * The page never guesses a packet: a blank id would make the door answer for
 * the latest packet in the ledger, so the id pre-flight (the same one the
 * reader uses) requires the exact 64-hex address. Bad JSON detail is refused
 * locally BEFORE any wire. Every door refusal is rendered as-is, with its
 * typed code when the door sent one.
 */

export interface HopForm {
  id: string;
  op: string;
  by?: string;
  detailText?: string;
}

export interface CarryForm {
  id: string;
  op: string;
  by?: string;
  carrier?: string;
}

export interface HopArgs {
  id: string;
  op: string;
  by?: string;
  detail?: Record<string, unknown>;
}

export interface CarryStation {
  op: string;
  by?: string;
  carrier?: string;
}

export interface CarryArgsOut {
  id: string;
  stations: CarryStation[];
}

export type BuildResult<T> = { ok: true; args: T } | { ok: false; error: string };

export type AdvanceVerdict =
  | { s: "idle" }
  | { s: "busy" }
  | {
      s: "ok";
      tool: "traveler_hop" | "traveler_carry";
      message: string;
      result: Record<string, unknown>;
      newId?: string;
    }
  | { s: "refused"; why: string; status?: number; code?: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const DETAIL_ERROR =
  'Detail must be a JSON object, for example {"lot":"A-12"}. Nothing was sent.';

/** Parse the optional detail field. Blank is allowed; anything else must be a JSON object. */
export function parseDetailText(
  text: string | undefined,
): { ok: true; detail?: Record<string, unknown> } | { ok: false; error: string } {
  const raw = String(text ?? "").trim();
  if (!raw) return { ok: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: DETAIL_ERROR };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: DETAIL_ERROR };
  }
  return { ok: true, detail: parsed as Record<string, unknown> };
}

/** Build the `traveler_hop` args, or refuse plainly before any door call. */
export function buildHopArgs(form: HopForm): BuildResult<HopArgs> {
  const id = String(form.id ?? "").trim();
  const badId = idRefusal(id);
  if (badId) return { ok: false, error: badId };
  const op = String(form.op ?? "").trim();
  if (!op) {
    return { ok: false, error: "Enter the operation for this hop, for example station:press." };
  }
  const parsed = parseDetailText(form.detailText);
  if (!parsed.ok) return parsed;
  const args: HopArgs = { id, op };
  const by = String(form.by ?? "").trim();
  if (by) args.by = by;
  if (parsed.detail) args.detail = parsed.detail;
  return { ok: true, args };
}

/** Build the `traveler_carry` args for one station, or refuse plainly. */
export function buildCarryArgs(form: CarryForm): BuildResult<CarryArgsOut> {
  const id = String(form.id ?? "").trim();
  const badId = idRefusal(id);
  if (badId) return { ok: false, error: badId };
  const op = String(form.op ?? "").trim();
  if (!op) {
    return { ok: false, error: "Enter the operation for this carry station, for example station:bind." };
  }
  const station: CarryStation = { op };
  const by = String(form.by ?? "").trim();
  if (by) station.by = by;
  const carrier = String(form.carrier ?? "").trim();
  if (carrier) station.carrier = carrier;
  return { ok: true, args: { id, stations: [station] } };
}

function refusalVerdict(e: unknown, fallback: string): AdvanceVerdict {
  const status = e instanceof ApiError ? e.status : undefined;
  const code = e instanceof ApiError ? e.code : undefined;
  let why = e instanceof ApiError ? e.message : e instanceof Error ? e.message : fallback;
  if (code && !why.includes(code)) why = `${code}: ${why}`;
  return { s: "refused", why, status, code };
}

function hopMessage(r: Record<string, unknown>): string {
  const id = String(r.id);
  const seq = typeof r.seq === "number" ? ` Step ${r.seq}.` : "";
  const changed =
    r.readdressed === true
      ? " The address changed because the packet content changed."
      : r.readdressed === false
        ? " The address did not change."
        : "";
  return `Hop recorded. New address ${id}.${seq}${changed}`;
}

function carryRefusal(r: Record<string, unknown>): AdvanceVerdict | null {
  if (r.ok !== false && !r.refused) return null;
  const refused = r.refused;
  const reason =
    typeof refused === "string"
      ? refused
      : refused
        ? JSON.stringify(refused)
        : "a stage was refused";
  return { s: "refused", why: `The pod refused this carry: ${reason}` };
}

function carryMessage(r: Record<string, unknown>): string {
  const letter = asRecord(r.letter);
  const newId = letter && typeof letter.id === "string" && letter.id ? letter.id : null;
  const seq = letter && typeof letter.seq === "number" ? ` Step ${letter.seq}.` : "";
  const stages = Array.isArray(r.stages) ? r.stages.length : null;
  const landed = typeof r.landed === "number" ? r.landed : null;
  const counts =
    stages !== null && landed !== null ? ` ${landed} of ${stages} station${stages === 1 ? "" : "s"} landed.` : "";
  const where = newId ? ` New address ${newId}.` : "";
  return `Carry recorded.${where}${seq}${counts}`;
}

/** Validate, send `traveler_hop`, and return a verdict for the UI. */
export async function requestHop(form: HopForm): Promise<AdvanceVerdict> {
  const built = buildHopArgs(form);
  if (!built.ok) return { s: "refused", why: built.error };
  try {
    const result = await exec("traveler_hop", built.args as unknown as Record<string, unknown>);
    const r = asRecord(result);
    if (!r || r.hopped !== true || typeof r.id !== "string" || !r.id) {
      return {
        s: "refused",
        why: "The pod answered, but did not confirm the hop. Nothing is shown as moved.",
      };
    }
    const newId = r.id;
    return {
      s: "ok",
      tool: "traveler_hop",
      message: hopMessage(r),
      result: r,
      newId,
    };
  } catch (e) {
    return refusalVerdict(e, "Could not move the packet.");
  }
}

/** Validate, send `traveler_carry`, and return a verdict for the UI. */
export async function requestCarry(form: CarryForm): Promise<AdvanceVerdict> {
  const built = buildCarryArgs(form);
  if (!built.ok) return { s: "refused", why: built.error };
  try {
    const result = await exec("traveler_carry", built.args as unknown as Record<string, unknown>);
    const r = asRecord(result);
    if (!r) {
      return { s: "refused", why: "The pod answered, but did not return a carry result." };
    }
    const refused = carryRefusal(r);
    if (refused) return refused;
    const letter = asRecord(r.letter);
    const newId =
      letter && typeof letter.id === "string" && letter.id ? letter.id : undefined;
    return {
      s: "ok",
      tool: "traveler_carry",
      message: carryMessage(r),
      result: r,
      ...(newId ? { newId } : {}),
    };
  } catch (e) {
    return refusalVerdict(e, "Could not carry the packet.");
  }
}

/** Render one move verdict: plain refusal, or the pod's success facts + raw answer. */
export function AdvanceVerdictView({
  verdict,
  onReadHistory,
}: {
  verdict: AdvanceVerdict;
  onReadHistory?: (id: string) => void;
}) {
  if (verdict.s === "busy") {
    return (
      <p className="mt-3 flex items-center gap-2 text-xs text-ink-soft">
        <Spinner label="moving the packet" /> Sending to the pod…
      </p>
    );
  }
  if (verdict.s === "refused") {
    return (
      <div className="mt-3">
        <Refusal error={{ message: verdict.why, status: verdict.status }} />
      </div>
    );
  }
  if (verdict.s !== "ok") return null;
  return (
    <div className="mt-3">
      <p className="rounded border border-moss/40 bg-moss/10 p-2 text-xs text-moss">
        {verdict.message}
      </p>
      {verdict.newId && onReadHistory ? (
        <Help text="Opens the packet history below for the new address the pod returned.">
          <button
            type="button"
            onClick={() => onReadHistory(verdict.newId!)}
            className="mt-2 rounded border border-line px-3 py-1 text-xs hover:bg-ink/5"
          >
            Read history
          </button>
        </Help>
      ) : null}
      <details className="mt-2 text-xs text-ink-soft">
        <summary className="cursor-pointer">
          <Help text="The complete traveler_hop or traveler_carry answer as the pod returned it.">Raw answer from the pod</Help>
        </summary>
        <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 font-mono text-[11px]">
          {JSON.stringify(verdict.result, null, 2)}
        </pre>
      </details>
    </div>
  );
}

/**
 * Gate the move card to the operator seat. Moves append to the pod's
 * traceability ledger and re-address the packet, so a non-operator seat sees
 * a plain notice instead of the form.
 */
export function AdvanceTravelerGate({
  operator,
  onAdvanced,
}: {
  operator: boolean;
  onAdvanced?: (id: string) => void;
}) {
  if (operator) {
    return <AdvanceTravelerCard {...(onAdvanced ? { onAdvanced } : {})} />;
  }
  return (
    <section
      className="rounded-lg border border-line bg-surface p-4"
      data-testid="traveler-move-gate"
    >
      <h2 className="font-semibold">
        <Help text="Hop and carry write to the pod's traceability ledger, so only an operator seat may use them.">Move a traveler</Help>
      </h2>
      <p className="mt-1 text-sm font-medium">Moving a traveler needs an operator seat</p>
      <p className="mt-1 text-xs text-ink-soft">
        Your current seat cannot hop or carry a packet on this pod. Hop and
        carry write to the pod&apos;s traceability ledger, so only an operator
        seat may use them. Sign in with an admin account and bind an operator
        seat in Settings to move a traveler.
      </p>
    </section>
  );
}

/**
 * The move card: list the packets on this pod's pin ledger, then hop one
 * landing or carry one station. Both actions are explicit and send only the
 * form values the caller typed. The door's own gate stays the authority —
 * a refusal (seat without permission, missing tool, absent packet) is
 * rendered as-is.
 */
export function AdvanceTravelerCard({
  onAdvanced,
}: {
  onAdvanced?: (id: string) => void;
}) {
  const [id, setId] = useState("");
  const [roster, setRoster] = useState<string[] | null>(null);
  const [hopOp, setHopOp] = useState("");
  const [hopBy, setHopBy] = useState("");
  const [hopDetail, setHopDetail] = useState("");
  const [carryOp, setCarryOp] = useState("");
  const [carryBy, setCarryBy] = useState("");
  const [carryCarrier, setCarryCarrier] = useState("");
  const [verdict, setVerdict] = useState<AdvanceVerdict>({ s: "idle" });

  async function listPackets(): Promise<void> {
    setVerdict({ s: "busy" });
    try {
      const answer = asRecord(await exec("traveler_list", {}));
      const ids = Array.isArray(answer?.ids)
        ? answer!.ids.filter((x): x is string => typeof x === "string")
        : [];
      setRoster(ids);
      setVerdict({ s: "idle" });
    } catch (e) {
      setVerdict(refusalVerdict(e, "Could not list packets on this pod."));
    }
  }

  async function hop(): Promise<void> {
    setVerdict({ s: "busy" });
    const v = await requestHop({ id, op: hopOp, by: hopBy, detailText: hopDetail });
    setVerdict(v);
    if (v.s === "ok" && v.newId) {
      setId(v.newId);
      onAdvanced?.(v.newId);
    }
  }

  async function carry(): Promise<void> {
    setVerdict({ s: "busy" });
    const v = await requestCarry({
      id,
      op: carryOp,
      by: carryBy,
      carrier: carryCarrier,
    });
    setVerdict(v);
    if (v.s === "ok" && v.newId) {
      setId(v.newId);
      onAdvanced?.(v.newId);
    }
  }

  const busy = verdict.s === "busy";

  return (
    <section className="rounded-lg border border-line bg-surface p-4">
      <h2 className="font-semibold">
        <Help text="Record a landing with traveler_hop or route one station with traveler_carry. Both need an operator seat and write to the pod's ledger.">Move a traveler</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Record a station landing (hop) or route one station (carry) on a packet
        that this pod&apos;s pin ledger holds. Both actions need an operator
        seat and the door&apos;s permission. If the door refuses, the refusal
        shows below. A packet sent from this browser through the send
        card is stored by the pod bridge, not the pin ledger, so it may not
        appear in this list.
      </p>

      <div className="mt-3 grid gap-2">
        <FieldLabel
          className="text-sm"
          label={<>Packet ID (64-character hex address)</>}
          help="Required. Exact 64-character hex content address of the packet to move. Blank, prefix, or name is refused before any wire call."
        >
          <input
            className="mt-1 w-full rounded border border-line px-2 py-1 font-mono text-xs"
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="Paste or pick a packet ID"
          />
        </FieldLabel>
        <div className="flex flex-wrap gap-2">
          <Help text="Reads traveler_list from the pod to show packet IDs in its pin ledger. Pick one to fill the Packet ID field.">
            <button
              type="button"
              onClick={listPackets}
              disabled={busy}
              className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
            >
              {roster ? "Refresh packet list" : "List packets"}
            </button>
          </Help>
        </div>
      </div>

      {roster && (
        <div className="mt-3 rounded-lg border border-line p-2">
          <p className="text-xs text-ink-soft">
            {roster.length} packet ID{roster.length === 1 ? "" : "s"} in this
            pod&apos;s pin ledger (newest first). Pick one to move it.
          </p>
          {roster.length === 0 ? (
            <p className="mt-1 text-sm text-ink-soft">
              No packets in the pin ledger yet. Create one above or use the pod
              command line to add one.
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

      <fieldset className="mt-4 rounded-lg border border-line p-3">
        <legend className="px-1 text-sm font-medium">
          <Help text="Hop appends one station landing to the packet with traveler_hop. Any edit changes the content address, and the answer names the new address.">Hop (add one landing)</Help>
        </legend>
        <div className="grid gap-2 sm:grid-cols-2">
          <FieldLabel
            className="text-sm"
            label={<>Operation</>}
            help="Required. Operation name for this landing, for example station:press."
          >
            <input
              className="mt-1 w-full rounded border border-line px-2 py-1 text-sm"
              value={hopOp}
              onChange={(e) => setHopOp(e.target.value)}
              placeholder="station:press"
            />
          </FieldLabel>
          <FieldLabel
            className="text-sm"
            label={<>By (optional)</>}
            help="Optional actor name recorded with this landing."
          >
            <input
              className="mt-1 w-full rounded border border-line px-2 py-1 text-sm"
              value={hopBy}
              onChange={(e) => setHopBy(e.target.value)}
              placeholder="press-2"
            />
          </FieldLabel>
        </div>
        <FieldLabel
          className="mt-2 block text-sm"
          label={<>Detail (optional JSON object)</>}
          help="Optional JSON object stored as the landing detail. Bad JSON is refused locally before any door call."
        >
          <input
            className="mt-1 w-full rounded border border-line px-2 py-1 font-mono text-xs"
            value={hopDetail}
            onChange={(e) => setHopDetail(e.target.value)}
            placeholder='{"lot":"A-12"}'
          />
        </FieldLabel>
        <Help text="Sends traveler_hop to the pod. The pod confirms the hop and returns the new address, or a typed refusal.">
          <button
            type="button"
            onClick={hop}
            disabled={busy}
            className="mt-2 rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
          >
            Hop packet
          </button>
        </Help>
      </fieldset>

      <fieldset className="mt-3 rounded-lg border border-line p-3">
        <legend className="px-1 text-sm font-medium">
          <Help text="Carry routes one station through the pod's certified letter walk with traveler_carry. A refused stage is shown as a refusal, never a success.">Carry (one station)</Help>
        </legend>
        <p className="text-xs text-ink-soft">
          <Help text="The pod checks, assimilates, signs off, and audits each station. A refused starting stage returns a refused carry and names the failure.">The pod checks, signs off, and audits the station. A refused stage drops the packet and is shown as a refusal, never as a success.</Help>
        </p>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          <FieldLabel
            className="text-sm"
            label={<>Operation</>}
            help="Required. Operation name for this station, for example station:bind."
          >
            <input
              className="mt-1 w-full rounded border border-line px-2 py-1 text-sm"
              value={carryOp}
              onChange={(e) => setCarryOp(e.target.value)}
              placeholder="station:bind"
            />
          </FieldLabel>
          <FieldLabel
            className="text-sm"
            label={<>By (optional)</>}
            help="Optional actor name recorded for this station."
          >
            <input
              className="mt-1 w-full rounded border border-line px-2 py-1 text-sm"
              value={carryBy}
              onChange={(e) => setCarryBy(e.target.value)}
              placeholder="binder"
            />
          </FieldLabel>
          <FieldLabel
            className="text-sm"
            label={<>Carrier (optional)</>}
            help="Optional carrier name for this station, for example stone. Leave blank to let the pod choose."
          >
            <input
              className="mt-1 w-full rounded border border-line px-2 py-1 text-sm"
              value={carryCarrier}
              onChange={(e) => setCarryCarrier(e.target.value)}
              placeholder="stone"
            />
          </FieldLabel>
        </div>
        <Help text="Sends traveler_carry for this one station. The pod returns the carry record and any new packet address, or a typed refusal.">
          <button
            type="button"
            onClick={carry}
            disabled={busy}
            className="mt-2 rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-40"
          >
            Carry one station
          </button>
        </Help>
      </fieldset>

      <AdvanceVerdictView
        verdict={verdict}
        onReadHistory={(newId) => {
          setId(newId);
          onAdvanced?.(newId);
        }}
      />
    </section>
  );
}
