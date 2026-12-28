#!/usr/bin/env node
/**
 * Wave v12 monotonic clock lane B (T1202-VANT-AXC35)
 *
 * Runtime durations in escrow, habitat and memory used wall arithmetic after
 * the clock guard allowed a decision, so once the guard settled a wall step
 * could still expire a live lease/TTL early or extend an expired one. This
 * suite pins the monotonic deadlines that now decide each duration:
 *
 *   - escrow approval windows, quota windows, the spend-rate history and
 *     hold deadlines survive a wall step and expire on monotonic time;
 *   - habitat token windows, cached-identity TTLs and the async save-lock wait
 *     budget survive a wall step and expire on monotonic time;
 *   - memory state rows, learn memo entries and tombstones carry monotonic
 *     deadlines beside their persisted wall stamps, including fresh disk
 *     reads in the same process;
 *   - every guarded decision still refuses with E_CLOCK_UNTRUSTED while the
 *     clock is untrusted (the guard is not weakened by the monotonic path).
 *
 * All pins use the injectable fake clock (no sleeps except the lock-wait
 * timing pin, which waits on real timers). Only a scratch brain is touched.
 *
 * Run: node tests/known-gap-clock-monotonic-b.test.js
 */

'use strict';

const assert = require('assert');

// The runaway window limits are module-load config in escrow. Keep the 1-minute
// cap generous and lower the hourly cap so the monotonic spend-history pin
// trips without 1000 debits.
const prevRunawayMinute = process.env.VANT_ESCROW_RUNAWAY_MAX_PER_MINUTE;
const prevRunawayHour = process.env.VANT_ESCROW_RUNAWAY_MAX_PER_HOUR;
process.env.VANT_ESCROW_RUNAWAY_MAX_PER_MINUTE = '30';
process.env.VANT_ESCROW_RUNAWAY_MAX_PER_HOUR = '2';

require('./scratch-brain').scratchBrain('kg-clock-b-' + process.pid + '-' + Date.now().toString(36));

const clock = require('../lib/clock');
const escrowMod = require('../lib/escrow');
const Habitat = require('../lib/habitat');
const memoryMod = require('../lib/memory');
const lock = require('../lib/lock');
const { Escrow } = escrowMod;

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const SETTLE = 61000; // past the guard's 60s monotonic settle window

const results = { passed: 0, failed: 0 };

function report(name, ok, err) {
    if (ok) {
        results.passed++;
        console.log('  ✓ ' + name);
    } else {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err));
    }
}

async function pin(name, fn) {
    try {
        await fn();
        report(name, true);
    } catch (e) {
        report(name, false, e && e.message ? e.message : String(e));
    }
}

