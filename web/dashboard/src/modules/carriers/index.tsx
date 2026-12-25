import { useCallback, useEffect, useRef, useState } from "react";
import {
  carrierEncode,
  carrierLaneList,
  ApiError,
  travelerAuditOf,
  travelersList,
  travelerStamp,
  travelerStatusOf,
} from "../../api";
import { Refusal } from "../../frame/Refusal";
import CarrierShare from "../../frame/CarrierShare";
import { AppLink } from "../../frame/AppLink";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { Help } from "../../frame/Tooltip";
import { refusalOf } from "../../lib/status-result";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: carriers (prd-carrier-share.md 3.2, phase P5a). Four surfaces:
 * the lane roster (verbatim from carrier_lane_list), the letter ledger
 * (traveler_list names, traveler_status verifies — the ONE law), the stamp
 * gallery (traveler_stamp pointer rasters, honest found:false records),
 * and the share panel (the kit CarrierShare with a USER-picked lane). The
 * browser writes nothing: the plates write stays carrier_plate_define,
 * door-gated, the ops authoring face (prd-web 6.1 law).
 */

export type RosterRow = {
  id: string;
  kind: string;
  carries: string;
  available?: boolean;
  family?: string;
  note?: string;
  blocker?: string;
  frame?: { prefix?: string; suffix?: string };
};

type Roster = { lanes: RosterRow[]; plates: RosterRow[] };

type Ledger = { ids: string[]; count: number };

type StampOut = {
  found?: boolean;
  id?: string;
  kind?: string;
  frame?: string;
  png?: string;
  moduleCount?: number;
};

type ShareOut = {
  carrier?: string;
  address?: string;
  artifact?: string;
  png?: string;
  moduleCount?: number;
  stonePassword?: string;
};

type StatusOut = {
  id?: string;
  seq?: number;
  seen?: number | boolean;
  stations?: Array<{ by?: string; op?: string }>;
  ledgerRows?: number;
};

type AuditOut = { id?: string; report?: unknown };

const ADDRESS_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Plain wording for an answer whose shape this page cannot read. */
export const UNREADABLE_CARRIER_ANSWER = "The pod sent an answer this page could not read.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Text for a refusal the door returned in a 200 answer, or null. */
export function returnedRefusal(raw: unknown): string | null {
  const verdict = refusalOf(raw);
  if (!verdict.refusal) return null;
  if (verdict.code && verdict.detail) return `${verdict.detail} (${verdict.code})`;
  if (verdict.code) return `The pod refused this call (${verdict.code}).`;
  if (verdict.detail) return verdict.detail;
  return "The pod refused this call.";
}

function readRosterRow(value: unknown, fallbackKind: string): RosterRow | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || !value.id.trim()) return null;
  const row: RosterRow = {
    id: value.id,
    kind: typeof value.kind === "string" ? value.kind : fallbackKind,
    carries: typeof value.carries === "string" ? value.carries : "",
  };
  if (typeof value.available === "boolean") row.available = value.available;
  if (typeof value.family === "string") row.family = value.family;
  if (typeof value.note === "string") row.note = value.note;
  if (typeof value.blocker === "string") row.blocker = value.blocker;
  if (isRecord(value.frame)) {
    const frame: { prefix?: string; suffix?: string } = {};
    if (typeof value.frame.prefix === "string") frame.prefix = value.frame.prefix;
    if (typeof value.frame.suffix === "string") frame.suffix = value.frame.suffix;
    row.frame = frame;
  }
  return row;
}

export type CarrierCheck<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Validate the carrier_lane_list answer before the page renders it. */
export function normalizeRoster(raw: unknown): CarrierCheck<Roster> {
  const refused = returnedRefusal(raw);
  if (refused) return { ok: false, reason: refused };
  if (!isRecord(raw) || !Array.isArray(raw.lanes)) {
    return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  }
  const lanes: RosterRow[] = [];
  for (const entry of raw.lanes) {
    const row = readRosterRow(entry, "lane");
    if (!row) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
    lanes.push(row);
  }
  const plates: RosterRow[] = [];
  if (raw.plates !== undefined) {
    if (!Array.isArray(raw.plates)) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
    for (const entry of raw.plates) {
      const row = readRosterRow(entry, "plate");
      if (!row) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
      plates.push(row);
    }
  }
  return { ok: true, value: { lanes, plates } };
}

