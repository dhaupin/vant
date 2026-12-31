/**
 * Vant Traveler — the auditable, traceable pin through a distributed
 * workflow (pass 255, the owner's clarified framing).
 *
 * The clarified definition: the traveler is the object that HOLDS a job's
 * schema/info as it goes from one station (step/stage) to the next across
 * nodes/mesh/pods — the audit-able and traceable pin through the
 * environment. This reflects ISO 9001 clause 8.5.2 (identification and
 * traceability) — vant embraces it: every station-landing is a typed,
 * timestamped, APPEND-ONLY ledger record; nothing silently overwrites.
 *
 * THE LAW (this lib + the tr/1 web kit are the same contract, two layers):
 *
 *   1. CONTENT ADDRESS: the traveler's id is the sha256 of its (slots +
 *      prior ledger) — ANY edit is a NEW id. One truth: the address proves
 *      the payload, the ledger proves the process.
 *   2. APPEND-ONLY LEDGER: stations land `steps` only. Re-opening an old
 *      seq, deleting, or mutating an existing step refuses typed
 *      E_DESCRIPTION_STEP (the ledger never re-writes history).
 *   3. SCHEMA-RIZE, NEVER GUESS: a version-stamped envelope (tr/1).
 *      schemaRize migrates known legacy generations FORWARD with a stamped
 *      rize step; unknown future generations refuse typed
 *      E_TRAVELER_SCHEMA (the rizer never guesses forward).
 *   4. VERIFY AT EVERY LANDING: `arrive()` re-derives the address from the
 *      payload and refuses on mismatch (tamper or corruption is LOUD).
 *
 * ADDRESS GENERATIONS (vant#559). The v2 address folds `av` and the sorted
 * signer set. A v1/v0 id still VERIFIES (read-only): `advance()` upgrades it
 * only when the ring is PROVEN - the hop names `signers`, or every landing
 * verifies under one enrolled principal - then writes `av:2`, re-derives the
 * id, and records `upgradedFrom` OUTSIDE the address. An unproven packet
 * refuses E_TRAVELER_ADDRESS_READ_ONLY (mint a successor); a packet whose
 * address does not derive refuses E_TRAVELER_ADDRESS and is never
 * re-addressed.
 *
 * The web kit mirror (web/kit/contracts/traveler-contract.js, tr/1) is the
 * STRUCTURAL shape law for the wire; this lib is the WORKING
 * implementation: content-addressing, ledger append, ISO-traceability
 * helpers, and persistence. tests/traveler.test.js pins BOTH.
 *
 * Relationship to lib/trace.js: trace spans = EXECUTION moments (what the
 * runtime did); travelers = WORKFLOW identity (what the job is and where
 * it has been). The traveler's steps may carry a trace span id in
 * `step.span` — relation, not duplication.
 *
 * THE CERTIFIED-LETTER PRINCIPLE (pass 259, enterprise posture, opt-in for
 * every other user): a packet that ROUTES is a certified letter. Each
 * stage performs, with the OS this lib already carries (nothing new): the
 * CHECK (scopeCheck — the RLS lineage gate), the RISK (approvalFor — the
 * escrow lane, single-use burn for privileged hops), and the AUDIT (the
 * shared bus + audit trail). A refused stage DROPS the packet: fail-closed,
 * the record stops exactly there, and carriers.carry()/_replay certify
 * where. lib/carriers.js is the route runner over these gates; this lib
 * stays the letter itself.
 */

'use strict';

const fs = require('fs');
const path = require('path');
// (pass 259, hash-canon gate) the ONE hashing surface: sha256 digests live
// on lib/hash (the Wave C canonical module). Direct crypto is gone from
// this lib: digests via hashLib, secrets via the escrow mint lane.
const hashLib = require('./hash');

// (pass 256) THE PIPELINE (AGENTS.md loading order: sandbox -> vaf -> qos ->
// escrow; audit/event adjacency informational). The traveler is not a
// bystander: writes go through the sandbox capability gate, every caller-
// supplied string is vaf-validated, door-side hops rate-limit through the
// QoS lane, every meaningful landing is audited and audible on the shared
// event bus. Errors are typed lib/error.js VantErrors (the pass-169
// zero-raw-throw law in lib).
// (lib note) no state-store dependency: the traveler index is one small
// brain-scoped JSON file with a .sha256 pin — the same contract as the
// boot stone; callers receive the path to verify at their own landing.

const vaf = require('./vaf');
const errors = require('./error');
const audit = require('./audit');
const sandbox = require('./sandbox');
const scope = require('./scope');
const { atomicWriteFile } = require('./primitives');
const { RateLimiter } = require('./qos');

const TRAVEL_VERSION = 'tr/1';               // schema generation (kit parity)
// (vant#559, signer-set half) THE ADDRESS VERSION. tr/N is the SCHEMA; this is
// the ADDRESS derivation. v1 hashed {tr, slots, steps, policy?} - the packet,
// not who is allowed to sign its landings - so two deployments with different
// trusted signers resolved the SAME address. v2 folds the allowed signer set
// (`t.signers`, sorted) into the digest. An address minted under v1 still
// verifies (read-only): the payload did not change, its identity must not
// become "tampered" on upgrade. It cannot be advanced - a hop that writes a
// v2 row would carry a v2 id anyway, so re-addressing silently at a station
// is worse than refusing and naming the successor rule.
const ADDRESS_VERSION = 2;
const TRAVEL_WIRE_EVENT = 'relay.travel';
const TRAVEL_KNOWN = ['tr/1', 'tr/0'];
const TRAVEL_STEP_MAX = 512;
const TRAVEL_MAX_CTEXT = 524288;

// (vant#560) THE CARRIED POLICY: the bounds above are DEFAULTS now, not law.
// A traveler may carry `policy: {maxSteps, maxBytes, deadline, onExpire}`, and
// every hop re-checks it. It can only TIGHTEN the module ceiling (a packet
// that widened its own limits would be the defect it is meant to bound), and
// the deadline is an absolute epoch-ms stamp (a wall-clock value, like every
// other expiry in this tree) so it survives a restart and a re-send.
const TRAVEL_ONEXPIRE = ['refuse'];

// (vant#562) THE PROFILE TABLE. A packet's `tr` selects which bounds it is
// graded under, so an upgrade cannot silently renegotiate a packet already in
// flight: a tr/0 packet replays under tr/0's row, a tr/1 packet under tr/1's.
// The rows are frozen data, not module constants a future edit can move under
// every in-flight packet at once.
//
// HONEST LIMIT: tr/0 and tr/1 hold the SAME numbers today, because no separate
// tr/0 bound was ever recorded in this tree. The table exists so the next
// divergence (a real tr/2 bound) has a home and so reading a bound is a lookup
// rather than a constant read. It does not invent a history.
const PROFILES = Object.freeze({
    'tr/1': Object.freeze({
        maxSteps: TRAVEL_STEP_MAX,
        maxBytes: TRAVEL_MAX_CTEXT,
        onExpire: 'refuse'
    }),
    'tr/0': Object.freeze({
        maxSteps: TRAVEL_STEP_MAX,
        maxBytes: TRAVEL_MAX_CTEXT,
        onExpire: 'refuse'
    })
});

/**
 * The resolved bounds for a declared traveler version. Unknown version ->
 * typed refusal, never a guess forward and never a silent fall back to the
 * current row (that fall back is the upgrade-as-silent-renegotiation defect).
 * @param {string} version e.g. 'tr/1'
 * @returns {{maxSteps:number,maxBytes:number,onExpire:string}} frozen row
 */
function profile(version) {
    const v = String(version === undefined || version === null ? TRAVEL_VERSION : version);
    if (!Object.prototype.hasOwnProperty.call(PROFILES, v)) {
        throw coded(CODES.PROFILE,
            'no policy profile for traveler version ' + JSON.stringify(v.slice(0, 40))
            + ' (known: ' + Object.keys(PROFILES).join(', ') + ') — bounds are per version, never guessed.');
    }
    return PROFILES[v];
}

const DEFAULT_POLICY = Object.freeze({
    maxSteps: PROFILES[TRAVEL_VERSION].maxSteps,
    maxBytes: PROFILES[TRAVEL_VERSION].maxBytes,
    deadline: null,
    onExpire: PROFILES[TRAVEL_VERSION].onExpire
});

const CODES = {
    SHAPE: 'E_TRAVELER_SHAPE',
    // (vant#902 review) An RLS access denial is a PERMISSION verdict, not a
    // malformed packet, so it carries its own code in the traveler family
    // rather than reusing SHAPE (which told a client its packet was broken).
    // The family prefix is load-bearing: the shipped crashtest row
    // (vant-carriers/traveler-scope-escrow-durability) grades the refusal as
    // /^E_TRAVELER_/ + /RLS:/, and that exam must keep passing unchanged.
    SCOPE: 'E_TRAVELER_SCOPE',
    SCHEMA: 'E_TRAVELER_SCHEMA',
    STEP: 'E_TRAVELER_STEP',
    ADDRESS: 'E_TRAVELER_ADDRESS',
    // (round 68) A ledger that exists but cannot be read is DAMAGE, not an
    // empty ledger. Its own code so a caller can tell it apart from a shape
    // refusal on the packet.
    LEDGER: 'E_TRAVELER_LEDGER',
    // (round 71) The index holds this exact id but the retained body is
    // missing or does not verify at its address: the landing cannot be
    // confirmed. Its own code so the ack does not read as an address refusal
    // on the ARRIVING packet (which verified fine).
    BODY: 'E_TRAVELER_BODY',
    // (vant#560) The carried policy is malformed or would WIDEN a default.
    POLICY: 'E_TRAVELER_POLICY',
    // (vant#560) The carried deadline has passed: the hop refuses, and the
    // refusal is a dated row. (The issue names it E_TRAVEL_EXPIRED; the code
    // follows this module's own E_TRAVELER_* taxonomy so one family reads
    // one way.)
    EXPIRED: 'E_TRAVELER_EXPIRED',
    // (vant#562) The packet declares a version with no policy profile, or
    // carries a `profile` label that disagrees with its `tr`.
    PROFILE: 'E_TRAVELER_PROFILE',
    // (vant#559) A step asked to carry a signature and the signing lane could
    // not produce one (no key for the named principal). Fail closed: an
    // unsigned row that CLAIMED to be signed must never land.
    SIGNATURE: 'E_TRAVELER_SIGNATURE',
    // (vant#559, signer-set half) The carried allowed signer set is malformed,
    // a hop tries to widen it, or a hop outside it tries to sign a landing.
    SIGNERS: 'E_TRAVELER_SIGNERS',
    // (vant#559, signer-set half) The packet's address is a v1 (read-only)
    // derivation and this lane would have to re-address it. Read it, do not
    // extend it: mint a successor with the signer set it should carry.
    READ_ONLY: 'E_TRAVELER_ADDRESS_READ_ONLY',
    // (vant#561) The packet DECLARED a route (a bill of stations, carried in
    // slots.route) and a hop landed OFF it: a required station skipped, or the
    // stages landed out of order. A contiguous ledger is not a followed route.
    ROUTE: 'E_TRAVELER_ROUTE',
    // (vant#563) THE TRAVELER FORKED. Two nodes advanced the same ledger past
    // the same seq and the rows disagree: there are two histories for one
    // content-addressed object. A fork is EVIDENCE, never a history - the
    // quarantined branch (and every packet descended from it) refuses to
    // advance or persist until an operator resolves it by name.
    FORK: 'E_TRAVELER_FORKED'
};

const TRAVEL_LAND_EVENT = 'traveler.land';
const TRAVEL_LANDED_EVENT = 'traveler.landed';
const TRAVEL_LAND_TIMEOUT_MS = 8000;

const STATE_FILE = 'state/traveler-ledger.json';   // the pin-through ledger, per brain
// (vant#640) A DURABLE IN-FLIGHT CLAIM, one file per send. The promise a
// sender holds is memory only, so a killed sender left no trace of the packet
// it had put on the wire. The claim is written before the send and dropped on
// every settle path; a claim whose owner process is gone is what the orphan
// reaper marks ABANDONED (never completed).
const INFLIGHT_DIR = 'traveler-inflight';   // the state/ subdirectory below

// ==================== PIPELINE HELPERS (pass 256) ====================

/** Shared-event-bus emit (the lib/qos.js lazy pattern; never noisy on absence). */
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && typeof _event.emit === 'function') {
        try { _event.emit(event, data); } catch (e) { /* audibility never blocks the pin */ }
    }
}

/** Capability gate via lib/gate (the house pattern): the untouched
 *  default sandbox stub ALLOWS (safe-by-default posture, the gate.js
 *  "not configured" lane); only an explicitly configured refuser stays
 *  a refuser. The sandbox instance is handed to gate explicitly — the
 *  require is real usage, not wiring decoration. */
const gate = require('./gate');
function _can(kind) {
    // (round 68) Two fail-opens closed. The old probe handed gate whatever
    // `sandbox.defaultSandbox || sandbox` answered - so a sandbox module that
    // resolved to a partial/foreign export (no usable `can`) was passed as an
    // EXPLICIT override, which skips the gate's own unavailable-sandbox check
    // and reads as the standalone allow. It also answered ALLOW when its own
    // body threw, and `allowed !== false` read an absent verdict as a pass.
    // Now: hand the gate a usable instance only; otherwise let it decide
    // (absent = standalone allow, present-but-unusable = typed refusal); a
    // gate that cannot answer refuses instead of allowing.
    let usable = null;
    try {
        const cand = sandbox && sandbox.defaultSandbox;
        if (cand && typeof cand.can === 'function') usable = cand;
    } catch (e) { usable = null; }
    let verdict;
    try {
        verdict = gate.checkCapability(kind === 'read' ? 'canRead' : 'canWrite',
            usable ? { scope: 'traveler', sandbox: usable } : { scope: 'traveler' });
    } catch (e) {
        throw coded(CODES.STEP, 'the capability gate could not answer for the traveler lane: ' + String((e && e.message) || e).slice(0, 160));
    }
    return !!(verdict && verdict.allowed === true);
}

/** vaf-validated caller strings, centered so the refusal is uniform.
 *  vaf.check THROWS on invalid input and is a side-effect check (its own
 *  return is not the value, see bin/rate.js usage) — the validated string
 *  itself is what we keep. Absent values (null/undefined/empty) pass
 *  through as absent; required-ness is each caller's law, not the helper's. */
function _vafStr(value, name, max) {
    if (value === undefined || value === null || value === '') return value;
    const s = String(value);
    vaf.check(s, { type: 'string', name: 'traveler:' + name, maxLength: max });
    return s;
}

/**
 * The QoS lane for door-facing traveler hops (module-level RateLimiter;
 * async because RateLimiter.check resolves). Door handlers await this.
 * Set VANT_TRAVELER_RATE to widen the per-minute ceiling (default 6000:
 * the pin audit trail must never strangle a legitimate workflow).
 * @param {string} clientId door-side client identity
 * @param {string} op the traveler verb (open|hop)
 * (Named gateCheck: `gate` must not shadow the shared lib/gate.js module.)
 */
const _rate = new RateLimiter({ maxPerMinute: parseInt(process.env.VANT_TRAVELER_RATE || '6000', 10) });
async function gateCheck(clientId, op) {
    const ok = await _rate.check('traveler:' + (clientId || '_'), op);
    if (!ok) {
        // (round 117) the limiter knows the wait: put the exact seconds on the throw.
        const hint = Math.max(1, _rate.retryAfterSeconds('traveler:' + (clientId || '_')));
        throw new errors.VantError('traveler lane rate limited (QoS)', { code: 'E_TRAVELER_RATE', retryable: true, details: { retryAfterSeconds: hint } });
    }
}

/**
 * (pass 257) THE ESCROW APPROVAL LANE: a privileged hop (marked
 * `privileged: true` on the step) REQUIRES a live escrow approval for the
 * op family BEFORE the append — minted by escrow.requestApproval('traveler
 * <op>', reason), approved by the operator lane, consumed HERE (single-use
 * burn — one approval never authorizes unlimited reruns, the #204 law).
 * Unprivileged hops never touch escrow (a plain workflow stays plain).
 * @param {object} step { op, privileged, approvalId }
 */