function resetGuards() {
    escrowMod._resetEscrowClockGuard();
    Habitat._resetHabitatClockGuard();
    memoryMod._resetMemoryClockGuard();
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

function refusesWithClock(fn) {
    try {
        const value = fn();
        return { refused: false, value };
    } catch (e) {
        return { refused: e && e.code === 'E_CLOCK_UNTRUSTED', code: e && e.code, message: e && e.message };
    }
}

async function refusesAsyncWithClock(fn) {
    try {
        const value = await fn();
        return { refused: false, value };
    } catch (e) {
        return { refused: e && e.code === 'E_CLOCK_UNTRUSTED', code: e && e.code, message: e && e.message };
    }
}

(async () => {
    console.log('\n=== clock monotonic lane B (T1202-VANT-AXC35) ===\n');

    await pin('E1 escrow approval window: forward wall step does not void a live approval; monotonic deadline expires it', async () => {
        await withFake(async (fake) => {
            resetGuards();
            const e = new Escrow({ persistBudgets: false, approvalRequired: ['delete'], approvalTtlMs: 600000 });
            const minted = e.requestApproval('delete', 'clock lane b', { ttlMs: 600000 });
            e.approve(minted.approvalId, 'operator');
            assert.strictEqual(e.checkApproval(minted.approvalId).approved, true, 'precondition: approval not live');
            fake.jump(HOUR);
            const duringJump = refusesWithClock(() => e.checkApproval(minted.approvalId));
            assert.strictEqual(duringJump.refused, true, 'untrusted clock did not refuse approval check: ' + JSON.stringify(duringJump));
            fake.tick(SETTLE);
            const afterSettle = e.checkApproval(minted.approvalId);
            assert.strictEqual(afterSettle.approved, true,
                'a +1h wall step voided a live approval after settle: ' + JSON.stringify(afterSettle));
            fake.tick(540000); // ordinary 9 more minutes; total 601s > 600s window
            const expired = e.checkApproval(minted.approvalId);
            assert.strictEqual(expired.approved, false, 'approval did not expire on monotonic time: ' + JSON.stringify(expired));
            assert.strictEqual(expired.reason, 'expired', 'approval expiry reason: ' + JSON.stringify(expired));
        });
    });

    await pin('E2 escrow quota window: wall steps neither roll the window early nor extend it', async () => {
        await withFake(async (fake) => {
            resetGuards();
            const e = new Escrow({ persistBudgets: false, defaultQuota: 1, quotaWindow: 600000 });
            e.incrementQuota('quota-agent', 'op');
            const before = e.checkQuota('quota-agent', 'op');
            assert.strictEqual(before.allowed, false, 'precondition: quota not exhausted: ' + JSON.stringify(before));
            assert.ok(before.retryAfterSeconds > 590 && before.retryAfterSeconds <= 600,
                'baseline quota hint: ' + before.retryAfterSeconds);

            fake.jump(-HOUR);
            const duringJump = refusesWithClock(() => e.checkQuota('quota-agent', 'op'));
            assert.strictEqual(duringJump.refused, true, 'untrusted clock did not refuse quota check: ' + JSON.stringify(duringJump));
            fake.tick(SETTLE);
            const afterBackward = e.checkQuota('quota-agent', 'op');
            assert.strictEqual(afterBackward.allowed, false,
                'a -1h wall step extended the quota window: ' + JSON.stringify(afterBackward));
            assert.ok(afterBackward.retryAfterSeconds > 500 && afterBackward.retryAfterSeconds <= 540,
                'backward wall step inflated quota Retry-After: ' + afterBackward.retryAfterSeconds);

            fake.tick(540000); // total monotonic elapsed 601s > 600s window
            const rolled = e.checkQuota('quota-agent', 'op');
            assert.strictEqual(rolled.allowed, true,
                'quota window did not roll on monotonic time (a backward wall step kept it alive): ' + JSON.stringify(rolled));
        });
    });

    await pin('E3 escrow spend-rate window: wall jumps do not empty the hourly window and ordinary time expires it', async () => {
        await withFake(async (fake) => {
            resetGuards();
            const e = new Escrow({ persistBudgets: false, defaultBudget: 100000 });
            const agent = 'kg-b-runaway-' + process.pid + '-' + Date.now().toString(36);
            for (let i = 0; i < 2; i++) {
                const r = e.recordSpend(agent, 1);
                assert.strictEqual(r.recorded, true, 'precondition spend ' + i + ' refused: ' + JSON.stringify(r));
            }
            const third = e.recordSpend(agent, 1);
            assert.strictEqual(third.recorded, false, 'third spend under the 2/hour cap was recorded: ' + JSON.stringify(third));
            assert.strictEqual(third.code, 'E_RUNAWAY', 'third spend code: ' + JSON.stringify(third));
            assert.strictEqual(third.reason, 'hourly_limit_exceeded', 'third spend reason: ' + JSON.stringify(third));
            assert.ok(third.retryAfterSeconds > 3500 && third.retryAfterSeconds <= 3600,
                'hourly Retry-After: ' + third.retryAfterSeconds);

            fake.jump(DAY);
            const duringJump = refusesWithClock(() => e.recordSpend(agent, 1));
            assert.strictEqual(duringJump.refused, true, 'untrusted clock did not refuse spend: ' + JSON.stringify(duringJump));
            const rate = escrowMod.getSpendRate(agent);
            assert.strictEqual(rate.perMinute, 3,
                'wall jump emptied the in-memory spend-rate window: ' + JSON.stringify(rate));

            fake.tick(SETTLE); // 1-minute window honestly passes; 1-hour window is still full
            const afterSettle = e.recordSpend(agent, 1);
            assert.strictEqual(afterSettle.recorded, false, 'spend admitted after wall jump: ' + JSON.stringify(afterSettle));
            assert.strictEqual(afterSettle.reason, 'hourly_limit_exceeded', 'post-jump reason: ' + JSON.stringify(afterSettle));
            assert.ok(afterSettle.retryAfterSeconds > 3400 && afterSettle.retryAfterSeconds <= 3600,
                'wall jump moved hourly Retry-After: ' + afterSettle.retryAfterSeconds);

            fake.tick(3600000);
            const afterHour = e.recordSpend(agent, 1);
            assert.strictEqual(afterHour.recorded, true,
                'spend still refused after a monotonic hour passed: ' + JSON.stringify(afterHour));
        });
    });

    await pin('H1 habitat token TTL: forward wall step does not void a live token; monotonic expiry and listTokens agree', async () => {
        await withFake(async (fake) => {
            resetGuards();
            const h = new Habitat({ persistence: false });
            h.roles.default = { editor: ['kg-b-agent'] };
            const minted = h.mintToken('kg-b-agent', { ttlMs: 600000 });
            const baseline = h.verifyToken(minted.token);
            assert.ok(baseline && baseline.agentId === 'kg-b-agent', 'precondition token verify failed');

            fake.jump(HOUR);
            const duringJump = refusesWithClock(() => h.verifyToken(minted.token));
            assert.strictEqual(duringJump.refused, true, 'untrusted clock did not refuse token verify: ' + JSON.stringify(duringJump));
            fake.tick(SETTLE);
            const live = h.verifyToken(minted.token);
            assert.ok(live && live.agentId === 'kg-b-agent', 'a +1h wall step voided a live token after settle');
            assert.strictEqual(h.listTokens()[0].expired, false, 'listTokens called a live token expired after a wall step');

            fake.tick(540000); // total 601s monotonic > 600s window
            assert.strictEqual(h.verifyToken(minted.token), null,
                'token stayed live past its monotonic deadline');
            assert.strictEqual(h.listTokens()[0].expired, true,
                'listTokens did not report the monotonic expiry');
        });
    });

    await pin('H2 habitat cached identity TTL: wall jump does not delete a live cache entry; monotonic deadline does', async () => {
        await withFake(async (fake) => {
            resetGuards();
            const h = new Habitat({ persistence: false });
            const token = 'kg-b-cached-token';
            h.contexts.set(token, {
                userId: 'cache-user', roles: [], scopes: [], team: null,
                workspace: h.currentWorkspace, _baseRoles: [], _tokenWorkspace: null,
                _exp: fake.wallNow + 600000
            });
            const first = await h.context(token);
            assert.strictEqual(first.userId, 'cache-user', 'precondition cached context did not resolve');

            fake.jump(HOUR);
            const duringJump = await refusesAsyncWithClock(() => h.context(token));
            assert.strictEqual(duringJump.refused, true, 'untrusted clock did not refuse cached context: ' + JSON.stringify(duringJump));
            fake.tick(SETTLE);
            const live = await h.context(token);
            assert.strictEqual(live.userId, 'cache-user', 'a +1h wall step deleted a live cached identity');
            assert.strictEqual(h.contexts.has(token), true, 'live cache entry was dropped after a wall step');

            fake.tick(540000); // total 601s monotonic > 600s window
            const expired = await h.context(token);
            assert.strictEqual(expired.userId, 'anonymous',
                'cached identity outlived its monotonic TTL: ' + JSON.stringify(expired));
            assert.strictEqual(h.contexts.has(token), false, 'expired cache entry was not removed');
        });
    });

    await pin('H3 habitat async lock wait budget is monotonic: a wall step during contention does not abort the save', async () => {
        await withFake(async (fake) => {
            resetGuards();
            const h = new Habitat({ persistence: false });
            let stated = 0;
            h.persistence = {
                async recall() { return null; },
                async state() { stated++; }
            };
            const lockPath = lock.pathFor('habitat');
            const held = lock.acquire(lockPath, { waitMs: 0 });
            assert.ok(held && held.ok === true, 'precondition: could not hold habitat lock: ' + JSON.stringify(held));
            try {
                const saving = h.save();
                await new Promise((resolve) => setTimeout(resolve, 15));
                fake.jump(HOUR); // only the injected wall moves, not the monotonic wait budget
                await new Promise((resolve) => setTimeout(resolve, 40));
                lock.release(lockPath);
                const out = await saving;
                assert.ok(out && typeof out === 'object',
                    'a wall step aborted the lock wait and save returned ' + JSON.stringify(out));
                assert.strictEqual(stated, 1, 'persistence.state was called ' + stated + ' times');
            } finally {
                lock.release(lockPath);
            }
        });
    });

    await pin('M1 memory state TTL: forward/backward wall steps do not move a persisted row TTL (cache and fresh disk read)', async () => {
        await withFake(async (fake) => {
            resetGuards();
            const m = new memoryMod.Memory();
            await m._ready;
            const stamp = process.pid + '-' + Date.now().toString(36);
            const keyA = 'kg-b-state-a-' + stamp;
            const keyB = 'kg-b-state-b-' + stamp;

            const writtenA = await m.state(keyA, 'value-a', { ttl: 600000 });
            assert.strictEqual(writtenA.success, true, 'state A write failed: ' + JSON.stringify(writtenA));
            assert.strictEqual(await m.recall(keyA), 'value-a', 'precondition recall A failed');
            fake.jump(HOUR);
            const jumpA = await refusesAsyncWithClock(() => m.recall(keyA));
            assert.strictEqual(jumpA.refused, true, 'untrusted clock did not refuse memory recall: ' + JSON.stringify(jumpA));
            fake.tick(SETTLE);
            assert.strictEqual(await m.recall(keyA), 'value-a', 'a +1h wall step expired a live cached state row');
            assert.strictEqual(await m.recall(keyA, { fresh: true }), 'value-a',
                'a +1h wall step expired a live state row on fresh disk read');
            fake.tick(540000); // monotonic total 601s > 600s
            assert.strictEqual(await m.recall(keyA, { fresh: true }), undefined,
                'state row survived past its monotonic deadline');

            // A backward wall step after keyB's window is over must not keep it
            // alive (the wall expiry is still in the future; only mono expired).
            const writtenB = await m.state(keyB, 'value-b', { ttl: 600000 });
            assert.strictEqual(writtenB.success, true, 'state B write failed: ' + JSON.stringify(writtenB));
            assert.strictEqual(await m.recall(keyB), 'value-b', 'precondition recall B failed');
            fake.jump(-2 * HOUR);
            const jumpB = await refusesAsyncWithClock(() => m.recall(keyB));
            assert.strictEqual(jumpB.refused, true, 'untrusted clock did not refuse memory recall B: ' + JSON.stringify(jumpB));
            fake.tick(SETTLE);
            assert.strictEqual(await m.recall(keyB, { fresh: true }), 'value-b',
                'a -2h wall step expired a live state row after settle');
            fake.tick(540000); // monotonic total 601s since B was written
            assert.strictEqual(await m.recall(keyB, { fresh: true }), undefined,
                'a -2h wall step extended an expired state row: its wall stamp is still in the future');
        });
    });

    await pin('M2 memory learn cache and tombstone TTLs use monotonic deadlines', async () => {
        await withFake(async (fake) => {
            resetGuards();
            const m = new memoryMod.Memory();
            await m._ready;
            const stamp = process.pid + '-' + Date.now().toString(36);
            const docKey = 'kg-b-doc-' + stamp;
            const learned = await m.learn(docKey, 'learn body', { ttl: 600000 });
            assert.strictEqual(learned.success, true, 'learn failed: ' + JSON.stringify(learned));
            const cacheKey = [...m._cache.keys()].find((k) => k.endsWith(':learn:' + docKey));
            assert.ok(cacheKey, 'learn memo cache entry missing');
            const cacheEntry = m._cache.get(cacheKey);
            assert.strictEqual(m._isExpired(cacheEntry), false, 'precondition learn cache entry expired');
            fake.jump(HOUR);
            const jump = refusesWithClock(() => m._isExpired(cacheEntry));
            assert.strictEqual(jump.refused, true, 'untrusted clock did not refuse learn cache TTL check: ' + JSON.stringify(jump));
            fake.tick(SETTLE);
            assert.strictEqual(m._isExpired(cacheEntry), false,
                'a +1h wall step expired a live learn cache entry after settle');
            fake.tick(540000);
            assert.strictEqual(m._isExpired(cacheEntry), true,
                'learn cache entry did not expire on monotonic time');

            const tombKey = 'kg-b-tomb-' + stamp;
            const forgotten = await m.forget(tombKey, { by: 'kg-b-pin', ttl: 600000 });
            assert.strictEqual(forgotten.success, true, 'forget failed: ' + JSON.stringify(forgotten));
            const tombEntry = m._cache.get('default:state:' + tombKey);
            assert.ok(tombEntry, 'forget tombstone cache entry missing');
            assert.strictEqual(tombEntry.deleted, true, 'tombstone marker missing');
            assert.strictEqual(m._isExpired(tombEntry), false, 'precondition tombstone expired');
            fake.jump(-HOUR);
            const tombJump = refusesWithClock(() => m._isExpired(tombEntry));
            assert.strictEqual(tombJump.refused, true, 'untrusted clock did not refuse tombstone TTL check: ' + JSON.stringify(tombJump));
            fake.tick(SETTLE);
            assert.strictEqual(m._isExpired(tombEntry), false,
                'a -1h wall step extended or shortened the tombstone TTL unexpectedly');
            fake.tick(540000);
            assert.strictEqual(m._isExpired(tombEntry), true,
                'tombstone did not expire on monotonic time');
        });
    });

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exitCode = results.failed ? 1 : 0;
})().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exitCode = 1;
}).finally(() => {
    if (prevRunawayMinute === undefined) delete process.env.VANT_ESCROW_RUNAWAY_MAX_PER_MINUTE;
    else process.env.VANT_ESCROW_RUNAWAY_MAX_PER_MINUTE = prevRunawayMinute;
    if (prevRunawayHour === undefined) delete process.env.VANT_ESCROW_RUNAWAY_MAX_PER_HOUR;
    else process.env.VANT_ESCROW_RUNAWAY_MAX_PER_HOUR = prevRunawayHour;
});
