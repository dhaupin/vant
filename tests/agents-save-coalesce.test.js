#!/usr/bin/env node
/**
 * Roster save coalescing tests (pass 293)
 *
 * The roster is a whole-snapshot write: the only correct thing to write is
 * _agents itself, read under the lock. So a burst of mutations used to queue
 * one lock acquisition and one full write PER mutation, and every write but the
 * last was obsolete before it started - pure waste, and each one a chance to
 * lose the race it never needed to run.
 *
 * pipestruct's rule for this is `abort` on a coalescible plan: the superseded
 * write becomes a CANCELLATION, and the caller makes the stop real. Here the
 * stop is a lock that is never acquired.
 *
 * Contract pinned:
 *   1. A save superseded before it reaches the lock never takes the lock.
 *   2. It reports {superseded:true, cancelled:true} and the NEWEST save's
 *      verdict - a refusal there is the cancelled caller's refusal too.
 *   3. A save that arrives while one is IN FLIGHT is not cancelled: it must
 *      write, because the in-flight save snapshotted before the mutation.
 *   4. Serial saves are untouched: every one of them writes.
 *   5. The last state still wins on disk, and flushAgents() drains clean.
 *
 * Run: node tests/agents-save-coalesce.test.js
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
let _chain = Promise.resolve();

function test(name, fn) {
    _chain = _chain.then(() => Promise.resolve().then(fn).then(ok => {
        if (ok === true || (ok && ok.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(ok && ok.error) || 'failed'}`);
        }
    }).catch(e => {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }));
}

console.log('\n🧷 ROSTER SAVE COALESCING TESTS (pass 293)\n');

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
sandbox.setScopes(['read', 'write', 'spawn']);
sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });

const lock = require(path.join(ROOT, 'lib', 'lock'));   // the ONE acquire/release implementation internal.js uses
const internal = require(path.join(ROOT, 'lib', 'agents', 'internal'));

// The lock is the unit of work this pass removes, so the test counts it.
const realWithLock = lock.withLock;
let acquisitions = 0;
let holdMs = 0;
lock.withLock = async function counted(file, fn, options) {
    acquisitions++;
    if (holdMs > 0) await new Promise(r => setTimeout(r, holdMs));
    return realWithLock.call(this, file, fn, options);
};

// The suite writes to the real roster, so it puts it back.
const original = new Map(internal._loadAgents());
function restoreRoster() {
    internal._agents.clear();
    for (const [id, agent] of original) internal._agents.set(id, agent);
    return internal._saveAgents();
}

let seq = 0;
function put(label) {
    const id = `coalesce-${process.pid}-${++seq}`;
    internal._agents.set(id, { id, name: label, role: 'editor', state: 'idle', created: Date.now() });
    return id;
}

const onDisk = () => new Map(JSON.parse(internal._getAgentStore().read(internal._getAgentStoreFile())));

test('a burst of saves acquires the lock once and cancels the rest', async () => {
    acquisitions = 0;
    put('burst');
    const outcomes = await Promise.all([
        internal._saveAgents(), internal._saveAgents(), internal._saveAgents(),
        internal._saveAgents(), internal._saveAgents(), internal._saveAgents()
    ]);
    const cancelled = outcomes.filter(o => o && o.cancelled);
    const wrote = outcomes.filter(o => o && o.ok && !o.cancelled);
    if (acquisitions !== 1) return { error: `expected 1 lock acquisition, saw ${acquisitions}` };
    if (cancelled.length !== 5) return { error: `expected 5 cancellations, saw ${cancelled.length}` };
    if (wrote.length !== 1) return { error: `expected 1 write, saw ${wrote.length}` };
    if (!cancelled.every(o => o.superseded === true)) return { error: 'a cancellation did not say superseded' };
    return true;
});

test('the last state wins on disk after a burst', async () => {
    const id = put('last-writer');
    await Promise.all([internal._saveAgents(), internal._saveAgents(), internal._saveAgents()]);
    const disk = onDisk();
    if (!disk.has(id)) return { error: 'the last mutation is not on disk' };
    return true;
});

test('a save that arrives while one is in flight is not cancelled', async () => {
    acquisitions = 0;
    holdMs = 60;   // keep the first save inside the lock while the second is queued
    const first = internal._saveAgents();
    await new Promise(r => setTimeout(r, 10));   // first is now holding the lock
    const id = put('in-flight');
    const second = internal._saveAgents();
    const [a, b] = await Promise.all([first, second]);
    holdMs = 0;
    if (a.cancelled || b.cancelled) return { error: 'a save that had to write was cancelled' };
    if (acquisitions !== 2) return { error: `expected 2 lock acquisitions, saw ${acquisitions}` };
    if (!onDisk().has(id)) return { error: 'the in-flight mutation did not reach disk' };
    return true;
});

test('serial saves are untouched: every one of them writes', async () => {
    acquisitions = 0;
    for (let i = 0; i < 3; i++) {
        put('serial-' + i);
        const out = await internal._saveAgents();
        if (out.cancelled) return { error: 'a serial save was cancelled' };
    }
    if (acquisitions !== 3) return { error: `expected 3 lock acquisitions, saw ${acquisitions}` };
    return true;
});

test('a cancelled save reports the newest save refusal, not a success', async () => {
    // The lock says the roster is held elsewhere. The burst's newest save
    // refuses; the cancelled ones must not read as success - terminate/prune
    // surface E_SAVE_REFUSED from exactly this value.
    const failing = async () => ({ aborted: true, reason: 'held by another process' });
    lock.withLock = failing;
    try {
        const outcomes = await Promise.all([
            internal._saveAgents(), internal._saveAgents(), internal._saveAgents()
        ]);
        const refused = outcomes.filter(o => o && o.ok === false);
        if (refused.length !== 3) return { error: `expected 3 refusals, saw ${refused.length}` };
        if (!outcomes.every(o => o.reason === 'held by another process')) return { error: 'the refusal reason was lost' };
        return true;
    } finally {
        lock.withLock = async function counted(file, fn, options) {
            acquisitions++;
            if (holdMs > 0) await new Promise(r => setTimeout(r, holdMs));
            return realWithLock.call(this, file, fn, options);
        };
    }
});

test('flushAgents drains a burst and leaves nothing dirty', async () => {
    put('flush');
    internal._saveAgents().catch(() => {});
    internal._saveAgents().catch(() => {});
    await internal.flushAgents();
    const out = await internal._saveAgents();   // nothing queued behind it: it must write
    if (out.cancelled) return { error: 'a save after the drain was cancelled' };
    if (!onDisk().has([...internal._agents.keys()].pop())) return { error: 'the drained state is not on disk' };
    return true;
});

_chain.then(async () => {
    lock.withLock = realWithLock;
    await restoreRoster();
    console.log(`\n${results.failed === 0 ? '✅' : '❌'} ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
});
