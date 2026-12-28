#!/usr/bin/env node
/**
 * T1208-VANT-X8Q9G — doctor strict policy rows for default-strict gate and
 * model provenance, plus the known-gaps row-count floor after one row closes.
 *
 * Gate default deny and strict model provenance make the unset posture the
 * safe posture: `VANT_GATE_STRICT` and `VANT_MODEL_GATEWAY_REQUIRED` unset are
 * `ok`, explicit `0`/`false` is the legacy opt-out warning, and a malformed
 * value fails closed. A known-gaps page with at least one row is `ok`; zero
 * rows warns and an absent page stays `unknown`.
 *
 *   S1 gate-strict unset/1/true are ok, 0/false warn, malformed fail
 *   S2 model-gateway unset/1/true are ok, 0/false warn, malformed fail
 *   S3 missing strict facts keep both rows unknown
 *   S4 known-gaps page: 1 row ok, 0 rows warn, absent unknown
 *
 * Run: node tests/known-gap-default-strict-doctor.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const doctor = require(path.join(ROOT, 'lib', 'doctor-security.js'));

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function facts() {
    return {
        bind: '127.0.0.1',
        cert: null,
        plaintextOptIn: false,
        auth: { keyed: true, source: 'VANT_AUTH_KEY' },
        files: {
            '.env': { present: true, mode: 0o600, hasSecret: true },
            'config.ini': { present: true, mode: 0o600, hasSecret: false }
        },
        operatorScopes: ['read', 'write'],
        audit: { valid: true, hashed: 10, unverified: 0, tampered: false, brokenTotal: 0 },
        anchor: { present: true, seq: 10, verified: true },
        sandbox: { source: 'config', enforcing: true, capabilities: { canWrite: true } },
        brainEncryption: { enabled: true, keyPresent: true, sealed: true, sampled: 'models/private/vant/identity.md' },
        uncapped: {},
        crew: { mode: 'required', peers: 0 },
        brainHistory: { ok: true, configured: true, required: true, checked: 1 },
        strict: { auditHead: '1', gate: undefined, memory: '1', modelGateway: undefined },
        knownGaps: { present: true, rows: 4 }
    };
}

const row = (rows, id) => rows.find((r) => r.id === id);

console.log('\n🩺 DEFAULT-STRICT DOCTOR ROWS (T1208-VANT-X8Q9G)\n');

pin('S1 gate-strict: unset/1/true ok, 0/false warn, malformed fail', () => {
    for (const value of [undefined, '1', 'true', ' TRUE ']) {
        const f = facts();
        f.strict.gate = value;
        const r = row(doctor.evaluate(f), 'gate-strict');
        assert.strictEqual(r.status, 'ok', String(value) + ': ' + JSON.stringify(r));
    }
    for (const value of ['0', 'false', ' FALSE ']) {
        const f = facts();
        f.strict.gate = value;
        const r = row(doctor.evaluate(f), 'gate-strict');
        assert.strictEqual(r.status, 'warn', String(value) + ': ' + JSON.stringify(r));
        assert.ok(/disabled/.test(r.detail) && /default strict/.test(r.remedy), JSON.stringify(r));
    }
    for (const value of ['yes', '2', '', 1]) {
        const f = facts();
        f.strict.gate = value;
        const r = row(doctor.evaluate(f), 'gate-strict');
        assert.strictEqual(r.status, 'fail', String(value) + ': ' + JSON.stringify(r));
        assert.ok(/fails closed/.test(r.detail), JSON.stringify(r));
    }
});

pin('S2 model-gateway: unset/1/true ok, 0/false warn, malformed fail', () => {
    for (const value of [undefined, '1', 'true', ' TRUE ']) {
        const f = facts();
        f.strict.modelGateway = value;
        const r = row(doctor.evaluate(f), 'model-gateway');
        assert.strictEqual(r.status, 'ok', String(value) + ': ' + JSON.stringify(r));
    }
    for (const value of ['0', 'false', ' FALSE ']) {
        const f = facts();
        f.strict.modelGateway = value;
        const r = row(doctor.evaluate(f), 'model-gateway');
        assert.strictEqual(r.status, 'warn', String(value) + ': ' + JSON.stringify(r));
        assert.ok(/disabled/.test(r.detail) && /default strict/.test(r.remedy), JSON.stringify(r));
    }
    for (const value of ['yes', '2', '', 1]) {
        const f = facts();
        f.strict.modelGateway = value;
        const r = row(doctor.evaluate(f), 'model-gateway');
        assert.strictEqual(r.status, 'fail', String(value) + ': ' + JSON.stringify(r));
        assert.ok(/fails closed/.test(r.detail), JSON.stringify(r));
    }
});

pin('S3 missing strict facts keep both rows unknown', () => {
    const f = facts();
    delete f.strict;
    const rows = doctor.evaluate(f);
    assert.strictEqual(row(rows, 'gate-strict').status, 'unknown');
    assert.strictEqual(row(rows, 'model-gateway').status, 'unknown');
});

pin('S4 known-gaps page: 1 row ok, 0 rows warn, absent unknown', () => {
    const one = facts();
    one.knownGaps = { present: true, rows: 1 };
    assert.strictEqual(row(doctor.evaluate(one), 'known-gaps-page').status, 'ok');
    const zero = facts();
    zero.knownGaps = { present: true, rows: 0 };
    assert.strictEqual(row(doctor.evaluate(zero), 'known-gaps-page').status, 'warn');
    const gone = facts();
    gone.knownGaps = { present: false, rows: 0 };
    assert.strictEqual(row(doctor.evaluate(gone), 'known-gaps-page').status, 'unknown');
});

console.log(`\n=== known-gap-default-strict-doctor: ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed > 0 ? 1 : 0);
