#!/usr/bin/env node
/**
 * T1201-VANT-6J60M - monotonic deadlines in sudo, api, network and persistent grants
 *
 * THE DEFECT: these four modules asked the clock guard before a freshness
 * decision and then computed the elapsed window with wall time. A wall step
 * therefore still moved every live TTL/timeout once the guard settled:
 *
 *   - sudo: an escalation grant compared `expiresAt > Date.now()`;
 *   - api: lockout windows, uptimes, execution durations, ride-nonce TTLs and
 *     relay-hop durations were `Date.now()` differences;
 *   - network: latency, uptime and `isExpired()` used wall arithmetic;
 *   - persistent-grants: live grants compared `expires_at` against wall time.
 *
 * THE FIX: every in-process live deadline uses `clock.nowMono()` and is immune
 * to a wall step. Persisted/external wall values stay wall stamps: a sudo
 * grant's `expiresAt`, an audit/event timestamp, the persistent ledger's
 * `expires_at`, HTTP-date / rate-limit header parsing, and the vaf block's
 * persisted `until` display. A persistent grant loaded from disk (no
 * in-process monotonic deadline) uses its wall `expires_at` guarded by the
 * clock guard; a grant written in this process rides its monotonic deadline.
 *
 * Pins (every pin drives `clock.fake()`, no sleeps):
 *   S1 sudo forward wall step: live grant is not shortened after settle
 *   S2 sudo backward wall step: live grant is not extended after settle
 *   S3 (control) sudo ordinary monotonic expiry holds at the TTL boundary
 *   S4 sudo escalation rate window ignores a wall jump and expires on mono time
 *   A1 api lockout ignores forward/backward wall steps and expires on mono time
 *   A2 api execute duration + uptime are monotonic, not wall-shifted
 *   A3 api ride-nonce TTL: forward jump cannot expire a live nonce after settle
 *   A4 api ride-nonce TTL: backward jump cannot keep an expired nonce alive
 *   N1 network expiry: forward jump does not stale a fresh stamp (first-seen
 *      wall stamp is bound to a monotonic deadline)
 *   N2 network expiry: backward jump does not revive an expired stamp
 *   N3 network uptime is monotonic (clear() resets the origin)
 *   P1 persistent-grants forward wall step: in-process live grant survives
 *   P2 persistent-grants backward wall step: ordinary expiry is not revived
 *   P3 (control) persistent-grants ordinary expiry holds
 *   W1 (shape) none of the four modules uses `Date.now()` in a duration
 *      comparison or arithmetic; stamps are wall only
 *
 * Run: node tests/known-gap-clock-monotonic-a.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('kca-' + process.pid);
process.env.VANT_AUTH_KEY = 'clock-monotonic-a-good-key';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const clock = require(path.join(ROOT, 'lib', 'clock'));
const sudo = require(path.join(ROOT, 'lib', 'sudo'));
const apiModule = require(path.join(ROOT, 'lib', 'api'));
const { API } = apiModule;
const network = require(path.join(ROOT, 'lib', 'network'));
const grants = require(path.join(ROOT, 'lib', 'persistent-grants'));

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const SETTLE_MS = 61000;

let passed = 0;
let failed = 0;
const failures = [];

async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + String((e && e.message) || e).split('\n')[0];
        failures.push(msg);
        console.log('  \u2717 ' + msg);
    }
}

async function withFake(fn) {
    const fake = clock.fake(Date.now());
    clock.setSource(fake);
    try {
        return await fn(fake);
    } finally {
        clock.resetSource();
    }
}

const tempDirs = [];
function tempLedger() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-kca-'));
    tempDirs.push(dir);
    return path.join(dir, 'grants.jsonl');
}

function clockCode(fn) {
    try {
        const value = fn();
        return { code: null, value };
    } catch (e) {
        return { code: e && e.code, value: undefined };
    }
}

(async () => {
    // ------------------------------------------------------------------ S1 --
    await pin('S1 sudo forward jump: a live grant is not shortened after settle', async () => {
        await withFake(async (fake) => {
            sudo.reset();
            sudo._resetClockGuard();
            try {
                sudo.createTask('s1-task', []);
                await sudo.escalate('s1-task', 'write', { service: 'storage', ttl: 180000 });
                const before = sudo.can('s1-task', 'write');
                fake.jump(HOUR);
                const during = sudo.can('s1-task', 'write');
                fake.tick(SETTLE_MS);
                const after = sudo.can('s1-task', 'write');
                assert.strictEqual(before, true);
                assert.strictEqual(during, false, 'the guard must refuse during the jump');
                assert.strictEqual(after, true, '61s monotonic elapsed inside a 180s TTL must stay live');
                const publicGrant = sudo.getGrants('s1-task').write;
                assert.ok(publicGrant && typeof publicGrant.expiresAt === 'number',
                    'the public grant keeps its wall expiresAt shape');
                assert.strictEqual(Object.prototype.hasOwnProperty.call(publicGrant, 'expiresAtMono'), false,
                    'internal monotonic field does not leak through getGrants()');
            } finally {
                sudo.reset();
                sudo._resetClockGuard();
            }
        });
    });

    // ------------------------------------------------------------------ S2 --
    await pin('S2 sudo backward jump: a live grant is not extended after settle', async () => {
        await withFake(async (fake) => {
            sudo.reset();
            sudo._resetClockGuard();
            try {
                sudo.createTask('s2-task', []);
                await sudo.escalate('s2-task', 'write', { service: 'storage', ttl: 60000 });
                assert.strictEqual(sudo.can('s2-task', 'write'), true);
                fake.jump(-HOUR);
                const during = sudo.can('s2-task', 'write');
                fake.tick(SETTLE_MS);
                const after = sudo.can('s2-task', 'write');
                assert.strictEqual(during, false, 'the guard must refuse during the backward jump');
                assert.strictEqual(after, false, '61s monotonic elapsed past a 60s TTL must expire');
                assert.strictEqual(sudo.getGrants('s2-task').write, undefined);
            } finally {
                sudo.reset();
                sudo._resetClockGuard();
            }
        });
    });

    // ------------------------------------------------------------------ S3 --
    await pin('S3 (control) sudo ordinary monotonic TTL boundary holds', async () => {
        await withFake(async (fake) => {
            sudo.reset();
            sudo._resetClockGuard();
            try {
                sudo.createTask('s3-task', []);
                await sudo.escalate('s3-task', 'write', { service: 'storage', ttl: 60000 });
                assert.strictEqual(sudo.can('s3-task', 'write'), true);
                fake.tick(59999);
                assert.strictEqual(sudo.can('s3-task', 'write'), true, 'not expired one ms early');
                fake.tick(2);
                assert.strictEqual(sudo.can('s3-task', 'write'), false, 'expired past the deadline');
            } finally {
                sudo.reset();
                sudo._resetClockGuard();
            }
        });
    });

    // ------------------------------------------------------------------ S4 --
    await pin('S4 sudo rate window is monotonic: a wall jump cannot reset it', async () => {
        await withFake(async (fake) => {
            sudo.reset();
            sudo._resetClockGuard();
            try {
                let limitedAt = -1;
                for (let i = 0; i < 64; i++) {
                    const r = await sudo.escalate('s4-task', 'exec', { service: 'storage' });
                    if (r.denied && /^rate_limited/.test(r.reason || '')) {
                        limitedAt = i;
                        break;
                    }
                }
                assert.ok(limitedAt >= 0, 'the rate limiter never engaged');
                fake.jump(HOUR);
                const afterJump = await sudo.escalate('s4-task', 'exec', { service: 'storage' });
                assert.ok(/^rate_limited/.test(afterJump.reason || ''),
                    'a forward wall step emptied the escalation rate window: ' + JSON.stringify(afterJump));
                fake.tick(60001);
                const afterWindow = await sudo.escalate('s4-task', 'exec', { service: 'storage' });
                assert.strictEqual(afterWindow.reason, 'not_in_whitelist',
                    'the rate window did not expire on monotonic time: ' + JSON.stringify(afterWindow));
            } finally {
                sudo.reset();
                sudo._resetClockGuard();
            }
        });
    });

    // ------------------------------------------------------------------ A1 --
    await pin('A1 api lockout is monotonic under forward and backward wall jumps', async () => {
        await withFake(async (fake) => {
            const api = new API({ requireAuth: true, maxAuthFailures: 1, lockoutDuration: 30000 });
            assert.strictEqual(api.authenticate('wrong').allowed, false);
            assert.strictEqual(api.getAuthStatus().locked, true);
            fake.jump(HOUR);
            const forwardStatus = api.getAuthStatus();
            assert.strictEqual(forwardStatus.locked, true, 'a forward wall step ended the lockout early');
            assert.ok(forwardStatus.lockoutRemainingSeconds >= 29,
                'forward jump changed remaining seconds: ' + forwardStatus.lockoutRemainingSeconds);
            fake.tick(29999);
            assert.strictEqual(api.getAuthStatus().locked, true, 'unlocked one ms early');
            fake.tick(2);
            assert.strictEqual(api.getAuthStatus().locked, false, 'did not unlock at the monotonic deadline');
            assert.strictEqual(api.authenticate(process.env.VANT_AUTH_KEY).allowed, true);
        });

        await withFake(async (fake) => {
            const api = new API({ requireAuth: true, maxAuthFailures: 1, lockoutDuration: 30000 });
            api.authenticate('wrong');
            fake.tick(10000);
            fake.jump(-HOUR);
            assert.strictEqual(api.getAuthStatus().locked, true, 'a backward wall step unlocked early');
            fake.jump(-HOUR);
            assert.strictEqual(api.authenticate(process.env.VANT_AUTH_KEY).allowed, false);
            fake.tick(20001);
            assert.strictEqual(api.getAuthStatus().locked, false, 'backward jump extended the lockout');
        });
    });

    // ------------------------------------------------------------------ A2 --
    await pin('A2 api execution duration and uptime are monotonic', async () => {
        await withFake(async (fake) => {
            const api = new API({ requireAuth: false });
            let observedDuration = null;
            let observedTimestamp = null;
            api.onBeforeExecute((ctx) => {
                observedTimestamp = ctx.timestamp;
                fake.tick(1500);
                fake.jump(HOUR);
            });
            api.onAfterExecute((ctx) => { observedDuration = ctx.duration; });
            const result = await api.execute('read', async function monotonicOp() { return 'ok'; });
            assert.strictEqual(result, 'ok');
            assert.strictEqual(observedDuration, 1500, 'duration took the wall jump: ' + observedDuration);
            assert.strictEqual(typeof observedTimestamp, 'number');
            assert.strictEqual(api.getStatus().uptime, 1500, 'getStatus uptime took the wall jump');
            assert.strictEqual(api.getLayerStatus().state.uptime, 1500, 'layer uptime took the wall jump');
            fake.tick(2500);
            assert.strictEqual(api.getStatus().uptime, 4000);
        });
    });

    // ------------------------------------------------------------------ A3 --
    await pin('A3 api ride nonce: a forward jump cannot expire a live nonce after settle', async () => {
        await withFake(async (fake) => {
            apiModule._resetRideClockGuard();
            apiModule.relay._resetNonces();
            try {
                const nonce = 'clock-a-live-nonce-0001';
                assert.strictEqual(apiModule._rideReplayDecision(nonce).ok, true, 'fresh nonce must be accepted');
                fake.jump(HOUR);
                const during = apiModule._rideReplayDecision('clock-a-other-nonce-0002');
                assert.strictEqual(during.code, 'E_RIDE_CLOCK_UNTRUSTED');
                fake.tick(SETTLE_MS);
                const replay = apiModule._rideReplayDecision(nonce);
                assert.strictEqual(replay.ok, false, 'a 10m nonce was forgotten 61s after a wall jump');
                assert.strictEqual(replay.code, 'E_RIDE_REPLAY');
            } finally {
                apiModule._resetRideClockGuard();
                apiModule.relay._resetNonces();
            }
        });
    });

    // ------------------------------------------------------------------ A4 --
    await pin('A4 api ride nonce: a backward jump cannot keep an expired nonce alive', async () => {
        await withFake(async (fake) => {
            apiModule._resetRideClockGuard();
            apiModule.relay._resetNonces();
            try {
                const nonce = 'clock-a-expiry-nonce-0003';
                assert.strictEqual(apiModule._rideReplayDecision(nonce).ok, true);
                fake.jump(-HOUR);
                const during = apiModule._rideReplayDecision('clock-a-other-nonce-0004');
                assert.strictEqual(during.code, 'E_RIDE_CLOCK_UNTRUSTED');
                fake.tick(SETTLE_MS);
                fake.tick(10 * MIN);                 // past RIDE_NONCE_TTL_MS (10min) in mono time
                const after = apiModule._rideReplayDecision(nonce);
                assert.strictEqual(after.ok, true,
                    'a backward wall step kept an expired nonce replayable: ' + JSON.stringify(after));
            } finally {
                apiModule._resetRideClockGuard();
                apiModule.relay._resetNonces();
            }
        });
    });

    // ------------------------------------------------------------------ N1 --
    await pin('N1 network expiry: forward jump does not stale a fresh stamp after settle', async () => {
        await withFake(async (fake) => {
            network._resetNetworkClockGuard();
            try {
                const stamp = fake.wallNow - 8 * MIN;      // 8m old of a 10m window
                assert.strictEqual(network.isExpired(stamp, 10 * MIN), false,
                    'precondition: fresh stamp must not be expired');
                fake.jump(HOUR);
                const during = clockCode(() => network.isExpired(stamp, 10 * MIN));
                assert.strictEqual(during.code, 'E_CLOCK_UNTRUSTED', 'guard did not refuse the jump');
                fake.tick(SETTLE_MS);                       // 61s of real time; 119s left
                assert.strictEqual(network.isExpired(stamp, 10 * MIN), false,
                    'wall jump staled a stamp with monotonic time left');
                fake.tick(MIN);                             // 121s total: past the 10m window
                assert.strictEqual(network.isExpired(stamp, 10 * MIN), true,
                    'stamp did not expire on monotonic time');
            } finally {
                network._resetNetworkClockGuard();
            }
        });
    });

    // ------------------------------------------------------------------ N2 --
    await pin('N2 network expiry: backward jump does not revive an expired stamp', async () => {
        await withFake(async (fake) => {
            network._resetNetworkClockGuard();
            try {
                const stamp = fake.wallNow - 11 * MIN;      // already stale
                assert.strictEqual(network.isExpired(stamp, 10 * MIN), true);
                fake.jump(-HOUR);
                const during = clockCode(() => network.isExpired(stamp, 10 * MIN));
                assert.strictEqual(during.code, 'E_CLOCK_UNTRUSTED');
                fake.tick(SETTLE_MS);
                assert.strictEqual(network.isExpired(stamp, 10 * MIN), true,
                    'a backward wall jump revived an expired stamp');
            } finally {
                network._resetNetworkClockGuard();
            }
        });
    });

    // ------------------------------------------------------------------ N3 --
    await pin('N3 network uptime rides the monotonic clock', async () => {
        await withFake(async (fake) => {
            network.clear();
            fake.tick(7000);
            assert.strictEqual(network.getStatus().uptime, 7000);
            fake.jump(HOUR);
            assert.strictEqual(network.getStatus().uptime, 7000, 'wall jump changed uptime');
            assert.strictEqual(network.getLayerStatus().state.uptime, 7000);
        });
    });

    // ------------------------------------------------------------------ P1 --
    await pin('P1 persistent-grants forward jump: a live in-process grant survives settle', async () => {
        await withFake(async (fake) => {
            grants._resetGrantsClockGuard();
            try {
                const p = tempLedger();
                const g = new grants.PersistentGrants({ ledgerPath: p, ttlMs: 180000 });
                const rec = g.persist({ capability: 'canExec', grantor: 'clock-a' });
                assert.ok(rec.expires_at > fake.wallNow, 'ledger row keeps a wall expires_at');
                assert.strictEqual(g.allows('canExec').allowed, true);
                fake.jump(HOUR);
                const during = clockCode(() => g.allows('canExec'));
                assert.strictEqual(during.code, 'E_CLOCK_UNTRUSTED');
                fake.tick(SETTLE_MS);
                assert.deepStrictEqual(g.allows('canExec'), { allowed: true, via: 'persistent-grant' },
                    'wall jump expired a grant with 119s of monotonic TTL left');
            } finally {
                grants._resetGrantsClockGuard();
            }
        });
    });

    // ------------------------------------------------------------------ P2 --
    await pin('P2 persistent-grants backward jump: an expired grant is not revived', async () => {
        await withFake(async (fake) => {
            grants._resetGrantsClockGuard();
            try {
                const p = tempLedger();
                const g = new grants.PersistentGrants({ ledgerPath: p, ttlMs: 60000 });
                g.persist({ capability: 'canExec', grantor: 'clock-a' });
                assert.strictEqual(g.allows('canExec').allowed, true);
                fake.jump(-HOUR);
                const during = clockCode(() => g.allows('canExec'));
                assert.strictEqual(during.code, 'E_CLOCK_UNTRUSTED');
                fake.tick(SETTLE_MS);
                assert.deepStrictEqual(g.allows('canExec'), { allowed: false, reason: 'expired' },
                    'backward wall step revived a grant past its 60s monotonic TTL');
            } finally {
                grants._resetGrantsClockGuard();
            }
        });
    });

    // ------------------------------------------------------------------ P3 --
    await pin('P3 (control) persistent-grants ordinary expiry holds at the TTL boundary', async () => {
        await withFake(async (fake) => {
            grants._resetGrantsClockGuard();
            try {
                const p = tempLedger();
                const g = new grants.PersistentGrants({ ledgerPath: p, ttlMs: 60000 });
                g.persist({ capability: 'canExec', grantor: 'clock-a' });
                assert.strictEqual(g.allows('canExec').allowed, true);
                fake.tick(59999);
                assert.strictEqual(g.allows('canExec').allowed, true, 'expired one ms early');
                fake.tick(2);
                assert.deepStrictEqual(g.allows('canExec'), { allowed: false, reason: 'expired' });
            } finally {
                grants._resetGrantsClockGuard();
            }
        });
    });

    // ------------------------------------------------------------------ W1 --
    await pin('W1 (shape) owned modules keep Date.now() out of durations', async () => {
        const files = ['lib/sudo.js', 'lib/api.js', 'lib/network.js', 'lib/persistent-grants.js'];
        const bad = [];
        for (const rel of files) {
            const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
            const code = src.split('\n')
                .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
                .join('\n');
            const re = /Date\.now\(\)\s*(?:[+\-<>]|[<>]=)|(?:[<>=!]=?)\s*Date\.now\(\)/g;
            const hits = code.match(re) || [];
            if (hits.length) bad.push(rel + ': ' + hits.join(', '));
        }
        assert.deepStrictEqual(bad, [], 'wall duration arithmetic remains: ' + bad.join(' | '));
    });

    console.log(`\nPassed: ${passed}`);
    console.log(`Failed: ${failed}`);
    if (failed) {
        console.log('Failures: ' + failures.join(' | '));
        process.exit(1);
    }
})()
    .catch((e) => {
        console.error('SUITE ERROR: ' + ((e && e.stack) || e));
        process.exit(1);
    })
    .finally(() => {
        clock.resetSource();
        for (const d of tempDirs) {
            try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ }
        }
    });
