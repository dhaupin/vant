#!/usr/bin/env node
/**
 * Audit round 38 pins - delegator sign-off on work the stream already completed.
 *
 * Round 26 fixed an unbounded stream index by pruning `_work` in complete()/
 * fail(). Sign-off (approve/reject) re-completes the SAME work item, and the
 * real crew flow is completeWork() then approve(), so the second call hit
 * `Work not found: w_...` for a row that plainly exists in the durable queue —
 * tests/three-agent-org.test.js went red on "completed and approved".
 *
 * The work layer now finds the row in the queue the stream module lists, calls
 * the stream module's own load() to rebuild its index for that stream, and
 * retries once. A genuinely unknown id still answers the stream's refusal.
 *
 *   R38-1  delegateAsync -> poll -> completeWork -> approve: approved, and the
 *          queue row records the sign-off (DISCRIMINATING: pre-fix "Work not
 *          found")
 *   R38-2  reject after complete works the same way (DISCRIMINATING)
 *   R38-3  approve of an id that never existed still refuses (no false receipt)
 *   R38-4  an ERROR-shaped delegation still earns NO trust and leaves the agent
 *          idle (round 21's law, unchanged)
 *   R38-5  CONTROL: a successful delegation still gains trust and emits
 *          agent:completed exactly once
 *   R38-6  CONTROL: enqueue -> approve without completing still works
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('r38work' + Date.now().toString(36));

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
sandbox.defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canSpawn: true, canExecute: true
});

const agents = require(path.join(ROOT, 'lib', 'agents'));
const stream = require(path.join(ROOT, 'lib', 'stream'));
const trust = require(path.join(ROOT, 'lib', 'trust'));
const event = require(path.join(ROOT, 'lib', 'event'));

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

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function listen(names) {
    const seen = [];
    const bus = (typeof event.on === 'function') ? event : (event.defaultEvent || null);
    const off = [];
    for (const name of names) {
        if (bus && typeof bus.on === 'function') {
            const fn = (data) => seen.push({ name, data });
            bus.on(name, fn);
            off.push([name, fn]);
        }
    }
    return { seen, stop: () => { for (const [name, fn] of off) { try { bus.off(name, fn); } catch (e) { /* noop */ } } } };
}

(async () => {
    const spawned = agents.spawn({ name: 'r38-' + Date.now().toString(36), role: 'pin', mcp: true });
    assert(!spawned.error, 'spawn refused: ' + JSON.stringify(spawned));
    const id = spawned.id;
    const FAILING_TASK = { mcp: { tool: 'brain_read', args: {} } };
    const OK_TASK = { mcp: { tool: 'event_sink_stats', args: {} } };

    try {
        await check('R38-1 completeWork then approve by the returned work id', async () => {
            const queued = await agents.delegateAsync(id, {
                operation: 'act', options: { station: 'mold' }
            });
            assert(queued && queued.workId, 'delegateAsync returned no work id: ' + JSON.stringify(queued));
            const polled = await agents.pollWork(id);
            assert(polled && !polled.error, 'pollWork did not hand out the item: ' + JSON.stringify(polled));
            const done = await agents.completeWork(queued.workId, { ok: true, station: 'mold' });
            assert(done && !done.error, 'completeWork refused: ' + JSON.stringify(done));

            const approved = await agents.approve(queued.workId, { note: 'ISO 9001 8.5.2 sign-off' });
            assert(approved && approved.approved === true,
                'approve after complete answered ' + JSON.stringify(approved) +
                ' (the stream pruned its index; sign-off must re-open the queued row)');

            const rows = stream.list(id) || [];
            const row = rows.find((w) => w && w.id === queued.workId);
            assert(row, 'the queue lost the row the sign-off was for: ' + JSON.stringify(rows));
            assert(row.result && row.result.status === 'approved',
                'the sign-off was not recorded on the queue row: ' + JSON.stringify(row.result));
        });

        await check('R38-2 reject after complete works through the same re-open', async () => {
            const queued = await agents.delegateAsync(id, { operation: 'act', options: { station: 'cure' } });
            assert(queued && queued.workId, 'delegateAsync returned no work id: ' + JSON.stringify(queued));
            await agents.pollWork(id);
            const done = await agents.completeWork(queued.workId, { ok: true });
            assert(done && !done.error, 'completeWork refused: ' + JSON.stringify(done));
            const rejected = await agents.reject(queued.workId, 'not to spec');
            assert(rejected && rejected.rejected === true,
                'reject after complete answered ' + JSON.stringify(rejected));
        });

        await check('R38-3 an id that never existed still refuses', async () => {
            const approved = await agents.approve('w_round38_missing');
            assert(approved && approved.error, 'a fabricated id was acked: ' + JSON.stringify(approved));
            assert(/Work not found/.test(String(approved.error)),
                'the refusal is not the stream\'s own: ' + JSON.stringify(approved));
            const rejected = await agents.reject('w_round38_missing', 'nope');
            assert(rejected && /Work not found/.test(String(rejected.error || '')),
                'reject acked a fabricated id: ' + JSON.stringify(rejected));
        });

        await check('R38-4 an error-shaped delegation earns no trust and leaves the agent idle', async () => {
            const before = trust.getScore(id);
            const bus = listen(['agent:completed', 'agent:failed']);
            let res;
            try { res = await agents.delegate(id, FAILING_TASK); } finally { bus.stop(); }
            const after = trust.getScore(id);
            assert(res && typeof res.error === 'string' && res.error.length > 0,
                'the refusal did not surface: ' + JSON.stringify(res));
            assert(after === before,
                'a refused delegation moved trust: ' + before + ' -> ' + after);
            const completed = bus.seen.filter((e) => e.name === 'agent:completed');
            const errored = bus.seen.filter((e) => e.name === 'agent:failed');
            assert(completed.length === 0,
                'agent:completed was emitted for refused work: ' + JSON.stringify(completed[0] && completed[0].data));
            assert(errored.length === 1,
                'agent:failed was not emitted exactly once: ' + JSON.stringify(bus.seen.map((e) => e.name)));
            const current = agents.get(id);
            assert(current && current.state === 'idle',
                'the agent was stranded after a refusal: ' + JSON.stringify(current && current.state));
        });

        await check('R38-5 CONTROL: a successful delegation still gains trust and completes', async () => {
            const before = trust.getScore(id);
            const bus = listen(['agent:completed', 'agent:failed']);
            let res;
            try { res = await agents.delegate(id, OK_TASK); } finally { bus.stop(); }
            const after = trust.getScore(id);
            assert(res && !res.error, 'a healthy delegation was refused: ' + JSON.stringify(res));
            assert(after > before, 'the success path stopped recording trust: ' + before + ' -> ' + after);
            const completed = bus.seen.filter((e) => e.name === 'agent:completed');
            assert(completed.length === 1,
                'agent:completed missing on the success path: ' + JSON.stringify(bus.seen.map((e) => e.name)));
        });

        await check('R38-6 CONTROL: enqueue then approve without completing still works', async () => {
            const queued = await agents.delegateAsync(id, { operation: 'act', options: { station: 'ship' } });
            assert(queued && queued.workId, 'delegateAsync returned no work id: ' + JSON.stringify(queued));
            const approved = await agents.approve(queued.workId, { note: 'straight to sign-off' });
            assert(approved && approved.approved === true,
                'a direct sign-off regressed: ' + JSON.stringify(approved));
        });
    } finally {
        try { await agents.terminate(id); } catch (e) { /* reaped below */ }
        try { await agents.flush(); } catch (e) { /* best effort */ }
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('R38 WORK FAIL: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
