import type { ReactNode } from "react";
import { exec } from "../../api";
import { EmptyState } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";

/**
 * THE LEDGER VIEW (issue #463, the read half — prd-web.md's "UI surface for
 * travelers" row).
 *
 * The pod already answers the question: `traveler_status` with
 * `{ id, lineage: true }` returns `lib/traveler.lineage()` — the landings
 * THIS brain recorded for one job, in seq order, with the gaps named
 * (lib/mcp.js's handler drops only the filesystem path).
 *
 * What this file refuses to do:
 *   - repair a gap. `gaps` is rendered as a gap row, in place, with the
 *     missing seq visible. The ledger is append-only; a station that never
 *     landed is evidence, not noise.
 *   - hide `unreadable`. An index row whose body does not verify at its
 *     address cannot be judged — it is reported as unreadable and never
 *     promoted to a landing.
 *   - guess when the door answered without a lineage block. An older pod (or
 *     a caller that forgot `lineage:true`) gets an honest empty state that
 *     names the reason, never a fabricated table.
 *
 * The view takes the door's answer as DATA (unknown shape at the transport
 * edge), so every field is optional and read defensively: the pod owns the
 * shapes, the frame only renders what arrived.
 */

export type LineageRow = {
  id?: string;
  seq?: number;
  ts?: number;
  op?: string | null;
  by?: string | null;
};

export type LineageBlock = {
  rows?: LineageRow[];
  gaps?: number[];
  unreadable?: number;
  maxSeq?: number;
  empty?: boolean;
  bodyMissing?: boolean;
  targetUnverified?: boolean;
};

export type TravelerStatusOut = {
  id?: string | null;
  seen?: boolean;
  seq?: number;
  stations?: Array<{ seq?: number; op?: string; by?: string; ts?: number }>;
  ledgerRows?: number;
  lineage?: LineageBlock;
};

/** The one id shape the door resolves (exact 64-hex address, never a prefix). */
export const TRAVELER_ID_RE = /^[0-9a-f]{64}$/;

/**
 * A local pre-flight, so a blank or bent id is refused with the reason
 * instead of costing a round trip that reads the WRONG job: `traveler_status`
 * with no id answers for the latest packet in the pin ledger.
 */
export function idRefusal(id: string): string | null {
  const t = (id || "").trim();
  if (!t) {
    return "Name the packet first — a 64-hex content address. With no id, the pod answers for the LATEST packet, which is not the job you asked about.";
  }
  if (!TRAVELER_ID_RE.test(t)) {
    return `"${t.slice(0, 24)}" is not a 64-hex content address. The pod needs the exact address, never a prefix or a name — copy one from the packet list.`;
  }
  return null;
}

/** The read the card performs: the door's lineage, unsmoothed. */
export async function readLineage(id: string): Promise<TravelerStatusOut> {
  return (await exec("traveler_status", { id: id.trim(), lineage: true })) as TravelerStatusOut;
}

function when(ts: number | undefined): string {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "—";
  const d = new Date(n);
  // Number.isFinite accepts values beyond the Date range (|n| > 8.64e15)
  // where toISOString throws RangeError; a bent ts must not crash the view.
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().replace(/\.000Z$/, "Z");
}

export type LineageEntry = { seq: number; row?: LineageRow };

/**
 * Merge the recorded landings and the named gaps into ONE ordered walk. A
 * seq that is neither is not invented (the door only names gaps inside its
 * own ceiling), so nothing appears that the pod did not say. The walk is
 * built from the named keys sorted ascending, never by counting up to
 * maxSeq: a bogus huge maxSeq in a door answer must not freeze the page.
 */
export function lineageEntries(L: LineageBlock): LineageEntry[] {
  const rows = Array.isArray(L.rows) ? L.rows : [];
  const bySeq = new Map<number, LineageRow>();
  for (const r of rows) {
    const s = Number(r.seq);
    if (Number.isInteger(s) && s > 0) bySeq.set(s, r);
  }
  const keys = new Set<number>(bySeq.keys());
  for (const raw of Array.isArray(L.gaps) ? L.gaps : []) {
    const gap = Number(raw);
    if (Number.isInteger(gap) && gap > 0) keys.add(gap);
  }
  return [...keys].sort((a, b) => a - b).map((seq) => {
    const row = bySeq.get(seq);
    return row ? { seq, row } : { seq };
  });
}

function Stat({ k, v, title, tone }: { k: React.ReactNode; v: string; title?: string; tone?: "err" }) {
  return (
    <div>
      <dt className="text-[10px] uppercase tracking-wide text-ink-soft">{k}</dt>
      <dd className={`font-mono text-xs ${tone === "err" ? "text-err" : ""}`} title={title}>
        {v}
      </dd>
    </div>
  );
}

function Note({ children, tone }: { children: ReactNode; tone?: "err" }) {
  return (
    <p
      className={`rounded border p-2 text-xs ${
        tone === "err" ? "border-err/40 bg-err/5 text-err" : "border-line bg-surface text-ink-soft"
      }`}
    >
      {children}
    </p>
  );
}

/**
 * Render one `traveler_status` answer. `raw` is the verbatim door answer, so
 * the operator can still read exactly what crossed the wire (the module's
 * standing law: nothing shown the pod did not hand over).
 */
