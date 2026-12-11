#!/usr/bin/env node
/**
 * lib/security-event.js pins (vant#606).
 *
 * The issue: no stable security event schema, so audit rows cannot be shipped
 * to a SIEM. The durable security trail today is `lib/event-wiring.js`, which
 * writes `audit.log('event-wiring:' + name, { event: name, ...payload })`.
 *
 * The pins, in order:
 *
 *   S1  a minimal row carries every field, is FROZEN, and round-trips
 *   S2  the defaults are derived, not guessed (severity/outcome from the verb)
 *   S3  a missing `code` is refused - a refusal with no code cannot alert
 *   S4  an unknown field is refused (the shape is closed)
 *   S5  a bad vocabulary value is refused (severity, outcome, actor.kind, event)
 *   S6  the detail map is BOUNDED: 17 keys, a nested value, a 300-char string
 *       and a 2048-byte total are each refused, with the bound named
 *   S7  toJSONL is one line, fixed key order, and fromJSONL accepts it back
 *   S8  the emitter census is DERIVED from lib/event-wiring.js, and every
 *       emitter has a row - a new emitter fails, a removed one fails as stale
 *   S9  the audit name the ledger already uses is not re-invented
 *   S10 the adapter cannot launder an unbounded payload into a "shippable" row
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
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

// ---- the derived emitter surface (see S8) --------------------------------
/**
 * The emitters that reach the durable trail: every name `lib/event-wiring.js`
 * listens on, whether it appears as a `_wire('name'` call or inside an array
 * that a loop feeds to `_wire`. Derived from the real file on every run.
 */
function wiredEmitters() {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'event-wiring.js'), 'utf8');
    const names = new Set();
    for (const m of src.matchAll(/_wire\(\s*['"]([a-z0-9:._-]+)['"]/g)) names.add(m[1]);
    for (const m of src.matchAll(/const\s+[A-Z_]*EVENTS\s*=\s*\[([^\]]*)\]/g)) {
        for (const n of m[1].matchAll(/['"]([a-z0-9:._-]+)['"]/g)) names.add(n[1]);
    }
    for (const m of src.matchAll(/for\s*\(const\s+name\s+of\s*\[([^\]]*)\]/g)) {
        for (const n of m[1].matchAll(/['"]([a-z0-9:._-]+)['"]/g)) names.add(n[1]);
    }
    return [...names].sort();
}

/**
 * One row per emitter. `gap` names the schema fields the current writer cannot
 * fill; `conforms` means the emitter goes through `create()`/`fromBusEvent()`.
 * Today every emitter is a gap, and the reason is the SAME for all of them
 * because the writer is the same: `{ event: name, ...payload }` has no
 * severity, outcome, code, actor or correlation, and its detail is whatever the
 * emitter passed (unbounded). That uniformity is itself pinned in S8b.
 */
const CENSUS_REASON = 'written by event-wiring as {event, ...payload}: no severity/outcome/code/actor/correlation, and detail is unbounded';
const CENSUS = {
    'market:blocked': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'rls:denied': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'secret:accessed': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'secret:cleared': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'secret:denied': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'secret:set': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'stego:decoded': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'stego:encoded': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'storage:error': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'sync:push:failed': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'sync:pull:failed': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'trust:blocked': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] },
    'vaf:blocked': { status: 'gap', missing: ['severity', 'outcome', 'code', 'actor', 'correlation'] }
};

/** Grade a derived list against a table. Both directions are failures. */
function gradeCensus(emitters, table) {
    const problems = [];
    for (const name of emitters) {
        const row = table[name];
        if (!row) { problems.push('unclassified emitter: ' + name); continue; }
        if (!['gap', 'conforms'].includes(row.status)) problems.push(name + ': bad status ' + row.status);
        if (row.status === 'gap' && (!Array.isArray(row.missing) || row.missing.length === 0)) {
            problems.push(name + ': a gap must name what is missing');
        }
        for (const f of row.missing || []) {
            if (!se.FIELDS.includes(f)) problems.push(name + ': unknown schema field in gap list: ' + f);
        }
    }
    for (const name of Object.keys(table)) {
        if (!emitters.includes(name)) problems.push('stale census row (emitter is gone): ' + name);
    }
    return problems;
}

// ---- S1: a minimal row ---------------------------------------------------
pin('S1 a minimal row carries every field, is frozen, and round-trips', () => {
    const row = se.create({ event: 'vaf:blocked', code: 'CAPABILITY_NOT_ALLOWED' });
    assert.deepStrictEqual(Object.keys(row).sort(), se.FIELDS.slice().sort(), 'field set drifted');
    assert.strictEqual(row.schema, se.SCHEMA_VERSION);
    assert.ok(Object.isFrozen(row), 'the row is not frozen');
    assert.ok(Object.isFrozen(row.detail), 'detail is not frozen');
    assert.throws(() => { row.code = 'X'; }, 'a shipped row must not be mutable');
    const line = se.toJSONL(row);
    assert.ok(line.endsWith('\n'), 'a JSONL line ends with a newline');
    const back = se.fromJSONL(line);
    assert.deepStrictEqual(back, row, 'a shipped line does not parse back to the same row');
});

// ---- S2: derived defaults ------------------------------------------------
pin('S2 severity and outcome derive from the verb, not from a guess', () => {
    assert.strictEqual(se.create({ event: 'vaf:blocked', code: 'X_1' }).severity, 'high');
    assert.strictEqual(se.create({ event: 'vaf:blocked', code: 'X_1' }).outcome, 'denied');
    assert.strictEqual(se.create({ event: 'sync:push:failed', code: 'X_1' }).severity, 'medium');
    assert.strictEqual(se.create({ event: 'sync:push:failed', code: 'X_1' }).outcome, 'failed');
    assert.strictEqual(se.create({ event: 'secret:accessed', code: 'X_1' }).severity, 'info');
    // an unknown verb is not a quiet one
    assert.strictEqual(se.severityFor('weird:thing'), 'medium');
    // an explicit value wins over the derivation
    assert.strictEqual(se.create({ event: 'vaf:blocked', code: 'X_1', severity: 'low' }).severity, 'low');
    // the action defaults to the verb and is always present
    assert.strictEqual(se.create({ event: 'vaf:blocked', code: 'X_1' }).action, 'blocked');
});

// ---- S3: code is required ------------------------------------------------
pin('S3 a row with no code is refused (a refusal with no code cannot alert)', () => {
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked' })), 'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'not a code' })), 'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'lower_case' })), 'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 42 })), 'E_SECURITY_EVENT_VALUE');
});