function approvalFor(step, bind) {
    const s = step || {};
    if (s.privileged !== true) return;
    const escrow = require('./escrow');
    const family = 'traveler ' + _vafStr(s.op || 'step', 'op', 60);
    // (vant#564) THE BINDING the consumer names: this traveler, this station.
    // An approval minted with a different pair is refused BEFORE the burn, so
    // one operator approval authorizes one privileged hop of one document.
    const bindScope = (bind && (bind.travelerId || bind.station)) ? {
        travelerId: bind.travelerId ? String(bind.travelerId) : undefined,
        station: bind.station ? String(bind.station) : undefined
    } : null;
    // (pass 259) The exporter's helper model is the disk-coherent lane:
    // consumeApproval constructs a FRESH instance that hydrates from the
    // brain's escrow.json. A LOCAL escrow instance (create({...})) only
    // hydrates at ITS construction — an approval minted and approved on
    // it AFTERWARD must reach disk before the fresh consumer can see it,
    // exactly the pass-251/257 contract (save-on-mutate). Do it here: the
    // consumer lane stays the same helper path for every caller.
    const verdict = s.approvalId
        ? escrow.consumeApproval(s.approvalId, family, bindScope ? { scope: bindScope } : undefined)
        : { approved: false, reason: 'missing' };
    if (!verdict.approved) {
        _emit('traveler:refused', { why: 'escalation', op: s.op, reason: verdict.reason });
        const opName = _vafStr(s.op || 'step', 'op', 60);
        // (vant#564) A REUSE names the burn: the refusal stays in the traveler
        // family (E_TRAVELER_STEP, the code every other privileged-hop refusal
        // uses and the one the base attack row grades), while the DETAIL names
        // the spent escrow approval (approvalCode: E_APPROVAL_SPENT) and the
        // traveler it was minted for. A BINDING MISMATCH names the pair the
        // record actually authorized. Both keep the audit trail honest about
        // approval -> hop -> object, and neither spends the approval.
        if (verdict.reason === 'spent') {
            throw new errors.VantError(
                'privileged hop refused: this escrow approval is already spent (E_APPROVAL_SPENT) by traveler '
                    + String(verdict.spentBy || '(unbound)').slice(0, 64)
                    + (verdict.spentFor && verdict.spentFor.station ? ' at station ' + String(verdict.spentFor.station).slice(0, 64) : '')
                    + ' — one approval authorizes one privileged hop, never a rerun.',
                { code: CODES.STEP, retryable: false, details: { approvalId: s.approvalId, reason: 'spent', approvalCode: 'E_APPROVAL_SPENT', spentBy: verdict.spentBy || null, spentFor: verdict.spentFor || null } });
        }
        if (verdict.reason === 'scope_mismatch') {
            throw new errors.VantError(
                'privileged hop refused: this escrow approval is bound to traveler '
                    + String((verdict.bound && verdict.bound.travelerId) || '(any)').slice(0, 64)
                    + ' at station ' + String((verdict.bound && verdict.bound.station) || '(any)').slice(0, 64)
                    + ', not this hop (E_APPROVAL_SCOPE_MISMATCH) — mint one for this traveler and station.',
                { code: 'E_APPROVAL_SCOPE_MISMATCH', retryable: false, details: { approvalId: s.approvalId, bound: verdict.bound || null } });
        }
        throw coded(CODES.STEP, 'privileged hop refused: no (or spent/expired/foreign) escrow approval (reason: ' + (verdict.reason || 'denied') + '). Mint one with escrow.requestApproval(traveler ' + opName + ', reason) and pass approvalId.');
    }
}

/**
 * (pass 259) The route-facing mint+bridge: request an approval AND land it
 * on disk in one call, so the fresh-instance consumer lane used by
 * approvalFor() sees it regardless of which escrow instance the operator
 * minted on. Returns the same { approvalId } shape as requestApproval.
 * @param {object} escrowInstance the LOCAL escrow (optional; defaults the
 *   helper registry) holding the operator's approvalRequired posture
 * @param {string} op      the op family (e.g. 'traveler carry')
 * @param {string} reason  the audit reason
 */
function approvalForRoute(escrowInstance, op, reason, scope) {
    const escrow = require('./escrow');
    const e = escrowInstance || {
        // (pass 259 completion check) The no-instance lane debts the disk
        // bridge to the exporter's OWN helper functions — they construct a
        // fresh instance per call and save-on-mutate already (the helper
        // model), so minting/approving/rejecting through them is disk-
        // coherent WITHOUT a stub save() that never existed there.
        requestApproval: escrow.requestApproval,
        approve: escrow.approve,
        save: () => {}   // each helper call already persisted its own mutation
    };
    const appr = e.requestApproval(op, reason, scope ? { scope } : undefined);
    if (!appr.approvalId) return appr;   // auto-approved posture: nothing to bridge
    e.approve(appr.approvalId, undefined);
    e.save();   // the pass-251/257 disk bridge: the fresh consumer hydrates it
    return appr;
}

/** Station attribution: the acting agent (env), else the caller's brain, else verbatim. */
function _stationBy(explicit) {
    if (explicit) return _vafStr(explicit, 'by', 120);
    if (process.env.VANT_AGENT) return String(process.env.VANT_AGENT);
    try {
        const b = require('./brain');
        if (typeof b.getCurrentBrain === 'function' && b.getCurrentBrain()) return b.getCurrentBrain();
    } catch (e) { /* fall through */ }
    return 'vant-traveler';
}

// ==================== CONTENT ADDRESS (the one truth) ====================

/**
 * The traveler's address: sha256 over the canonical payload order
 * (address version || tr || slots || ledger || policy? || signers?).
 * Deterministic: same payload + same signer set = same address, on every node.
 *
 * v2 (vant#559): the ALLOWED SIGNER SET is content. Two routes with a
 * different ring resolve to a different id, so an id that answers to a
 * v2 derivation also names the signers that were allowed to make its
 * landings. `signers` is sorted before hashing: a set has no order, so a
 * re-encoded packet derives the same address (the #630 transport law).
 */
function contentAddress(traveler) {
    const t = traveler || {};
    // (pass 255) canonical order: content-carries-identity means the
    // ledger is IN the address, so a forged step breaks it loudly.
    //
    // (#630 regression, round 59) The address is hashed over the CANONICAL
    // encoder, not JSON.stringify. Key order is not content: a bus that
    // re-encodes a payload (crew-bus signs canonical text since #630, which
    // SORTS keys) delivered a byte-identical packet whose slots serialized in
    // a different order, so the receiver re-derived a different address and
    // refused a valid traveler with E_TRAVELER_ADDRESS. Identity has to
    // survive a parse -> re-encode hop.
    const canonical = require('./state/canonical');
    const payload = {
        av: ADDRESS_VERSION,
        tr: String(t.tr || TRAVEL_VERSION),
        slots: t.slots || {},
        steps: _canonicalSteps(t.steps || [])
    };
    // (vant#560) A CARRIED POLICY IS CONTENT. Without this a relay could extend
    // a deadline and the address would still answer to the old payload - the
    // bound would be advisory text inside a verifiable envelope. A packet with
    // no policy (every pre-#560 traveler) hashes exactly as it always did, so
    // no existing id moves.
    if (t.policy !== undefined) payload.policy = t.policy;
    // (vant#559, signer-set half) THE RING IS CONTENT. Sorted on the way in so
    // insertion order never re-addresses (the set is the content, not its
    // order). Absent stays absent: a v2 packet that declares no ring hashes
    // without the field rather than with an empty placeholder.
    const signers = _sortedSigners(t.signers);
    if (signers) payload.signers = signers;
    return hashLib.sha256(canonical.encodeJson(payload));
}

/**
 * The v1 address (current before this change): the same canonical payload
 * WITHOUT the address version or the signer set. Kept so a packet minted by
 * an older node verifies instead of being called tampered; never used to
 * mint, and a packet that answers to it is READ-ONLY (verified in `verify()`).
 */
function contentAddressV1(traveler) {
    const t = traveler || {};
    const canonical = require('./state/canonical');
    const payload = {
        tr: String(t.tr || TRAVEL_VERSION),
        slots: t.slots || {},
        steps: _canonicalSteps(t.steps || [])
    };
    if (t.policy !== undefined) payload.policy = t.policy;
    return hashLib.sha256(canonical.encodeJson(payload));
}

/** The pre-canonical address (JSON.stringify in insertion order). Kept so a
 * traveler minted before the switch still verifies; never used to mint. */
function contentAddressLegacy(traveler) {
    const t = traveler || {};
    const h = hashLib.sha256H();
    h.update(String(t.tr || TRAVEL_VERSION));
    h.update('\u0000');
    h.update(JSON.stringify(t.slots || {}));
    h.update('\u0000');
    h.update(JSON.stringify(_canonicalSteps(t.steps || [])));
    return h.digest('hex');
}

/** A principal name, the same shape lib/agent-keys pins. */
const PRINCIPAL_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** The set as content: copies, de-duplicates, SORTS. A set has no order, so a
 *  packet whose ring was re-serialized in another order is the same packet.
 *  Lenient about validity on purpose - `shapeRefusalFor()` refuses a bad ring,
 *  and the address is still a pure function of what the object says. */
function _sortedSigners(value) {
    if (!Array.isArray(value)) return null;
    const out = [];
    for (const raw of value) {
        const name = typeof raw === 'string' ? raw : JSON.stringify(raw);
        if (out.indexOf(name) === -1) out.push(name);
    }
    return out.sort();
}

/**
 * The carried ALLOWED SIGNER SET: a non-empty list of principal names, sorted
 * and de-duplicated. `null` when the caller names no ring. A malformed set or
 * an empty one refuses typed: an empty ring would certify nothing, and a
 * packet that claims one is either a mistake or a way to make every landing
 * unverifiable - neither belongs on the wire.
 * @param {*} list
 * @returns {string[]|null}
 */
function normalizeSignerSet(list) {
    if (list === undefined || list === null) return null;
    if (!Array.isArray(list)) {
        throw coded(CODES.SIGNERS, 'signers must be an array of principal names.');
    }
    const out = [];
    for (const raw of list) {
        if (typeof raw !== 'string' || !PRINCIPAL_RE.test(raw)) {
            throw coded(CODES.SIGNERS, 'a signer must be a principal name ([a-zA-Z0-9_-], 1-64 chars), got ' + JSON.stringify(String(raw)).slice(0, 80) + '.');
        }
        if (out.indexOf(raw) === -1) out.push(raw);
    }
    if (!out.length) {
        throw coded(CODES.SIGNERS, 'an empty signer set certifies nothing - omit `signers` for a packet that carries no ring.');
    }
    return out.sort();
}

/**
 * The PUBLIC fingerprint of a carried ring: sha256 of the canonical sorted
 * list, hex. Callers and docs name the fingerprint instead of repeating the
 * roster; hash it into a record and two deployments with different rings give
 * two different labels.
 * @param {string[]} list principal names
 * @returns {string} 64 hex chars
 */
function signerSetDigest(list) {
    const set = normalizeSignerSet(list);
    if (!set) return null;
    const canonical = require('./state/canonical');
    return hashLib.sha256(canonical.encodeJson(set));
}

function _canonicalSteps(steps) {
    // only the law-shaped part of each step enters the address: seq, op,
    // by, ts. Free-form step extras stay auditable but never re-address.
    //
    // (vant#559) A landing SIGNATURE rides as an extra on purpose: the claim
    // names the address the row certifies (`landedId`), so the signature binds
    // content it is not itself part of. Putting it in the address would be
    // circular (the id would depend on the signature over the id). The
    // ALLOWED SIGNER SET is different: it is a rule the packet carries, not a
    // signature over itself, so it is address content (v2) - and stripping a
    // row's signature still leaves the address unchanged.
    return (steps || []).map((s) => ({
        seq: s && s.seq, op: s && s.op, by: s && s.by, ts: s && s.ts
    }));
}

// ==================== THE CARRIED POLICY (vant#560) ====================

/**
 * A refusal for a malformed policy, or null. A policy may only TIGHTEN the
 * module defaults: `maxSteps`/`maxBytes` above the constants would be a packet
 * that widens its own bound, and an unknown `onExpire` verb would be a promise
 * nothing implements - both refuse typed, never silently default.
 * @param {*} policy the carried policy object
 * @param {string} [version] the declared `tr`; its PROFILE row is the ceiling
 * @returns {Error|null}
 */
function policyRefusalFor(policy, version) {
    let bound;
    try { bound = profile(version); }
    catch (e) { return e; }
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
        return coded(CODES.POLICY, 'policy must be an object {maxSteps, maxBytes, deadline, onExpire}.');
    }
    if (policy.maxSteps !== undefined) {
        if (!Number.isInteger(policy.maxSteps) || policy.maxSteps < 1) {
            return coded(CODES.POLICY, 'policy.maxSteps must be a positive integer.');
        }
        if (policy.maxSteps > bound.maxSteps) {
            return coded(CODES.POLICY, 'policy.maxSteps ' + policy.maxSteps + ' widens the ' + bound.maxSteps + '-step ceiling - a carried policy may only tighten a default.');
        }
    }
    if (policy.maxBytes !== undefined) {
        if (!Number.isInteger(policy.maxBytes) || policy.maxBytes < 1) {
            return coded(CODES.POLICY, 'policy.maxBytes must be a positive integer.');
        }
        if (policy.maxBytes > bound.maxBytes) {
            return coded(CODES.POLICY, 'policy.maxBytes ' + policy.maxBytes + ' widens the ' + bound.maxBytes + '-byte ceiling - a carried policy may only tighten a default.');
        }
    }
    if (policy.deadline !== undefined && policy.deadline !== null) {
        if (!Number.isFinite(policy.deadline) || policy.deadline <= 0) {
            return coded(CODES.POLICY, 'policy.deadline must be a future epoch-ms stamp, or null for no deadline.');
        }
    }
    // (vant#562) the implementation verb comes from the version's row too: a
    // profile that names a verb this module does not implement refuses here,
    // so the table cannot promise behaviour the code lacks.
    if (policy.onExpire !== undefined && TRAVEL_ONEXPIRE.indexOf(policy.onExpire) === -1) {
        return coded(CODES.POLICY, 'policy.onExpire ' + JSON.stringify(String(policy.onExpire).slice(0, 40)) + ' is not implemented (known: ' + TRAVEL_ONEXPIRE.join(', ') + ').');
    }
    return null;
}

/**
 * The EFFECTIVE policy for a traveler: its carried one, or the module defaults.
 * `defaults: true` is how the packet SAYS it carries nothing (the issue's own
 * "uses the defaults and says so") - an absent policy is never reported as a
 * carried one.
 * @param {object} t
 * @returns {{maxSteps:number,maxBytes:number,deadline:number|null,onExpire:string,defaults:boolean}}
 */
function policyFor(t) {
    // (vant#562) the DEFAULTS a packet answers to are the row for the version
    // it declares, not the row this module version happens to ship.
    const base = profile(t && t.tr);
    const carried = t && t.policy;
    if (!carried || typeof carried !== 'object' || Array.isArray(carried)) {
        return Object.assign({}, DEFAULT_POLICY, { maxSteps: base.maxSteps, maxBytes: base.maxBytes, onExpire: base.onExpire, defaults: true });
    }
    return {
        maxSteps: carried.maxSteps === undefined ? base.maxSteps : carried.maxSteps,
        maxBytes: carried.maxBytes === undefined ? base.maxBytes : carried.maxBytes,
        deadline: carried.deadline === undefined ? null : carried.deadline,
        onExpire: carried.onExpire === undefined ? base.onExpire : carried.onExpire,
        defaults: false
    };
}

/** The policy exactly as it lands on the packet: every default filled in, so
 *  the packet states the bound a peer will apply. */
function normalizePolicy(policy, version) {
    const refusal = policyRefusalFor(policy, version);
    if (refusal) throw refusal;
    const base = profile(version);
    return {
        maxSteps: policy.maxSteps === undefined ? base.maxSteps : policy.maxSteps,
        maxBytes: policy.maxBytes === undefined ? base.maxBytes : policy.maxBytes,
        deadline: policy.deadline === undefined ? null : policy.deadline,
        onExpire: policy.onExpire === undefined ? base.onExpire : policy.onExpire
    };
}

/**
 * The dated record of an expiry refusal. A refusal that leaves no trace is a
 * stall nobody can see, so this writes one audit row (timestamped by the
 * ledger) before the hop refuses. Best effort and REPORTED: a refusal still
 * refuses when the ledger cannot be written, and `recorded:false` says so
 * instead of claiming evidence it lacks.
 * @returns {{at:number, recorded:boolean}}
 */
