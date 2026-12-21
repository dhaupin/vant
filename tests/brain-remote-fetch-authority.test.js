#!/usr/bin/env node
/**
 * (vant#814) The remote brain read rides the network wall, and a failure is a
 * fact instead of a silence.
 *
 * `lib/brain.js _fetchRemote` used the GLOBAL `fetch`. Three consequences, all
 * measured on the pre-fix module:
 *   - no deadline: a remote that accepts and never answers held the read
 *     forever (the `scan-deadlines` gap named it);
 *   - no SSRF/capability wall: `network.fetch` refuses with NETWORK_BLOCKED
 *     while the global fetch dialled anyway, so the sandbox's canNetwork gate
 *     did not apply to this path at all;
 *   - every failure folded into `null`, so a refused or broken tunnel was
 *     indistinguishable from "this brain has no such document".
 *
 * The read now goes through `lib/network.fetchJson` (deadline + wall +
 * breaker), a 404/410 stays an ABSENCE, and anything else EMITS
 * `brain:remote:failed`.
 *
 * (T1044) The #814 acceptance stopped one step short: "anything else" still
 * answered null, so an OUTAGE and an ABSENCE shared one shape - a remote that
 * is down read as an empty brain. In remote MODE a non-404/410 failure now
 * THROWS `BRAIN_REMOTE_UNREACHABLE` (retryable, `details {url, status, cause}`)
 * after emitting, while dual/private/public mode keeps the total `null`
 * contract (the remote is not the source there). R1 and R5 were rewritten to
 * the new contract: they used to pin the null, which is the defect.
 *
 * WHICH PINS DISCRIMINATE (measured on the pre-fix module: 4 of 5 fail there):
 * R1 (a 500 emits; pre-fix emitted nothing), R4 (no bare `fetch(` in the
 * module) and R5 (the real path answers with a NETWORK_* code, i.e. the wall
 * ran). R3 fails there too, for a harness reason worth stating: it stubs the
 * network SEAM, and pre-fix there was no seam to stub - the module dialled the
 * global fetch directly - so the honest reading is "the seam exists now".
 * R2 (a 404 is an absence) is the one control that holds on both trees.
 *
 * The remote itself is stubbed at the network seam (`fetchJson`) where a live
 * remote is not available; the module under test is the real one.
 *
 * Run: node tests/brain-remote-fetch-authority.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('rb-remote-fetch');

const brain = require(path.join(ROOT, 'lib', 'brain'));
const events = require(path.join(ROOT, 'lib', 'event'));
const network = require(path.join(ROOT, 'lib', 'network'));

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

const failures = [];
const onFailure = (e) => failures.push(e);

/** Load in remote mode and collect what the read emitted. */
async function remoteLoad(name) {
    brain.setMode('remote');
    brain.setRemoteURL('http://remote.invalid');
    try {
        const result = await brain.load(name);
        await new Promise((r) => setTimeout(r, 50));
        return result;
    } finally {
        brain.setRemoteURL(null);
        brain.setMode('dual');
    }
}

(async () => {
    console.log('\n🌐 REMOTE BRAIN FETCH AUTHORITY (vant#814)\n');
    events.on('brain:remote:failed', onFailure);

    const realFetchJson = network.fetchJson;

    await pin('R1 a refused remote read EMITS brain:remote:failed', async () => {
        failures.length = 0;
        network.fetchJson = async () => {
            const e = new Error('HTTP 500');
            e.code = 'NETWORK_HTTP_ERROR';
            e.status = 500;
            throw e;
        };
        let thrown = null;
        try {
            await remoteLoad('zzz-remote-500');
        } catch (e) {
            thrown = e;
        } finally {
            network.fetchJson = realFetchJson;
        }
        assert.ok(thrown, 'a failed remote read answered instead of refusing (an outage is not an absence)');
        assert.strictEqual(thrown.code, 'BRAIN_REMOTE_UNREACHABLE', 'wrong code: ' + thrown.code);
        assert.strictEqual(thrown.retryable, true, 'an outage must be retryable');
        assert.strictEqual(thrown.details && thrown.details.status, 500, 'the refusal lost the upstream status');
        assert.strictEqual(thrown.details && thrown.details.cause, 'NETWORK_HTTP_ERROR', 'the refusal lost the cause');
        assert.strictEqual(failures.length, 1, 'expected exactly one brain:remote:failed, got ' + failures.length);
        assert.strictEqual(failures[0].code, 'NETWORK_HTTP_ERROR', 'the event lost the code: ' + failures[0].code);
        assert.strictEqual(failures[0].status, 500, 'the event lost the status');
        assert.ok(String(failures[0].url).endsWith('/brain/zzz-remote-500.json'), 'the event does not name the URL: ' + failures[0].url);
    });

    await pin('R2 (control) a 404 is an ABSENCE, not a failure', async () => {
        failures.length = 0;
        network.fetchJson = async () => {
            const e = new Error('HTTP 404');
            e.code = 'NETWORK_HTTP_ERROR';
            e.status = 404;
            throw e;
        };
        try {
            const r = await remoteLoad('zzz-remote-404');
            assert.strictEqual(r, null, 'a missing remote document answered a value');
        } finally {
            network.fetchJson = realFetchJson;
        }
        assert.strictEqual(failures.length, 0, 'a 404 was reported as a failure: ' + JSON.stringify(failures));
    });

    await pin('R3 (control) the happy path still returns the remote content', async () => {
        failures.length = 0;
        network.fetchJson = async () => ({ name: 'identity', content: '# from the remote\n', source: 'remote' });
        try {
            const r = await remoteLoad('identity');
            assert.ok(r, 'a working remote answered null');
            assert.strictEqual(r.source, 'remote', 'the source was ' + r.source);
            assert.ok(String(r.content).includes('from the remote'), 'the content did not survive: ' + r.content);
        } finally {
            network.fetchJson = realFetchJson;
        }
        assert.strictEqual(failures.length, 0, 'the happy path emitted a failure');
    });

    await pin('R4 no bare fetch( survives in lib/brain.js', async () => {
        const fs = require('fs');
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'brain.js'), 'utf8')
            .split('\n')
            .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))     // comments are prose
            .join('\n');
        // `fetchJson(`/`.fetch(` are the walled seam; a bare `fetch(` is the
        // global one, which has no deadline, no wall and no breaker.
        const bare = src.match(/(^|[^.\w])fetch\s*\(/g) || [];
        assert.strictEqual(bare.length, 0, 'lib/brain.js still calls the global fetch: ' + bare.length + ' site(s)');
    });

    await pin('R5 the real path answers a NETWORK_* refusal (the wall ran)', async () => {
        failures.length = 0;
        // No stub: the capability gate / DNS / breaker decide. Whatever the
        // posture, the failure is TYPED and EMITTED - never a silent null.
        let thrown = null;
        try { await remoteLoad('zzz-remote-real'); } catch (e) { thrown = e; }
        assert.ok(thrown, 'an unreachable remote answered a value instead of refusing');
        assert.strictEqual(thrown.code, 'BRAIN_REMOTE_UNREACHABLE', 'wrong code: ' + thrown.code);
        assert.ok(String(thrown.details && thrown.details.cause).startsWith('NETWORK_'),
            'the wall did not run: ' + (thrown.details && thrown.details.cause));
        assert.strictEqual(failures.length, 1, 'the real path emitted ' + failures.length + ' failure(s)');
        assert.ok(/^NETWORK_/.test(String(failures[0].code)), 'the code was ' + failures[0].code);
    });

    events.off('brain:remote:failed', onFailure);
    console.log(`\n=== remote brain fetch: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
