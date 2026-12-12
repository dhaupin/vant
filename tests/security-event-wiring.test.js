#!/usr/bin/env node
/**
 * The wiring half of vant#606: every durable bus write is a security event.
 *
 * BEFORE this change `lib/event-wiring.js` wrote
 * `audit.log('event-wiring:' + name, { event: name, ...payload })`: a row with
 * no schema id, no severity, no outcome, no code, no actor and a detail of
 * whatever shape the emitter passed. The census in tests/security-event.test.js
 * reported all 13 emitters as GAPS for that one reason. These pins grade the
 * boundary that closed it.
 *
 * DISCRIMINATION, stated plainly: before the change `lib/event-wiring.js` had
 * no `require('./security-event')` and no adapter call, so W1, W2, W3, W5 and W7
 * fail with "the ledger row carries no schema id" rather than with a subtle
 * value difference. That is a missing contract, not a behavioural flip. The
 * behavioural pairs are W3 (a rich payload is flattened instead of refused) and
 * W4 (a payload that cannot ship writes the REFUSAL row instead of an unbounded
 * one), and W6 is the labelled control: a reaction with no ledger writer must
 * stay silent, not throw into the emitter.
 *
 * THE LEDGER IS A STUB. This file replaces `lib/audit.js` in the require cache
 * before it requires the wiring, so a pin never writes the operator's ledger and
 * never needs a brain. The stub records `(name, data)` and nothing else.
 *
 * Run: node tests/security-event-wiring.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]); }
}

// ---- the ledger stub, installed BEFORE the wiring loads -------------------
const AUDIT_PATH = require.resolve(path.join(ROOT, 'lib', 'audit.js'));
const calls = [];

require.cache[AUDIT_PATH] = {
    id: AUDIT_PATH,
    filename: AUDIT_PATH,
    loaded: true,
    exports: {
        log(name, data) { calls.push({ name, data }); return { name, data }; }
    }
};

const se = require(path.join(ROOT, 'lib', 'security-event.js'));
const bus = require(path.join(ROOT, 'lib', 'event.js'));
const wiring = require(path.join(ROOT, 'lib', 'event-wiring.js'));

function lastCall() {
    return calls[calls.length - 1];
}

function emit(name, data) {
    calls.length = 0;
    bus.emit(name, data);
    return lastCall();
}

// ---- W1: a denial writes a real schema row --------------------------------
pin('W1 a denial writes a vant.security-event/1 row, not a bare payload', () => {
    const call = emit('vaf:blocked', {
        code: 'CAPABILITY_NOT_ALLOWED',
        agent: 'agent-1',
        path: 'models/private/vant/identity.md'
    });
    assert.ok(call, 'the emitter wrote nothing');
    assert.strictEqual(call.name, 'event-wiring:vaf:blocked', 'the ledger action drifted: ' + call.name);
    assert.strictEqual(call.data.schema, se.SCHEMA_VERSION, 'the ledger row carries no schema id');
    assert.strictEqual(call.data.event, 'vaf:blocked');
    assert.strictEqual(call.data.severity, 'high');
    assert.strictEqual(call.data.outcome, 'denied');
    assert.strictEqual(call.data.code, 'CAPABILITY_NOT_ALLOWED');
    assert.ok(!Number.isNaN(Date.parse(call.data.at)), 'the row has no ISO instant: ' + call.data.at);
    assert.strictEqual(call.data.detail.agent, 'agent-1');
    // and it re-validates as a ledger row, which is how a projection reads it
    const projected = se.fromAuditRow({ timestamp: call.data.at, action: call.name, data: call.data });
    assert.strictEqual(projected.event, 'vaf:blocked');
    assert.strictEqual(projected.code, 'CAPABILITY_NOT_ALLOWED');
});

// ---- W2: the payload keys a caller reads are still there ------------------
pin('W2 the payload keys a caller reads keep their place beside the row fields', () => {
    const call = emit('storage:error', { path: 'models/state.json', tries: 2, fatal: false });
    assert.strictEqual(call.data.schema, se.SCHEMA_VERSION);
    assert.strictEqual(call.data.path, 'models/state.json', 'a payload key moved out of the row');
    assert.strictEqual(call.data.tries, 2);
    assert.strictEqual(call.data.fatal, false);
    // ...and the shippable copy holds them too, so a projection loses nothing
    assert.strictEqual(call.data.detail.path, 'models/state.json');
    // a schema-owned key comes from the ROW, never from the payload
    assert.strictEqual(call.data.code, 'SECURITY_EVENT_UNCLASSIFIED');
});

// ---- W3: a rich payload is flattened, not refused -------------------------
pin('W3 an object or Error payload value is flattened to a bounded string', () => {
    const err = emit('storage:error', { error: new Error('ENOSPC: no space left on device') });
    assert.strictEqual(err.data.schema, se.SCHEMA_VERSION, 'the row is not a schema row');
    assert.strictEqual(err.data.error, 'ENOSPC: no space left on device', 'an Error did not become its message');
    assert.strictEqual(err.data.detail.error, 'ENOSPC: no space left on device');

    const obj = emit('vaf:blocked', { code: 'X_1', context: { agent: 'a1', depth: 3 } });
    assert.strictEqual(obj.data.context, '{"agent":"a1","depth":3}', 'an object payload was not flattened');

    const long = emit('vaf:blocked', { code: 'X_1', context: { blob: 'z'.repeat(500) } });
    assert.ok(long.data.context.length <= se.BOUNDS.MAX_DETAIL_STRING + 3,
        'a flattened value grew past the detail bound: ' + long.data.context.length);
    assert.ok(long.data.context.endsWith('...'), 'a truncated value must say it was truncated');
});

// ---- W4: a payload that cannot ship writes the refusal row ---------------
pin('W4 an unshippable payload writes SECURITY_EVENT_PAYLOAD_REFUSED, never a partial row', () => {
    const call = emit('vaf:blocked', { code: 'X_1', note: 'n'.repeat(400) });
    assert.ok(call, 'the refusal was dropped entirely');
    assert.strictEqual(call.name, 'event-wiring:vaf:blocked');
    assert.strictEqual(call.data.schema, se.SCHEMA_VERSION);
    assert.strictEqual(call.data.code, 'SECURITY_EVENT_PAYLOAD_REFUSED');
    assert.strictEqual(call.data.detail.refused, 'E_SECURITY_EVENT_BOUND', 'the schema code is not named');
    assert.ok(!String(JSON.stringify(call.data)).includes('n'.repeat(300)),
        'the unshippable value rode into the ledger anyway');
    // the refusal re-validates like any other row
    const projected = se.fromAuditRow({ timestamp: call.data.at, action: call.name, data: call.data });
    assert.strictEqual(projected.code, 'SECURITY_EVENT_PAYLOAD_REFUSED');
});

// ---- W5: every wired emitter, not only the denial class -------------------
pin('W5 every wired emitter writes a row a projection can classify', () => {
    const names = wiring.listWired().map(w => w.event);
    assert.ok(names.length >= 12, 'the wired list is too small: ' + names.join(','));
    const bad = [];
    for (const name of names) {
        const call = emit(name, { code: 'X_1', note: 'probe' });
        if (!call || !call.data || call.data.schema !== se.SCHEMA_VERSION) { bad.push(name + ': no row'); continue; }
        try {
            se.fromAuditRow({ timestamp: call.data.at, action: call.name, data: call.data });
        } catch (e) {
            bad.push(name + ': ' + (e && e.code));
        }
    }
    assert.deepStrictEqual(bad, [], 'emitters that cannot be projected: ' + bad.join('; '));
});

// ---- W6: CONTROL - a missing ledger writer is not a new failure -----------
pin('W6 CONTROL: with no ledger writer installed the handler stays silent', () => {
    const before = calls.length;
    const real = require.cache[AUDIT_PATH].exports;
    try {
        require.cache[AUDIT_PATH].exports = {};
        assert.doesNotThrow(() => bus.emit('vaf:blocked', { code: 'X_1' }),
            'a reaction threw into the emitter');
        assert.strictEqual(calls.length, before, 'the stub recorded a call with no writer');
    } finally {
        require.cache[AUDIT_PATH].exports = real;
    }
});

// ---- W7: the sync failure keeps its health record and gains a ledger row ---
pin('W7 a sync failure is durable AND still surfaces in health', () => {
    const call = emit('sync:push:failed', { reason: 'remote rejected', branch: 'axolotl' });
    assert.strictEqual(call.data.schema, se.SCHEMA_VERSION);
    assert.strictEqual(call.data.outcome, 'failed');
    assert.strictEqual(call.data.reason, 'remote rejected');
    const last = wiring.lastSyncFailure();
    assert.strictEqual(last.event, 'sync:push:failed');
    assert.ok(typeof last.at === 'number' && last.at > 0, 'the health record lost its instant');
});

// ---- W8: the wiring is idempotent and the census reads the same list ------
pin('W8 the wired list is stable across calls and names every emitter once', () => {
    const first = wiring.listWired();
    const second = wiring.listWired();
    assert.deepStrictEqual(second, first, 'the wired list changed between reads');
    const names = first.map(w => w.event);
    assert.strictEqual(new Set(names).size, names.length, 'a handler is registered twice: ' + names.join(','));
    assert.ok(wiring.isWired('vaf:blocked'));
    assert.strictEqual(wiring.isWired('not:a-real:event'), false);
});

console.log('\n=== security event wiring: ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) process.exit(1);