function _recordExpiry(t, where) {
    const at = require('./clock').nowWall();
    let recorded = false;
    try {
        audit.log('traveler:expired', {
            id: t && t.id, seq: t && t.seq, deadline: policyFor(t).deadline,
            at, by: where && where.by ? String(where.by).slice(0, 120) : null,
            op: where && where.op ? String(where.op).slice(0, 60) : null,
            lane: where && where.lane ? String(where.lane) : 'advance'
        });
        recorded = true;
    } catch (e) { /* the refusal stands; the record says it is missing */ }
    _emit('traveler:refused', { why: 'expired', id: t && t.id, deadline: policyFor(t).deadline, recorded });
    return { at, recorded };
}

/**
 * Refuse an expired traveler, typed, with its dated row. Called by every lane
 * that would let the packet go further (advance, persist, send).
 */
function _assertNotExpired(t, where) {
    const policy = policyFor(t);
    if (policy.deadline === null || policy.deadline === undefined) return policy;
    const now = require('./clock').nowWall();
    if (now <= policy.deadline) return policy;
    const rec = _recordExpiry(t, where);
    throw new errors.VantError(
        'traveler ' + String((t && t.id) || '').slice(0, 12) + ' passed its carried deadline (' + policy.deadline + ', now ' + rec.at + ') - refused at the next hop (onExpire: ' + policy.onExpire + ')'
            + (rec.recorded ? '; the refusal is a dated audit row' : '; the refusal row could NOT be written'),
        { code: CODES.EXPIRED, retryable: false, details: { id: t && t.id, deadline: policy.deadline, at: rec.at, recorded: rec.recorded } });
}

// ==================== LANDING SIGNATURES (vant#559) ====================

/** The bytes a landing row signs: the address it certifies, the position in
 *  the ledger, the station, the instant and the receipt it refers to. */
function landingClaim(step) {
    if (!step || typeof step !== 'object') return null;
    return {
        travelerId: typeof step.landedId === 'string' ? step.landedId : null,
        seq: step.seq,
        station: step.by,
        ts: step.ts,
        receiptRef: step.receiptRef === undefined ? null : step.receiptRef
    };
}

/** Sign a landing row in place with the local key for `principal`. Refuses
 *  typed when the signing lane cannot answer: a row that asked to be signed
 *  must never ride unsigned. */
function _signStep(step, principal) {
    const claim = landingClaim(step);
    let sealed;
    // (vant#595) The landing row names its algorithm and key id; the signature
    // covers both, so a row cannot be downgraded to a weaker algorithm after
    // the fact. A row that asks to be signed is never silently unsigned.
    try { sealed = require('./record-alg').seal(principal, claim); } catch (e) {
        throw coded(CODES.SIGNATURE, 'landing signature refused: ' + (e.code ? e.code + ' ' : '') + e.message);
    }
    step.signer = principal;
    step.alg = sealed.alg;
    step.kid = sealed.kid;
    step.sig = sealed.sig;
}

/**
 * Verify every landing signature against the ENROLLED ring. The verdict names
 * three distinct gaps instead of one boolean: a row with no signature
 * (`unsigned`), a row signed by a principal this node never enrolled
 * (`unknownSigner`, which proves nothing either way), and a row whose
 * signature does not answer its own claim (`badSignature` - a fabricated
 * landing). `ok` is true only when every step is signed by an enrolled key and
 * verifies.
 * (vant#559, binding half) A row certifies ONE packet: the id its claim names
 * (`landedId`) must be an address THIS packet can derive for itself. Every hop
 * re-addresses, so a row written at seq k certifies the address of the packet
 * as it stood at k, not the final id; those prefix addresses are re-derived
 * here from this packet's own bytes (the carried ring may have narrowed, and a
 * station may have merged a part into `slots`, so both earlier shapes are
 * reconstructed). A signature lifted from another packet names an id this
 * payload cannot derive, so it is its own gap class (`foreignLanding`) instead
 * of reading as a landed hop.
 * (vant#559, split) An address that needs a principal the ring CANNOT be shown
 * to have carried (the ring dropped a principal that never landed) is not a
 * foreign row: the bytes are this packet's own. Those rows are named
 * `unprovableLanding` - unproven history, never credited as a landing, and
 * never labelled as another packet's.
 * (vant#559, signer-set half) A packet may CARRY its allowed signer set
 * (`t.signers`). A well-formed signature by a principal outside that set is
 * its own gap class (`offRing`): the signature proves *someone* signed, not
 * that the route's own ring did. A packet with no carried ring keeps the
 * pre-existing posture (every enrolled signer is accepted).
 * @param {object} t the traveler
 * @returns {{ok:boolean, signed:number[], unsigned:number[], badSignature:number[], unknownSigner:number[], offRing:number[], unprovableLanding:number[], foreignLanding:number[], signers:string[]}}
 */

/** The `slots` a packet carried BEFORE row `k`: a station's part merges into
 *  `slots.assembly` at the seq that names it, so any part attached later is
 *  removed to reconstruct the earlier content address. */
function _slotsBefore(slots, steps, k) {
    if (!slots || typeof slots !== 'object' || !slots.assembly || typeof slots.assembly !== 'object') return slots;
    const drop = [];
    for (const s of steps) {
        if (s && s.part && Number(s.seq) > k) drop.push(s.part);
    }
    if (!drop.length) return slots;
    const asm = Object.assign({}, slots.assembly);
    for (const name of drop) delete asm[name];
    const out = Object.assign({}, slots);
    // An emptied manifest is ABSENT, not `{}`: the address hashes what the
    // packet carried, and the first part is what created the key.
    if (Object.keys(asm).length) out.assembly = asm; else delete out.assembly;
    return out;
}

/** The addresses a landing row of `t` may certify: this packet's own id, plus
 *  the id of every PREFIX of it, re-derived from these bytes under the address
 *  generations that prefix could have been minted with. The ring may only
 *  narrow, so a prefix is tried under the carried ring and under that ring
 *  widened by the principals that had already landed - both are hashes of THIS
 *  packet's own content, so another packet's id cannot match them. */
/** The address of prefix `k` under `ring`, hashed the three ways a packet of
 *  that generation could have been minted. */
function _prefixIds(t, steps, k, ring) {
    const prefix = { tr: t.tr, slots: _slotsBefore(t.slots, steps, k), steps: steps.slice(0, k) };
    if (t.policy !== undefined) prefix.policy = t.policy;
    if (ring) prefix.signers = ring;
    return [contentAddress(prefix), contentAddressV1(prefix), contentAddressLegacy(prefix)];
}

/** Principals this packet cannot PLACE on its ring: every row signer and every
 *  peer key this node holds. Bounded, because this list only feeds the weaker
 *  verdict below - a hash match is still the only way in. */
function _droppedCandidates(t) {
    const names = [];
    const push = (n) => { if (typeof n === 'string' && n && names.indexOf(n) === -1) names.push(n); };
    for (const s of (Array.isArray(t && t.steps) ? t.steps : [])) push(s && s.signer);
    if (Array.isArray(t && t.signers)) for (const n of t.signers) push(n);
    try {
        const all = require('./agent-keys').list();
        for (const n of Object.keys(all.keys || {})) push(n);
        for (const n of Object.keys(all.enrolled || {})) push(n);
    } catch (e) { /* no peer list: an un-derivable row reads foreign */ }
    return names.slice(0, 64);
}

function _landingIdsFor(t) {
    const proven = [];
    const push = (id) => { if (typeof id === 'string' && id && proven.indexOf(id) === -1) proven.push(id); };
    push(t && t.id);
    const steps = Array.isArray(t && t.steps) ? t.steps : [];
    const cur = _sortedSigners(t && t.signers);
    const landed = [];
    const prefixes = [];
    for (let k = 1; k < steps.length; k++) {
        const who = steps[k - 1] && steps[k - 1].signer;
        if (typeof who === 'string' && who && landed.indexOf(who) === -1) landed.push(who);
        const rings = [cur];
        const wide = (cur ? cur.slice() : []).concat(landed.filter((n) => !cur || cur.indexOf(n) === -1)).sort();
        if (wide.length) rings.push(wide);
        prefixes.push({ k, rings });
    }
    for (const row of prefixes) {
        for (const ring of row.rings) for (const id of _prefixIds(t, steps, row.k, ring)) push(id);
    }
    let weak = null;
    return {
        proven,
        /** The weaker list: a prefix address this packet produces only when a
         *  principal it cannot place on the ring is added. A hit proves the
         *  bytes are THIS packet's; it does not prove the ring was ever that
         *  wide, so a hit is named unprovable and never credited. */
        candidate() {
            if (weak) return weak;
            weak = [];
            const names = _droppedCandidates(t);
            for (const row of prefixes) {
                for (const base of row.rings) {
                    // A ring is never dropped, so a packet that carries none
                    // never had one: there is no widening to try.
                    if (!base) continue;
                    for (const p of names) {
                        if (base.indexOf(p) !== -1) continue;
                        const ring = base.concat([p]).sort();
                        for (const id of _prefixIds(t, steps, row.k, ring)) {
                            if (weak.indexOf(id) === -1 && proven.indexOf(id) === -1) weak.push(id);
                        }
                    }
                }
            }
            return weak;
        }
    };
}

function verifyLandings(t) {
    const out = { ok: false, signed: [], unsigned: [], badSignature: [], unknownSigner: [], offRing: [], unprovableLanding: [], foreignLanding: [], signers: [] };
    if (!t || !Array.isArray(t.steps)) return out;
    const ring = _sortedSigners(t.signers);
    const agentKeys = require('./agent-keys');
    const ids = _landingIdsFor(t);
    for (const s of t.steps) {
        const seq = s && s.seq;
        if (!s || typeof s.signer !== 'string' || !s.signer || typeof s.sig !== 'string' || !s.sig) {
            out.unsigned.push(seq);
            continue;
        }
        // The signature must certify THIS packet - either its current address
        // or the address one of its own prefixes derives. Un-derivable rows are
        // split: an address these bytes produce only under a ring the packet
        // cannot prove is UNPROVABLE (never a landing); anything else is
        // another packet's row.
        if (ids.proven.indexOf(s.landedId) === -1) {
            if (ids.candidate().indexOf(s.landedId) !== -1) out.unprovableLanding.push(seq);
            else out.foreignLanding.push(seq);
            continue;
        }
        if (out.signers.indexOf(s.signer) === -1) out.signers.push(s.signer);
        if (ring && ring.indexOf(s.signer) === -1) {
            out.offRing.push(seq);
            continue;
        }
        const pem = agentKeys.enrolledKey(s.signer);
        if (!pem) { out.unknownSigner.push(seq); continue; }
        // (vant#595) Dispatch on the row's `alg`: an unknown or unavailable
        // algorithm is a bad signature, never a silent ed25519 check.
        const verdict = require('./record-alg').verifySealed({ record: s, body: landingClaim(s), pem });
        if (verdict.ok) out.signed.push(seq);
        else out.badSignature.push(seq);
    }
    out.ok = out.unsigned.length === 0 && out.badSignature.length === 0
        && out.unknownSigner.length === 0 && out.offRing.length === 0
        && out.unprovableLanding.length === 0 && out.foreignLanding.length === 0;
    return out;
}

// ==================== ROUTE-VS-OBSERVATION WITNESS (vant#561) ====================

/**
 * Compare the DECLARED route (the bill of stations the packet carries in
 * `slots.route`) with the OBSERVED landings (its ledger rows) and report where
 * they diverge.
 *
 * Pre-fix measurement: a packet declaring `a -> b -> c` that landed at `a`
 * then straight at `c` produced a CONTIGUOUS ledger, so `carriers.replay()`
 * answered `ok:true` and the carrier reported the route complete. The missing
 * stage was invisible: continuity was graded, the process was not.
 *
 * Law (the honest limits):
 *   - A declared entry is `{ by?, op?, required? }`. `by`/`op` may be `*`
 *     (a wildcard names nothing). `required` defaults to TRUE — a bill of
 *     stations is a process definition, so an unspecified row is binding.
 *   - The BIRTH landing (seq 1) is exempt unless the bill names it: every
 *     packet opens with one, and a bill that does not mention the open is not
 *     skipping it.
 *   - A required station is SKIPPED only when a LATER declared station landed
 *     and this one did not. A tail station that has not landed yet is
 *     `unlanded` (a route still in flight), never a skip.
 *   - A landing that matches no declared row is `unexpected`.
 *   - A landing that matches a declared row EARLIER than the previous match is
 *     `order` (the stages ran out of order).
 *
 * @param {object} packet the traveler
 * @param {Array} [rows] observed landings (default: packet.steps)
 * @param {Array} [declared] the bill (default: packet.route, then slots.route)
 * @returns {{ok:boolean,declared:number,observed:number,skipped:Array,unexpected:Array,order:Array,unlanded:Array,reason?:string}}
 */
function witness(packet, rows, declared) {
    const t = packet || {};
    const steps = Array.isArray(rows) ? rows : (Array.isArray(t.steps) ? t.steps : []);
    let bill = Array.isArray(declared) ? declared : null;
    if (!bill && Array.isArray(t.route)) bill = t.route;
    if (!bill && t.slots && Array.isArray(t.slots.route)) bill = t.slots.route;
    if (!bill) {
        return { ok: true, declared: 0, observed: steps.length, skipped: [], unexpected: [], order: [], unlanded: [], reason: 'no-route' };
    }
    const wants = bill.map((row, i) => {
        const r = row && typeof row === 'object' ? row : {};
        return {
            stage: i + 1,
            by: r.by === undefined ? '*' : r.by,
            op: r.op === undefined ? null : r.op,
            required: r.required === false ? false : true
        };
    });
    const seen = steps.map((s, i) => ({
        i,
        seq: s && s.seq,
        by: s && s.by,
        op: s && s.op
    }));
    // A bill row may name a POD hold (an array of members): the stage runs as
    // ONE acting member, so a landing by any member matches the hold. A solo
    // row still matches only itself (the hold is named whole, never halfway).
    const byMatch = (w, s) => {
        if (w.by === '*') return true;
        if (Array.isArray(w.by)) return w.by.indexOf(s.by) !== -1;
        return w.by === s.by;
    };
    const match = (w, s) => byMatch(w, s) && (w.op === null || w.op === '*' || w.op === s.op);
    const taken = new Array(seen.length).fill(false);
    // The birth landing is exempt unless a bill row NAMES the open (an `open`
    // op). A wildcard row must not swallow it: a `{op:'*'}` row is how a bill
    // says "whatever comes here", and consuming the birth with it made the
    // real stage look unexpected (measured: a legal pod route read divergent).
    if (seen.length && Number(seen[0].seq) === 1 && !wants.some((w) => w.op === 'open' && byMatch(w, seen[0]))) {
        taken[0] = true;
    }
    const matchedAt = [];
    for (const w of wants) {
        let at = -1;
        for (let i = 0; i < seen.length; i++) {
            if (!taken[i] && match(w, seen[i])) { at = i; break; }
        }
        if (at !== -1) taken[at] = true;
        matchedAt.push(at);
    }
    const last = matchedAt.reduce((m, a) => (a > m ? a : m), -1);
    const skipped = [];
    const unlanded = [];
    for (let i = 0; i < wants.length; i++) {
        if (!wants[i].required || matchedAt[i] !== -1) continue;
        const row = { stage: wants[i].stage, by: wants[i].by, op: wants[i].op };
        if (i < last || matchedAt.some((a, j) => j > i && a !== -1)) skipped.push(row);
        else unlanded.push(row);
    }
    const unexpected = seen.filter((s, i) => !taken[i]).map((s) => ({ seq: s.seq, by: s.by, op: s.op }));
    const order = [];
    let prevIdx = -1;
    for (let i = 0; i < wants.length; i++) {
        if (matchedAt[i] === -1) continue;
        if (matchedAt[i] < prevIdx) order.push({ stage: wants[i].stage, by: wants[i].by, landedSeq: seen[matchedAt[i]].seq });
        prevIdx = Math.max(prevIdx, matchedAt[i]);
    }
    const ok = skipped.length === 0 && unexpected.length === 0 && order.length === 0;
    if (!ok) _emit('traveler:diverged', { id: t.id, skipped: skipped.length, unexpected: unexpected.length, order: order.length });
    return { ok, declared: wants.length, observed: steps.length, skipped, unexpected, order, unlanded };
}

/**
 * The dated nonconformity row for a divergence. Best effort and REPORTED: the
 * refusal stands when the trail cannot be written, and `recorded:false` says
 * so instead of claiming evidence it lacks (ISO 8.5.1: report what is kept).
 * @returns {{at:number, recorded:boolean}}
 */
