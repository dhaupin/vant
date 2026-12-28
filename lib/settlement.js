/**
 * Cross-node Settlement (pass 67 / frame.md §5 gap 4 — weights & measures)
 *
 * The first ECONOMIC leg of the Commons. Frame.md §4's sovereignty line
 * says it precisely: budgets are sovereign (Ground — the escrow file
 * never leaves the node that owns it), but "settlement records (escrow
 * notes cross as data)". This module is that leg:
 *
 *   - The DEBIT runs where the budget lives (the buyer's own node,
 *     pass-48's rule — escrow.recordSpend on the partner's books).
 *   - The LISTING OWNER's node records a CLAIM — that a settlement for
 *     its listing happened, at what price, by whom. It never touches
 *     its own escrow on this leg: nothing is owed TO the owner's books
 *     here (credit-side accounting is a deliberate non-goal for v1 —
 *     the owner's record is evidence, not income).
 *
 *   PARTNER (buyer's node)                      OWNER (seller's node)
 *   ----------------------                      ----------------------
 *   invoice = makeInvoice(...)                        |
 *   escrow.canSpend → recordSpend → hold              |
 *   send settle.request ──────HMAC wire──────────▶ validate invoice
 *   (pending, timeout armed)                      registered peers only
 *                                                 listing exists? scope
 *                                                 admits the buyer?
 *                                                 price matches listing?
 *                                                 idempotent by
 *                                                 settlementId
 *   ◀──────────────settle.record (accepted)────── record CLAIM locally
 *   release hold; DONE                            (state-store, merge-
 *                                                  only adoption)
 *   on refusal / timeout:
 *   UNWIND — refund the spend,
 *   release the hold. Money never
 *   hangs in flight.
 *
 * Trust posture (identical to every agora leg — no new crypto, no new
 * trust path):
 *   - Registered peers only: an unknown origin gets no settlement
 *     recorder, signed or not (the agora-sync state-oracle rule).
 *   - Scope resolves OWNER-SIDE where the team registry lives
 *     (pass-50 rule): a scoped listing is only settleable by its
 *     member set, and the buyer's principal is resolved through
 *     node-registry.resolvePrincipal (the pass-59 vetted-identity
 *     fix — transport ids lose to vetted agents).
 *   - Provenance is the ENVELOPE, not the payload: the invoice's
 *     claimed node field is ignored; the settling node is env.from.
 *   - Reply legs are sender-bound and correlation-keyed (pass-51 rule):
 *     a settle.record resolves only the pending invoice it was sent for,
 *     and only from the node that invoice was addressed to.
 *   - Idempotency: the owner records ONE claim per settlementId; a
 *     replayed invoice is re-acked with the SAME record, never
 *     double-recorded. The partner's debit is also idempotent in
 *     effect — a re-accepted invoice does not re-spend (the pending
 *     promise has already resolved; a late duplicate record resolves
 *     nothing).
 *   - Fail-closed everywhere: malformed invoices are dropped silently
 *     (bad actors learn nothing); scope/refusal paths unwind the
 *     partner's money BEFORE the wire leg where possible, and by
 *     refund after.
 *
 * Envelope types (crew.<type>):
 *   settle.request  { invoice }                 partner → owner
 *   settle.record   { settlementId, accepted, reason?, code?, record? }
 *                                               owner → partner
 *   settle.query    { settlementId, reqId }     owner → partner (recon)
 *   settle.status   { settlementId, reqId, status }  partner → owner
 */

const crypto = require('crypto');
const errors = require('./error');  // (pass 169) backbone wiring: coded errors

// ---------- state (the claims ledger) ----------

const stateStore = require('./state-store');
const SETTLEMENT_STATE_FILE = 'state/settlements.json';

// settlementId -> record. Both roles write here (each record carries
// `role`: 'owner-claim' written by the listing owner's node,
// 'partner-paid' mirrored by the buyer's node). One file, one shape.
const _settlements = new Map();
// (pass 99) Ids this process has ever SEEN (hydrated, adopted, or recorded).
// Append-only today (no settlement op hard-deletes a claim), so this mirrors
// the live map — but it makes the merge tombstone-ready BY CONSTRUCTION: a
// future delete path just drops the row, and the id here stops a peer's
// stale snapshot from resurrecting it. Insurance, not dead code.
const _seenSettlements = new Set();

