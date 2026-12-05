#!/usr/bin/env node
/**
 * Audit round 23 pins - the lifespan average divided by the wrong count.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round23-agentmetric.test.js
 *
 *   R23-M1  one completion WITH both stamps beside one completion missing
 *           `created` reported half the real lifespan (the sum's denominator
 *           was `completed`, which counts the stampless completion too).
 *   R23-M2  a roster whose completions carry no stamp answers the honest
 *           empty average, never NaN/Infinity (CONTROL).
 *   R23-M3  an ordinary single-agent cycle still reports its own lifespan
 *           and one sample (CONTROL - the fix must not change real numbers).
 *
 * The roster is built through the module's own spawn API; the two stamps are
 * forced on the live agent object returned by agents.get(), which is the same
 * object getMetrics() walks (no persistence round trip involved).
 */

'use strict';

// Scratch brain: spawn() persists the roster, and runtime.init() touches the
// brain — neither may land in the operator's live tree.
require('./scratch-brain').scratchBrain('r23metric' + Date.now().toString(36));
// spawn() is capability-gated (canSpawn) and a bare suite process starts with
// the explicit-deny static verdict — same posture agents-split.test.js takes.
require('../lib/sandbox').defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canSpawn: true
});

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

const agents = require('../lib/agents');
const internal = require('../lib/agents/internal');

function resetRoster() {
    // The registry is process-global; each pin starts from an empty one so a
    // leftover agent from a sibling pin cannot move the average.
    internal._agents.clear();
}

function spawnOne(name) {
    const a = agents.spawn({ name, role: 'pin' });
    assert(a && a.id, 'spawn refused (' + name + '): ' + JSON.stringify(a));
    const live = agents.get(a.id);
    assert(live, 'the spawned agent is not in the registry');
    return live;
}

(async () => {
    await check('R23-M1 a stampless completion does not dilute the average', async () => {
        resetRoster();
        const real = spawnOne('r23-real');
        real.completed = real.created + 1000;

        const stampless = spawnOne('r23-stampless');
        delete stampless.created;              // completion with no birth stamp
        stampless.completed = Date.now();

        const m = agents.getMetrics();
        assert(m.completed === 2, 'completed should count both completions: ' + m.completed);
        // The average is asserted FIRST so the discriminating failure names the
        // arithmetic (500 pre-fix) rather than the counter it also exposes.
        assert(m.avgLifespan === 1000,
            'avgLifespan ' + m.avgLifespan + ', expected the one real 1000 ms lifespan');
        assert(m.lifespanSamples === 1, 'samples ' + m.lifespanSamples + ', expected 1');
    });

    await check('R23-M2 no stamped completion answers the honest empty average (CONTROL)', async () => {
        resetRoster();
        const a = spawnOne('r23-none');
        delete a.created;
        a.completed = Date.now();

        const m = agents.getMetrics();
        // Deliberately no `lifespanSamples` assertion here: a CONTROL must hold
        // on the pre-fix tree too, and this pin grades the ANSWER, not the new
        // counter (M1 is the pin that names the counter).
        assert(m.avgLifespan === 0, 'empty average should be 0, got ' + m.avgLifespan);
        assert(Number.isFinite(m.avgLifespan), 'empty average is not finite: ' + m.avgLifespan);
    });

    await check('R23-M3 an ordinary cycle still reports its own lifespan (CONTROL)', async () => {
        resetRoster();
        const a = spawnOne('r23-normal');
        a.completed = a.created + 250;

        const m = agents.getMetrics();
        // Same reasoning as M2: one completion is one sample on BOTH trees, so
        // this grades that the fix did not change a real number.
        assert(m.completed === 1, 'completed ' + m.completed + ', expected 1');
        assert(m.avgLifespan === 250, 'avgLifespan ' + m.avgLifespan + ', expected 250');
    });

    resetRoster();
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