function _recordNonconformity(t, verdict, where) {
    const at = require('./clock').nowWall();
    let recorded = false;
    try {
        audit.log('traveler:nonconformity', {
            id: t && t.id,
            seq: t && t.seq,
            at,
            by: where && where.by ? String(where.by).slice(0, 120) : null,
            op: where && where.op ? String(where.op).slice(0, 60) : null,
            skipped: verdict.skipped,
            unexpected: verdict.unexpected,
            order: verdict.order,
            reason: 'route-divergence'
        });
        recorded = true;
    } catch (e) { /* the refusal stands; the record says it is missing */ }
    return { at, recorded };
}

// ==================== REJOIN RECONCILIATION (vant#563) ====================

/**
 * #563 - MID-FLIGHT RECONCILIATION: A REJOINING NODE MUST RECONCILE A
 * TRAVELER, NOT FORK IT.
 *
 * Pre-fix measurement: two nodes that each advanced the same packet during a
 * partition held two valid ledgers with the SAME seq count and DIFFERENT rows.
 * Nothing compared them: the pin index is a bag of content addresses, so both
 * bodies landed, `status()` answered `seen:true` for each, and `lineage()` read
 * two histories as "another job" - a fork presented as history, which breaks
 * the one property the ISO lane depends on (a content address identifies a
 * unique execution).
 *
 * The law this section writes down:
 *   - `reconcile(a, b)` compares two packets of one job. A shared prefix with
 *     one side longer is the ordinary hand-off (the longer side is ahead). A
 *     row at the same seq that disagrees on both sides is a FORK, at that seq.
 *   - `quarantineFork(a, b)` records the fork: one dated record under
 *     `state/traveler-forks/<key>.json` plus BOTH branch bodies as evidence
 *     beside it. Nothing is deleted and nothing is merged.
 *   - `forkVerdict(t)` names a quarantined branch: the branch head itself, or
 *     any packet descended from it (its rows are a byte-identical prefix of
 *     the branch at that seq).
 *   - `advance()` and `persist()` refuse a quarantined branch typed
 *     E_TRAVELER_FORKED, so a fork cannot silently become the live history.
 *   - `resolveFork(key, branchId, {by})` is the ONLY exit: an operator names
 *     the branch that continues. The other branch stays readable as evidence
 *     and stays closed.
 *   - `mergeOnRejoin(local, remote)` never adopts when the verdict is forked;
 *     it quarantines and names the fork key.
 *
 * The fork key is the digest of the COMMON PREFIX's rows, so both nodes
 * compute the same key for the same fork without agreeing on anything else.
 */

const FORK_DIR = 'traveler-forks';          // state/ evidence directory beside the ledger
const FORK_STATE_FILE = 'state/traveler-forks.json';   // the fork RECORDS (one protocol state file)
const FORK_KIND = 'vant-traveler-fork';

/** @returns {string} the per-brain fork evidence directory (branch bodies). */
function _forkDir() {
    return path.join(path.dirname(_ledgerPath()), FORK_DIR);
}

/**
 * Read the fork records through lib/state-store - the ONE protocol-state IO
 * lane - so this section adds no raw `fs` call site to the module (the runtime
 * fs census is a ratchet, and growth fails the scan). Absence is an empty
 * record set; a corrupt state file is the store's own warn-and-fresh lane.
 * @returns {{forks: Object<string, object>}}
 */
function _forkData() {
    const stateStore = require('./state-store');
    let data = { forks: {} };
    stateStore.hydrate({
        moduleName: 'traveler-forks',
        stateFile: FORK_STATE_FILE,
        apply: (d) => { data = d; }
    });
    if (!data || typeof data.forks !== 'object' || Array.isArray(data.forks) || !data.forks) data = { forks: {} };
    return data;
}

/** Write the fork records through the same lane. @returns {boolean} */
function _forkSave(data) {
    const stateStore = require('./state-store');
    const out = stateStore.persist({
        moduleName: 'traveler-forks', stateFile: FORK_STATE_FILE, data
    });
    return !!out && out.aborted !== true && out.ok !== false;
}

/** The digest of a ledger prefix's LAW-SHAPED rows (seq, op, by, ts). Used to
 *  test "is this packet a descendant of that branch", never as the fork key:
 *  two different jobs can share their first row verbatim. */
function _stepsDigest(steps) {
    const canonical = require('./state/canonical');
    return hashLib.sha256(canonical.encodeJson(_canonicalSteps(steps)));
}

/**
 * The fork key for a disagreement AFTER seq `k`: the CONTENT ADDRESS of the
 * last packet both sides agree on. Both branches reconstruct it from their own
 * bytes (`_slotsBefore` removes the parts each branch attached after `k`), so
 * the key is derived identically on both nodes and is unique to the job - a
 * digest of the rows alone would collide for two jobs whose first landing is
 * byte-identical (that is a real pair: two packets opened at one station in
 * one millisecond).
 */
function _forkKeyFor(t, k) {
    const prefix = {
        tr: t.tr,
        slots: _slotsBefore(t.slots, t.steps, k),
        steps: t.steps.slice(0, k)
    };
    if (t.policy !== undefined) prefix.policy = t.policy;
    const ring = _sortedSigners(t.signers);
    if (ring) prefix.signers = ring;
    return contentAddress(prefix);
}

/** The key for a PAYLOAD fork (same rows, different content): no prefix packet
 *  is shared, so the pair is the evidence - and the pair is symmetric. */
function _payloadForkKey(a, b) {
    const canonical = require('./state/canonical');
    return hashLib.sha256(canonical.encodeJson([String(a.id), String(b.id)].sort()));
}

/**
 * Compare two packets of one job and answer whether they are the same branch,
 * one ahead of the other, or FORKED. Pure: no disk, no writes, no merge.
 *
 * Tamper refuses here (both packets must pass their own address law): a
 * packet that does not verify has no history to reconcile.
 *
 * @param {object} a one branch (e.g. the local packet)
 * @param {object} b the other branch (e.g. the peer's packet)
 * @returns {{ok:boolean, status:'same'|'a-ahead'|'b-ahead'|'forked',
 *            forked:boolean, commonSeq:number, forkAt:number|null,
 *            reason:string|null, key:string|null,
 *            a:{id:string,seq:number}, b:{id:string,seq:number}}}
 */
function reconcile(a, b) {
    const shapeA = shapeRefusalFor(a);
    if (shapeA) throw shapeA;
    const shapeB = shapeRefusalFor(b);
    if (shapeB) throw shapeB;
    const vA = verify(a);
    if (!vA.ok) throw coded(vA.code, vA.error);
    const vB = verify(b);
    if (!vB.ok) throw coded(vB.code, vB.error);
    const max = Math.min(a.steps.length, b.steps.length);
    let common = 0;
    while (common < max) {
        // The ROW is compared whole, not only its law-shaped fields: an extra
        // (detail, span, signer) that differs at the same seq is a different
        // landing, and calling it the same row would paper over a divergence.
        if (JSON.stringify(a.steps[common]) !== JSON.stringify(b.steps[common])) break;
        common++;
    }
    const out = {
        ok: true, commonSeq: common, forkAt: null, reason: null, key: null,
        a: { id: a.id, seq: a.seq }, b: { id: b.id, seq: b.seq }
    };
    if (common === max) {
        if (a.steps.length === b.steps.length) {
            if (a.id === b.id) return Object.assign(out, { status: 'same', forked: false });
            // The same rows with different content (slots/policy/ring): one
            // object cannot resolve to two payloads. Fail closed: the fork
            // starts after the last shared row and the operator decides.
            return Object.assign(out, {
                status: 'forked', forked: true, forkAt: common,
                reason: 'payload', key: _payloadForkKey(a, b)
            });
        }
        return Object.assign(out, {
            status: a.steps.length > b.steps.length ? 'a-ahead' : 'b-ahead', forked: false
        });
    }
    // Both sides carry a row at `common` and the rows disagree: the fork is
    // at the first conflicting seq (1-based, the ledger's own vocabulary).
    return Object.assign(out, {
        status: 'forked', forked: true, forkAt: common + 1,
        reason: 'steps', key: _forkKeyFor(a, common)
    });
}

/**
 * Record a fork as EVIDENCE. Writes one dated record and both branch bodies
 * under `state/traveler-forks/`, plus the audit row. Idempotent for the same
 * key (a re-run unions the branch list, never rewrites one).
 *
 * @param {object} a one branch
 * @param {object} b the other branch
 * @param {object} [opts] { by }
 * @returns {object} { quarantined, status } when no fork exists, else the record
 */
function quarantineFork(a, b, opts) {
    const o = opts || {};
    if (!_can('write')) {
        _emit('traveler:refused', { why: 'sandbox-write', fork: true });
        throw coded(CODES.STEP, 'sandbox write capability required to quarantine a forked traveler.');
    }
    const v = reconcile(a, b);
    if (!v.forked) return { quarantined: false, status: v.status };
    const evidence = path.join(_forkDir(), v.key);
    const at = require('./clock').nowWall();
    const branchRow = (t) => {
        const last = t.steps[t.steps.length - 1] || {};
        const file = path.join(evidence, t.id + '.json');
        atomicWriteFile(file, JSON.stringify(t, null, 2));
        return {
            id: t.id, seq: t.seq, from: t.from || null,
            lastOp: last.op || null, lastStation: last.by || null, lastTs: last.ts || null,
            prefixDigest: _stepsDigest(t.steps), file
        };
    };
    const fresh = [branchRow(a), branchRow(b)];
    const data = _forkData();
    let rec = data.forks[v.key];
    if (!rec || rec.kind !== FORK_KIND) {
        rec = {
            kind: FORK_KIND, version: 1, key: v.key, at,
            commonSeq: v.commonSeq, forkAt: v.forkAt, reason: v.reason,
            quarantined: true, resolution: null, branches: []
        };
    }
    if (!Array.isArray(rec.branches)) rec.branches = [];
    for (const row of fresh) {
        if (!rec.branches.some((x) => x && x.id === row.id)) rec.branches.push(row);
    }
    data.forks[v.key] = rec;
    _forkSave(data);
    try {
        audit.log('traveler:forked', {
            key: v.key, at, commonSeq: v.commonSeq, forkAt: v.forkAt, reason: v.reason,
            branches: rec.branches.map((x) => ({ id: x.id, seq: x.seq, station: x.lastStation })),
            by: o.by ? String(o.by).slice(0, 120) : null
        });
    } catch (e) { /* the record on disk is the evidence; the audit row is adjacency */ }
    _emit('traveler:forked', {
        key: v.key, commonSeq: v.commonSeq, forkAt: v.forkAt,
        branches: rec.branches.map((x) => x.id)
    });
    return rec;
}

/**
 * Every fork record this brain holds, oldest first. An unreadable record is
 * DAMAGE and refuses (round 68's law): a fork cannot be silently forgotten.
 * @returns {Array<object>}
 */
function forks() {
    const data = _forkData();
    return Object.keys(data.forks)
        .map((k) => data.forks[k])
        .filter((r) => r && r.kind === FORK_KIND)
        .sort((x, y) => (x.at || 0) - (y.at || 0));
}

/**
 * Is this packet quarantined by a fork? Answers the branch HEAD and every
 * DESCENDANT of a quarantined branch (a descendant's rows are a byte-identical
 * prefix up to the branch's seq). A resolved branch is no longer quarantined;
 * the unchosen branch and its descendants stay closed.
 * @param {object} t
 * @returns {null} clean
 *          {object} { quarantined:true, forkKey, branchId, seq, role }
 */
function forkVerdict(t) {
    if (!t || typeof t !== 'object' || !Array.isArray(t.steps) || !t.steps.length) return null;
    for (const rec of forks()) {
        const chosen = rec.resolution && rec.resolution.branchId ? String(rec.resolution.branchId) : null;
        for (const br of (Array.isArray(rec.branches) ? rec.branches : [])) {
            if (!br || typeof br.id !== 'string') continue;
            if (chosen && br.id === chosen) continue;
            if (t.id === br.id) {
                return { quarantined: true, forkKey: rec.key, branchId: br.id, seq: br.seq, role: 'branch' };
            }
            if (Number.isFinite(br.seq) && t.steps.length > br.seq
                && _stepsDigest(t.steps.slice(0, br.seq)) === br.prefixDigest) {
                return { quarantined: true, forkKey: rec.key, branchId: br.id, seq: br.seq, role: 'descendant' };
            }
        }
    }
    return null;
}

/**
 * Refuse a quarantined branch typed, naming the fork and the exit. Called by
 * every write lane that would let the packet become the live history.
 */
function _assertNotForked(t, where) {
    const verdict = forkVerdict(t);
    if (!verdict) return;
    _emit('traveler:refused', { why: 'forked', id: t && t.id, forkKey: verdict.forkKey });
    throw new errors.VantError(
        'traveler ' + String((t && t.id) || '').slice(0, 12) + ' is quarantined: it '
            + (verdict.role === 'descendant' ? 'descends from' : 'IS')
            + ' a FORKED history (fork ' + String(verdict.forkKey).slice(0, 12)
            + ', branch ' + String(verdict.branchId).slice(0, 12) + ' at seq ' + verdict.seq + ')'
            + (where && where.lane ? ' - refused at ' + where.lane : '')
            + '. A fork is evidence, never a history: resolve it with resolveFork(forkKey, branchId, {by}),'
            + ' or mint a successor. The other branch stays readable and closed.',
        { code: CODES.FORK, retryable: false, details: verdict });
}

/**
 * The operator's resolution: name the branch that CONTINUES. The unchosen
 * branch (and its descendants) stays quarantined and readable as evidence.
 * @param {string} key the fork key
 * @param {string} branchId the branch id that continues
 * @param {object} opts { by: operator identity, reason? }
 * @returns {object} the updated record
 */
function resolveFork(key, branchId, opts) {
    const o = opts || {};
    if (!_can('write')) throw coded(CODES.STEP, 'sandbox write capability required to resolve a fork.');
    const by = _vafStr(o.by, 'by', 120);
    if (!by) throw coded(CODES.FORK, 'resolveFork needs the operator identity that resolves it (opts.by) - a resolution with no author is not a resolution.');
    const data = _forkData();
    const rec = data.forks[String(key)];
    if (!rec || rec.kind !== FORK_KIND) {
        throw coded(CODES.FORK, 'no fork record ' + JSON.stringify(String(key).slice(0, 80)) + ' in this brain - nothing to resolve.');
    }
    const branch = (Array.isArray(rec.branches) ? rec.branches : []).find((x) => x && x.id === branchId);
    if (!branch) {
        throw coded(CODES.FORK, 'branch ' + JSON.stringify(String(branchId).slice(0, 80))
            + ' is not one of this fork\'s branches (' + rec.branches.map((x) => x && x.id).filter(Boolean).join(', ') + ')'
            + ' - a resolution chooses a branch the record holds.');
    }
    const at = require('./clock').nowWall();
    rec.resolution = {
        branchId: branch.id, by, at,
        reason: o.reason === undefined || o.reason === null ? null : String(o.reason).slice(0, 200)
    };
    rec.quarantined = false;
    data.forks[String(rec.key)] = rec;
    _forkSave(data);
    try {
        audit.log('traveler:fork-resolved', { key: rec.key, branchId: branch.id, by, at, reason: rec.resolution.reason });
    } catch (e) { /* the record is the decision; the audit row is adjacency */ }
    _emit('traveler:fork-resolved', { key: rec.key, branchId: branch.id, by });
    return rec;
}

/**
 * The REJOIN path: compare the local packet with the peer's and answer what
 * to do. It never writes a ledger row and never adopts a diverged history: a
 * fork is quarantined (both branches kept), and the caller is told to resolve
 * it. When one side is ahead, the ahead packet is returned for the caller to
 * persist through the normal append-only lane.
 *
 * @param {object} local this node's packet
 * @param {object} remote the peer's packet
 * @param {object} [opts] { by }
 * @returns {{status:string, merged:false, adopted:object|null, quarantined:boolean,
 *            forkKey?:string, record?:object}}
 */
function mergeOnRejoin(local, remote, opts) {
    const v = reconcile(local, remote);
    if (v.forked) {
        const record = quarantineFork(local, remote, opts);
        return { status: 'forked', merged: false, adopted: null, quarantined: true, forkKey: v.key, record };
    }
    if (v.status === 'a-ahead') return { status: 'local-ahead', merged: false, adopted: local, quarantined: false };
    if (v.status === 'b-ahead') return { status: 'remote-ahead', merged: false, adopted: remote, quarantined: false };
    return { status: 'same', merged: false, adopted: local, quarantined: false };
}

