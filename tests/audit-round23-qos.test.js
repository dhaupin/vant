#!/usr/bin/env node
/**
 * Audit round 23 pins - a circuit snapshot is DATA, not a promise.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round23-qos.test.js
 *
 *   R23-Q1  a circuit file containing `{}` (no `providers`) made
 *           `this._fullState.providers[key]` a TypeError out of every
 *           `network.fetch(..., {circuit:true})` caller.
 *   R23-Q2  `{"providers": null}` answered the same way.
 *   R23-Q3  a persisted row without `failures` made the backoff exponent NaN;
 *           `elapsed > NaN` is false for every elapsed time, so that origin
 *           stayed OPEN forever (isClosed answered false forever).
 *   R23-Q4  the same partial row could never OPEN on the write side either:
 *           `undefined + 1` is NaN and `NaN >= threshold` is false.
 *   R23-Q5  CONTROL: a healthy snapshot still trips at the threshold and
 *           resets on success (the policy is unchanged).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round23-qos');
const { CircuitBreaker } = require('../lib/qos');

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function fixture(name, content) {
    const dir = path.join(SCRATCH, name);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    if (content !== undefined) {
        fs.writeFileSync(path.join(dir, 'circuit.json'),
            typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    }
    return dir;
}

function breaker(dir, extra) {
    return new CircuitBreaker(Object.assign({
        mode: 'full',
        file: 'circuit.json',
        basePath: dir,
        threshold: 2,
        backoff: { base: 1000, max: 30000, multiplier: 2 }
    }, extra || {}));
}

(function main() {
    fs.mkdirSync(SCRATCH, { recursive: true });

    check('R23-Q1 a snapshot without a providers object does not throw', () => {
        const b = breaker(fixture('empty-object', {}));
        assert(b.getState().providers && typeof b.getState().providers === 'object',
            'providers was not normalized to an object: ' + JSON.stringify(b.getState()));
        assert(b.isClosed('api.example') === true, 'a fresh origin did not answer closed');
        b.recordFailure('api.example'); // TypeError before
        assert(b.getState().providers['api.example'].failures === 1,
            'the failure was not recorded: ' + JSON.stringify(b.getState().providers));
    });

    check('R23-Q2 a null providers object is normalized too', () => {
        const b = breaker(fixture('null-providers', { providers: null }));
        assert(b.isClosed('api.example') === true, 'isClosed threw or answered open');
        b.recordFailure('api.example');
        assert(b.getState().providers['api.example'].failures === 1, 'the failure was not recorded');
    });

    check('R23-Q3 a row without `failures` still recovers (no NaN backoff)', () => {
        const b = breaker(fixture('partial-row', {
            providers: { stuck: { open: true, lastFailure: Date.now() - 100000, backoff: 1000 } }
        }));
        const closed = b.isClosed('stuck');
        assert(closed === true,
            'the origin stayed OPEN forever: elapsed 100000ms > a NaN backoff is always false');
        const row = b.getState().providers.stuck;
        assert(Number.isFinite(row.failures), 'failures is not finite after the reset: ' + row.failures);
        assert(row.open === false, 'the row was not reset');
    });

    check('R23-Q4 a row without `failures` can still OPEN at the threshold', () => {
        const b = breaker(fixture('partial-open', { providers: { api: { open: false, backoff: 1000 } } }));
        b.recordFailure('api');
        b.recordFailure('api');
        const row = b.getState().providers.api;
        assert(Number.isFinite(row.failures), 'failures is NaN: ' + row.failures);
        assert(row.open === true,
            'the breaker never opened: NaN >= threshold is false (failures=' + row.failures + ')');
    });

    check('R23-Q5 CONTROL a healthy snapshot trips and resets unchanged', () => {
        const b = breaker(fixture('healthy', { providers: {} }));
        assert(b.isClosed('api') === true, 'a clean origin was open');
        b.recordFailure('api');
        assert(b.isClosed('api') === true, 'one failure tripped the threshold');
        b.recordFailure('api');
        assert(b.isClosed('api') === false, 'the breaker did not trip at the threshold');
        b.recordSuccess('api');
        assert(b.isClosed('api') === true, 'recordSuccess did not reset the origin');
        assert(b.getState().providers.api.failures === 0, 'recordSuccess left failures behind');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
