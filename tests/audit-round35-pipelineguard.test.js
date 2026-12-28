#!/usr/bin/env node
/**
 * Audit round 35 pins - pipeline.run's capability gate must be total.
 *
 * lib/pipeline.js called `sandbox.can(capability)` directly. A throwing or
 * corrupt sandbox therefore escaped as an UNTYPED error out of every
 * pipeline.run handler (the door most modules go through), and the verdict
 * bypassed lib/gate.js (the untouched-stub safe default + whatever can()
 * consults behind it). It now asks the gate, whose check is total.
 *
 *   R35-P1  a sandbox whose can() THROWS yields a typed refusal naming
 *           'sandbox unavailable' (pre-fix: untyped Error escapes)
 *   R35-P2  an explicit deny keeps the SAME typed verdict/message
 *   R35-P3  an untouched stub still ALLOWS, with at most one advisory
 *   R35-P4  runtimeRun's diagnostic still reports the RAW verdict (round-29
 *           decision: it is a report, not the enforcing gate)
 */

'use strict';
// (T1205-VANT-Z1KKV) This suite pins the legacy untouched-stub advisory path.
process.env.VANT_GATE_STRICT = process.env.VANT_GATE_STRICT ?? '0';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const pipeline = require('../lib/pipeline');
const sandbox = require('../lib/sandbox');
const CODES = require('../lib/error').CODES;

const sb = sandbox.defaultSandbox;
const OP = async () => 'op-ran';

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

async function _codeOf(fn) {
    try {
        const value = await fn();
        return { ok: true, value };
    } catch (e) {
        return { ok: false, code: e && e.code, message: e && e.message, err: e };
    }
}

(async () => {
    // Snapshot the instance so each pin starts from the real default posture.
    const ORIG = {
        can: sb.can,
        explicitly: sb._explicitlyConfigured,
        caps: sb.capabilities
    };

    await check('R35-P1 a THROWING sandbox answers a typed refusal, not an untyped error', async () => {
        sb._explicitlyConfigured = true;
        sb.can = () => { throw new Error('sandbox corrupt'); };
        try {
            const r = await _codeOf(() =>
                pipeline.run({ name: 'r35:throw', operation: 'write' }, OP, { mode: pipeline.PRIVATE }));
            assert.strictEqual(r.ok, false, 'a throwing sandbox let the operation run');
            assert.strictEqual(r.code, CODES.CAPABILITY_NOT_ALLOWED,
                'the refusal code was ' + r.code + ' (message: ' + r.message + ')');
            assert.ok(/Pipeline blocked: canWrite denied/.test(r.message || ''),
                'the message lost its shape: ' + r.message);
            assert.ok(/sandbox unavailable: sandbox corrupt/.test(r.message || ''),
                'the refusal does not name the unavailable sandbox: ' + r.message);
        } finally {
            sb.can = ORIG.can;
            sb._explicitlyConfigured = ORIG.explicitly;
        }
    });

    await check('R35-P2 an explicit deny keeps the same typed verdict', async () => {
        sb._explicitlyConfigured = true;
        sb.capabilities = Object.assign({}, sb.capabilities, { canWrite: false });
        try {
            const r = await _codeOf(() =>
                pipeline.run({ name: 'r35:deny', operation: 'write' }, OP, { mode: pipeline.PRIVATE }));
            assert.strictEqual(r.ok, false, 'an explicit canWrite:false allowed the operation');
            assert.strictEqual(r.code, CODES.CAPABILITY_NOT_ALLOWED,
                'denied with ' + r.code);
            assert.strictEqual(r.message, 'Pipeline blocked: canWrite denied',
                'the deny message changed: ' + r.message);
        } finally {
            sb.capabilities = ORIG.caps;
            sb._explicitlyConfigured = ORIG.explicitly;
        }
    });

    await check('R35-P3 an untouched stub allows, with at most one advisory', async () => {
        sb.can = ORIG.can;
        sb.capabilities = ORIG.caps;
        sb._explicitlyConfigured = false;
        let advisories = 0;
        const realWarn = console.warn;
        console.warn = (...args) => {
            if (String(args[0] || '').includes('allowing by default')) advisories++;
            return realWarn.apply(console, args);
        };
        let r;
        try {
            r = await _codeOf(() =>
                pipeline.run({ name: 'r35:stock', operation: 'write' }, OP, { mode: pipeline.PRIVATE }));
        } finally {
            console.warn = realWarn;
        }
        assert.strictEqual(r.ok, true, 'an untouched stub refused the operation: ' + r.message);
        assert.strictEqual(r.value, 'op-ran', 'the operation body did not run');
        assert.ok(advisories <= 1,
            'the stock path printed ' + advisories + ' advisories (expected at most 1)');
    });

    await check('R35-P4 runtimeRun is still a REPORT: its raw sandbox verdict is unmigrated', () => {
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'pipeline.js'), 'utf8');
        assert.ok(/deliberately NOT migrated/.test(src),
            'the round-29 decision comment is gone');
        assert.ok(/_state\.layers\.sandbox\?\.can/.test(src),
            'runtimeRun no longer reports the sandbox layer\'s raw verdict');
        assert.ok(/function _sandboxVerdict/.test(src),
            'the enforcing gate helper is missing');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