export function LineageView({ status, raw }: { status: TravelerStatusOut; raw?: string | null }) {
  const L = status?.lineage;
  if (!L || typeof L !== "object") {
    return (
      <div className="mt-3">
        <EmptyState
          title="The pod answered without a lineage block"
          detail={
            <>
              This answer lists the packet&apos;s stations only. Recorded landings come with the{" "}
              <span className="font-mono">lineage:true</span> read. Reload — if the answer is still
              missing the block, this pod is older than the lineage view.
            </>
          }
        />
        {raw ? (
          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-ink-soft">
              <Help text="The exact traveler_status answer from the pod, unedited.">Raw answer from the pod</Help>
            </summary>
            <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 font-mono text-[11px]">
              {raw}
            </pre>
          </details>
        ) : null}
      </div>
    );
  }

  const rows = Array.isArray(L.rows) ? L.rows : [];
  const gaps = (Array.isArray(L.gaps) ? L.gaps : []).map(Number).filter((n) => n > 0);
  const unreadable = Number(L.unreadable) || 0;
  const entries = lineageEntries(L);
  const stations = Array.isArray(status?.stations) ? status.stations : [];
  const id = typeof status?.id === "string" && status.id ? status.id : null;
  const highestNamed = entries.reduce((max, e) => (e.seq > max ? e.seq : max), 0);
  const reportedMax = Number(L.maxSeq);
  const maxSeq = Math.max(Number.isFinite(reportedMax) ? reportedMax : 0, highestNamed, 0);
  const empty = L.empty === true || rows.length === 0;

  return (
    <div className="mt-3 space-y-2 text-sm">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
        <Stat k={<Help text="The packet's content address. The short form is shown here; hover for the full address.">packet</Help>} v={id ? `${id.slice(0, 12)}…` : "—"} title={id ?? undefined} />
        <Stat k={<Help text="Number of verified station landings this brain recorded for this packet.">landings here</Help>} v={String(rows.length)} />
        <Stat k={<Help text="The highest step number in the recorded lineage, including gaps.">highest step</Help>} v={String(maxSeq)} />
        <Stat k={<Help text="Step numbers the pod names as missing landings. These stay visible in the ledger and are never filled in.">missing steps</Help>} v={String(gaps.length)} tone={gaps.length ? "err" : undefined} />
      </dl>

      {L.bodyMissing === true && (
        <Note tone="err">
          No packet body at that address on this brain. The index may list this address, but the body is
          missing. Nothing is inferred from the name, so there is no lineage to judge.
        </Note>
      )}
      {L.targetUnverified === true && (
        <Note tone="err">
          This packet does not verify at its own address (its content does not match its ID). The lineage is
          NOT judged — a bad body is evidence, not a record.
        </Note>
      )}
      {gaps.length > 0 && (
        <Note tone="err">
          {gaps.length === 1 ? "One station" : `${gaps.length} stations`} of this job never landed on this
          brain: seq {gaps.join(", ")}. Shown as {gaps.length === 1 ? "a gap" : "gaps"}. The ledger is
          append-only, so a missing landing is never filled in.
        </Note>
      )}
      {unreadable > 0 && (
        <Note>
          {unreadable} index {unreadable === 1 ? "row" : "rows"} could not be verified at their address —
          counted as unreadable, never as a landing.
        </Note>
      )}

      {empty && gaps.length === 0 ? (
        <EmptyState
          title="No landings recorded for this job on this brain"
          detail={
            <>
              The pod has the packet ({stations.length} station
              {stations.length === 1 ? "" : "s"} in the packet itself), but this brain holds no verified
              landing for it. Send it through a station, then read again.
            </>
          }
        />
      ) : (
        <div>
          <p className="text-xs text-ink-soft">
            oldest → newest · {entries.length} row{entries.length === 1 ? "" : "s"} · step numbers are
            permanent and come from each landing&apos;s own record
            {stations.length > 0 ? ` · the packet itself carries ${stations.length} station${stations.length === 1 ? "" : "s"}` : ""}
          </p>
          <ol className="mt-1 divide-y divide-line rounded-lg border border-line">
            {entries.map((e) =>
              e.row ? (
                <li key={e.seq} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2 text-xs">
                  <span className="font-mono text-ink-soft">{`#${String(e.seq).padStart(2, "0")}`}</span>
                  <span className="font-medium">{e.row.op ?? "—"}</span>
                  <span className="text-ink-soft">{`by ${e.row.by ?? "—"}`}</span>
                  <span className="ml-auto font-mono text-ink-soft">{when(e.row.ts)}</span>
                  <span className="font-mono text-[10px] text-ink-soft" title={e.row.id ?? ""}>
                    {(e.row.id ?? "").slice(0, 12)}…
                  </span>
                </li>
              ) : (
                <li key={e.seq} className="flex flex-wrap items-baseline gap-x-3 px-3 py-2 text-xs text-err">
                  <span className="font-mono">{`#${String(e.seq).padStart(2, "0")}`}</span>
                  <span>no landing recorded — this station has no verified body on this brain</span>
                </li>
              ),
            )}
          </ol>
        </div>
      )}

      {raw ? (
        <details>
          <summary className="cursor-pointer text-xs text-ink-soft">
            <Help text="The exact traveler_status answer from the pod, unedited.">Raw answer from the pod</Help>
          </summary>
          <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 font-mono text-[11px]">
            {raw}
          </pre>
        </details>
      ) : null}
    </div>
  );
}