// ==================== RLS SCOPE LINEAGE (pass 257) ====================

/**
 * Stamp the traveler with an RLS scope record AFTER the shape check: the
 * owner ref MUST be a canonical scoping line (org:|dept:|team:|agent:<id>),
 * the visibility one of lib/scope's canon (public|scope|private). The stamp
 * happens through scope.normalize — a malformed ref refuses typed
 * E_TRAVELER_SCOPE, the lineage never rides as free-form text.
 * @param {object} t the traveler
 * @param {object} scopeIn { owner: 'team:qa', visibility?: 'scope' }
 */
function scopeStamp(t, scopeIn) {
    const s = scopeIn || {};
    if (s.owner === undefined && s.visibility === undefined) return t;
    if (typeof s.owner !== 'string' || !s.owner) {
        throw coded(CODES.SHAPE, 'scope.owner is required when scoping a traveler (org:|dept:|team:|agent:<id>).');
    }
    const canonical = scope.normalize({ owner: s.owner, visibility: s.visibility === undefined ? 'scope' : s.visibility });
    if (!canonical || canonical.owner === null) {
        throw coded(CODES.SHAPE, 'scope must be canonical (owner: org:|dept:|team:|agent:<id>; visibility: public|scope|private) — the RLS lineage never rides free-form.');
    }
    t.scope = canonical;
    return t;
}

/**
 * The RLS access check the WORKFLOW must pass before a landing is
 * appended: the acting identity must be inside the stamped scope's member
 * set (lib/scope.canAccess is deny-first on malformed/unknown owners —
 * unscoped travelers stay public, the lenient legacy read). Applied in
 * advance() so EVERY station inherits the lineage, not just persistence.
 *
 * (vant#902 review) Two things this gate got wrong, both measured:
 *
 *  1. The refusal was coded E_TRAVELER_SHAPE, so a client branching on the code
 *     read "the packet is malformed" for an access denial. It is a PERMISSION
 *     verdict: E_TRAVELER_SCOPE (403), a permission code - never E_TRAVELER_SHAPE,
 *     throws, which the door's status table already maps to 403.
 *  2. The gate spoke only agent ids. A member passed as the NAME she is known
 *     by ("Alice") was refused, because canAccess has no name resolution — so
 *     the gate now resolves the actor through the org model first
 *     (scope.resolveActor: assignment id, agent id, unique agent name) and
 *     reports which dialect matched.
 *
 * The operator line is the third fix: it named neither the actor nor the
 * container (both masked by the entropy heuristic) and never said which rule
 * refused. It now names the actor id, the scope, the visibility, the rule
 * (scope.explain's reason) and the resolution source, with the identifiers
 * declared to the redactor so a real credential in that slot is still withheld.
 * @param {object} t
 * @param {string} actorId an agent id, an assignment id, or a unique agent name
 */
function scopeCheck(t, actorId) {
    if (!t || !t.scope) return true;             // unscoped = public (legacy rule)
    // An identity the scope ALREADY accepts is authoritative: resolution is a
    // widening for the dialects canAccess cannot read (a name, an assignment
    // id), never an override of one that already matched. Measured: resolving
    // first turned a private `agent:aria` owner into a denial, because the
    // roster resolution answered a different id than the owner carried.
    if (scope.canAccess(t, actorId)) return true;
    const resolved = scope.resolveActor(actorId);
    const who = resolved && resolved.agentId ? resolved.agentId : null;
    if (who && scope.canAccess(t, who)) return true;
    const verdict = scope.explain(t, who || actorId);
    const shownActor = who || (typeof actorId === 'string' ? actorId : String(actorId || ''));
    const owner = t.scope.owner;
    const visibility = t.scope.visibility;
    // What the operator needs: WHO, over WHAT, by WHICH rule. A name that did
    // not resolve says so, and an ambiguous name lists the candidates rather
    // than picking one.
    // The WARN line keeps the shape the crashtest warning census has always
    // graded (`<actor> outside <owner>/<visibility>`): a longer line minted a
    // class per refusal, and the base-grader lane grades the MERGE BASE's
    // baseline, so a new class there fails a PR that only improved a message.
    // The rule and the identity shape that matched ride the audit EVENT and the
    // thrown message - what the client and the trail actually read.
    const matchedBy = resolved ? resolved.matchedBy : 'unresolved';
    _emit('traveler:refused', { why: 'rls', id: t.id, actor: shownActor.slice(0, 80), scope: owner, visibility, rule: verdict.reason, matchedBy });
    // No slice here: the actor is a declared identifier, and a truncated value
    // no longer matches the redactor's restore list, so a 40-char slice masked
    // the very identity this line exists to name (measured by pin L2).
    audit.warn('[Traveler] RLS refused: ' + (shownActor || 'anonymous') + ' outside ' + owner + '/' + visibility,
        undefined, { identifiers: [shownActor, owner] });
    const candidates = resolved && resolved.candidates ? ' (name matches ' + resolved.candidates.join(', ') + ')' : '';
    throw coded(CODES.SCOPE, 'RLS: ' + (shownActor || 'actor') + ' is outside the traveler scope ('
        + owner + '/' + visibility + ') by rule ' + verdict.reason + candidates
        + ' — the landing refuses. Accepted identities: an assigned agent id, or a unique agent name.');
}

// ==================== BUILDERS ====================

/**
 * Mint a NEW traveler: one birth step, address derived from content.
 * NOT persisted by itself — the station that opens the ledger persists.
 * @param {object} p { from, slots, verb? }
 * @returns {object} the traveler (tr/1)
 */
function mint(p) {
    const o = p || {};
    const title = _vafStr(o.slots && o.slots.title, 'title', 200);
    // (pass 256) Explicit `now` makes the birth timestamp deterministic:
    // the same payload + same ledger + same ts = the SAME address, so a
    // re-mint is an idempotent address (and the determinism pin in the
    // suite is a law, not a millisecond race on the wall clock).
    const now = Number(o.now) > 0 ? o.now : Date.now();
    // A caller that hands `body` (the shape the carrier tests and the docs
    // use) must not lose it: `body` folds into slots, so it enters the
    // content address. Silent drops are how a document the operator thinks
    // they are carrying turns out not to be in the packet (ISO 7.5.2).
    let slots = o.slots || (o.body !== undefined ? { body: o.body } : { title: title });
    // (vant#561) A DECLARED ROUTE IS CONTENT: `route` is the bill of stations
    // the packet promises to follow. It rides inside `slots`, so it is part of
    // the content address (a later hop cannot rewrite the process it is
    // graded against) and every node derives the same id.
    if (o.route !== undefined && o.route !== null) {
        if (!Array.isArray(o.route) || !o.route.length) {
            throw coded(CODES.SHAPE, 'route must be a non-empty array of stations ({by, op?, required?}) — a bill of stations is followed whole.');
        }
        slots = Object.assign({}, slots, { route: o.route });
    }
    // (vant#560) A policy handed to the builder LANDS on the packet (the probe
    // this fixes: `mint({policy:{deadline}})` returned a packet with no policy,
    // so the deadline was never carried and never checked). Absent stays
    // absent: `policyFor()` then answers the defaults and says `defaults:true`.
    // (vant#562) A caller that names a version gets THAT version's profile, or
    // a typed refusal. The old tree ignored `o.tr` and minted tr/1 anyway: a
    // silent re-versioning of the packet the caller asked for.
    const tr = o.tr === undefined || o.tr === null ? TRAVEL_VERSION : String(o.tr);
    profile(tr);
    const t = {
        tr,
        av: ADDRESS_VERSION,       // (vant#559) the address derivation this id answers to
        id: '',                    // derived below
        from: _stationBy(o.from),
        seq: 1,        steps: [{ seq: 1, op: _vafStr(o.verb || 'open', 'verb', 60), by: _stationBy(o.from), ts: now }],
        slots,
        v: { major: 2 }
    };
    if (o.policy !== undefined && o.policy !== null) t.policy = normalizePolicy(o.policy, tr);
    // (vant#559, signer-set half) THE RING. An explicit `signers` wins. A
    // birth that names ONLY its signer implies a one-member ring: a packet
    // that asked station-a to certify its birth is not thereby open to a
    // landing by station-z. A caller that wants a multi-hop route declares
    // the set up front - and a later hop may NARROW it, never widen it.
    if (o.signers !== undefined && o.signers !== null) {
        t.signers = normalizeSignerSet(o.signers);
    } else if (typeof o.signer === 'string' && PRINCIPAL_RE.test(o.signer)) {
        t.signers = normalizeSignerSet([o.signer]);
    }
    t.id = contentAddress(t);
    // (vant#559) The birth step is a landing too. Signing happens AFTER the
    // address exists (the claim certifies it) and does not re-address: the
    // signature is not part of `_canonicalSteps`.
    if (o.signer !== undefined && o.signer !== null && o.signer !== '') {
        t.steps[0].landedId = t.id;
        _signStep(t.steps[0], _vafStr(o.signer, 'signer', 64));
    }
    return t;
}

/**
 * SCOPED mint: identical to mint() plus the RLS lineage stamp
 * (pass 257): the packet is born BOUND to an owner ref
 * (org:|dept:|team:|agent:<id>) with a scope visibility (public|scope|
 * private) — every later station inherits the lineage through scopeCheck.
 * @param {object} p { from, slots, verb?, now?, scope?: { owner, visibility } }
 */
function mintScoped(p) {
    const o = p || {};
    const t = mint(o);
    return scopeStamp(t, o.scope);
}

/**
 * (round 71) THE LANDING VERDICT FOR AN ID THE LEDGER ALREADY HOLDS.
 *
 * The row must match this traveler's EXACT address (a prefix is a query
 * convenience, never an identity) and the retained body beside the index must
 * still verify at that address. Only that pair answers `already`: a peer that
 * says a traveler landed here and cannot produce it is reporting a record it
 * does not hold.
 *
 * @param {object} packet a packet that already passed verify()
 * @returns {null} the ledger does not hold this id (persist decides)
 *          {object} the ack body: `already` only for a verified body, else a
 *          typed E_TRAVELER_BODY refusal
 */
function _landVerdictForSeen(packet) {
    if (!_can('read')) throw coded(CODES.STEP, 'sandbox read capability required to check the traveler ledger.');
    const p = _ledgerPath();
    const ledger = _readLedger(p);          // damage throws E_TRAVELER_LEDGER, never an empty read
    if (!ledger.travelers.some((r) => r && r.id === packet.id)) return null;
    const bodyFile = path.join(path.dirname(p), 'travelers', packet.id + '.json');
    let body = null;
    try { body = JSON.parse(fs.readFileSync(bodyFile, 'utf8')); } catch (e) { body = null; }
    const v = body ? verify(body) : { ok: false };
    if (v.ok && body.id === packet.id && Number(body.seq) === Number(packet.seq)) {
        return { landed: true, already: true, verified: true, id: packet.id, seq: packet.seq };
    }
    _emit('traveler:refused', { why: 'body', id: packet.id, from: packet.from });
    audit.warn('[Traveler] landing unconfirmed: index holds ' + packet.id.slice(0, 12) + ' but its retained body ' + (body ? 'does not verify' : 'is missing'));
    return {
        landed: false,
        code: CODES.BODY,
        error: 'the pin ledger holds this id but its retained body ' + (body ? 'does not verify at its address' : 'is missing')
            + ' (' + bodyFile + ') — the landing cannot be confirmed (ISO 8.5.2: report what is retained, never a landing this node cannot show)'
    };
}

/**
 * (vant#559, upgrade half) Decide whether this hop may upgrade a READ-ONLY
 * (v0/v1) address to the current derivation, and with which ring.
 *
 * The upgrade changes identity, so it may only run on an address that
 * VERIFIES (checked by the caller) and only with a signer ring the packet can
 * PROVE. Two proofs are accepted:
 *   - the hop names the ring (`step.signers`), the operator's own decision; or
 *   - every landing signature verifies against the enrolled ring and all of
 *     them name the SAME principal - then a one-member ring is a fact, not a
 *     guess.
 * Anything else refuses with the successor rule: minting a successor is the
 * honest move, and an invented ring would relabel an old route into a trust
 * domain nobody chose.
 *
 * @param {object} t the packet (already verified)
 * @param {object} step the hop
 * @param {object} verdict verify(t), with addressVersion/readOnly
 * @returns {{ring:string[], source:string, fromId:string, fromVersion:number}}
 */
function _upgradePlanFor(t, step, verdict) {
    const s = step || {};
    const landings = verifyLandings(t);
    let ring = null;
    let source = null;
    if (s.signers !== undefined && s.signers !== null) {
        ring = normalizeSignerSet(s.signers);
        source = 'hop';
    } else if (landings.ok && landings.signers.length === 1) {
        ring = [landings.signers[0]];
        source = 'landings';
    }
    if (!ring) {
        const why = landings.unsigned.length
            ? landings.unsigned.length + ' landing(s) carry no signature'
            : landings.unprovableLanding.length
                ? landings.unprovableLanding.length + ' landing(s) certify an address this packet can only produce under a ring it cannot prove'
                : landings.foreignLanding.length
                    ? landings.foreignLanding.length + ' landing(s) certify another packet\'s address'
                : landings.unknownSigner.length
                ? landings.unknownSigner.length + ' landing(s) name a key this node has not enrolled'
                : landings.badSignature.length
                    ? landings.badSignature.length + ' landing signature(s) do not answer their claim'
                    : landings.signers.length > 1
                        ? 'the landings name ' + landings.signers.length + ' different signers (' + landings.signers.join(', ') + ')'
                        : 'no landing proves a signer';
        throw coded(CODES.READ_ONLY, 'traveler ' + String(t.id).slice(0, 12) + ' carries a v'
            + (verdict.addressVersion === 0 ? 0 : 1) + ' (read-only) address. A hop may upgrade it to v2'
            + ' only when the signer ring is PROVEN: name `signers` on the hop, or carry landings that all'
            + ' verify under ONE enrolled principal - ' + why + '.'
            + ' Mint a successor with the signer set the route should carry.');
    }
    return {
        ring,
        source,
        fromId: t.id,
        fromVersion: verdict.addressVersion === 0 ? 0 : 1
    };
}

/**
 * A station processes the job and hands the traveler to the NEXT station:
 * appends one step (the landing record), re-derives the address. Pure —
 * persistence is `persist()`/the caller's lane (the lib never mutates
 * global state on a read).
 * @param {object} t    the traveler
 * @param {object} step { op, by, detail?, span?, team?, privileged?, approvalId?, signers? }
 * @returns {object} the advanced traveler (NEW object, new address)
 */
