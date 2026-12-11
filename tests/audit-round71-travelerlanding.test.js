#!/usr/bin/env node
/**
 * Round 71 - the mesh landing acked `already: true` for a traveler it did not hold.
 *
 * `install(bus)`'s `traveler.land` handler asked `status(packet).seen` and
 * answered `{ landed: true, already: true }` on a yes. status() is a QUERY:
 *
 *   - it matches an id by its 12-char PREFIX (`bin/traveler.js`'s
 *     find-by-prefix lane needs that), so a row that merely shares the first
 *     twelve hex characters is not this traveler;
 *   - it never opens the retained body (`state/travelers/<id>.json`), so a
 *     landing whose body was removed or overwritten still read as complete.
 *
 * Measured on the pre-fix tree (round 71): a ledger row sharing only the
 * prefix acked `landed:true, already:true`, landed NO body and wrote NO row of
 * its own; a landing whose body had been deleted acked the same while
 * `loadById()` returned null. A packet that never crossed came back as landed
 * - a refusal read as success.
 *
 * The fix re-checks the EXACT id and re-verifies the retained body at its own
 * address; a row the node cannot show is a typed `E_TRAVELER_BODY` refusal.
 *
 * Discriminating (red on the pre-fix tree): T1 T2 T3.
 * Shape guard (new `verified` field, also red pre-fix by construction): T4b.
 * Controls (hold in BOTH trees): T4a (honest re-land stays idempotent),
 * T5 (a damaged ledger already refuses with E_TRAVELER_LEDGER), T6 (a stranger
 * peer is never acked), T7 (a fresh landing still lands and retains a body).
 *
 * Run: node tests/audit-round71-travelerlanding.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
process.env.VANT_GATE_QUIET = '1';
require('./scratch-brain').scratchBrain('r71land-' + Date.now().toString(36) + '-' + process.pid);

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
// The landing path is gated (read to ask, write to land). Pin the posture so
// the suite grades the landing verdict, not whatever a boot left behind.
if (sandbox.defaultSandbox && typeof sandbox.defaultSandbox.setCapabilities === 'function') {
    sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
}

const T = require(path.join(ROOT, 'lib', 'traveler'));

const results = { passed: 0, failed: 0 };
function check(name, cond, detail) {
    if (cond) { results.passed++; console.log('  \u2713 ' + name); }
    else { results.failed++; console.log('  \u2717 ' + name + (detail ? ': ' + detail : '')); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function checkThrows(name, fn) {
    try { fn(); check(name, false, 'it did not throw'); }
    catch (e) { check(name, true); return e; }
    return null;
}

const LEDGER = T._ledgerPath();
const BODY_DIR = path.join(path.dirname(LEDGER), 'travelers');
const bodyFile = (id) => path.join(BODY_DIR, id + '.json');

/** A crew-bus stand-in: the handler pair install() registers, plus a wire we
 *  can read. `nodes()` is the registered-peer list the handler consults. */
function fakeBus(peers) {
    const handlers = new Map();
    const sent = [];
    return {
        onDispatch(ev, fn) { handlers.set(ev, fn); },
        send(to, ev, payload) { sent.push({ to, ev, payload }); return Promise.resolve(); },
        nodes() { return (peers || []).map((n) => ({ name: n })); },
        dispatch(ev, env) { const h = handlers.get(ev); return h ? h(env) : undefined; },
        sent
    };
}

/** Hand `packet` to a peer as the wire would; returns the ack body. */
function deliver(packet, opts) {
    const o = opts || {};
    const bus = fakeBus(o.peers || ['peer-a']);
    T.install(bus);
    bus.dispatch('traveler.land', { from: o.from || 'peer-a', payload: { packet, reqId: o.reqId || 'rq' } });
    const ack = bus.sent.find((s) => s.ev === 'traveler.landed');
    return ack ? ack.payload : null;
}

function readLedger() { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); }
function mint(now, job) {
    return T.mint({ from: 'station-h', slots: { job }, now });
}

console.log('\n\ud83e\uddf3 THE MESH LANDING VERIFIES THE ROW IT CALLS ALREADY LANDED\n');

// ---- T1: index holds the exact id, the retained body is gone ---------------
{
    const p = mint(1700000000000, 'J-body-gone');
    T.persist(p);
    fs.rmSync(bodyFile(p.id));
    assert(!T.loadById(p.id), 'precondition: the body must be gone (loadById still returned it)');
    const ack = deliver(p, { reqId: 'rq1' });
    check('T1 a landing whose retained body is missing is NOT acked as already landed',
        ack && ack.landed === false && ack.code === 'E_TRAVELER_BODY', JSON.stringify(ack));
    check('T1 ...and the ack never claims already/seated success for it',
        ack && !ack.already, JSON.stringify(ack));
}

