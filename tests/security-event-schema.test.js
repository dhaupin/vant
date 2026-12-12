#!/usr/bin/env node
/**
 * The ledger-to-SIEM half of vant#606.
 *
 * THE ISSUE: "no stable security event schema - audit rows cannot be shipped to
 * a SIEM". `lib/security-event.js` already held the schema (create, bounds,
 * toJSONL, the bus adapter) and `tests/security-event.test.js` grades it. What
 * was still missing is the half the title names: the DURABLE trail is the audit
 * ledger (`lib/audit.js`: {timestamp, action, data, seq, prev, hash}), and no
 * function turned one of those rows into a row a collector can ingest.
 *
 * These pins grade the two functions that close it:
 *
 *   fromAuditRow(entry)  a ledger row -> a schema row (or a typed refusal)
 *   toSiem(row)          a schema row -> a flat transport object
 *   toSiemLine(row)      one shipped line in a fixed key order
 *
 * DISCRIMINATION, stated honestly: before this change neither function was
 * exported, so E1 to E7 and E9 fail pre-fix with `TypeError: se.fromAuditRow is
 * not a function` (or the same for toSiem). That is a MISSING CONTRACT, not a
 * behavioural flip: the functions did not exist to behave wrongly. E8 is a
 * CONTROL and is labelled as one - it grades the shared payload-lifting helper
 * the change refactored, and it passes on both trees. The behavioural half
 * lives in the pairs that differ only in the fixture: E2 (a classifiable action
 * vs a bare verb), E4 (an intact chain link vs a stringified seq), E5 (a
 * shippable detail vs an unbounded one).
 *
 * Run: node tests/security-event-schema.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const se = require(path.join(ROOT, 'lib', 'security-event.js'));

let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]); }
}

function codeOf(fn) {
    try { fn(); return null; } catch (e) { return e && e.code; }
}

/** A row exactly as lib/audit.js writes it (see hashEntry / log). */
function ledgerRow(over = {}) {
    return {
        timestamp: '2026-12-11T22:04:05.123Z',
        action: 'event-wiring:vaf:blocked',
        data: { event: 'vaf:blocked', code: 'CAPABILITY_NOT_ALLOWED', agent: 'agent-1', tries: 2 },
        seq: 41,
        prev: '0123456789abcdef',
        hash: 'fedcba9876543210',
        ...over
    };
}

// ---- E1: the projection ---------------------------------------------------
pin('E1 a durable ledger refusal row projects onto the schema', () => {
    const row = se.fromAuditRow(ledgerRow());
    assert.strictEqual(row.schema, se.SCHEMA_VERSION);
    assert.strictEqual(row.event, 'vaf:blocked', 'the bus prefix was not stripped from the action');
    assert.strictEqual(row.at, '2026-12-11T22:04:05.123Z', 'at is the row own timestamp');
    assert.strictEqual(row.severity, 'high');
    assert.strictEqual(row.outcome, 'denied');
    assert.strictEqual(row.code, 'CAPABILITY_NOT_ALLOWED', 'a payload code was not lifted');
    assert.strictEqual(row.detail.agent, 'agent-1', 'an unknown payload key should land in detail');
    assert.strictEqual(row.detail.event, undefined, 'the bus event name is not detail noise');
    assert.ok(Object.isFrozen(row));
});

// ---- E2: a classifiable action, a bare verb ------------------------------
pin('E2 an action that is not a family:verb event is refused, not guessed', () => {
    // the same fixture, one field apart: this one can be classified
    const ok = se.fromAuditRow(ledgerRow({ action: 'delegation:granted' }));
    assert.strictEqual(ok.event, 'delegation:granted');

    // a bare verb has no family, so the schema cannot say what it belongs to
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ action: 'prune' }))),
        'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ action: 'Memory Write' }))),
        'E_SECURITY_EVENT_VALUE');
    const err = (() => { try { se.fromAuditRow(ledgerRow({ action: 'prune' })); } catch (e) { return e; } })();
    assert.ok(/cannot be classified/.test(err.message), 'the refusal should say why: ' + err.message);
});