let _hydrated = false;
function _hydrate() {
    if (_hydrated) return;
    _hydrated = true;
    try {
        stateStore.hydrate({
            moduleName: 'settlement',
            stateFile: SETTLEMENT_STATE_FILE,
            apply: (snapshot) => {
                if (snapshot && Array.isArray(snapshot.settlements)) {
                    for (const s of snapshot.settlements) {
                        if (!s || typeof s.id !== 'string') continue;
                        if (_settlements.has(s.id)) { _seenSettlements.add(s.id); continue; }
                        if (_seenSettlements.has(s.id)) continue; // seen-but-absent = local delete tombstone
                        _settlements.set(s.id, s); // merge-only: in-memory wins
                        _seenSettlements.add(s.id);
                    }
                }
            }
        });
    } catch (err) {
        _hydrated = false;
        throw err;
    }
}

// (pass 98) Cross-process merge: re-read the on-disk snapshot and adopt
// unseen rows before writing the union. (pass 99) Settlement ids are
// append-only TODAY, but seen-but-absent ids are now tombstoned, so a peer's
// stale snapshot cannot resurrect anything a future delete path removes.
function _mergeSettlements(disk) {
    if (!disk || !Array.isArray(disk.settlements)) return;
    for (const s of disk.settlements) {
        if (!s || typeof s.id !== 'string') continue;
        if (_settlements.has(s.id)) { _seenSettlements.add(s.id); continue; }
        if (_seenSettlements.has(s.id)) continue; // local delete tombstone
        _settlements.set(s.id, s);
        _seenSettlements.add(s.id);
    }
}

/**
 * (round 50) The honest persist. `persistMerged()` returned a boolean that no
 * caller here awaited (the call was fire-and-forget), so a refused write was
 * invisible and the owner still answered "accepted".
 *
 * The write still STARTS synchronously (same timing as before for the
 * fire-and-forget callers), and the returned promise answers the operator's
 * question: did the claim land?
 *
 * @returns {Promise<{persisted:boolean, reason?:string, code?:string, detail?:string}>}
 */
function _persist() {
    let p;
    try {
        p = stateStore.persistMergedResult({
            moduleName: 'settlement',
            stateFile: SETTLEMENT_STATE_FILE,
            merge: _mergeSettlements,
            serialize: () => ({ settlements: Array.from(_settlements.values()) })
        }).then(
            (out) => (out && out.ok === true)
                ? { persisted: true }
                : {
                    persisted: false,
                    reason: (out && out.reason) || 'unavailable',
                    code: (out && out.code) || null,
                    detail: (out && out.detail) || null
                },
            (e) => ({ persisted: false, reason: 'write-failed', code: (e && e.code) || null, detail: e && e.message })
        );
    } catch (e) {
        p = Promise.resolve({ persisted: false, reason: 'write-failed', code: (e && e.code) || null, detail: e && e.message });
    }
    p.catch(() => { /* never unhandled; the verdict is the answer */ });
    return p;
}
try {
    _hydrate();
} catch (err) {
    if (process.env.VANT_GATE_QUIET !== '1') {
        try { console.warn('[settlement] Load-time hydration deferred:', (err && err.message) || err); } catch (_) { /* warning must never fail import */ }
    }
}

// ---------- validation helpers ----------

const MAX_PRICE = 1000000;
const AGENT_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SETTLEMENT_ID_RE = /^stl_[a-zA-Z0-9_-]{4,40}$/;

/**
 * Validate an invoice (inbound payload or pre-flight outbound check).
 * Returns a normalized invoice or null when malformed (drop silently —
 * the agora rule: bad actors learn nothing).
 */
function _validInvoice(inv) {
    if (!inv || typeof inv !== 'object' || Array.isArray(inv)) return null;
    if (typeof inv.settlementId !== 'string' || !SETTLEMENT_ID_RE.test(inv.settlementId)) return null;
    if (typeof inv.listingId !== 'string' || inv.listingId.length < 4 || inv.listingId.length > 64) return null;
    if (typeof inv.price !== 'number' || !Number.isFinite(inv.price) || inv.price <= 0 || inv.price > MAX_PRICE) return null;
    if (typeof inv.buyer !== 'string' || !AGENT_RE.test(inv.buyer)) return null;
    if (typeof inv.seller !== 'string' || !AGENT_RE.test(inv.seller)) return null;
    // Optional fields: undefined OR null mean ABSENT (the wire drops
    // undefined keys in JSON, and our own normalization writes null) —
    // a present-but-non-string value is the malformed case, absence is
    // not. (Found by the pin suite: 'null' failed the typeof check and
    // every no-topic invoice was silently refused owner-side.)
    const hasTopic = inv.topic !== undefined && inv.topic !== null;
    const hasMemo = inv.memo !== undefined && inv.memo !== null;
    if (hasTopic && (typeof inv.topic !== 'string' || inv.topic.length > 100)) return null;
    if (hasMemo && (typeof inv.memo !== 'string' || inv.memo.length > 200)) return null;
    return {
        settlementId: inv.settlementId,
        listingId: inv.listingId,
        price: inv.price,
        buyer: inv.buyer,
        seller: inv.seller,
        topic: typeof inv.topic === 'string' ? inv.topic : null,
        memo: typeof inv.memo === 'string' ? inv.memo.slice(0, 200) : null
    };
}