// ---- T2: a ledger row that only SHARES the 12-char prefix -----------------
{
    const p = mint(1700000000001, 'J-prefix-only');
    const ledger = readLedger();
    ledger.travelers.push({ id: p.id.slice(0, 12) + 'deadbeef', tr: p.tr, from: 'ghost-row', seq: p.seq, ts: Date.now() });
    fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 2));
    const ack = deliver(p, { reqId: 'rq2' });
    check('T2 a row matching only the id PREFIX is not this traveler',
        ack && ack.landed === true && !ack.already, JSON.stringify(ack));
    check('T2 ...so the landing actually appends the exact row',
        readLedger().travelers.some((r) => r.id === p.id), 'no exact row was written');
    check('T2 ...and the landing actually retains the body',
        fs.existsSync(bodyFile(p.id)), 'the body was never written');
}

// ---- T3: index holds the id, the retained body is a DIFFERENT traveler ----
{
    const p = mint(1700000000002, 'J-body-swapped');
    T.persist(p);
    const other = mint(1700000000999, 'J-other-job');
    fs.writeFileSync(bodyFile(p.id), JSON.stringify(other, null, 2));
    const ack = deliver(p, { reqId: 'rq3' });
    check('T3 a retained body that does not verify at the id is a typed refusal',
        ack && ack.landed === false && ack.code === 'E_TRAVELER_BODY' && !ack.already, JSON.stringify(ack));
    check('T3 ...and the refusal says why (retained body wording, not a shape refusal)',
        ack && /retained body/i.test(String(ack.error || '')), JSON.stringify(ack));
}

// ---- T4a CONTROL: an honestly landed packet stays idempotent --------------
{
    const p = mint(1700000000003, 'J-reland');
    T.persist(p);
    const ack = deliver(p, { reqId: 'rq4' });
    check('T4a CONTROL an already-landed packet is still acked already (idempotent, both trees)',
        ack && ack.landed === true && ack.already === true && ack.id === p.id,
        JSON.stringify(ack));
    check('T4b (shape guard) the idempotent ack names the verification it performed',
        ack && ack.verified === true, JSON.stringify(ack));
}

// ---- T5 CONTROL: a damaged ledger already refused, never an empty read ----
{
    const bytes = fs.readFileSync(LEDGER, 'utf8');
    const DAMAGED = '{"kind":"vant-protocol-state","travelers":[{"id":"dead';
    fs.writeFileSync(LEDGER, DAMAGED);
    const p = mint(1700000000004, 'J-damaged-ledger');
    const ack = deliver(p, { reqId: 'rq5' });
    check('T5 CONTROL a damaged ledger refuses the landing with E_TRAVELER_LEDGER',
        ack && ack.landed === false && ack.code === 'E_TRAVELER_LEDGER', JSON.stringify(ack));
    check('T5 CONTROL ...and its bytes are never rewritten',
        fs.readFileSync(LEDGER, 'utf8') === DAMAGED, 'the damaged ledger was overwritten');
    fs.writeFileSync(LEDGER, bytes);
}

// ---- T6 CONTROL: an unregistered origin is never acked --------------------
{
    const p = mint(1700000000005, 'J-stranger');
    const ack = deliver(p, { from: 'peer-a', peers: ['peer-b'], reqId: 'rq6' });
    check('T6 CONTROL an unregistered peer gets no ack and no landing',
        ack === null && !readLedger().travelers.some((r) => r.id === p.id), JSON.stringify(ack));
}

// ---- T7 CONTROL: the fresh landing path is untouched ----------------------
{
    const p = mint(1700000000006, 'J-fresh');
    const ack = deliver(p, { reqId: 'rq7' });
    check('T7 CONTROL a fresh traveler still lands, keeps a body and is loadable',
        ack && ack.landed === true && !ack.already
        && fs.existsSync(bodyFile(p.id)) && Boolean(T.loadById(p.id)), JSON.stringify(ack));
}

console.log('\n' + (results.failed === 0 ? '\u2705' : '\u274c') + ' ' + results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed === 0 ? 0 : 1);

// keep checkThrows referenced for future pins without tripping lint
void checkThrows;