/** Validate the traveler_list answer before the page renders it. */
export function normalizeLedger(raw: unknown): CarrierCheck<Ledger> {
  const refused = returnedRefusal(raw);
  if (refused) return { ok: false, reason: refused };
  if (!isRecord(raw) || !Array.isArray(raw.ids)) {
    return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw.ids) {
    if (typeof entry !== "string" || !entry) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
    if (!seen.has(entry)) {
      seen.add(entry);
      ids.push(entry);
    }
  }
  const countRaw = raw.count;
  const count =
    typeof countRaw === "number" && Number.isFinite(countRaw) && countRaw >= 0
      ? Math.floor(countRaw)
      : ids.length;
  return { ok: true, value: { ids, count } };
}

export type RosterState =
  | { s: "stub" }
  | { s: "locked" }
  | { s: "up"; r: Roster }
  | { s: "refused"; why: string; kind: string };

export type LedgerState =
  | { s: "stub" }
  | { s: "locked" }
  | { s: "up"; r: Ledger }
  | { s: "refused"; why: string; kind: string };

/** The panel state for a carrier_lane_list answer: valid data, a pod refusal,
 *  or the plain unreadable message, never a cast that crashes the render. */
export function rosterStateFromAnswer(raw: unknown): RosterState {
  const checked = normalizeRoster(raw);
  return checked.ok ? { s: "up", r: checked.value } : { s: "refused", why: checked.reason, kind: "refused" };
}

/** The panel state for a traveler_list answer. */
export function ledgerStateFromAnswer(raw: unknown): LedgerState {
  const checked = normalizeLedger(raw);
  return checked.ok ? { s: "up", r: checked.value } : { s: "refused", why: checked.reason, kind: "refused" };
}

/** Validate a traveler_stamp answer; a png must be plain base64 bytes. */
export function normalizeStamp(raw: unknown, fallbackId: string): CarrierCheck<StampOut> {
  const refused = returnedRefusal(raw);
  if (refused) return { ok: false, reason: refused };
  if (!isRecord(raw)) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  if (raw.found === false) return { ok: true, value: { found: false } };
  if (raw.found !== undefined && raw.found !== true) {
    return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  }
  let png = "";
  if (raw.png !== undefined) {
    if (typeof raw.png !== "string") return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
    png = raw.png.replace(/\s+/g, "");
    if (!png || !BASE64_RE.test(png)) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  }
  const id = typeof raw.id === "string" && raw.id ? raw.id : fallbackId;
  if (!png && !(typeof raw.id === "string" && raw.id)) {
    return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  }
  const out: StampOut = { found: true, id };
  if (png) out.png = png;
  if (typeof raw.kind === "string") out.kind = raw.kind;
  if (typeof raw.frame === "string") out.frame = raw.frame;
  if (typeof raw.moduleCount === "number" && Number.isFinite(raw.moduleCount)) {
    out.moduleCount = raw.moduleCount;
  }
  return { ok: true, value: out };
}

/** Validate a traveler_status answer before the page shows step counts. */
export function normalizeStatus(raw: unknown): CarrierCheck<StatusOut> {
  const refused = returnedRefusal(raw);
  if (refused) return { ok: false, reason: refused };
  if (!isRecord(raw)) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  const known = ["id", "seq", "seen", "ledgerRows", "stations"].some((key) => key in raw);
  if (!known) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  const out: StatusOut = {};
  if (typeof raw.id === "string") out.id = raw.id;
  if (typeof raw.seq === "number" && Number.isFinite(raw.seq)) out.seq = raw.seq;
  if (typeof raw.seen === "boolean") out.seen = raw.seen;
  else if (typeof raw.seen === "number" && Number.isFinite(raw.seen)) out.seen = raw.seen;
  if (typeof raw.ledgerRows === "number" && Number.isFinite(raw.ledgerRows)) {
    out.ledgerRows = raw.ledgerRows;
  }
  if (raw.stations !== undefined) {
    if (!Array.isArray(raw.stations)) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
    const stations: Array<{ by?: string; op?: string }> = [];
    for (const entry of raw.stations) {
      if (!isRecord(entry)) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
      const station: { by?: string; op?: string } = {};
      if (typeof entry.by === "string") station.by = entry.by;
      if (typeof entry.op === "string") station.op = entry.op;
      stations.push(station);
    }
    out.stations = stations;
  }
  return { ok: true, value: out };
}