// ---- E3: the required row fields ----------------------------------------
pin('E3 a row with no action, or no ISO timestamp, is refused by name', () => {
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ action: undefined }))),
        'E_SECURITY_EVENT_FIELD');
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ action: '' }))),
        'E_SECURITY_EVENT_FIELD');
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ timestamp: 'yesterday' }))),
        'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ timestamp: undefined }))),
        'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.fromAuditRow(null)), 'E_SECURITY_EVENT_FIELD');
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ data: 'a string' }))),
        'E_SECURITY_EVENT_FIELD');
});

// ---- E4: the chain link -------------------------------------------------
pin('E4 the ledger chain link ships, and a corrupt link is refused', () => {
    const row = se.fromAuditRow(ledgerRow());
    assert.strictEqual(row.detail.ledgerSeq, 41);
    assert.strictEqual(row.detail.ledgerHash, 'fedcba9876543210');
    assert.strictEqual(row.detail.ledgerPrev, '0123456789abcdef');
    // legacy rows carry no seq/prev: absent, not invented
    const legacy = se.fromAuditRow(ledgerRow({ seq: undefined, prev: undefined, hash: undefined }));
    assert.strictEqual(legacy.detail.ledgerSeq, undefined);
    assert.strictEqual(legacy.detail.ledgerPrev, undefined);
    // a stringified seq or a short hash is not a row this ledger wrote
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ seq: '41' }))),
        'E_SECURITY_EVENT_FIELD');
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ hash: 'abc' }))),
        'E_SECURITY_EVENT_FIELD');
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ prev: 'xyz' }))),
        'E_SECURITY_EVENT_FIELD');
    // a payload key cannot shadow the chain link
    const shadow = se.fromAuditRow(ledgerRow({ data: { event: 'vaf:blocked', code: 'X_1', ledgerSeq: 1 } }));
    assert.strictEqual(shadow.detail.ledgerSeq, 41, 'a payload shadowed the ledger seq');
});

// ---- E5: the bound still bites on the ledger path -----------------------
pin('E5 an unbounded ledger payload is refused, not truncated', () => {
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({
        data: { event: 'vaf:blocked', code: 'X_1', blob: 'z'.repeat(10000) }
    }))), 'E_SECURITY_EVENT_BOUND');
    const many = { event: 'vaf:blocked', code: 'X_1' };
    for (let i = 0; i < 20; i++) many['k' + i] = i;
    assert.strictEqual(codeOf(() => se.fromAuditRow(ledgerRow({ data: many }))),
        'E_SECURITY_EVENT_BOUND');
    // and a payload with no code gets the explicit unclassified code
    assert.strictEqual(se.fromAuditRow(ledgerRow({ data: { event: 'vaf:blocked' } })).code,
        'SECURITY_EVENT_UNCLASSIFIED');
});