function _freshEscrow() {
    const escrowMod = require('./escrow');
    return escrowMod.create ? escrowMod.create() : new escrowMod.Escrow();
}

/**
 * (round 50) An unwind is only "best effort" until you READ it. These two
 * helpers used to swallow every refusal into an empty catch, and every caller
 * answered {settled:false} with no evidence the money came back. They now
 * return what escrow answered, and _unwind() aggregates the verdict.
 */
function _refundSpend(agentId, amount) {
    try {
        const out = _freshEscrow().refund(agentId, amount);
        if (out && out.refunded === true) {
            if (out.persisted === false) return { ok: true, persisted: false, reason: out.reason || 'refund_not_persisted', code: out.code || null };
            return { ok: true, persisted: true };
        }
        return { ok: false, persisted: false, reason: (out && (out.reason || out.error)) || 'refund_refused', code: (out && out.code) || null };
    } catch (e) {
        return { ok: false, persisted: false, reason: (e && (e.code || e.message)) || 'refund_threw', code: (e && e.code) || null };
    }
}
function _releaseHold(settlementId) {
    try {
        const out = _freshEscrow().release('settlement:' + settlementId);
        if (out && out.released === true) {
            if (out.persisted === false) return { ok: true, persisted: false, reason: out.reason || 'release_not_persisted', code: out.code || null };
            return { ok: true, persisted: true };
        }
        return { ok: false, persisted: false, reason: (out && (out.reason || out.error)) || 'release_refused', code: (out && out.code) || null };
    } catch (e) {
        return { ok: false, persisted: false, reason: (e && (e.code || e.message)) || 'release_threw', code: (e && e.code) || null };
    }
}

// One listener set + one pending set per bus (install is idempotent per
// bus; twin buses in one process never cross-resolve — the agora-sync
// pattern, keyed per bus instance).
const _installed = new WeakSet();
const _busRefs = new Map(); // label -> bus
const _pendingByBus = new WeakMap(); // bus -> Map(settlementId -> pending)

const DEFAULT_TIMEOUT_MS = 8000;

function busName(bus) {
    return (bus.status && bus.status().name) || null;
}

function _pendingFor(bus) {
    let m = _pendingByBus.get(bus);
    if (!m) {
        m = new Map();
        _pendingByBus.set(bus, m);
    }
    return m;
}

// Owner-side pending reconciliation queries, keyed per bus too.
const _queryPendingByBus = new WeakMap();
function _queryPendingFor(bus) {
    let m = _queryPendingByBus.get(bus);
    if (!m) {
        m = new Map();
        _queryPendingByBus.set(bus, m);
    }
    return m;
}

function pendingKey(bus, reqId) {
    return (busName(bus) || 'bus') + ':' + String(reqId);
}

// Registered-peers-only check (the state-oracle rule).
function _isRegisteredPeer(bus, from) {
    let peers;
    try { peers = bus.nodes(); } catch (e) { peers = []; }
    return peers.some((p) => p.name === from);
}

/**
 * Partner side: the local debit. canSpend → recordSpend → hold, all in
 * one synchronous section (no await between check and spend — the
 * market pass-31 discipline), so two parallel invoices cannot both
 * spend the same available credit. Returns { ok, error?, code? }.
 */
function _debitLocally(inv) {
    const escrow = _freshEscrow();
    const check = escrow.canSpend(inv.buyer, inv.price);
    if (!check || check.allowed !== true) {
        return { ok: false, error: 'Insufficient budget', code: 'E_BUDGET' };
    }
    const spend = escrow.recordSpend(inv.buyer, inv.price);
    if (!spend || spend.recorded !== true) {
        return { ok: false, error: (spend && spend.error) || 'Spend refused', code: (spend && spend.code) || 'E_DEBIT' };
    }
    let held;
    try {
        held = escrow.hold('settlement:' + inv.settlementId, {
            amount: inv.price, agent: inv.buyer, type: 'mesh_settlement'
        });
    } catch (e) {
        _refundSpend(inv.buyer, inv.price);
        return { ok: false, error: 'Hold failed: ' + e.message, code: 'E_HOLD' };
    }
    if (!held || held.held !== true) {
        // maxHolds or similar — unwind the spend before refusing.
        _refundSpend(inv.buyer, inv.price);
        return { ok: false, error: (held && held.reason) || 'Hold refused', code: 'E_HOLD' };
    }
    return { ok: true };
}