/** Validate a traveler_audit answer; the report must be present. */
export function normalizeAudit(raw: unknown): CarrierCheck<AuditOut> {
  const refused = returnedRefusal(raw);
  if (refused) return { ok: false, reason: refused };
  if (!isRecord(raw) || raw.report === undefined) {
    return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  }
  const out: AuditOut = { report: raw.report };
  if (typeof raw.id === "string") out.id = raw.id;
  return { ok: true, value: out };
}

/** Validate a carrier_encode answer before the share panel renders it. */
export function normalizeShare(raw: unknown): CarrierCheck<ShareOut> {
  const refused = returnedRefusal(raw);
  if (refused) return { ok: false, reason: refused };
  if (!isRecord(raw)) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  const out: ShareOut = {};
  if (raw.artifact !== undefined) {
    if (typeof raw.artifact !== "string") return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
    out.artifact = raw.artifact;
  }
  if (raw.png !== undefined) {
    if (typeof raw.png !== "string") return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
    const png = raw.png.replace(/\s+/g, "");
    if (!png || !BASE64_RE.test(png)) return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
    out.png = png;
  }
  if (out.artifact === undefined && out.png === undefined) {
    return { ok: false, reason: UNREADABLE_CARRIER_ANSWER };
  }
  if (typeof raw.carrier === "string") out.carrier = raw.carrier;
  if (typeof raw.address === "string") out.address = raw.address;
  if (typeof raw.stonePassword === "string") out.stonePassword = raw.stonePassword;
  if (typeof raw.moduleCount === "number" && Number.isFinite(raw.moduleCount)) {
    out.moduleCount = raw.moduleCount;
  }
  return { ok: true, value: out };
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="mt-6">
      <h2 className="text-base font-semibold">
        <Help text={hint ?? title}>{title}</Help>
      </h2>
      {hint ? <p className="mt-0.5 text-xs text-ink-soft">{hint}</p> : null}
      <div className="mt-2 space-y-2">{children}</div>
    </section>
  );
}

/** Payload lanes carry extra caller text: gdscript needs source, binary needs base64. */
export function needsSharePayload(lane: string): "code" | "base64" | null {
  if (lane === "gdscript") return "code";
  if (lane === "binary") return "base64";
  return null;
}

/** Loose check for a standard base64 body (whitespace allowed, padding optional). */
export function isValidBase64(value: string): boolean {
  const clean = value.replace(/\s+/g, "");
  if (!clean) return false;
  if (clean.length % 4 === 1) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(clean);
}

/** Declared-absent lanes are not errors: they are waiting on a named blocker. */
export function laneAvailabilityText(lane: Pick<RosterRow, "available" | "blocker" | "note">): string | null {
  if (lane.available === false) {
    const why = lane.blocker || lane.note;
    return why ? `Declared, not built yet — ${why}` : "Declared, not built yet.";
  }
  return lane.note || null;
}

/** Every lane the share panel can pick: built-in lanes plus this pod's custom plates.
 *  The door encodes a plate by its id through the same carrier registry. */
export function shareLaneOptions(roster: Roster | null): RosterRow[] {
  const lanes = Array.isArray(roster?.lanes) ? roster.lanes : [];
  const plates = (Array.isArray(roster?.plates) ? roster.plates : [])
    .filter((plate) => !lanes.some((lane) => lane.id === plate.id))
    .map((plate) => ({ ...plate, kind: plate.kind || "plate", available: plate.available !== false }));
  return [...lanes, ...plates];
}

export function LaneRow({ lane }: { lane: RosterRow }) {
  const note = laneAvailabilityText(lane);
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
      <span className="font-mono">{lane.id}</span>
      <span className="ml-2 text-xs text-ink-soft">
        <Help text="The lane type and what one artifact can carry. Family names the carrier family when the pod reports one.">{lane.kind === "builtin" ? "built in" : lane.kind} · carries {lane.carries}
        {lane.family ? ` · ${lane.family}` : ""}</Help>
      </span>
      {note ? <p className="mt-1 text-xs text-ink-soft">{note}</p> : null}
    </div>
  );
}