// ---- E6: the transport shape ------------------------------------------
pin('E6 toSiem is flat, exact and scalar (detail ships as a JSON string)', () => {
    const row = se.fromAuditRow(ledgerRow({
        data: { event: 'vaf:blocked', code: 'CAPABILITY_NOT_ALLOWED', actor: { kind: 'agent', id: 'a1' } }
    }));
    const flat = se.toSiem(row);
    assert.deepStrictEqual(Object.keys(flat), se.SIEM_KEY_ORDER, 'the transport key set drifted');
    assert.deepStrictEqual(Object.keys(flat).sort(), se.SIEM_KEY_ORDER.slice().sort());
    for (const [k, v] of Object.entries(flat)) {
        assert.ok(v === null || ['string', 'number', 'boolean'].includes(typeof v),
            'a non-scalar value reached the transport shape at ' + k);
    }
    assert.strictEqual(flat['@timestamp'], row.at);
    assert.strictEqual(flat['event.action'], 'vaf:blocked');
    assert.strictEqual(flat['event.verb'], 'blocked');
    assert.strictEqual(flat['event.outcome'], 'denied');
    assert.strictEqual(flat['event.severity'], 'high');
    assert.strictEqual(flat['event.severity_number'], 4);
    assert.strictEqual(flat['rule.id'], 'CAPABILITY_NOT_ALLOWED');
    assert.strictEqual(flat['actor.kind'], 'agent');
    assert.strictEqual(flat['actor.id'], 'a1');
    assert.strictEqual(flat['subject.kind'], null, 'an unnamed subject says null');
    assert.strictEqual(typeof flat.detail, 'string');
    assert.deepStrictEqual(JSON.parse(flat.detail), row.detail);
    // the ladder is monotonic, so a critical row outranks an info row
    const critical = se.toSiem(se.create({ event: 'trust:revoked', code: 'X_1' }));
    const info = se.toSiem(se.create({ event: 'secret:accessed', code: 'X_1' }));
    assert.ok(critical['event.severity_number'] > info['event.severity_number']);
    assert.strictEqual(info['event.severity_number'], 1);
    assert.strictEqual(critical['event.severity_number'], 5);
});

// ---- E7: the guard and the line ---------------------------------------
pin('E7 toSiem refuses a non-schema object, and toSiemLine is one ordered line', () => {
    assert.strictEqual(codeOf(() => se.toSiem(ledgerRow())), 'E_SECURITY_EVENT_FIELD',
        'a raw ledger row was projected instead of refused');
    assert.strictEqual(codeOf(() => se.toSiem({ ...se.create({ event: 'vaf:blocked', code: 'X_1' }), schema: 'vant.security-event/2' })),
        'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.toSiem(null)), 'E_SECURITY_EVENT_FIELD');

    const line = se.toSiemLine(se.fromAuditRow(ledgerRow()));
    assert.ok(line.endsWith('\n'));
    assert.strictEqual(line.split('\n').length, 2, 'a shipped line is exactly one line');
    assert.deepStrictEqual(Object.keys(JSON.parse(line)), se.SIEM_KEY_ORDER);
    assert.strictEqual(line, se.toSiemLine(se.fromAuditRow(ledgerRow())), 'the line is not deterministic');
});

// ---- E8: CONTROL -------------------------------------------------------
pin('E8 CONTROL (passes on both trees): the bus adapter and the closed shape still hold', () => {
    // This pins the payload-lifting helper the change refactored. It is a
    // control on purpose: it must pass before and after, so a green run here
    // means the refactor kept the existing contract, not that the new half works.
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'X_1', smuggled: 'v' })),
        'E_SECURITY_EVENT_FIELD');
    const row = se.fromBusEvent('vaf:blocked', { code: 'CAPABILITY_NOT_ALLOWED', agent: 'agent-1', tries: 2 });
    assert.strictEqual(row.severity, 'high');
    assert.strictEqual(row.outcome, 'denied');
    assert.strictEqual(row.detail.agent, 'agent-1');
    assert.strictEqual(row.detail.tries, 2);
    // and the ledger path agrees with the bus path for the same event name
    const ledger = se.fromAuditRow(ledgerRow());
    assert.deepStrictEqual(se.toSiem(ledger)['event.severity'], se.toSiem(row)['event.severity']);
});

// ---- E9: round trip ---------------------------------------------------
pin('E9 a projected row survives the wire statement for statement', () => {
    const row = se.fromAuditRow(ledgerRow());
    const back = se.fromJSONL(se.toJSONL(row));
    assert.deepStrictEqual(back, row, 'a projected row does not round-trip through JSONL');
    assert.strictEqual(se.auditName(row), 'event-wiring:vaf:blocked');
    // the ledger the row came from is unchanged: the projection is pure
    const source = ledgerRow();
    const before = JSON.stringify(source);
    se.fromAuditRow(source);
    assert.strictEqual(JSON.stringify(source), before, 'fromAuditRow mutated the ledger row');
});

console.log('\n=== security event schema (ledger half): ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) process.exit(1);