function advance(t, step) {
    const s = step || {};
    const shape = shapeRefusalFor(t);
    if (shape) throw shape;
    // (vant#559, signer-set half; upgrade half) A packet whose address does
    // not derive is TAMPER, never a re-address opportunity: refuse before any
    // write. (Measured pre-fix: advance() re-addressed a bent packet and the
    // next hop carried a clean id over edited content.)
    const addressVerdict = verify(t);
    if (!addressVerdict.ok) {
        throw coded(addressVerdict.code, addressVerdict.error);
    }
    // A v1/v0 address is READ-ONLY until the hop PROVES the signer set the
    // upgrade will write. The upgrade is explicit and lossless: the ring comes
    // from `step.signers`, or from landings that all verify under ONE enrolled
    // key. An unproven packet refuses with the successor rule, so an old route
    // is never relabelled into a trust domain nobody chose.
    let upgrade = null;
    if (addressVerdict.readOnly) {
        upgrade = _upgradePlanFor(t, s, addressVerdict);
    }
    // (vant#563) A FORKED branch never advances. The check runs before an
    // approval is spent and before anything is appended: a quarantined history
    // must not consume budget, and it must not grow a third branch.
    _assertNotForked(t, { lane: 'advance' });
    // (vant#560) THE CARRIED CLOCK RUNS FIRST among the writes - before an
    // approval is spent and before anything is appended. A hop that landed a packet whose
    // deadline had passed would be the stall the issue names, and consuming a
    // single-use approval for it would be a second, quieter loss.
    const policy = _assertNotExpired(t, { op: s.op, by: s.by, lane: 'advance' });
    approvalFor(s, { travelerId: t.id, station: s.by ? _stationBy(s.by) : undefined });
    scopeCheck(t, s.by && _stationBy(s.by));
    if (t.steps.length >= policy.maxSteps) {
        throw coded(CODES.STEP, 'the ledger is at its ' + policy.maxSteps + '-step ceiling'
            + (policy.defaults ? ' (the module default)' : ' (the traveler\'s carried policy)')
            + ' — open a successor traveler (append-only, never rewritten).');
    }

    // (pass 260) THE PART: a manufacturing line's station does two things —
    // it ASSIMILATES a part (the assembly slot it owns) and it SIGNS OFF (the
    // ledger step). Before this pass only the sign-off rode. Now a station
    // may carry `part`: a named, non-empty object merged into the packet's
    // assembly manifest (slots.assembly[part.name]). The part lives INSIDE
    // slots — the content address, so a later hop cannot silently edit what
    // an earlier station attached: verify() refuses at every landing. The
    // sign-off NAMES the part it attached (step.part) — the 8.5.2 record of
    // who added what.
    let nextSlots = t.slots;
    let partName = undefined;
    if (s.part !== undefined) {
        const part = s.part;
        if (!part || typeof part !== 'object' || Array.isArray(part) || !part.name) {
            throw coded(CODES.STEP, 'a station part must be an object with a `name` (the assembly slot it fills) — refuse, never guess.');
        }
        partName = _vafStr(part.name, 'part-name', 60);
        if (partName && nextSlots.assembly && nextSlots.assembly[partName]) {
            throw coded(CODES.STEP, 'the assembly slot `' + partName + '` is already filled — a part never overwrites a part (append-only assembly).');
        }
        const body = Object.keys(part).reduce((acc, k) => { if (k !== 'name') acc[k] = part[k]; return acc; }, {});
        if (!Object.keys(body).length) {
            throw coded(CODES.STEP, 'part `' + partName + '` carries no body — an empty part is not a part.');
        }
        nextSlots = { ...nextSlots, assembly: { ...(nextSlots.assembly || {}), [partName]: body } };
    }
    // (vant#560) the carried byte ceiling (the module one is enforced by the
    // shape law); a packet that names a tighter budget is held to it here, at
    // the hop that grows it.
    const slotBytes = JSON.stringify(nextSlots).length;
    if (slotBytes > policy.maxBytes) {
        throw coded(CODES.POLICY, 'the hop grows slots to ' + slotBytes + ' bytes, over the traveler\'s carried maxBytes ' + policy.maxBytes + '.');
    }
    // (vant#559, signer-set half) THE RING MAY ONLY NARROW. A hop that could
    // widen the allowed signer set would re-address the packet into a trust
    // domain the issuer never chose - and would read as a normal new hop.
    // Declaring a set on a packet that carried none is allowed (that is the
    // route naming its ring), removing one is allowed (tighter), adding one is
    // refused typed.
    let nextSigners = _sortedSigners(t.signers);
    if (s.signers !== undefined && s.signers !== null) {
        const declared = normalizeSignerSet(s.signers);
        if (nextSigners) {
            const widened = declared.filter((name) => nextSigners.indexOf(name) === -1);
            if (widened.length) {
                throw coded(CODES.SIGNERS, 'the hop widens the carried signer set with ' + widened.join(', ')
                    + ' - a carried ring may only narrow.');
            }
        }
        nextSigners = declared;
    } else if (upgrade && !nextSigners) {
        nextSigners = upgrade.ring;
    }
    // (upgrade half) The chosen ring must COVER every landing the old packet
    // already carries. Relabelling a signature by an outside principal as
    // in-ring would be the same hole the ring exists to close.
    if (upgrade) {
        const landings = verifyLandings(t);
        const outside = landings.signers.filter((name) => nextSigners.indexOf(name) === -1);
        if (outside.length) {
            throw coded(CODES.SIGNERS, 'the ' + (upgrade.source === 'hop' ? 'hop-declared' : 'derived')
                + ' ring does not cover the landing signer(s) ' + outside.join(', ')
                + ' - an upgrade may not relabel a signature into the ring it certifies.');
        }
    }
    const signer = (s.signer !== undefined && s.signer !== null && s.signer !== '')
        ? _vafStr(s.signer, 'signer', 64) : null;
    if (signer && nextSigners && PRINCIPAL_RE.test(signer) && nextSigners.indexOf(signer) === -1) {
        throw coded(CODES.SIGNERS, 'the hop ' + signer + ' is not in the carried signer set ('
            + nextSigners.join(', ') + ') - a landing outside the ring never signs this route.');
    }
    const next = {
        tr: t.tr,
        av: ADDRESS_VERSION,      // (vant#559) this id answers to the v2 derivation
        id: t.id,
        from: t.from,
        seq: t.seq + 1,
        steps: t.steps.concat([{
            seq: t.seq + 1,
            op: _vafStr(s.op || 'step', 'op', 60),
            by: _stationBy(s.by),
            ts: Date.now(),
            team: s.team !== undefined ? _vafStr(s.team, 'team', 120) : undefined, // crew attribution (informational)
            detail: s.detail !== undefined ? s.detail : undefined,
            span: s.span !== undefined ? s.span : undefined,   // lib/trace span relation
            part: s.part !== undefined ? partName : undefined   // which assembly slot this station filled
        }]),
        slots: nextSlots,
        v: { major: 2 }
    };
    // (pass 260, lineage fix surfaced by the assembly pin) the RLS lineage
    // RIDES every hop: without this, seq-2+ hops silently dropped t.scope
    // and every later landing ran unscooped (the pass-257 pin only covered
    // stage-1 refusals, where scopeCheck still sees the original object).
    // The lineage is not part of the content address (identity by content
    // is slots+ledger), so carrying it verbatim re-addresses nothing.
    if (t.scope !== undefined) next.scope = t.scope;
    // (vant#560) the policy RIDES every hop, or the first hand-off would drop
    // the deadline (the same class as the pass-260 RLS-lineage drop).
    if (t.policy !== undefined) next.policy = t.policy;
    // (upgrade half) The provenance of an upgrade RIDES every later hop, so
    // the evidence still names the id the route was opened under. It is not
    // address content: the id answers to the current payload, and the old id
    // is a fact about history, not about this packet.
    if (t.upgradedFrom !== undefined) next.upgradedFrom = t.upgradedFrom;
    else if (upgrade) next.upgradedFrom = { id: upgrade.fromId, addressVersion: upgrade.fromVersion };
    // (vant#559, signer-set half) the ring RIDES every hop, or the first
    // hand-off would drop what the issuer chose (the same class as the
    // policy/lineage drops above).
    if (nextSigners) next.signers = nextSigners;
    next.id = contentAddress(next);   // ANY edit = a NEW address (law 1)
    // (vant#559) the station signs the landing it just wrote: the claim names
    // the NEW address, so a relay cannot move this row onto another packet.
    // A `receiptRef` rides the row either way (audit metadata is never
    // silently dropped); it enters the claim only when the row is signed.
    const row = next.steps[next.steps.length - 1];
    if (s.receiptRef !== undefined && s.receiptRef !== null && s.receiptRef !== '') {
        row.receiptRef = _vafStr(s.receiptRef, 'receiptRef', 200);
    }
    if (signer) {
        row.landedId = next.id;
        _signStep(row, signer);
    }
    // (vant#561) THE WITNESS RUNS AT THE HOP, not after the fact: a packet
    // that declared a route and lands at a station while a required station
    // before it never landed has DIVERGED. The ledger is still contiguous
    // (that is why replay() cannot see it), so the check compares the bill in
    // slots.route against the landings. The hop refuses typed with the stage
    // named, and the dated nonconformity row is the quarantine marker: the
    // packet does not ride past a stage the process never performed.
    const routeVerdict = witness(next, next.steps);
    if (routeVerdict.declared) {
        if (routeVerdict.skipped.length || routeVerdict.order.length) {
            const rec = _recordNonconformity(next, routeVerdict, { by: s.by, op: s.op });
            const named = (routeVerdict.skipped.length ? routeVerdict.skipped : routeVerdict.order)
                .map((row) => 'stage ' + row.stage + ' (`' + String(row.by) + '`)');
            throw new errors.VantError(
                'traveler ' + String(t.id).slice(0, 12) + ' landed OFF its declared route: '
                    + (routeVerdict.skipped.length ? 'required station(s) skipped: ' : 'stages landed out of order: ')
                    + named.join(', ')
                    + ' — the ledger is contiguous but the process was not followed (E_TRAVELER_ROUTE).'
                    + (rec.recorded ? ' The divergence is a dated nonconformity row.' : ' The nonconformity row could NOT be written.'),
                { code: CODES.ROUTE, retryable: false, details: { id: t.id, skipped: routeVerdict.skipped, order: routeVerdict.order, at: rec.at, recorded: rec.recorded } });
        }
        if (routeVerdict.unexpected.length) {
            // An extra landing is divergence too, but it does not erase a
            // required stage: record it and let the route continue.
            _recordNonconformity(next, routeVerdict, { by: s.by, op: s.op });
        }
    }
    return next;
}

// ==================== SHAPE LAW (the lib mirror of the kit) ====================

/**
 * Returns a THROW-ready error when t violates the law; null when legal.
 * Same refusal taxonomy as the kit (E_TRAVELER_*) plus lib-side extras.
 */
function shapeRefusalFor(t) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
        return coded(CODES.SHAPE, 'travel expects the traveler object.');
    }
    if (typeof t.tr !== 'string' || TRAVEL_KNOWN.indexOf(t.tr) === -1) {
        return coded(CODES.SCHEMA,
            (/^tr\//.test(String(t.tr)) ? 'E_TRAVELER_SCHEMA: unknown future traveler version `' + t.tr + '` — the rizer never guesses forward.'
                                        : 'tr must be a known traveler version (' + TRAVEL_KNOWN.join(', ') + ').'));
    }
    if (typeof t.id !== 'string' || !/^[0-9a-f]{16,64}$/.test(t.id)) {
        return coded(CODES.ADDRESS, 'id must be an opaque hex content address (16-64 hex chars).');
    }
    if (!t.slots || typeof t.slots !== 'object' || Array.isArray(t.slots)) {
        return coded(CODES.SHAPE, 'slots must be an object (the state payload).');
    }
    // (2026-10-27, census pass) THE STATE CEILING, PARITY WITH THE KIT:
    // the r/2 face's shape law (traveler-contract.js) refuses slots past
    // TRAVEL_MAX_CTEXT (512 KiB) typed — the working lib exported the
    // same constant with no enforcement point, so an oversized
    // pod-local packet sailed through mint/advance/persist and only hit
    // the wall at the wire. One law, two faces: the lib refuses the
    // same slot ceiling, here, typed E_TRAVELER_SHAPE, every shape
    // check, the kit wording verbatim.
    if (JSON.stringify(t.slots).length > TRAVEL_MAX_CTEXT) {
        return coded(CODES.SHAPE, 'slots exceed the ' + TRAVEL_MAX_CTEXT + ' byte state ceiling.');
    }
    // (vant#562) A `profile` label is a RESTATEMENT of the version, kept so a
    // record can read its own row without the reader knowing the table. It may
    // only agree: a label naming another version would let a reader grade the
    // packet under bounds its hops never applied.
    if (t.profile !== undefined && t.profile !== t.tr) {
        return coded(CODES.PROFILE,
            'profile ' + JSON.stringify(String(t.profile).slice(0, 40)) + ' disagrees with tr ' + JSON.stringify(t.tr)
            + ' — a profile label may only restate the version it rides under.');
    }
    // (vant#560) a carried policy is graded on every shape check, so a malformed
    // or self-widening one never reaches a hop that would trust it. (vant#562)
    // The ceiling is the row for the packet's OWN version.
    if (t.policy !== undefined) {
        const policyRefusal = policyRefusalFor(t.policy, t.tr);
        if (policyRefusal) return policyRefusal;
    }
    // (vant#559, signer-set half) A CARRIED RING IS LAW-SHAPED. It is an
    // address field, so a malformed one must refuse here rather than be
    // dropped by the derivation: a packet claiming `signers: 5` would hash as
    // if it carried no ring and every later reader would ignore the claim.
    if (t.signers !== undefined) {
        if (!Array.isArray(t.signers) || t.signers.length === 0) {
            return coded(CODES.SIGNERS, 'signers, when carried, must be a non-empty array of principal names.');
        }
        for (const name of t.signers) {
            if (typeof name !== 'string' || !PRINCIPAL_RE.test(name)) {
                return coded(CODES.SIGNERS, 'a carried signer must be a principal name ([a-zA-Z0-9_-], 1-64 chars), got '
                    + JSON.stringify(String(name)).slice(0, 80) + '.');
            }
        }
    }
    if (!Array.isArray(t.steps) || !t.steps.length || t.steps.length > TRAVEL_STEP_MAX) {
        return coded(CODES.STEP, 'steps must be a non-empty ledger (max ' + TRAVEL_STEP_MAX + ').');
    }
    let lastSeq = 0;
    for (const s of t.steps) {
        if (!s || typeof s !== 'object' || typeof s.op !== 'string' || s.seq !== lastSeq + 1) {
            return coded(CODES.STEP, 'ledger law violation at seq ' + (s && s.seq) + ' — append-only, ascending, each = prev + 1.');
        }
        lastSeq = s.seq;
    }
    if (t.seq !== t.steps.length) {
        return coded(CODES.STEP, 'seq must equal the ledger length (the frozen stamp, not a claim).');
    }
    return null;
}

function coded(code, message) {
    // (pass 256) typed VantError — the lib zero-raw-throw law; identical
    // E_TRAVELER_* refusal taxonomy as before.
    return new errors.VantError(message, { code: code, retryable: false });
}

// ==================== VERIFY AT EVERY LANDING (law 4) ====================

/**
 * A station receives the traveler: the ADDRESS is re-derived from payload
 * and compared. Mismatch = tamper or corruption — LOUD refusal, typed.
 *
 * THE VERSIONS, in order:
 *   v2  contentAddress()     includes the address version + the signer set
 *   v1  contentAddressV1()   the same payload without either (read-only)
 *   v0  contentAddressLegacy() the pre-canonical JSON.stringify form (read-only)
 * A packet that EXPLICITLY carries `av` never falls back: a declared v2 id
 * that does not derive is tampered, not "legacy".
 *
 * @param {object} t
 * @returns {object} { ok: true, id, addressVersion, readOnly? , legacyAddressing? }
 *                 | { ok: false, code, error, expected, got }
 */
function verify(t) {
    const shape = shapeRefusalFor(t);
    if (shape) return { ok: false, code: shape.code, error: shape.message };
    const derived = contentAddress(t);
    if (derived === t.id) {
        return { ok: true, id: derived, addressVersion: ADDRESS_VERSION, readOnly: false };
    }
    if (t.av === undefined && t.signers === undefined) {
        // A packet minted before the signer-set change carries a v1 id. The
        // payload did not change, so its identity must not become "tampered"
        // on upgrade - but it is READ-ONLY (see advance()). A packet that
        // CARRIES a ring is not a v1 packet: the fallback is closed so nobody
        // can bolt a new signer set onto an old id without re-addressing it.
        if (contentAddressV1(t) === t.id) {
            return { ok: true, id: t.id, addressVersion: 1, legacyAddressing: true, readOnly: true };
        }
        // The oldest form: a pre-canonical JSON.stringify address. Both
        // derivations cover the same content, so accepting the old form
        // tolerates an old id without tolerating a different payload: any
        // change still breaks EVERY derivation.
        // (vant#560) A policy-bearing packet is never accepted on the v0
        // derivation: that formula does not cover the policy, so it would let
        // an edited deadline verify. Legacy packets carry no policy by
        // construction, so this narrows nothing they can do.
        if (t.policy === undefined && contentAddressLegacy(t) === t.id) {
            return { ok: true, id: t.id, addressVersion: 0, legacyAddressing: true, readOnly: true };
        }
    }
    return {
        ok: false,
        code: CODES.ADDRESS,
        error: 'the content address does not derive from the payload — tamper or corruption (ISO 8.5.2: refuse, never re-write).',
        expected: t.id,
        got: derived
    };
}

// ==================== THE SCHEMA-RIZER ====================

/**
 * Legacy generation → current, with ONE truthful rize step + stamp.
 * Unknown future → typed refusal. Current → untouched (id preserved).
 * Identity-by-content: theCaller re-addresses through advance()/mint().
 */
