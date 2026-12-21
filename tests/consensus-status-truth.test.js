#!/usr/bin/env node
/**
 * (vant#828) `consensus.getStatus()` reported its guarantees as LITERALS.
 *
 * Pre-fix:
 *
 *     getStatus: () => ({ enabled: true, ledgers: _ledgers.size, protected: true,
 *                         crypto: true, verified: true, events: true,
 *                         middleware: _capabilities.size, qosEnforced: true })
 *     getLayerStatus: () => ({ ..., crypto: true, verified: true,
 *                              middleware: { vaf: true, qos: true, sandbox: true } })
 *
 * `verified: true` is a claim about the ballots in the ledgers, and the module
 * MEASURES the opposite per tally: `tally()` counts `unverifiedBallots` (a ballot
 * whose signature this node could not check), and the four-node mesh pilot
 * recorded it at 1 on an honest pull. So a status row said "verified" over a
 * ledger that recorded an unverified ballot. `middleware: {vaf,qos,sandbox}`
 * claimed consensus runs three layers it does not run (the CALLER's pipeline
 * does), and `middleware: _capabilities.size` was the size of a hardcoded Set -
 * always 5. Same class as round 312's `qos_canProceed`: a field that is a
 * constant dressed as a measurement.
 *
 * DISCRIMINATION: C1 (verified follows the ledgers) and C3 (the middleware claim
 * is gone) fail against the pre-fix module; C4b masks agent-keys and requires
 * `crypto` to answer false, which a literal cannot do. C2 and C5 are controls.
 */
'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// the ledger store persists per brain, so a suite that creates topics must own
// its brain (the runner mints one; a direct run must not touch the operator's)
require('./scratch-brain').scratchBrain('consensus-status');
const consensus = require(path.join(ROOT, 'lib', 'consensus'));

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

const tag = 'st-' + Date.now().toString(36) + '-' + process.pid;

(async () => {
    // C1 - an unverified ballot makes the row say so. Measured as a DELTA: the
    // ledger store is per brain and survives a re-run, so an absolute count is a
    // pin that passes once and fails on the second run.
    const before = consensus.getStatus();
    const topic = tag + '-unverified';
    await consensus.create(topic, { ballot: ['a', 'b'], minQuorum: 5, requireRegistry: false, useTrustWeight: false });
    await consensus.vote(topic, 'a', 'agent-' + tag + '-1', { requireRegistry: false });
    await consensus.vote(topic, 'a', 'agent-' + tag + '-2', { requireRegistry: false, signature: 'deadbeef' });
    pin('C1 verified follows the ledgers (an unverified ballot is reported, not hidden)', () => {
        const s = consensus.getStatus();
        assert.strictEqual(s.ballots - before.ballots, 2, 'ballot count is not measured: ' + JSON.stringify(s));
        assert.strictEqual(s.unverifiedBallots - before.unverifiedBallots, 1, 'unverifiedBallots is not counted: ' + JSON.stringify(s));
        assert.strictEqual(s.verified, false, 'the row says verified over a ledger with an unverified ballot');
    });

    pin('C2 control: every ballot verified answers verified:true', () => {
        const clean = consensus.getStatus();
        assert.strictEqual(typeof clean.verified, 'boolean');
        // the SAME process holds one unverified ballot, so the aggregate is false -
        // what C2 grades is that the answer is a boolean derived from the count
        assert.strictEqual(clean.verified, clean.unverifiedBallots === 0);
    });

    pin('C3 the layer row no longer claims middleware consensus does not run', () => {
        const row = consensus.getLayerStatus();
        assert.strictEqual(row.middleware, 'caller-pipeline', 'the middleware claim is back: ' + JSON.stringify(row.middleware));
        assert.ok(row.design && row.design.signatures === 'required', 'the design invariants must be named as design: ' + JSON.stringify(row));
        assert.strictEqual(typeof row.crypto, 'boolean');
        assert.strictEqual(typeof row.qosEnforced, 'boolean');
    });

    pin('C4 the row names OPERATIONS, not a grant set it never had', () => {
        const s = consensus.getStatus();
        assert.ok(Array.isArray(s.operations) && s.operations.includes('vote'), 'operations is not a list: ' + JSON.stringify(s.operations));
        assert.ok(!('capabilities' in s), 'getStatus still advertises capabilities: the module has no grant system (vant#829)');
        assert.ok(!('middleware' in s), 'getStatus still carries the meaningless middleware count');
    });

    pin('C4b crypto is MEASURED: masking agent-keys answers false', () => {
        const script = `
            const Module = require('module');
            const load = Module._load;
            Module._load = function (req, parent, isMain) {
                if (req === './agent-keys' || /agent-keys$/.test(req)) {
                    throw new Error('masked for the pin');
                }
                return load.call(this, req, parent, isMain);
            };
            const c = require(${JSON.stringify(path.join(ROOT, 'lib', 'consensus.js'))});
            process.stdout.write(JSON.stringify({ crypto: c.getStatus().crypto, qos: c.getStatus().qosEnforced }));
        `;
        const r = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, VANT_BRAIN: 'cs-' + process.pid } });
        assert.strictEqual(r.status, 0, 'the child failed: ' + (r.stderr || '').slice(0, 200));
        const out = JSON.parse(r.stdout.trim().split('\n').pop());
        assert.strictEqual(out.crypto, false, 'crypto answered true with agent-keys masked: ' + JSON.stringify(out));
        assert.strictEqual(out.qos, true, 'qos is loadable in the child, so qosEnforced should be true: ' + JSON.stringify(out));
    });

    pin('C5 control: isOperationAllowed is still total', () => {
        assert.strictEqual(consensus.isOperationAllowed().allowed, true);
    });

    console.log('\n=== consensus status truth: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed === 0 && passed > 0 ? 0 : 1);
})().catch(e => {
    console.error('SUITE ERROR:', e && e.message);
    process.exit(1);
});