// ---- S4: the shape is closed --------------------------------------------
pin('S4 an unknown field is refused, and schema is an input check', () => {
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'X_1', smuggled: 'v' })),
        'E_SECURITY_EVENT_FIELD');
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'X_1', schema: 'vant.security-event/2' })),
        'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(se.create({ event: 'vaf:blocked', code: 'X_1', schema: se.SCHEMA_VERSION }).schema,
        se.SCHEMA_VERSION);
    // an actor with a field the schema does not know is a refusal, not a drop
    assert.strictEqual(codeOf(() => se.create({
        event: 'vaf:blocked', code: 'X_1', actor: { kind: 'agent', id: 'a1', role: 'admin' }
    })), 'E_SECURITY_EVENT_FIELD');
});

// ---- S5: vocabulary ------------------------------------------------------
pin('S5 a value outside its vocabulary is refused', () => {
    assert.strictEqual(codeOf(() => se.create({ event: 'blocked', code: 'X_1' })), 'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.create({ event: 'VAF:blocked', code: 'X_1' })), 'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'X_1', severity: 'severe' })),
        'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'X_1', outcome: 'ok' })),
        'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.create({
        event: 'vaf:blocked', code: 'X_1', actor: { kind: 'robot', id: 'a1' }
    })), 'E_SECURITY_EVENT_VALUE');
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'X_1', at: 'yesterday' })),
        'E_SECURITY_EVENT_VALUE');
    // a principal is nullable on purpose: an unnamed actor says so
    assert.strictEqual(se.create({ event: 'vaf:blocked', code: 'X_1', actor: null }).actor, null);
});

// ---- S6: the bound -------------------------------------------------------
pin('S6 the detail map is bounded, and the bound names itself', () => {
    const many = {};
    for (let i = 0; i < 17; i++) many['k' + i] = i;
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'X_1', detail: many })),
        'E_SECURITY_EVENT_BOUND');
    assert.strictEqual(codeOf(() => se.create({
        event: 'vaf:blocked', code: 'X_1', detail: { nested: { a: 1 } }
    })), 'E_SECURITY_EVENT_BOUND');
    assert.strictEqual(codeOf(() => se.create({
        event: 'vaf:blocked', code: 'X_1', detail: { big: 'x'.repeat(300) }
    })), 'E_SECURITY_EVENT_BOUND');
    const bytes = {};
    for (let i = 0; i < 12; i++) bytes['k' + i] = 'y'.repeat(200);
    assert.strictEqual(codeOf(() => se.create({ event: 'vaf:blocked', code: 'X_1', detail: bytes })),
        'E_SECURITY_EVENT_BOUND');
    // the honest case passes and is frozen
    const ok = se.create({ event: 'vaf:blocked', code: 'X_1', detail: { path: 'a.md', tries: 3, ok: false } });
    assert.ok(Object.isFrozen(ok.detail));
    assert.strictEqual(ok.detail.tries, 3);
});

// ---- S7: the line --------------------------------------------------------
pin('S7 toJSONL is one line in a fixed key order, and never carries a newline', () => {
    const row = se.create({
        event: 'secret:denied', code: 'SECRET_DENIED',
        detail: { note: 'line one\nline two' }
    });
    const line = se.toJSONL(row);
    assert.strictEqual(line.split('\n').length, 2, 'the line must be exactly one newline-terminated line');
    const keys = JSON.parse(line).constructor === Object ? Object.keys(JSON.parse(line)) : [];
    assert.deepStrictEqual(keys, se.KEY_ORDER, 'key order is not the pinned order');
    assert.ok(line.indexOf('\\n') > -1, 'a newline in a value must be escaped, not literal');
    assert.ok(Buffer.byteLength(line) < 8192, 'a shipped line should stay small: ' + Buffer.byteLength(line));
});