function StampCard({ id }: { id: string }) {
  const [st, setSt] = useState<
    | { s: "idle" }
    | { s: "stub" }
    | { s: "stamp"; r: StampOut }
    | { s: "refused"; why: string }
  >({ s: "idle" });
  const encodeStamp = useCallback(
    (r: StampOut): React.ReactNode => {
      if (r.found === false) {
        return (
          <p className="text-xs text-ink-soft">
            No stamp available. This node does not hold the packet, so it
            cannot draw the stamp.
          </p>
        );
      }
      return (
        <div className="mt-1 flex items-start gap-3">
          {r.png ? (
            <img
              src={`data:image/png;base64,${r.png}`}
              alt={`pointer stamp ${r.moduleCount ?? "?"} modules`}
              width={120}
              className="shrink-0 rounded border border-line bg-white"
            />
          ) : null}
          <code className="min-w-0 break-all font-mono text-[11px] text-ink-soft">
            VANT:1:{r.id ?? id}
          </code>
        </div>
      );
    },
    [id],
  );

  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
      <div className="flex items-center justify-between gap-2">
        <code className="text-[11px]">{id.slice(0, 12)}…</code>
        <Help text="Calls traveler_stamp for this packet. A stamp is a small pointer raster; if this node does not hold the packet it says so instead of drawing one.">
          <button
            type="button"
            onClick={() => {
              setSt({ s: "stub" });
              travelerStamp(id)
                .then((raw) => {
                  const checked = normalizeStamp(raw, id);
                  if (!checked.ok) {
                    setSt({ s: "refused", why: checked.reason });
                    return;
                  }
                  setSt({ s: "stamp", r: checked.value });
                })
                .catch((e: ApiError) => setSt({ s: "refused", why: e.message }));
            }}
            className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5"
          >
            Show stamp
          </button>
        </Help>
      </div>
      {st.s === "stub" ? <p className="mt-1 text-xs text-ink-soft">Loading stamp…</p> : null}
      {st.s === "refused" ? <Refusal error={{ message: podReply(st.why) }} /> : null}
      {st.s === "stamp" ? encodeStamp(st.r) : null}
    </div>
  );
}

