#!/usr/bin/env node
/**
 * Known-gaps wave: budget/cap/timeout zero defaults (T1129-VANT-Q6996).
 *
 * The scanner's 26 deferred `||` rows are now `??` or explicit presence
 * checks, so an explicit 0 is kept instead of being rewritten to the
 * permissive default. The table below pins the behavioral zeros for the
 * exported surfaces and the source shape for the sites that only exist inside
 * a child-process launch. The scanner pins in scan-zero-defaults.test.js hold
 * the repo-wide zero-debt list.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('kg-zero-defaults');

const { ALLOW, scan } = require(path.join(ROOT, 'scripts', 'scan-zero-defaults.js'));
const { Escrow } = require(path.join(ROOT, 'lib', 'escrow.js'));
const { Event, PubSub } = require(path.join(ROOT, 'lib', 'event.js'));
const { Memory } = require(path.join(ROOT, 'lib', 'memory.js'));
const { CircuitBreaker } = require(path.join(ROOT, 'lib', 'qos.js'));
const { BaseConnector } = require(path.join(ROOT, 'lib', 'connectors', 'base.js'));
const sidecar = require(path.join(ROOT, 'lib', 'sidecar.js'));
const consensus = require(path.join(ROOT, 'lib', 'consensus.js'));

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

const ownedFiles = [
    'bin/qc.js', 'lib/compute.js', 'lib/connectors/base.js', 'lib/connectors/rust.js',
    'lib/connectors/sidecar.js', 'lib/consensus.js', 'lib/escrow.js', 'lib/event.js',
    'lib/memory.js', 'lib/network.js', 'lib/node-registry.js', 'lib/qos.js',
    'lib/shell.js', 'lib/sidecar.js', 'lib/sudo.js'
];

(async () => {
    console.log('\n0️⃣  KNOWN-GAP ZERO DEFAULTS (T1129)\n');

    await pin('the scanner has no deferred rows and no hit in the owned files', () => {
        assert.strictEqual(ALLOW.filter((a) => a.decision === 'deferred').length, 0,
            'the deferred allow-list still carries zero-swallowing rows');
        const { findings } = scan(ROOT, ['lib', 'bin']);
        const owned = findings.filter((f) => ownedFiles.includes(f.file));
        assert.deepStrictEqual(owned, [], 'owned files still swallow a zero: ' + JSON.stringify(owned));
    });

    await pin('consensus keeps a threshold of 0 and defaults when unset', async () => {
        const zero = await consensus.create('kg-zero-threshold-' + process.pid, {
            ballot: ['yes', 'no'], threshold: 0
        });
        assert.strictEqual(zero.threshold, 0, 'threshold 0 became ' + zero.threshold);
        const fallback = await consensus.create('kg-zero-threshold-default-' + process.pid, {
            ballot: ['yes', 'no']
        });
        assert.strictEqual(fallback.threshold, 0.51, 'unset threshold default drifted: ' + fallback.threshold);
    });

    await pin('escrow keeps circuitTimeout 0 and quotaWindow 0', () => {
        const zero = new Escrow({ circuitTimeout: 0, quotaWindow: 0 });
        assert.strictEqual(zero.options.circuitTimeout, 0);
        assert.strictEqual(zero.options.quotaWindow, 0);
        const fallback = new Escrow({});
        assert.strictEqual(fallback.options.circuitTimeout, 60000);
        assert.strictEqual(fallback.options.quotaWindow, 3600000);
    });

    await pin('event publisher keeps maxListeners 0 (unlimited) at both sites', () => {
        const ev = new Event({ maxListeners: 0 });
        assert.strictEqual(ev._maxListeners, 0, 'Event maxListeners 0 became ' + ev._maxListeners);
        const pub = new PubSub({ maxListeners: 0 });
        assert.strictEqual(pub.getMaxListeners(), 0, 'PubSub maxListeners 0 became ' + pub.getMaxListeners());
        assert.strictEqual(new Event({})._maxListeners, 100);
        assert.strictEqual(new PubSub({}).getMaxListeners(), 100);
    });

    await pin('memory keeps an explicit ttl 0', () => {
        const m = new Memory();
        assert.strictEqual(m._normalizeTTL(0), 0, 'ttl 0 became ' + m._normalizeTTL(0));
        assert.ok(m._normalizeTTL(undefined) > 0, 'unset ttl stopped falling back to DEFAULT_TTL');
    });

    await pin('qos CircuitBreaker keeps timeout 0', () => {
        assert.strictEqual(new CircuitBreaker({ timeout: 0 })._options.timeout, 0);
        assert.strictEqual(new CircuitBreaker({})._options.timeout, 60000);
    });

    await pin('BaseConnector.run keeps a per-call timeout/runTimeout of 0', async () => {
        class ProbeConnector extends BaseConnector {
            getCmd() { return 'node'; }
            async _launch(cmd, args, opts) {
                this.seenTimeout = opts.timeout;
                return { code: 0, stdout: '', stderr: '', success: true };
            }
        }
        const conn = new ProbeConnector({ runTimeout: 1234 });
        await conn.run('probe.js', [], { runTimeout: 0, timeout: 50 });
        assert.strictEqual(conn.seenTimeout, 0, 'runTimeout 0 became ' + conn.seenTimeout);
        await conn.run('probe.js', [], { timeout: 0 });
        assert.strictEqual(conn.seenTimeout, 0, 'timeout 0 became ' + conn.seenTimeout);
        await conn.run('probe.js', []);
        assert.strictEqual(conn.seenTimeout, 1234, 'connector fallback deadline was lost');
    });

    await pin('sidecar keeps startTimeout 0 in both spec builders', () => {
        assert.strictEqual(sidecar.buildSpec('julia', { startTimeout: 0 }).startTimeout, 0);
        assert.strictEqual(sidecar.buildCompiledSpec('rust', { startTimeout: 0 }).startTimeout, 0);
        assert.ok(sidecar.buildSpec('julia', {}).startTimeout > 0);
        assert.ok(sidecar.buildCompiledSpec('rust', {}).startTimeout > 0);
    });

    await pin('source pins hold the nullish fallback at the non-exported sites', () => {
        const checks = [
            ['bin/qc.js', 'opts.timeoutMs ?? 90000'],
            ['lib/compute.js', 'options.timeout ?? 30000'],
            ['lib/connectors/base.js', 'options.timeout ?? 30000'],
            ['lib/connectors/base.js', 'opts.runTimeout ?? opts.timeout ?? this._options.runTimeout'],
            ['lib/connectors/rust.js', 'options.timeout ?? 30000'],
            ['lib/connectors/sidecar.js', 'options.timeout ?? 30000'],
            ['lib/network.js', "read('network.cacheTTL', null) ?? _NETWORK_CONFIG_DEFAULTS.CACHE_TTL"],
            ['lib/network.js', "read('network.circuitTimeout', null) ?? _NETWORK_CONFIG_DEFAULTS.CIRCUIT_TIMEOUT"],
            ['lib/node-registry.js', 'filters.timeout ?? 30000'],
            ['lib/shell.js', 'timeout ?? DEFAULT_TIMEOUT']
        ];
        for (const [rel, needle] of checks) {
            const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
            assert.ok(src.includes(needle), rel + ' no longer pins: ' + needle);
        }
        const sudoSrc = fs.readFileSync(path.join(ROOT, 'lib', 'sudo.js'), 'utf8');
        assert.ok((sudoSrc.match(/\?\? policy\.maxTTL/g) || []).length >= 3,
            'sudo still uses || on a ttl default');
    });

    console.log(`\n=== known-gap zero defaults: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed === 0 && passed > 0 ? 0 : 1);
})();