// ---- S8: the census ------------------------------------------------------
pin('S8a the emitter census is derived from the real wiring, and every emitter has a row', () => {
    const emitters = wiredEmitters();
    assert.ok(emitters.length >= 12, 'the derivation found too few emitters: ' + emitters.join(','));
    const problems = gradeCensus(emitters, CENSUS);
    assert.deepStrictEqual(problems, [], 'census problems: ' + problems.join('; '));
});

pin('S8b every current emitter is a GAP for the same reason (one writer, one shape)', () => {
    // The uniformity is the finding: it is not 13 separate defects, it is the
    // one `{ event: name, ...payload }` writer lacking the schema fields.
    const emitters = wiredEmitters();
    for (const name of emitters) {
        assert.strictEqual(CENSUS[name].status, 'gap', name + ' claims to conform without a create() call');
        assert.deepStrictEqual(CENSUS[name].missing, ['severity', 'outcome', 'code', 'actor', 'correlation'],
            name + ' does not name the same missing set');
    }
    // and no emitter goes through the schema yet
    const wiring = fs.readFileSync(path.join(ROOT, 'lib', 'event-wiring.js'), 'utf8');
    assert.ok(!/security-event/.test(wiring),
        'event-wiring imports the schema now - move its rows to `conforms` in the SAME commit');
    assert.ok(/\{\s*event:\s*name,\s*\.\.\./.test(wiring),
        CENSUS_REASON + ' - the writer shape changed, so re-read it and update the census');
});

pin('S8c a new emitter fails the census until it gets a row', () => {
    const emitters = wiredEmitters();
    const problems = gradeCensus([...emitters, 'newfam:thing:blocked'], CENSUS);
    assert.deepStrictEqual(problems, ['unclassified emitter: newfam:thing:blocked'],
        'a new emitter slipped through: ' + problems.join('; '));
});

pin('S8d a removed emitter fails as a stale row', () => {
    const emitters = wiredEmitters();
    const problems = gradeCensus(emitters.filter(n => n !== 'vaf:blocked'), CENSUS);
    assert.deepStrictEqual(problems, ['stale census row (emitter is gone): vaf:blocked'],
        'a stale row survived: ' + problems.join('; '));
});

pin('S8e a gap with no named field is a rumour, not a row', () => {
    const table = { ...CENSUS, 'vaf:blocked': { status: 'gap', missing: [] } };
    const problems = gradeCensus(['vaf:blocked'], table);
    assert.ok(problems.some(p => /must name what is missing/.test(p)), 'an empty gap list passed: ' + problems.join('; '));
});

// ---- S9: the ledger name ------------------------------------------------
pin('S9 the audit name matches the literal lib/event-wiring.js already writes', () => {
    const row = se.create({ event: 'vaf:blocked', code: 'X_1' });
    assert.strictEqual(se.auditName(row), 'event-wiring:vaf:blocked');
    const wiring = fs.readFileSync(path.join(ROOT, 'lib', 'event-wiring.js'), 'utf8');
    assert.ok(wiring.includes("'event-wiring:' + name"),
        'the ledger name moved - update auditName() in the same commit');
    const data = se.auditData(row);
    assert.deepStrictEqual(Object.keys(data).sort(), se.FIELDS.filter(f => f !== 'schema').concat(['schema']).sort());
});

// ---- S10: the adapter refuses an unbounded payload ----------------------
pin('S10 the adapter cannot launder an unbounded payload into a shippable row', () => {
    const row = se.fromBusEvent('vaf:blocked', {
        code: 'CAPABILITY_NOT_ALLOWED',
        agent: 'agent-1',
        path: 'models/private/vant/identity.md',
        tries: 2
    }, { now: '2026-12-11T00:00:00.000Z' });
    assert.strictEqual(row.severity, 'high');
    assert.strictEqual(row.outcome, 'denied');
    assert.strictEqual(row.code, 'CAPABILITY_NOT_ALLOWED');
    assert.strictEqual(row.at, '2026-12-11T00:00:00.000Z');
    assert.strictEqual(row.detail.agent, 'agent-1', 'an unknown payload key should land in detail');
    // the honest limit: a payload that cannot ship is REFUSED, not truncated
    assert.strictEqual(codeOf(() => se.fromBusEvent('vaf:blocked', {
        code: 'X_1',
        blob: 'z'.repeat(10000)
    })), 'E_SECURITY_EVENT_BOUND');
    // and a payload with no code gets the explicit unclassified code, not ''
    assert.strictEqual(se.fromBusEvent('vaf:blocked', { reason: 'no code' }).code, 'SECURITY_EVENT_UNCLASSIFIED');
});

console.log('\n=== security event schema: ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) process.exit(1);