function schemaRize(t) {
    const shape = shapeRefusalFor(t);
    if (shape && shape.code === CODES.SCHEMA && /^tr\//.test(String(t.tr))) throw shape;
    if (t && t.tr === TRAVEL_VERSION) return t;
    if (!t || typeof t !== 'object') throw coded(CODES.SHAPE, 'travel expects the traveler object.');
    // legacy normalize: slots verbatim, ledger gains the migration truth.
    const migrated = {
        tr: TRAVEL_VERSION,
        av: ADDRESS_VERSION,
        id: t.id,
        from: t.from || 'vant-traveler',
        seq: (Array.isArray(t.steps) ? t.steps.length : 0) + 1,
        steps: (Array.isArray(t.steps) ? t.steps : []).concat([{
            seq: (Array.isArray(t.steps) ? t.steps.length : 0) + 1,
            op: 'rize',
            by: t.from || 'unknown',
            from: String(t.tr),
            ts: Date.now()
        }]),
        slots: t.slots || {},
        v: { major: 2 },
        rized: { from: String(t.tr || 'tr/0'), to: TRAVEL_VERSION }
    };
    if (t.signers !== undefined) migrated.signers = _sortedSigners(t.signers);
    migrated.id = contentAddress(migrated);
    return migrated;
}

// ==================== PERSISTENCE (the per-brain pin ledger) ====================

function _ledgerPath() {
    // (pass 255) getBrainPath() is ALREADY brain-scoped (models/private/<brain>)
    // — resolved live so a mid-session brain switch carries the pin ledger.
    const brainMod = require('./brain');
    const root = typeof brainMod.getBrainPath === 'function' ? brainMod.getBrainPath() : path.join('models', 'private');
    return path.join(root, STATE_FILE);
}

// ==================== IN-FLIGHT CLAIMS (vant#640) ====================
// Its own directory beside the ledger, never inside `travelers/`: that
// directory is the body store, and its entry count is a pinned fact.

/** @returns {string} the per-brain in-flight claim directory. */
function _inflightDir() {
    return path.join(path.dirname(_ledgerPath()), INFLIGHT_DIR);
}

function _inflightFile(reqId) {
    return path.join(_inflightDir(), String(reqId).replace(/[^a-zA-Z0-9._-]/g, '_') + '.json');
}

/**
 * Write one claim. Best effort by design: a claim that cannot be written is
 * not a reason to refuse the send (the wire is the deliverable, the claim is
 * the evidence of it).
 */
function _claimWrite(rec) {
    try {
        fs.mkdirSync(_inflightDir(), { recursive: true });
        atomicWriteFile(_inflightFile(rec.reqId), JSON.stringify(Object.assign({ kind: 'vant-traveler-inflight' }, rec), null, 2));
    } catch (e) { /* the send proceeds on the wire; nothing durable is claimed */ }
}

/** Drop a settled claim (ack, timeout or a send that threw). */
function _claimDrop(reqId) {
    try { fs.unlinkSync(_inflightFile(reqId)); } catch (e) { /* never written, or already dropped */ }
}

/**
 * List the claims this brain holds. A damaged claim is REPORTED (it cannot be
 * judged), never silently dropped: the reaper must not clear evidence it
 * could not read.
 * @returns {Array<object>} rows, each with `reqId`, `pid`, `state`, `at`
 */
function inflight() {
    const dir = _inflightDir();
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return []; }
    const rows = [];
    for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(dir, name);
        let row = null;
        try { row = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { row = null; }
        if (!row || typeof row !== 'object') { rows.push({ reqId: name.slice(0, -5), file, unreadable: true }); continue; }
        rows.push(Object.assign({ file }, row));
    }
    return rows;
}

/**
 * Mark an in-flight claim ABANDONED (the orphan reaper's lane). The record is
 * KEPT, with `landed:false`, so nothing can later read it as a landing and the
 * operator can see what the dead process had in flight.
 * @param {string} reqId the claim's request id
 * @param {string} why the measured reason (the dead pid, named)
 * @returns {{changed: boolean, row?: object, reason?: string}}
 */
function abandonInflight(reqId, why) {
    if (typeof reqId !== 'string' || !reqId) return { changed: false, reason: 'invalid_req_id' };
    const file = _inflightFile(reqId);
    let row = null;
    try { row = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { changed: false, reason: 'not_found' }; }
    if (!row || typeof row !== 'object') return { changed: false, reason: 'unreadable' };
    if (row.state === 'abandoned') return { changed: false, reason: 'already_abandoned', row };
    const next = Object.assign({}, row, {
        state: 'abandoned',
        landed: false,
        abandonedAt: Date.now(),
        abandonReason: String(why || 'owner process gone').slice(0, 200)
    });
    atomicWriteFile(file, JSON.stringify(next, null, 2));
    audit.warn('[Traveler] in-flight claim ' + reqId + ' marked abandoned: ' + next.abandonReason);
    _emit('traveler:abandoned', { id: row.id, reqId, pid: row.pid });
    return { changed: true, row: next };
}

/**
 * Read the pin ledger TRUTHFULLY. (round 68) Every reader used to wrap the
 * parse in `catch (e) { /* fresh *\/ }`, so a torn or truncated ledger read as
 * an empty one: `status()` answered `seen:false` for a job that had landed,
 * `lineage()` answered `empty:true`, `loadById()` answered `null` (the door
 * then said "not found"), and `persist()` wrote ONE row over whatever was
 * there and returned `ok:true`. Absence is an empty ledger; damage is not.
 * @param {string} p ledger path
 * @returns {object} the ledger object (travelers always an array)
 */
function _readLedger(p) {
    let raw;
    try {
        raw = fs.readFileSync(p, 'utf8');
    } catch (e) {
        if (e && e.code === 'ENOENT') {
            return { kind: 'vant-protocol-state', module: 'traveler', travelers: [] };
        }
        throw coded(CODES.LEDGER, 'the traveler ledger could not be read (' + p + '): ' + String((e && e.message) || e).slice(0, 160));
    }
    let ledger;
    try {
        ledger = JSON.parse(raw);
    } catch (e) {
        throw coded(CODES.LEDGER, 'the traveler ledger is corrupt (' + p + ') — refusing to read it as empty or to overwrite it: ' + String((e && e.message) || e).slice(0, 160));
    }
    if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
        throw coded(CODES.LEDGER, 'the traveler ledger is not an object (' + p + ') — refusing to read it as empty.');
    }
    if (ledger.kind !== undefined && ledger.kind !== 'vant-protocol-state') {
        throw coded(CODES.LEDGER, 'the file at ' + p + ' is not a traveler ledger (kind ' + JSON.stringify(ledger.kind) + ') — refuse, never overwrite a foreign store.');
    }
    if (ledger.travelers !== undefined && !Array.isArray(ledger.travelers)) {
        throw coded(CODES.LEDGER, 'the traveler ledger has a non-array `travelers` field (' + p + ') — it is damaged; refusing to read it as empty.');
    }
    if (!Array.isArray(ledger.travelers)) ledger.travelers = [];
    return ledger;
}

/**
 * Persist the traveler into the brain's pin-through ledger. APPEND-ONLY:
 * an existing record for the same id is refused (the ledger never
 * re-writes), a NEW id (a genuinely advanced traveler) appends fresh.
 */
function persist(t, opts) {
    const o = opts || {};
    if (!_can('write')) {
        _emit('traveler:refused', { why: 'sandbox-write', id: t && t.id });
        throw coded(CODES.STEP, 'sandbox write capability required to persist a traveler.');
    }
    const shape = shapeRefusalFor(t);
    if (shape) { _emit('traveler:refused', { why: 'shape', code: shape.code }); throw shape; }
    const p = _ledgerPath(o.brain);
    const verifyOut = verify(t);
    if (!verifyOut.ok) {
        audit.warn('[Traveler] Address mismatch refused on persist: ' + t.id.slice(0, 12));
        _emit('traveler:refused', { why: 'address', id: t.id });
        throw coded(verifyOut.code, verifyOut.error);
    }
    // (vant#563) a quarantined branch is never persisted as the live history;
    // its evidence copy already lives under state/traveler-forks/.
    _assertNotForked(t, { lane: 'persist' });
    // (vant#560) a LANDING is also a hop: an expired packet is not stored as if
    // it had arrived on time, and the refusal leaves its dated row. Integrity is
    // graded FIRST, so a tampered packet is an ADDRESS refusal, not "expired".
    _assertNotExpired(t, { lane: 'persist' });    // (pass 28x) the ledger carries the ONE protocol-state marker — the same
    // stamp lib/state-store.js writes — so every marker-based classifier
    // (brain-layout migrations' dropfile step chief among them) reads this
    // brain-scoped durable ledger as LIVE state, never as legacy dropfile
    // content to relocate. Fresh stamp only on a fresh ledger: an existing
    // one keeps its fields and gains the stamp on the next persist.
    // (round 68) A corrupt or foreign file refuses here; it is never silently
    // replaced by a one-row ledger that answered `ok:true` (the old catch
    // read every parse failure as "fresh", then wrote over the whole file).
    const ledger = _readLedger(p);
    if (ledger.travelers.some((r) => r.id === t.id)) {
        throw coded(CODES.STEP, 'traveler ' + t.id.slice(0, 12) + ' is already in the ledger — append-only, never re-written.');
    }
    ledger.kind = 'vant-protocol-state';
    if (!ledger.module) ledger.module = 'traveler';
    ledger.travelers.push({ id: t.id, tr: t.tr, from: t.from, seq: t.seq, ts: Date.now() });
    // bounded: the PIN ledger stays a searchable index; full ledgers live
    // where travelers land (brain files via the door).
    if (ledger.travelers.length > 1000) ledger.travelers = ledger.travelers.slice(-1000);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    // (pass 257) THE ATOMIC CONTRACT: the index, its .sha256 pin, and the
    // packet body land via lib/primitives.atomicWriteFile (hidden same-dir
    // temp + rename) — a torn write can never present as a ledger row.
    // The .sha256 pin remains the verifier's independent crosscheck.
    atomicWriteFile(p, JSON.stringify(ledger, null, 2));
    atomicWriteFile(p + '.sha256', hashLib.sha256(fs.readFileSync(p)) + '  ' + p + '\n');
    // (pass 255) the packet BODY lands beside the index (state/travelers/
    // <id>.json) so any later station/mcp tool can load-by-id and verify:
    // address-derived, addressed to the exact content that landed.
    const bodyDir = path.join(path.dirname(p), 'travelers');
    fs.mkdirSync(bodyDir, { recursive: true });
    const bodyFile = path.join(bodyDir, t.id + '.json');
    if (!fs.existsSync(bodyFile)) {
        // append-only: a body file never rewrites (the address IS the
        // content — same id means same bytes, refusing duplicates keeps the
        // ledger honest while remaining idempotent for callers).
        atomicWriteFile(bodyFile, JSON.stringify(t, null, 2));
    }
    // Pipeline audibility: the pin-through is now on the shared bus + the
    // audit trail (adjacency layers, never gates).
    audit.info('[Traveler] persisted ' + t.id.slice(0, 12) + ' seq ' + t.seq + ' (' + t.tr + ')');
    _emit('traveler:persisted', { id: t.id, tr: t.tr, seq: t.seq });
    return { ok: true, id: t.id, ledger: p, body: bodyFile };
}

/**
 * The pin-through query: where has this job been? The ledger index for an
 * id, or the full traveler record when the caller hands one in.
 */
function status(t) {
    if (!_can('read')) throw coded(CODES.STEP, 'sandbox read capability required to status a traveler.');
    const shape = shapeRefusalFor(t);
    if (shape) throw shape;
    const p = _ledgerPath();
    // (round 68) damage refuses; it must not answer `seen:false`
    const ledger = _readLedger(p);
    const rows = ledger.travelers.filter((r) => String(r.id).startsWith(String(t.id).slice(0, 12)));
    const address = verify(t);
    return {
        id: t.id,
        seen: rows.length > 0,
        // (vant#560) the effective policy is part of "where is this job": a
        // packet with no carried policy says `defaults:true` here rather than
        // looking like it has limits it was never given.
        policy: policyFor(t),
        // (vant#559) the same surface answers whether the landings are signed,
        // so an unsigned route cannot read as a clean one.
        signatures: verifyLandings(t),
        // (vant#559, signer-set half) the ring the packet carries and the
        // address generation it answers to. A v1 address is read-only: status
        // says so instead of leaving the caller to discover it at advance().
        ring: Array.isArray(t.signers) ? t.signers.slice() : null,
        addressVersion: address.addressVersion,
        readOnly: address.readOnly === true,
        // (vant#559, upgrade half) where an upgraded route was opened: the old
        // id and its generation, so a reader can still tie the packet to the
        // address an earlier peer handed it.
        upgradedFrom: t.upgradedFrom && typeof t.upgradedFrom === 'object' ? t.upgradedFrom : null,
        stations: t.steps.map((s) => ({ seq: s.seq, op: s.op, by: s.by, ts: s.ts, signer: s.signer || null })),
        ledgerRows: rows
    };
}

/**
 * THE LINEAGE READ (the ledger view): the landings THIS brain recorded for
 * one job, in seq order, each stage read from its own body. `status(t)`
 * answers "where has this PACKET been"; this answers "what did this JOB
 * leave behind here" — and the only surface on which a seq that never
 * landed is visible.
 *
 * THE IDENTITY PROBLEM (why this needs stating): `t.tr` is the SCHEMA
 * version, not a job id, and every advance re-derives `id` by content — so
 * the pin index is a bag of addresses with no job key. The append-only law
 * gives the one stable handle there is: a job's ledger only ever GROWS, so
 * an earlier packet is a byte-identical PREFIX of a later one. Ancestry is
 * therefore PROVEN, not guessed: an index row joins the lineage only when
 * its body re-verifies at its address, its `steps.length` equals its
 * recorded seq, and those steps equal the target's first `seq` steps
 * exactly. A body that is absent or does not verify is counted as
 * `unreadable` (it cannot be judged); a body that verifies but diverges is
 * simply another job and is not counted as a defect.
 *
 * @param {object|string} ref the traveler packet to read, or an id/prefix
 * @returns {{id: string|null, rows: Array, gaps: number[], unreadable: number,
 *            maxSeq: number, empty: boolean, bodyMissing: boolean,
 *            targetUnverified: boolean, ledger: string}}
 */
function lineage(ref) {
    if (!_can('read')) throw coded(CODES.STEP, 'sandbox read capability required to read the traveler ledger.');
    const p = _ledgerPath();
    const bodyDir = path.join(path.dirname(p), 'travelers');
    // (round 68) a corrupt ledger refuses; `empty:true` was a false absence
    const ledger = _readLedger(p);
    const all = ledger.travelers;
    const base = { id: null, rows: [], gaps: [], unreadable: 0, maxSeq: 0, empty: true, bodyMissing: false, targetUnverified: false, ledger: p };
    const readBody = (id) => {
        try { return JSON.parse(fs.readFileSync(path.join(bodyDir, String(id) + '.json'), 'utf8')); } catch (e) { return null; }
    };
    let target = null;
    if (ref && typeof ref === 'object' && Array.isArray(ref.steps) && ref.steps.length) {
        target = ref;
    } else if (typeof ref === 'string' && ref) {
        const hit = all.find((r) => String(r.id).startsWith(ref));
        if (hit) target = readBody(hit.id);
    }
    if (!target) return Object.assign({}, base, { bodyMissing: Boolean(ref) });
    const id = String(target.id || '');
    if (!verify(target).ok) return Object.assign({}, base, { id, targetUnverified: true });
    const steps = target.steps;
    const rows = [];
    let unreadable = 0;
    for (const r of all) {
        const seq = Number(r.seq) || 0;
        if (!seq || seq > steps.length) continue;      // cannot be an ancestor of this packet
        const body = readBody(r.id);
        if (!body) { unreadable++; continue; }
        const v = verify(body);
        if (!v.ok || !Array.isArray(body.steps) || body.steps.length !== seq) { unreadable++; continue; }
        let prefix = true;
        for (let i = 0; i < seq; i++) {
            if (JSON.stringify(body.steps[i]) !== JSON.stringify(steps[i])) { prefix = false; break; }
        }
        if (!prefix) continue;                         // a different job's packet, not a defect
        const last = body.steps[seq - 1];
        rows.push({ id: String(r.id), seq, ts: Number(r.ts) || Number(last.ts) || 0, op: last.op || null, by: last.by || null });
    }
    rows.sort((a, b) => a.seq - b.seq || a.ts - b.ts);
    // The target's OWN seq is the ceiling even when its body is the unreadable
    // one: a missing latest landing is a gap like any other, not an absence of
    // a question.
    const maxSeq = Math.max(steps.length, rows.reduce((m, r) => Math.max(m, r.seq), 0));
    const seen = new Set(rows.map((r) => r.seq));
    const gaps = [];
    for (let s = 1; s <= maxSeq; s++) if (!seen.has(s)) gaps.push(s);
    return { id, rows, gaps, unreadable, maxSeq, empty: rows.length === 0, bodyMissing: false, targetUnverified: false, ledger: p };
}