function Letter({ id, canStatus, canAudit }: { id: string; canStatus: boolean; canAudit: boolean }) {
  const [st, setSt] = useState<
    | { s: "closed" }
    | { s: "stub" }
    | { s: "open"; status: StatusOut; audit: AuditOut | null; auditErr?: string }
    | { s: "refused"; why: string }
  >({ s: "closed" });

  const open = useCallback(() => {
    setSt({ s: "stub" });
    travelerStatusOf(id)
      .then((raw) => {
        const checked = normalizeStatus(raw);
        if (!checked.ok) {
          setSt({ s: "refused", why: checked.reason });
          return;
        }
        setSt({ s: "open", status: checked.value, audit: null });
      })
      .catch((e: ApiError) => setSt({ s: "refused", why: e.message }));
  }, [id]);
  const audit = useCallback(() => {
    travelerAuditOf(id)
      .then((raw) => {
        const checked = normalizeAudit(raw);
        setSt((s) => {
          if (s.s !== "open") return s;
          return checked.ok
            ? { ...s, audit: checked.value, auditErr: undefined }
            : { ...s, auditErr: checked.reason };
        });
      })
      .catch((e: ApiError) => setSt({ s: "refused", why: e.message }));
  }, [id]);

  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
      <div className="flex items-center justify-between gap-2">
        <code className="text-[11px]">{id.slice(0, 12)}…</code>
        <span className="flex gap-2">
          {st.s === "closed" ? (
            canStatus ? (
              <Help text="Calls traveler_status to list the stops and history entries recorded for this packet.">
                <button
                  type="button"
                  onClick={open}
                  className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5"
                >
                  Where has this been?
                </button>
              </Help>
            ) : (
              <span className="text-xs text-ink-soft">Packet status needs read access</span>
            )
          ) : canAudit ? (
            <Help text="Calls traveler_audit to load the packet's audit report. This needs an operator seat.">
              <button
                type="button"
                onClick={audit}
                className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5"
              >
                View audit record
              </button>
            </Help>
          ) : (
            <span className="text-xs text-ink-soft">Audit record needs an operator seat</span>
          )}
        </span>
      </div>
      {st.s === "stub" ? <p className="mt-1 text-xs text-ink-soft">Checking where this packet has been…</p> : null}
      {st.s === "refused" ? <Refusal error={{ message: podReply(st.why) }} /> : null}
      {st.s === "open" ? (
        <div className="mt-1">
          <p className="text-xs text-ink-soft">
            Step {typeof st.status.seq === "number" && Number.isFinite(st.status.seq) ? st.status.seq : "?"}{" · "}
            {countLabel(countOf(st.status.seen), "stop", "stops")}{" · "}
            {countLabel(countOf(st.status.ledgerRows), "history entry", "history entries")}
          </p>
          {(st.status.stations ?? []).length === 0 ? (
            <p className="mt-1 text-xs text-ink-soft">No stops recorded yet.</p>
          ) : (
            <ol className="mt-1 list-decimal pl-5 text-xs">
              {(st.status.stations ?? []).map((stn, i) => (
                <li key={i}>
                  {stn.by ?? "(station not recorded)"} — {stn.op ?? "carry"}
                </li>
              ))}
            </ol>
          )}
          {st.auditErr ? (
            <div className="mt-2">
              <Refusal error={{ message: podReply(st.auditErr) }} />
            </div>
          ) : null}
          {st.audit ? (
            <pre className="mt-2 overflow-x-auto rounded border border-line bg-ink/5 p-2 text-[11px]">
              {JSON.stringify(st.audit.report, null, 2)}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The shared refusal panel already names the message as coming from the pod. */
function podReply(message: string): string {
  const cleaned = message.replace(/^The pod refused this request:\s*/i, "").trim();
  return cleaned || message;
}

function countOf(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function countLabel(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** One gate for the share preview's async answers: `edit()` (lane, address,
 *  or payload changed) and `start()` (a new build) both move the counter, so
 *  an answer is shown only while its ticket is still the newest. */
export function shareGate() {
  let latest = 0;
  return {
    edit(): void {
      latest += 1;
    },
    start(): number {
      latest += 1;
      return latest;
    },
    current(ticket: number): boolean {
      return ticket === latest;
    },
  };
}

function SharePanel({ roster, ids }: { roster: Roster | null; ids: string[] }) {
  const laneOptions = shareLaneOptions(roster);
  const [lane, setLane] = useState<string>("");
  const [addr, setAddr] = useState<string>("");
  const [code, setCode] = useState<string>("");
  const [base64, setBase64] = useState<string>("");
  const [st, setSt] = useState<
    | { s: "idle" }
    | { s: "stub" }
    | { s: "share"; r: ShareOut }
    | { s: "refused"; why: string }
  >({ s: "idle" });
  const gate = useRef<ReturnType<typeof shareGate> | null>(null);
  const gateNow = (gate.current ??= shareGate());
  const payloadNeed = needsSharePayload(lane);
  const base64Valid = payloadNeed !== "base64" || isValidBase64(base64);
  const canBuild =
    lane !== "" &&
    ADDRESS_RE.test(addr) &&
    (payloadNeed === "code" ? code.trim().length > 0 : payloadNeed === "base64" ? base64Valid && base64.trim().length > 0 : true);

  const enc = useCallback(() => {
    if (!laneOptions.some((l) => l.id === lane)) return;
    const ticket = gateNow.start();
    setSt({ s: "stub" });
    const opts =
      payloadNeed === "code"
        ? { code }
        : payloadNeed === "base64"
          ? { base64: base64.replace(/\s+/g, "") }
          : undefined;
    carrierEncode(addr, lane, opts)
      .then((raw) => {
        // an edit or a newer build while this ran makes the answer stale:
        // never paint an old lane's preview under the current lane
        if (!gateNow.current(ticket)) return;
        const checked = normalizeShare(raw);
        if (!checked.ok) {
          setSt({ s: "refused", why: checked.reason });
          return;
        }
        setSt({ s: "share", r: checked.value });
      })
      .catch((e: ApiError) => {
        if (gateNow.current(ticket)) setSt({ s: "refused", why: e.message });
      });
  }, [addr, base64, code, lane, laneOptions, payloadNeed, gateNow]);

  const rosterPlates = Array.isArray(roster?.plates) ? roster.plates : [];
  const plate = rosterPlates.find((pl) => pl.id === lane);

  return (
    <div className="rounded-lg border border-line bg-surface p-3 text-sm">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <FieldLabel
          className="block text-xs text-ink-soft"
          htmlFor="share-lane"
          label={<>Lane</>}
          help="Pick the carrier lane for the preview. Lanes marked not built yet are disabled."
        >
          <select
            id="share-lane"
            value={lane}
            onChange={(e) => {
              gateNow.edit();
              setLane(e.target.value);
              setSt({ s: "idle" });
            }}
            className="mt-1 w-full rounded border border-line bg-surface px-2 py-1 text-xs"
          >
            <option value="">Pick a lane…</option>
            {laneOptions.map((l) => (
              <option key={l.id} value={l.id} disabled={l.available === false}>
                {l.id} — carries {l.carries}
                {l.available === false ? " (not built yet)" : ""}
              </option>
            ))}
          </select>
        </FieldLabel>
        <FieldLabel
          className="block text-xs text-ink-soft"
          htmlFor="share-address"
          label={<>Packet address</>}
          help="The 64-character lowercase hex address of the packet in this pod's history."
        >
          <input
            id="share-address"
            value={addr}
            onChange={(e) => {
              gateNow.edit();
              setAddr(e.target.value);
              setSt({ s: "idle" });
            }}
            placeholder="64-character packet address"
            aria-label="Packet content address"
            spellCheck={false}
            className="mt-1 w-full min-w-0 rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
        </FieldLabel>
      </div>
      {payloadNeed === "code" ? (
        <FieldLabel
          className="mt-2 block text-xs text-ink-soft"
          htmlFor="share-code"
          label="GDScript source"
          help="GDScript source text to carry in the frame on the gdscript lane. The lane carries the text and does not run it."
          after={
            <span className="mt-1 block text-[11px] text-ink-soft">
              The gdscript lane carries this source in the packet frame. It does not run it.
            </span>
          }
        >
          <textarea
            id="share-code"
            value={code}
            onChange={(e) => {
              gateNow.edit();
              setCode(e.target.value);
              setSt({ s: "idle" });
            }}
            rows={4}
            spellCheck={false}
            placeholder="extends Node\n\nfunc _ready():\n    pass"
            className="mt-1 w-full min-w-0 rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
        </FieldLabel>
      ) : null}
      {payloadNeed === "base64" ? (
        <FieldLabel
          className="mt-2 block text-xs text-ink-soft"
          htmlFor="share-base64"
          label="Binary payload (base64)"
          help="Base64 bytes to seal inside the frame on the binary lane. The lane carries the bytes and does not run them."
          after={
            <>
              {base64.trim() && !base64Valid ? (
                <span className="mt-1 block text-[11px] text-err">
                  Enter valid base64 using only A–Z, a–z, 0–9, +, /, and = padding.
                </span>
              ) : null}
              <span className="mt-1 block text-[11px] text-ink-soft">
                The binary lane seals these bytes with the packet in the frame. It does not run them.
              </span>
            </>
          }
        >
          <textarea
            id="share-base64"
            value={base64}
            onChange={(e) => {
              gateNow.edit();
              setBase64(e.target.value);
              setSt({ s: "idle" });
            }}
            rows={3}
            spellCheck={false}
            placeholder="AAECAw=="
            className="mt-1 w-full min-w-0 rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
          />
        </FieldLabel>
      ) : null}
      <Help text="Calls carrier_encode for the chosen lane and packet address. Refusals from the pod keep their typed code and message.">
        <button
          type="button"
          onClick={enc}
          disabled={!canBuild || st.s === "stub"}
          className="mt-2 w-full rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-40 sm:w-auto"
        >
          Build share preview
        </button>
      </Help>
      {ids.length === 0 ? (
        <p className="mt-1 text-ink-soft">
          No packets in the history yet. You can still paste a packet address.
        </p>
      ) : null}
      {addr.trim() && !ADDRESS_RE.test(addr.trim()) ? (
        <p className="mt-1 text-xs text-ink-soft">
          Enter a 64-character address using only 0–9 and a–f.
        </p>
      ) : null}
      {st.s === "stub" ? <p className="mt-1 text-ink-soft">Building preview…</p> : null}
      {st.s === "refused" ? <Refusal error={{ message: podReply(st.why) }} /> : null}
      {st.s === "share" && lane === "png" ? (
        <div className="mt-2 min-w-0 rounded-lg border border-line bg-surface p-3 text-sm">
          <p className="font-medium">Share on the png lane</p>
          {st.r.png ? (
            <img
              src={`data:image/png;base64,${st.r.png}`}
              alt="PNG carrier raster"
              className="mt-2 h-auto max-w-full rounded border border-line bg-white p-1"
            />
          ) : (
            <p className="mt-1 text-xs text-ink-soft">The pod did not return a PNG image.</p>
          )}
          <p className="mt-3 text-xs text-ink-soft">
            Recipient: decode this PNG with carriers.decode on the png lane. The
            pod checks the carrier seal and the packet address again. Any change
            is refused.
          </p>
          {st.r.stonePassword ? (
            <div
              className="mt-2 rounded border border-line bg-paper p-2 text-xs"
              data-testid="share-password"
            >
              <p className="font-medium">Pair password, shown once</p>
              <code className="mt-1 block break-all font-mono text-[11px]">
                {st.r.stonePassword}
              </code>
              <p className="mt-1 text-ink-soft">
                Save this with the PNG. The recipient needs it to decode the PNG.
                The pod will not show it again.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
      {st.s === "share" && (lane === "gdscript" || lane === "binary") ? (
        <div className="mt-2 min-w-0 rounded-lg border border-line bg-surface p-3 text-sm">
          <p className="font-medium">Share on the {lane} lane</p>
          {st.r.artifact ? (
            <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded border border-line bg-ink/5 p-2 font-mono text-[11px]">
              {st.r.artifact}
            </pre>
          ) : (
            <p className="mt-1 text-xs text-ink-soft">The pod did not return an artifact.</p>
          )}
          <p className="mt-3 text-xs text-ink-soft">
            {lane === "gdscript"
              ? "Recipient: decode this text with carriers.decode on the gdscript lane. The lane carries the source and the packet; it does not run the code."
              : "Recipient: decode this text with carriers.decode on the binary lane. The lane carries the bytes and the packet; it does not run them."}
          </p>
        </div>
      ) : null}
      {st.s === "share" && lane !== "png" && lane !== "gdscript" && lane !== "binary" ? (
        <div className="mt-2 min-w-0">
          <CarrierShare
            lane={lane}
            artifact={st.r.artifact}
            png={st.r.png}
            moduleCount={st.r.moduleCount}
            address={st.r.address}
            note={
              lane === "qr"
                ? "Full-object QR code. No pointer."
                : lane === "svg" && st.r.stonePassword
                  ? "Encrypted SVG. Pair password below."
                  : undefined
            }
            plate={plate?.frame}
          />
          {st.r.stonePassword ? (
            <div
              className="mt-2 rounded border border-line bg-paper p-2 text-xs"
              data-testid="share-password"
            >
              <p className="font-medium">Pair password, shown once</p>
              <code className="mt-1 block break-all font-mono text-[11px]">
                {st.r.stonePassword}
              </code>
              <p className="mt-1 text-ink-soft">
                Save this with the SVG. The recipient needs it to decode the
                SVG. The pod will not show it again.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default function Carriers() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const offered = toolsQ.isSuccess
    ? (toolsQ.data?.tools ?? []).filter((t) => typeof t.name === "string" && t.allowed !== false)
    : [];
  const usable = (name: string): boolean =>
    offered.some((t) => t.name === name && (operatorSeat || t.guestClass === "read"));
  const locked = offered.filter((t) => !(operatorSeat || t.guestClass === "read"));
  const canLanes = usable("carrier_lane_list");
  const canTravelers = usable("traveler_list");
  const canStatus = usable("traveler_status");
  const canStamp = usable("traveler_stamp");
  const canEncode = usable("carrier_encode");
  const canAudit = usable("traveler_audit");

  const [roster, setRoster] = useState<RosterState>({ s: "stub" });
  const [ledger, setLedger] = useState<LedgerState>({ s: "stub" });

  useEffect(() => {
    if (!toolsQ.isSuccess) return;
    if (!canLanes) {
      setRoster({ s: "locked" });
    } else {
      carrierLaneList()
        .then((raw) => setRoster(rosterStateFromAnswer(raw)))
        .catch((e: ApiError) =>
          setRoster({ s: "refused", why: e.message, kind: e.kind }),
        );
    }
    if (!canTravelers) {
      setLedger({ s: "locked" });
    } else {
      travelersList()
        .then((raw) => setLedger(ledgerStateFromAnswer(raw)))
        .catch((e: ApiError) =>
          setLedger({ s: "refused", why: e.message, kind: e.kind }),
        );
    }
  }, [toolsQ.isSuccess, canLanes, canTravelers]);

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Shows the carrier lanes and custom plates this pod offers, the packet history, stamps, and a share preview builder.">Carriers</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">
          Share a packet on a lane you choose. The lanes, custom plates, packet
          history, stamps, and share preview all come from this pod.
        </p>
        <div className="mt-4" data-testid="carriers-not-connected">
          <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to use carriers." />
        </div>
      </div>
    );
  }

  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Shows the carrier lanes and custom plates this pod offers, the packet history, stamps, and a share preview builder.">Carriers</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">
          Share a packet on a lane you choose. The lanes, custom plates, packet
          history, stamps, and share preview all come from this pod.
        </p>
        <div className="mt-4" data-testid="carriers-tools-error">
          {e.kind === "network" ? (
            <NotConnected why="The dashboard cannot reach the pod, so carriers cannot load." />
          ) : (
            <Refusal error={e} onRetry={() => toolsQ.refetch()} />
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold"><Help text="Shows the carrier lanes and custom plates this pod offers, the packet history, stamps, and a share preview builder.">Carriers</Help></h1>
      <p className="mt-1 text-sm text-ink-soft">
        Share a packet on a lane you choose. The lanes, custom plates, packet
        history, stamps, and share preview all come from this pod.
      </p>

      <Section
        title="Lanes this pod offers"
        hint="If a lane is not listed here, this pod does not offer it. Lanes declared but not built yet are listed in plain text and cannot be picked."
      >
        {roster.s === "stub" ? <p className="text-sm text-ink-soft">Loading lanes…</p> : null}
        {roster.s === "locked" ? (
          <p className="text-sm text-ink-soft" data-testid="carriers-lanes-gate">
            This account cannot read carrier lanes on this pod.
          </p>
        ) : null}
        {roster.s === "refused" ? (
          <Refusal
            error={{ message: podReply(roster.why) }}
            detail={roster.kind === "network" ? "The pod cannot be reached right now." : undefined}
          />
        ) : null}
        {roster.s === "up" && roster.r.lanes.length === 0 ? (
          <p className="text-sm text-ink-soft">This pod offers no lanes right now.</p>
        ) : null}
        {roster.s === "up"
          ? roster.r.lanes.map((l) => <LaneRow key={l.id} lane={l} />)
          : null}
      </Section>

      <Section
        title="Packet history"
        hint="Packets recorded on this pod. Open one to see where it has been."
      >
        {ledger.s === "stub" ? <p className="text-sm text-ink-soft">Loading packet history…</p> : null}
        {ledger.s === "locked" ? (
          <p className="text-sm text-ink-soft" data-testid="carriers-history-gate">
            This account cannot read packet history on this pod.
          </p>
        ) : null}
        {ledger.s === "refused" ? (
          <Refusal
            error={{ message: podReply(ledger.why) }}
            detail={ledger.kind === "network" ? "The pod cannot be reached right now." : undefined}
          />
        ) : null}
        {ledger.s === "up" && ledger.r.ids.length === 0 ? (
          <p className="text-sm text-ink-soft">
            No packets yet. Send one from <AppLink to="/traveler">Traveler</AppLink> or the pod CLI to see it here.
          </p>
        ) : null}
        {ledger.s === "up"
          ? ledger.r.ids.map((id) => (
              <Letter key={id} id={id} canStatus={canStatus} canAudit={canAudit} />
            ))
          : null}
      </Section>

      <Section
        title="Stamps"
        hint="Show a stamp for a packet. If this node does not hold the packet, it says so instead of drawing a stamp."
      >
        {!canStamp && locked.some((t) => t.name === "traveler_stamp") ? (
          <p className="text-sm text-ink-soft" data-testid="carriers-stamp-gate">
            Showing stamps is a write-class action and needs an operator seat.
          </p>
        ) : null}
        {canStamp && ledger.s === "up" && ledger.r.ids.length === 0 ? (
          <p className="text-sm text-ink-soft">
            No packets yet. Stamps appear after a packet lands here.
          </p>
        ) : null}
        {canStamp && ledger.s === "up" && ledger.r.ids.length > 0
          ? ledger.r.ids.slice(0, 24).map((id) => <StampCard key={id} id={id} />)
          : null}
      </Section>

      <Section
        title="Share a packet"
        hint="Pick a lane and paste a 64-character packet address. The preview shows what the recipient needs."
      >
        {canEncode ? (
          <SharePanel roster={roster.s === "up" ? roster.r : null} ids={ledger.s === "up" ? ledger.r.ids : []} />
        ) : locked.some((t) => t.name === "carrier_encode") ? (
          <p className="text-sm text-ink-soft" data-testid="carriers-share-gate">
            Building a share preview is a write-class action and needs an operator seat.
          </p>
        ) : null}
      </Section>

      <Section
        title="Custom plates"
        hint="Custom lanes saved as plates. To add one, use the pod CLI; this page only shows them."
      >
        {roster.s === "locked" ? (
          <p className="text-sm text-ink-soft">This account cannot read custom plates on this pod.</p>
        ) : null}
        {roster.s === "up" && roster.r.plates.length === 0 ? (
          <p className="text-sm text-ink-soft">No custom plates yet.</p>
        ) : null}
        {roster.s === "up"
          ? roster.r.plates.map((pl) => <LaneRow key={pl.id} lane={pl} />)
          : null}
      </Section>
    </div>
  );
}