/**
 * Partner side: full unwind (refund + release). Used on refusal,
 * timeout, and send failure.
 */
function _unwind(inv) {
    const refund = _refundSpend(inv.buyer, inv.price);
    const release = _releaseHold(inv.settlementId);
    const errors = [];
    if (!refund.ok) errors.push({ step: 'refund', ...refund });
    if (!release.ok) errors.push({ step: 'release', ...release });
    return {
        refunded: refund.ok,
        released: release.ok,
        complete: refund.ok && release.ok,
        errors
    };
}

/**
 * Wire the settle.* dispatchers onto a bus. Call once per node. A node
 * may be owner, partner, or both (symmetric install is normal — the
 * same pattern agora-sync uses). Idempotent per bus.
 *
 * @param {object} bus - a createBus() instance (or the singleton)
 */
function install(bus) {
    if (!bus || typeof bus.onDispatch !== 'function') {
        throw new errors.VantError('settlement.install: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    if (_installed.has(bus)) return { installed: true, already: true };
    _installed.add(bus);
    _busRefs.set(busName(bus) || ('bus-' + _busRefs.size), bus);

    const pending = _pendingFor(bus);
    const queryPending = _queryPendingFor(bus);

    // ---------- OWNER side: a partner presents an invoice ----------
    bus.onDispatch('settle.request', async (env) => {
        const from = env && env.from;
        const inv = _validInvoice(env && env.payload && env.payload.invoice);
        if (!inv) return; // malformed: drop silently
        if (!_isRegisteredPeer(bus, from)) return; // no recorder for strangers

        const sendRefusal = (reason, code) => {
            bus.send(from, 'settle.record', {
                settlementId: inv.settlementId, accepted: false, refused: true,
                reason, code, from: busName(bus)
            }).catch(() => { /* best-effort */ });
        };

        // Buyer identity: the invoice's claimed buyer is only accepted
        // when it MATCHES the vetted principal for the sending node.
        // resolvePrincipal is registry-first (the pass-59 fix): the
        // vetted agent identity beats the crew_ transport id; the
        // fallback is the node name itself. Resolved BEFORE the idempotency
        // check so a replay is compared against the same principal.
        let principal = from;
        try {
            principal = require('./node-registry').resolvePrincipal(from) || from;
        } catch (e) { /* registry unavailable: node-name fallback stands */ }

        // (round 50) Idempotency runs FIRST. It used to sit after the
        // listing/scope/price gates, so a replay of an invoice the owner had
        // already recorded was REFUSED once the listing was removed or
        // repriced — and the partner unwound a settlement that exists on the
        // owner's books. A replay is re-acked when (and only when) the
        // existing claim is THIS sender's and THIS content's.
        const existing = _settlements.get(inv.settlementId);
        if (existing) {
            const sameClaim = existing.node === from
                && existing.listingId === inv.listingId
                && existing.price === inv.price
                && existing.buyer === principal;
            if (!sameClaim) return; // never ack a claim that is not this invoice's
            // A claim whose write was refused lives in memory only; retry the
            // write before advertising it as recorded.
            if (existing.recordPersisted === false) {
                delete existing.recordPersisted;
                const again = await _persist();
                if (!again.persisted) {
                    existing.recordPersisted = false;
                    sendRefusal('Claim is not durably recorded (' + again.reason + ')', 'E_PERSIST');
                    return;
                }
            }
            bus.send(from, 'settle.record', {
                settlementId: inv.settlementId, accepted: true, record: existing, from: busName(bus)
            }).catch(() => { /* best-effort */ });
            return;
        }

        // Listing verification: the claim is only as good as the listing
        // it settles. Missing listing → refusal (not silence — the
        // partner's money is in flight and MUST be unwound by an
        // explicit refusal, never by a timeout).
        // (pass-40 rule applied CORRECTLY here): the lookup runs as the
        // OWNER principal — an anonymous market.get would be blind to
        // this node's own scoped listings (scoped means unseen), refusing
        // every legitimate scoped settlement. The owner may see its own
        // listing; the partner still cannot — scope admission for the
        // BUYER is checked separately below.
        const ownerPrincipal = (bus.status && bus.status().agentId) || busName(bus);
        let listing = null;
        try { listing = require('./market').get(inv.listingId, { agentId: ownerPrincipal }); } catch (e) { listing = null; }
        if (!listing) {
            sendRefusal('Listing not found', 'E_NO_LISTING');
            return;
        }
        if (inv.buyer !== principal) {
            sendRefusal('Invoice buyer does not match the sending node\'s vetted principal', 'E_BUYER_MISMATCH');
            return;
        }

        // Scope resolves OWNER-SIDE where the team registry lives
        // (pass-50 rule): a scoped listing settles only for its member set.
        if (listing.scope) {
            let visible = false;
            try {
                visible = !!require('./scope').canAccess({ scope: listing.scope }, principal);
            } catch (e) { visible = false; } // scope layer broken: fail-closed
            if (!visible) {
                sendRefusal('Scope denied', 'E_SCOPE');
                return;
            }
        }

        // Price integrity: the invoice must state the listing's own
        // price when the listing carries a numeric one (a partner cannot
        // claim a discount on the wire).
        if (typeof listing.price === 'number' && Number.isFinite(listing.price) && listing.price !== inv.price) {
            sendRefusal('Invoice price does not match the listing price', 'E_PRICE_MISMATCH');
            return;
        }

        // Record the claim (data crossing the boundary — frame §4: the
        // escrow note crosses as data; the owner's books are not touched).
        const record = {
            id: inv.settlementId,
            kind: 'mesh_settlement',
            role: 'owner-claim',
            listingId: inv.listingId,
            price: inv.price,
            buyer: principal,
            seller: typeof listing.seller === 'string' ? listing.seller : inv.seller,
            node: from,                 // provenance = the envelope, not the payload
            topic: inv.topic,
            memo: inv.memo,
            scope: listing.scope || null,
            status: 'recorded',
            settledAt: Date.now()
        };
        _settlements.set(record.id, record);
        _seenSettlements.add(record.id);
        // (round 50) An acceptance says the claim LANDED. Await the write and
        // refuse when it did not: the partner can then unwind, and an
        // unrecorded claim is never advertised as recorded.
        const persisted = await _persist();
        if (!persisted.persisted) {
            record.recordPersisted = false;
            sendRefusal('Claim could not be recorded durably (' + persisted.reason + ')', 'E_PERSIST');
            return;
        }

        bus.send(from, 'settle.record', {
            settlementId: record.id, accepted: true, record, from: busName(bus)
        }).catch(() => { /* best-effort */ });
    });

    // ---------- PARTNER side: the owner's acceptance/refusal ----------
    bus.onDispatch('settle.record', async (env) => {
        const payload = env && env.payload;
        if (!payload || typeof payload !== 'object' || typeof payload.settlementId !== 'string') return;
        const entry = pending.get(payload.settlementId);
        if (!entry) return; // unsolicited / late — drop
        // Sender binding (pass-51 rule): the record must come from the
        // node the invoice was addressed to.
        if (entry.node && env.from !== entry.node) return;
        clearTimeout(entry.timer);
        pending.delete(payload.settlementId);
        if (payload.accepted === true) {
            const received = payload.record;
            const verifiable = received && typeof received === 'object'
                && received.id === payload.settlementId;
            // (round 50) An acceptance with no matching record is not an
            // acceptance this node can hold up as evidence: the debit stands
            // and releasing the hold would make the loss final. Unwind and
            // say why, instead of resolving "settled" on an empty ack.
            if (!verifiable) {
                const unwound = _unwind({ settlementId: payload.settlementId, price: entry.price, buyer: entry.buyer });
                entry.resolve({ settled: false, reason: 'acceptance_without_record', code: 'E_NO_RECORD', unwound });
                return;
            }
            // Mirror the owner's claim locally (role flips — this node
            // was the settling party). Merge-only: a local record with
            // the same id wins, the wire never rewrites local history.
            let recordPersisted = true;
            if (!_settlements.has(payload.settlementId)) {
                _settlements.set(payload.settlementId, { ...received, role: 'partner-paid' });
                _seenSettlements.add(payload.settlementId);
                const mirror = await _persist();
                recordPersisted = mirror.persisted === true;
            }
            const released = _releaseHold(payload.settlementId);
            entry.resolve({
                settled: true,
                record: received,
                recordPersisted,
                holdReleased: released.ok === true,
                ...(released.ok ? {} : { releaseError: released })
            });
        } else {
            // Refused: unwind BEFORE resolving — money never rests on a no.
            const unwound = _unwind({ settlementId: payload.settlementId, price: entry.price, buyer: entry.buyer });
            entry.resolve({ settled: false, reason: (payload.reason || 'refused'), code: payload.code || null, unwound });
        }
    });

    // ---------- OWNER side: reconciliation query ----------
    bus.onDispatch('settle.query', (env) => {
        const from = env && env.from;
        const p = env && env.payload;
        if (!p || typeof p.settlementId !== 'string') return;
        if (!_isRegisteredPeer(bus, from)) return;
        const record = _settlements.get(p.settlementId) || null;
        // A query for a settlement we never recorded answers
        // { status: null } explicitly — the asker can stop retrying.
        bus.send(from, 'settle.status', {
            settlementId: p.settlementId, reqId: p.reqId || null,
            status: record ? record.status : null, from: busName(bus)
        }).catch(() => { /* best-effort */ });
    });

    // ---------- PARTNER side: query reply (sender-bound) ----------
    bus.onDispatch('settle.status', (env) => {
        const payload = env && env.payload;
        if (!payload || typeof payload !== 'object' || typeof payload.settlementId !== 'string') return;
        const entry = queryPending.get(pendingKey(bus, payload.reqId));
        if (!entry) return;
        if (entry.from && env.from !== entry.from) return;
        clearTimeout(entry.timer);
        queryPending.delete(pendingKey(bus, payload.reqId));
        entry.resolve({ asked: true, settlementId: payload.settlementId, status: payload.status || null });
    });

    return { installed: true, already: false };
}

// ---------- public API ----------

/**
 * Build an invoice (partner side). The settlementId is generated here;
 * price/buyer/seller come from the trade context. Memo bounded to 200.
 */
function makeInvoice({ listingId, price, buyer, seller, topic, memo }) {
    if (typeof listingId !== 'string' || listingId.length < 4 || listingId.length > 64) {
        throw new errors.VantError('settlement.makeInvoice: invalid listingId', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0 || price > MAX_PRICE) {
        throw new errors.VantError('settlement.makeInvoice: invalid price', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    if (typeof buyer !== 'string' || !AGENT_RE.test(buyer)) throw new errors.VantError('settlement.makeInvoice: invalid buyer', { code: errors.CODES.VAF_INPUT_INVALID });
    if (typeof seller !== 'string' || !AGENT_RE.test(seller)) throw new errors.VantError('settlement.makeInvoice: invalid seller', { code: errors.CODES.VAF_INPUT_INVALID });
    if (topic !== undefined && (typeof topic !== 'string' || topic.length > 100)) {
        throw new errors.VantError('settlement.makeInvoice: invalid topic', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    return {
        settlementId: 'stl_' + crypto.randomBytes(6).toString('hex'),
        listingId,
        price,
        buyer,
        seller,
        topic: topic || undefined,
        memo: typeof memo === 'string' ? memo.slice(0, 200) : undefined,
        ts: Date.now()
    };
}

/**
 * Partner side: settle a peer's listing — debit locally, present the
 * invoice, await the owner's acceptance. Resolves:
 *   { settled: true, record, recordPersisted, holdReleased } — owner recorded
 *       the claim; recordPersisted is false when the partner's mirror did not
 *       land, holdReleased is false (with releaseError) when the hold did not.
 *   { settled: false, reason, code?, unwound }   — refused, or an acceptance
 *       with no verifiable record (reason 'acceptance_without_record',
 *       code E_NO_RECORD). `unwound` is { refunded, released, complete,
 *       errors[] }, so a failed refund is never invisible.
 *   { settled: false, reason: 'timeout'|'send_failed: …', unwound } — unwound
 *
 * @param {object} bus - configured bus with the owner registered
 * @param {string} ownerNode - the listing owner's node name
 * @param {object} invoice - from makeInvoice()
 * @param {object} [opts] - { timeoutMs: 8000 }
 */
async function sendInvoice(bus, ownerNode, invoice, opts = {}) {
    if (!bus || typeof bus.send !== 'function') {
        throw new errors.VantError('settlement.sendInvoice: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    const inv = _validInvoice(invoice);
    if (!inv) throw new errors.VantError('settlement.sendInvoice: invalid invoice', { code: errors.CODES.VAF_INPUT_INVALID });
    const timeoutMs = Math.min(parseInt(opts.timeoutMs, 10) || DEFAULT_TIMEOUT_MS, 60000);

    if (!_installed.has(bus)) install(bus);

    const pending = _pendingFor(bus);

    // (round 54) PARTNER-side idempotency. Round 50 made the owner re-ack a
    // replay of a recorded settlementId; the partner still ran
    // _debitLocally again for the same id, so two identical sends moved the
    // buyer's spend twice while the owner held ONE claim (measured 12 -> 24).
    // A settlementId is unique per trade, so a record on this node (the
    // partner-paid mirror, or an owner-claim from when this node was the
    // owner) means the money has already been accounted: answer with it and
    // never debit again.
    const settledAlready = _settlements.get(inv.settlementId);
    if (settledAlready) {
        return { settled: true, record: settledAlready, duplicate: true, reason: 'already_settled' };
    }
    // A second send while the first is still on the wire must not debit
    // either: share the pending outcome instead of starting a parallel leg.
    const inFlight = pending.get(inv.settlementId);
    if (inFlight && inFlight.promise) {
        const outcome = await inFlight.promise;
        return { ...outcome, duplicate: true };
    }

    // Debit locally BEFORE the wire leg (the debit lives where the
    // budget lives). Sync section: check → spend → hold, no awaits.
    const debited = _debitLocally(inv);
    if (!debited.ok) {
        return { settled: false, reason: debited.error, code: debited.code };
    }

    let entry = null;
    const promise = new Promise((resolve) => {
        const timer = setTimeout(() => {
            pending.delete(inv.settlementId);
            const unwound = _unwind(inv); // money never hangs in flight
            resolve({ settled: false, reason: 'timeout', unwound });
        }, timeoutMs);
        entry = { resolve, timer, node: ownerNode, price: inv.price, buyer: inv.buyer };
        pending.set(inv.settlementId, entry);
        bus.send(ownerNode, 'settle.request', { invoice: inv }).catch((e) => {
            clearTimeout(timer);
            pending.delete(inv.settlementId);
            const unwound = _unwind(inv);
            resolve({ settled: false, reason: 'send_failed: ' + e.message, unwound });
        });
    });
    // Published after the executor ran (still the same tick), so a duplicate
    // arriving from another task can share it; a duplicate in the SAME tick
    // cannot exist (the debit section above holds no awaits).
    if (entry) entry.promise = promise;
    return await promise;
}

/**
 * Owner side (or any recorded view): ask a partner what became of a
 * settlement (reconciliation). Resolves { asked: true, status } |
 * { asked: false, reason }.
 */
async function requestStatus(bus, partnerNode, settlementId, opts = {}) {
    if (!bus || typeof bus.send !== 'function') {
        throw new errors.VantError('settlement.requestStatus: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    if (typeof settlementId !== 'string' || !SETTLEMENT_ID_RE.test(settlementId)) {
        return { asked: false, reason: 'invalid_settlement_id' };
    }
    const timeoutMs = Math.min(parseInt(opts.timeoutMs, 10) || DEFAULT_TIMEOUT_MS, 60000);
    const reqId = crypto.randomBytes(8).toString('hex');
    if (!_installed.has(bus)) install(bus);
    const queryPending = _queryPendingFor(bus);
    const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
            queryPending.delete(pendingKey(bus, reqId));
            resolve({ asked: false, reason: 'timeout' });
        }, timeoutMs);
        queryPending.set(pendingKey(bus, reqId), { resolve, timer, from: partnerNode });
        bus.send(partnerNode, 'settle.query', { settlementId, reqId }).catch((e) => {
            clearTimeout(timer);
            queryPending.delete(pendingKey(bus, reqId));
            resolve({ asked: false, reason: 'send_failed: ' + e.message });
        });
    });
    if (!result.asked) return { asked: false, reason: result.reason };
    return result;
}

/**
 * Local settlement records (the claims ledger). Both roles' records
 * live here (role: 'owner-claim' | 'partner-paid').
 */
function list() {
    _hydrate();
    return Array.from(_settlements.values())
        .sort((a, b) => (b.settledAt || 0) - (a.settledAt || 0));
}

function get(settlementId) {
    _hydrate();
    return _settlements.get(settlementId) || null;
}

/**
 * Counts for mesh-status: aggregates only — settlement memo/topic stay
 * local (scope protects content; the status surface carries counts).
 */
function status() {
    _hydrate();
    let recorded = 0, paid = 0;
    for (const s of _settlements.values()) {
        if (s.role === 'partner-paid') paid++;
        else recorded++;
    }
    let pendingCount = 0;
    _busRefs.forEach((bus) => {
        const m = _pendingByBus.get(bus);
        if (m) pendingCount += m.size;
    });
    return {
        count: _settlements.size,
        ownerClaims: recorded,
        partnerPaid: paid,
        pending: pendingCount
    };
}

// ==================== (#337, wave E) THE MARKET TAPE ====================

/**
 * (#337, wave E) tape(listingKey, opts) — price discovery for programs.
 *
 * A read-only export over settled claims, per listing key: the realized
 * trade count, the last-N realized prices (newest first), and a MEDIAN
 * published only above the guardrail (fewer than MIN_ENTRIES claims is
 * not evidence — a 2-number median is noise dressed as a price). No
 * settle write path is touched and no new trust is created: the claims
 * ledger IS the source of truth. Tenant-gated exactly like the publish-
 * only trail exports: a claim carrying a scope is excluded from the
 * stats UNLESS the named viewer passes that scope's canAccess gate.
 *
 * opts: { n?: 8 (window size, 1-32), viewerId?: string (scope gate) }
 */
function tape(listingKey, opts = {}) {
    _hydrate();
    if (!listingKey || typeof listingKey !== 'string') {
        return { error: 'listingKey required', code: 'E_TAPE_LISTING' };
    }
    const n = (Number.isFinite(opts.n) && opts.n >= 1 && opts.n <= 32) ? Math.floor(opts.n) : 8;
    const viewerId = typeof opts.viewerId === 'string' ? opts.viewerId : null;

    const visible = [];
    for (const s of _settlements.values()) {
        if (s.role !== 'owner-claim') continue;               // claims are the owner's books — partner-paid rows are the other side's copy
        if (String(s.listingId || '') !== listingKey) continue;
        if (s.scope) {
            try {
                if (!require('./scope').canAccess(s.scope, viewerId)) continue; // gated claims stay invisible
            } catch (e) { continue; }                          // gate failure is not a pass
        }
        if (typeof s.price === 'number' && Number.isFinite(s.price)) {
            visible.push({ price: s.price, settledAt: s.settledAt || null, settlementId: s.id, status: s.status });
        }
    }
    visible.sort((a, b) => (b.settledAt || 0) - (a.settledAt || 0));
    const window = visible.slice(0, n);

    // Median with a count guardrail: evidence is a LIST, not a rumor.
    const MIN_ENTRIES = 3;
    let median = null;
    if (window.length >= MIN_ENTRIES) {
        const sorted = visible.slice(0, Math.max(n, MIN_ENTRIES)).map((x) => x.price).sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        median = (sorted.length % 2 === 1) ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }

    return {
        listingKey,
        count: visible.length,
        window,
        median,
        medianWithheld: median === null,
        guardrail: median === null ? ('fewer than ' + MIN_ENTRIES + ' realized claims — a median below ' + MIN_ENTRIES + ' entries is noise dressed as a price') : null,
        mode: 'tape'                                    // read-only: no settle path rides this
    };
}

// ---------- tests/ops seams (the market/_resetHydration pattern) ----------

module.exports = {
    install,
    makeInvoice,
    sendInvoice,
    requestStatus,
    list,
    get,
    status,
    // (#337, wave E) the market tape — read-only price discovery
    tape,
    _persistNow: () => _persist(),
    _resetHydration: () => { _hydrated = false; },
    _stateFile: SETTLEMENT_STATE_FILE,
    // (wave E) Test seam: seed an owner-claim row the same shape the real
    // record path writes, without driving the mesh bus — the tape pins grade
    // the READ side, and the record/write side has its own suite.
    _seedTapeClaim: ({ listingId, price, buyer, scope, seller, settledAt }) => {
        if (!listingId || typeof listingId !== 'string' || typeof price !== 'number' || !Number.isFinite(price)) {
            return { ok: false, error: 'listingId + finite price required', code: 'VALIDATION_FAILED' };
        }
        const record = {
            id: 'claim_' + require('crypto').randomBytes(6).toString('hex'),
            kind: 'mesh_settlement',
            role: 'owner-claim',
            listingId,
            price,
            buyer: typeof buyer === 'string' ? buyer : 'seed-buyer',
            seller: typeof seller === 'string' ? seller : 'seed-seller',
            node: 'seed-node',
            topic: null,
            memo: null,
            scope: scope || null,
            status: 'recorded',
            settledAt: typeof settledAt === 'number' ? settledAt : Date.now()
        };
        _settlements.set(record.id, record);
        _seenSettlements.add(record.id);
        _persist();
        return { ok: true, id: record.id };
    },
    // (pass 99) Test seam: drop a claim from the live map WITHOUT clearing
    // its seen-set entry — models the hard-delete path that does not exist
    // yet, locking the tombstone-aware merge before the delete lands.
    _deleteForTest: (id) => { _settlements.delete(id); return true; },
    clearState: () => {
        // (round 14b) memory follows the disk verdict (see trust.clearState)
        const v = stateStore.clearVerdict(SETTLEMENT_STATE_FILE);
        if (!v.ok) return false;
        _settlements.clear();
        _seenSettlements.clear();
        _hydrated = true;
        return true;
    }
};