// ==================== ISO 9001 TRACEABILITY HELPERS ====================

/**
 * The 8.5.2 report: what happened to this job, verbatim, for an audit.
 * Plain text, station-by-station, timestamped — the auditor's copy.
 */
function auditReport(t) {
    const shape = shapeRefusalFor(t);
    if (shape) throw shape;
    const out = [];
    out.push('== TRAVELER TRACEABILITY RECORD (ISO 9001:2015 clause 8.5.2) ==');
    out.push('schema: ' + t.tr + '   id: ' + t.id);
    out.push('issued by: ' + t.from);
    out.push('stations (' + t.steps.length + '):');
    for (const s of t.steps) {
        out.push('  ' + String(s.seq).padStart(3) + '. [' + new Date(s.ts).toISOString() + '] ' + s.op + ' — by ' + s.by + (s.detail ? ' :: ' + JSON.stringify(s.detail) : ''));
    }
    out.push('lead time (first->last): ' +
        ((t.steps[t.steps.length - 1].ts - t.steps[0].ts) / 1000).toFixed(1) + 's');
    const vOut = verify(t);
    out.push('integrity: ' + (vOut.ok
        ? 'VERIFIED (address derives from payload, v' + (vOut.addressVersion || 1) + (vOut.readOnly ? ', read-only: a hop cannot extend it' : '') + ')'
        : 'REFUSED (' + vOut.error + ')'));
    // (vant#559, upgrade half) The auditor's copy names the address the route
    // was opened under when this packet was upgraded at a hop.
    if (t.upgradedFrom && typeof t.upgradedFrom === 'object' && t.upgradedFrom.id) {
        out.push('upgraded from: v' + String(t.upgradedFrom.addressVersion) + ' ' + String(t.upgradedFrom.id));
    }
    // (vant#560) the carried clock, said plainly: an auditor must see whether a
    // packet had a deadline and whether it was met when the record was written.
    const policy = policyFor(t);
    out.push('policy: maxSteps=' + policy.maxSteps + ' maxBytes=' + policy.maxBytes
        + ' deadline=' + (policy.deadline === null ? 'none' : new Date(policy.deadline).toISOString())
        + ' onExpire=' + policy.onExpire + (policy.defaults ? ' (defaults: the packet carries no policy)' : ' (carried by the packet)'));
    // (vant#559) the ring the packet carries, so an auditor can check the
    // signatures against the set the ISSUER chose, not just this node's pins.
    out.push('allowed signers: ' + (Array.isArray(t.signers) ? t.signers.join(', ') : 'none carried (landings are graded against the enrolled ring)'));
    // (vant#559) signatures are named by class, never collapsed into "clean".
    const sig = verifyLandings(t);
    out.push('landing signatures: ' + (sig.ok
        ? 'VERIFIED (' + sig.signed.length + '/' + t.steps.length + ' signed by ' + (sig.signers.join(', ') || 'no one') + ')'
        : 'GAPS (unsigned: ' + (sig.unsigned.join(',') || 'none') + '; unknown signer: ' + (sig.unknownSigner.join(',') || 'none')
            + '; off ring: ' + (sig.offRing.join(',') || 'none')
            + '; unprovable: ' + (sig.unprovableLanding.join(',') || 'none')
            + '; another packet: ' + (sig.foreignLanding.join(',') || 'none')
            + '; bad signature: ' + (sig.badSignature.join(',') || 'none') + ')'));
    // ISO 8.5.2 retention: the copy is evidence OF a retained store, so it
    // names the artifacts and says whether they exist for THIS id - a claim
    // the auditor can check, never a promise the record cannot back.
    const ledgerPath = _ledgerPath();
    const bodyPath = path.join(path.dirname(ledgerPath), 'travelers', t.id + '.json');
    out.push('retained (ISO 8.5.2 retention):');
    out.push('  index: ' + ledgerPath + ' (+ .sha256 pin) — ' + (fs.existsSync(ledgerPath) ? 'present' : 'ABSENT (not persisted in this brain)'));
    out.push('  body:  ' + bodyPath + ' — ' + (fs.existsSync(bodyPath) ? 'present' : 'ABSENT (not persisted in this brain)'));
    out.push('retention period: the life of the brain — append-only, no prune verb (the index keeps the last 1000 ids; bodies are never pruned)');
    return out.join('\n');
}

/**
 * Load a retained packet by its ADDRESS: the index row names the id, the body
 * lands beside it (state/travelers/<id>.json). No id = the newest index row.
 * A body that does not verify at its address is never returned.
 */
function loadById(id) {
    const p = _ledgerPath();
    // (round 68) `null` means "not here", never "this file is damaged": the
    // door turned the old catch into "traveler not found in the pin ledger".
    const ledger = _readLedger(p);
    const rows = ledger.travelers;
    const wanted = (id && typeof id === 'string') ? id : (rows.length ? rows[rows.length - 1].id : null);
    if (!wanted) return null;
    const brainMod = require('./brain');
    const root = typeof brainMod.getBrainPath === 'function' ? brainMod.getBrainPath() : path.join('models', 'private');
    const candidates = [
        path.join(path.dirname(p), 'travelers', wanted + '.json'),
        path.join(root, 'state', 'travelers', wanted + '.json'),
        path.join(root, 'state', 'traveler-current.json')
    ];
    for (const c of candidates) {
        try {
            const t = JSON.parse(fs.readFileSync(c, 'utf8'));
            const v = verify(t);
            if (v.ok && t.id === wanted) return t;
        } catch (e) { /* next candidate */ }
    }
    return null;
}

// ==================== MESH TRANSPORT (crew-bus) ====================

/**
 * The traveler crosses a MESH the same way it crosses a pod: the receiver
 * re-derives the address before anything lands, and the landing is the
 * append-only store. The relay carries pods (`relay.travel` -> a door
 * brain_write slot); the crew bus carries peers (`traveler.land`), so a
 * station on another node can be handed the job envelope it just advanced.
 */
const _travelBuses = new Set();
const _travelPending = new Map();   // reqId -> { resolve, timer, from }

function _travelReqId() {
    return 'tr-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

/** One dispatcher pair per bus: the landing (`traveler.land`) and the ack
 *  (`traveler.landed`). Returns { installed } / { already }. */
function install(bus) {
    if (!bus || typeof bus.onDispatch !== 'function' || typeof bus.send !== 'function') {
        throw coded(CODES.SHAPE, 'traveler.install: a crew bus is required.');
    }
    if (_travelBuses.has(bus)) return { installed: true, already: true };
    _travelBuses.add(bus);

    bus.onDispatch(TRAVEL_LAND_EVENT, (env) => {
        // (vant#699) Opening a sealed record is async: the durable nonce ledger
        // takes the brain lock. The landing runs as a task of its own and the
        // whole body catches, so a landing refusal never becomes an unhandled
        // rejection inside the bus dispatcher.
        _land(env).catch((e) => {
            _emit('traveler:refused', { why: 'landing', code: (e && e.code) || null });
        });
    });

    async function _land(env) {
        const from = env && env.from;
        const p = env && env.payload;
        let packet = p && p.packet;
        let peers = [];
        try { peers = bus.nodes(); } catch (e) { peers = []; }
        // Only a registered peer may land a traveler here; an unknown origin
        // gets no ledger write even though its envelope was signed.
        if (!peers.some((n) => n && n.name === from)) return;
        const ack = (body) => {
            try { bus.send(from, TRAVEL_LANDED_EVENT, Object.assign({ reqId: (p && p.reqId) || null }, body)).catch(() => {}); } catch (e) { /* ack is best-effort */ }
        };
        // (vant#699) THE WIRE SEAL. A sealed envelope is opened BEFORE anything
        // is read: the AEAD tag authenticates the bytes and the durable counter
        // refuses a record this node already opened. A legitimate retry is
        // freshly sealed by the sender with a new number and still lands; two
        // identical wire records cannot. A plaintext payload is still accepted
        // (a pre-seal sender, or a test's hostile raw send) and fails the same
        // shape/address law it always did.
        // (vant#699 follow-up) THE ACK NAMES THE LANE MARK. `opened` is the
        // highest sequence THIS node has accepted on the sender's lane, i.e.
        // the offsite high-water mark the sender needs. A success and a replay
        // refusal both carry it: the refusal is exactly when the sender learns
        // its ledger is behind.
        let lane = null;
        if (p && typeof p.sealed === 'string') {
            try {
                const opened = await bus.laneOpen('traveler', p.sealed, { from });
                packet = JSON.parse(opened.plaintext);
                if (opened && opened.keyId) lane = { keyId: opened.keyId, opened: opened.seq };
            } catch (e) {
                const code = (e && e.code) || CODES.SHAPE;
                const d = (e && e.details) || {};
                const refusedLane = (typeof d.keyId === 'string' && Number.isInteger(d.opened) && d.opened > 0)
                    ? { keyId: d.keyId, opened: d.opened }
                    : null;
                _emit('traveler:refused', { why: 'seal', code, from });
                return ack({ landed: false, code, error: 'seal refusal', lane: refusedLane });
            }
        }
        const shape = shapeRefusalFor(packet);
        if (shape) {
            _emit('traveler:refused', { why: 'shape', code: shape.code, from });
            return ack({ landed: false, code: shape.code, error: 'shape refusal' });
        }
        // The landing IS the verification: a packet that does not answer to
        // its own address never crosses, whatever the sender claims.
        const v = verify(packet);
        if (!v.ok) {
            _emit('traveler:refused', { why: 'address', id: packet && packet.id, from });
            return ack({ landed: false, code: v.code || CODES.ADDRESS, error: 'address refusal' });
        }
        // (round 71) THE SEEN ROW IS CHECKED, NOT ASSUMED. This used to ask
        // `status(packet).seen` and answer `already` on a yes. status() is a
        // QUERY: it matches ids by their 12-char prefix (the CLI's
        // find-by-prefix lane) and never opens the retained body, so the ack
        // conceded identity on a prefix and confirmed a landing it could not
        // show. Measured on the pre-fix tree: a ledger row sharing only the
        // first 12 hex chars acked `{landed:true, already:true}`, landed no
        // body and wrote no row of its own; a landing whose body had been
        // removed acked the same while loadById() returned null. A packet
        // that never crossed must not come back as landed.
        let seen = null;
        try {
            seen = _landVerdictForSeen(packet);
        } catch (e) {
            // A damaged ledger is not an empty one (round 68); persist() below
            // would refuse with the same code, but the ack says WHY now.
            const code = (e && e.code) || CODES.LEDGER;
            _emit('traveler:refused', { why: 'ledger', id: packet && packet.id, code, from });
            return ack({ landed: false, code, error: String((e && e.message) || 'the traveler ledger could not be read').slice(0, 160) });
        }
        if (seen) return ack(seen);
        try {
            persist(packet);
        } catch (e) {
            const code = (e && e.code) || CODES.STEP;
            _emit('traveler:refused', { why: 'persist', id: packet.id, code, from });
            return ack({ landed: false, code, error: String((e && e.message) || 'landing refused').slice(0, 160) });
        }
        return ack({ landed: true, id: packet.id, seq: packet.seq, lane });
    }

    bus.onDispatch(TRAVEL_LANDED_EVENT, (env) => {
        const p = env && env.payload;
        if (!p || typeof p !== 'object' || !p.reqId) return;
        const pending = _travelPending.get(p.reqId);
        if (!pending) return;                       // unsolicited / late ack
        if (pending.from && env.from !== pending.from) return;  // sender-bound
        _travelPending.delete(p.reqId);
        clearTimeout(pending.timer);
        _claimDrop(p.reqId);                        // (vant#640) settled: no claim to reap
        pending.resolve(p);
    });

    return { installed: true };
}

/** Hand a traveler to a peer. Refuses to ship a packet that fails its own
 *  address here — a broken envelope never reaches the wire. Resolves with
 *  the peer's landing verdict ({ landed, already?, code?, error? }) or
 *  { landed:false, reason:'timeout' }. */
async function sendTraveler(bus, node, packet, opts = {}) {
    if (!bus || typeof bus.send !== 'function') throw coded(CODES.SHAPE, 'traveler.sendTraveler: a crew bus is required.');
    if (typeof node !== 'string' || !node) throw coded(CODES.SHAPE, 'traveler.sendTraveler: a peer name is required.');
    const shape = shapeRefusalFor(packet);
    if (shape) throw shape;
    const v = verify(packet);
    if (!v.ok) throw coded(v.code || CODES.ADDRESS, v.error || 'address refusal');
    // (vant#560) never put an expired packet on the wire; the refusal is the
    // same typed code and dated row a landing refusal gives. Integrity first:
    // a tampered packet is an ADDRESS refusal, never "expired".
    _assertNotExpired(packet, { lane: 'send' });
    const timeoutMs = Math.min(Math.max(parseInt(opts.timeoutMs, 10) || TRAVEL_LAND_TIMEOUT_MS, 250), 60000);
    const reqId = _travelReqId();
    // (vant#699) Seal the packet on the ordered `traveler` lane: the bus derives
    // a lane key from the peer's shared secret and this node's own name, and
    // `Encrypt.sealLane` takes the next number from the durable ledger. `seal:
    // false` keeps the plaintext wire for a mixed fleet (an older peer), and a
    // receiver still accepts a plaintext payload either way.
    let wire = { packet, reqId };
    if (opts.seal !== false && typeof bus.laneSeal === 'function') {
        const sealed = await bus.laneSeal('traveler', JSON.stringify(packet), { peer: node });
        wire = { v: 2, sealed, reqId };
    }
    // (vant#640) THE CLAIM lands before the wire does. A sender killed between
    // these two lines leaves a claim the reaper can see and mark abandoned; a
    // claim written after the send would miss exactly that window.
    _claimWrite({
        reqId, id: packet.id, from: String(packet.from || ''), node,
        seq: packet.seq, pid: process.pid, at: Date.now(), heartbeatAt: Date.now(), state: 'inflight'
    });
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            _travelPending.delete(reqId);
            _claimDrop(reqId);
            resolve({ landed: false, reason: 'timeout' });
        }, timeoutMs);
        _travelPending.set(reqId, { resolve, timer, from: node });
        Promise.resolve()
            .then(() => bus.send(node, TRAVEL_LAND_EVENT, wire))
            .catch((e) => {
                _travelPending.delete(reqId);
                clearTimeout(timer);
                _claimDrop(reqId);
                resolve({ landed: false, reason: 'send_failed: ' + String((e && e.message) || e).slice(0, 120) });
            });
    }).then(async (verdict) => {
        // (vant#699 follow-up) THE OFFSITE MARK IS PERSISTED FROM THE ACK. The
        // peer said which sequence it has opened; that mark outlives a restore
        // of the nonce ledger, and `allocate()` floors on it. A mark that
        // cannot be stored is reported, never swallowed: the lane would keep
        // minting below a mark the peer already holds.
        if (verdict && verdict.lane && typeof verdict.lane.keyId === 'string') {
            try {
                await require('./nonce-ledger').recordOffsite(verdict.lane.keyId, verdict.lane.opened, { source: 'traveler:' + String(node).slice(0, 48) });
            } catch (e) {
                _emit('traveler:offsite-refused', { code: (e && e.code) || null, node });
            }
        }
        return verdict;
    });
}

module.exports = {
    TRAVEL_VERSION, TRAVEL_WIRE_EVENT, TRAVEL_KNOWN, TRAVEL_STEP_MAX, TRAVEL_MAX_CTEXT, CODES,
    TRAVEL_LAND_EVENT, TRAVEL_LANDED_EVENT,
    DEFAULT_POLICY, TRAVEL_ONEXPIRE, PROFILES, profile, policyFor, policyRefusalFor, normalizePolicy,
    landingClaim, verifyLandings, normalizeSignerSet, signerSetDigest,
    ADDRESS_VERSION,
    contentAddress, contentAddressV1, contentAddressLegacy, mint, mintScoped, advance, shapeRefusalFor, verify, schemaRize,
    scopeStamp, scopeCheck, approvalFor, approvalForRoute, witness,
    reconcile, quarantineFork, forks, forkVerdict, resolveFork, mergeOnRejoin,
    persist, status, lineage, auditReport, loadById, gateCheck, install, sendTraveler,
    inflight, abandonInflight,
    _ledgerPath, _inflightDir, _forkDir
};
