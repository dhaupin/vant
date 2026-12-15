import {
  TRAVEL_VERSION,
  TRAVEL_ID_RE_SOURCE,
  TRAVEL_MAX_CTEXT,
  TRAVEL_STEP_MAX,
  TRAVEL_CODES,
  TRAVEL_WIRE_EVENT,
  travelerShape as kitShapeLocal,
  type Traveler,
  type TravelerStep,
} from "../../functions/lib/traveler-contract.cjs";

/**
 * The browser half of the Traveler emitter (the pass-254 frontend lane;
 * kit law vendored + hash-pinned, never re-implemented here). The sender
 * owns the crypto layer per contract: the id is an opaque hex content
 * address minted HERE over a canonical serialization — identity by
 * content, while the kit's validators stay structural-only by the same
 * law (no crypto in the kit).
 */

/** Stable canonical serialization: sorted keys at EVERY level, arrays in
 *  order, no whitespace. Mirrors lib/state/canonical.js encodeJson so the
 *  pod re-derives the same address from a minted traveler. */
function canonicalJson(v: unknown, seen: Set<object> = new Set()): string {
  if (v === null) return "null";
  const t = typeof v;
  if (t === "boolean") return v ? "true" : "false";
  if (t === "number") {
    if (!Number.isFinite(v as number)) throw new Error("Cannot sort this data: it contains a non-finite number.");
    return JSON.stringify(v);
  }
  if (t === "string") return JSON.stringify(v);
  if (t !== "object") throw new Error(`Cannot sort this data: ${t} values are not supported.`);
  const obj = v as object;
  if (seen.has(obj)) throw new Error("Cannot sort this data: it refers to itself.");
  seen.add(obj);
  try {
    if (Array.isArray(v)) {
      return "[" + v.map((item) => canonicalJson(item, seen)).join(",") + "]";
    }
    const keys = Object.keys(v as Record<string, unknown>).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson((v as Record<string, unknown>)[k], seen)).join(",") + "}";
  } finally {
    seen.delete(obj);
  }
}

/** The sender's hash layer: sha-256 hex over the canonical packet body. */
async function hashHex(parts: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(parts)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const MAX_STRING = 4096;
// (vant#559) The address generation is CONTENT: the pod derives v2 over
// {av, tr, slots, steps, policy?, signers?} with the ring sorted. A packet
// minted here must carry what that derivation covers, or the pod reads it as
// tampered (a declared `av` never falls back to v1).
const ADDRESS_VERSION = 2;

/** The address body: the law part of each step only (seq, op, by, ts), the
 *  carried policy when present, and the sorted ring when one is declared.
 *  Mirrors lib/traveler.js `contentAddress` — free-form step extras and
 *  landing signatures never re-address. */
function addressBody(t: {
  slots: Record<string, unknown>;
  steps: TravelerStep[];
  policy?: unknown;
  signers?: string[];
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    av: ADDRESS_VERSION,
    tr: TRAVEL_VERSION,
    slots: t.slots,
    steps: t.steps.map((s) => ({ seq: s.seq, op: s.op, by: s.by, ts: s.ts })),
  };
  if (t.policy !== undefined) body.policy = t.policy;
  if (Array.isArray(t.signers)) body.signers = [...new Set(t.signers)].sort();
  return body;
}

export interface TravelerMint {
  from: string;
  slots: Record<string, unknown>;
  /** optional allowed signer ring; the writer sorts + de-duplicates it */
  signers?: string[];
}

/** Mint a fresh traveler: one birth step { open }, content-addressed. */
export async function mintTraveler(p: TravelerMint): Promise<Traveler> {
  const from = String(p?.from ?? "").trim();
  if (!from || from.length > MAX_STRING) {
    throw new Error("A traveler needs a sender label (1 to " + MAX_STRING + " characters).");
  }
  if (!p?.slots || typeof p.slots !== "object" || Array.isArray(p.slots)) {
    throw new Error("A traveler needs slots as an object.");
  }
  const steps: TravelerStep[] = [{ seq: 1, op: "open", by: from, ts: Date.now() }];
  const signers = Array.isArray(p.signers) ? [...new Set(p.signers)].sort() : undefined;
  const id = await hashHex(addressBody({ slots: p.slots, steps, signers }));
  const out: Traveler = {
    tr: TRAVEL_VERSION,
    av: ADDRESS_VERSION,
    id,
    from,
    seq: steps.length,
    steps,
    slots: p.slots,
    v: { major: 2 },
  };
  if (signers) out.signers = signers;
  return out;
}

/** Append one station step: the ledger grows by ONE, the address moves —
 *  any edit is a NEW id (the same law the door's advance holds). The `by`
 *  attribution ride follows the door's lane: the step names the actor that
 *  landed it (explicit > the packet's `from`). */
export async function advanceTraveler(
  t: Traveler,
  step: { op: string; by?: string; detail?: Record<string, unknown> },
): Promise<Traveler> {
  if (!t || typeof t !== "object" || !Array.isArray(t.steps) || t.steps.length === 0) {
    throw new Error("A packet needs at least one recorded step to advance.");
  }
  const op = String(step?.op ?? "").trim();
  if (!op) throw new Error("Advance needs a station name.");
  const landing: TravelerStep = { seq: t.steps.length + 1, op, by: String(step.by ?? t.from), ts: Date.now() };
  if (step.detail && step.detail !== null) landing.detail = step.detail;
  const next: TravelerStep[] = t.steps.concat([landing]);
  const id = await hashHex(addressBody({ slots: t.slots, steps: next, policy: t.policy, signers: t.signers }));
  return { ...t, id, seq: next.length, steps: next };
}

/** Self-check the packet BEFORE any wire: the vendored kit's shape law
 *  (null == legal; else {code, error} from TRAVEL_CODES). api.ts runs this
 *  in front of every send so nothing leaves the tab that the edge would
 *  refuse blindly — the kit stays the ONLY law source, never a local fork. */
export function localShape(t: unknown): { code: string; error: string } | null {
  return kitShapeLocal(t);
}

export {
  TRAVEL_VERSION,
  TRAVEL_ID_RE_SOURCE,
  TRAVEL_MAX_CTEXT,
  TRAVEL_STEP_MAX,
  TRAVEL_CODES,
  TRAVEL_WIRE_EVENT,
};
export type { Traveler, TravelerStep };
