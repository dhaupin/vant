#!/usr/bin/env node
/**
 * A hold's expiry is a DURATION, so it must not be measured by a clock that can
 * be moved (vant#639).
 *
 * THE FINDING. A hold stored `timeout = Date.now() + holdTimeout` and every
 * liveness answer was `nowWall() > timeout`. #637 made those answers REFUSE
 * while the clock guard is untrusted, which stops the immediate silent release -
 * but the settle window only delays the wrong answer, it does not prevent it,
 * and a first look after a step never had a guard baseline at all. Measured on
 * the pre-fix tree (`10b3824e`):
 *
 *   a hold with 300s left, wall stepped +1h, then the 60s settle window passed
 *     → `{held:false, reason:'expired'}` - a LIVE hold released by the step
 *   a hold 1s past its 300s window, wall stepped -2h before the first check
 *     → `{held:true}` - a DEAD hold resurrected by the step
 *   a row written by another process with 300s left, wall stepped -2h
 *     → refused while the guard settles, then answered live
 *
 * THE FIX. The row carries the monotonic deadline it was taken with, stamped
 * with a per-process epoch (`_MONO_EPOCH` in lib/escrow.js). A row this process
 * wrote answers from the monotonic reading - a `settimeofday` cannot move it -
 * and the wall reading is kept as the disagreement witness. A row another
 * process wrote has no origin we can use, so it answers from the absolute
 * expiry, and a `createdWall` in the future (the wall stepped back since it was
 * written) makes the caller REFUSE instead of resurrecting it.
 *
 * WHAT THIS SUITE GRADES:
 *   H1 a live hold is not released by a forward step (DISCRIMINATING: pre-fix
 *      expired after the settle window)
 *   H2 a dead hold is not kept alive by a backward step (DISCRIMINATING:
 *      pre-fix answers held)
 *   H3 the two readings' disagreement is reported, once, on the answer and as
 *      an `escrow:hold:inconsistent` event (DISCRIMINATING: no such field/event)
 *   H4 a row written ahead of this clock is refused, not answered live
 *      (DISCRIMINATING: pre-fix answers held after the settle window)
 *   H5 (control) a legacy row with neither stamp still answers from its
 *      absolute expiry, both directions. The two `held` assertions hold on
 *      BOTH trees; the `clock: 'absolute'` assertion is a SHAPE GUARD (the
 *      field does not exist pre-fix), so this pin is not counted as a flip.
 *   H6 loading the store does not prune a live hold after a forward step
 *      (DISCRIMINATING: pre-fix the load prunes it and checkHold says not_found)
 *   H7 (control) an honestly expired hold is still pruned at load, and so is a
 *      legacy expired row
 *   H8 a hold follows the INJECTABLE clock: `_hold` minted its deadline from
 *      `Date.now()`, so `clock.fake()` could not move a hold at all
 *      (DISCRIMINATING: pre-fix the hold never expires on a fake clock)
 *
 * Isolation: the store is cwd-anchored, so this suite chdirs to ONE throwaway
 * root BEFORE it requires any project module, then gives each pin its own brain.
 *
 * Run: node tests/escrow-hold-clock.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-holdclock-'));
process.chdir(TMP_ROOT);

// After the chdir, on purpose (see the header).
const clock = require(path.join(ROOT, 'lib', 'clock.js'));
const event = require(path.join(ROOT, 'lib', 'event.js'));
const escrowMod = require(path.join(ROOT, 'lib', 'escrow.js'));
const { Escrow } = escrowMod;

const HOLD = 300000;         // the default holdTimeout the pins assume
const HOUR = 3600000;
const SETTLE = 61000;        // past the guard's 60s monotonic settle window

const results = { passed: 0, failed: 0 };

function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

/** Point this process at a fresh brain under the throwaway root. */
function useBrain(name) {
    process.env.VANT_BRAIN = name;
    fs.mkdirSync(path.join(TMP_ROOT, 'models', 'private', name, 'orgchart'), { recursive: true });
    return name;
}
const storeFile = (brain) => path.join(TMP_ROOT, 'models', 'private', brain, 'orgchart', 'escrow.json');
const escrowIn = (opts) => new Escrow(Object.assign({ persistBudgets: true, holdTimeout: HOLD, defaultBudget: 1000 }, opts));

/** Run `fn`, answering the throw instead of letting it escape the pin. */
function attempt(fn) {
    try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, code: e.code, message: e.message }; }
}

/** Write a store by hand - the shape a DIFFERENT process (or an older binary) left. */
function writeStore(brain, holds) {
    fs.writeFileSync(storeFile(brain), JSON.stringify({
        budgets: {}, holds, approvals: {}, quotas: {}, saved: Date.now()
    }, null, 2));
}

/** Every pin starts the clock guard from scratch: it is per process and sticky. */
function resetGuard() {
    escrowMod._resetEscrowClockGuard();
}

console.log('\n=== escrow-hold-clock ===\n');

// ------------------------------------------------------------------- H1 ---
pin('H1 a live hold is not released by a forward step', () => {
    useBrain('qc-hc-h1');
    resetGuard();
    const fake = clock.fake(Date.now());
    clock.withSource(fake, () => {
        const e = escrowIn();
        const held = e.hold('h1', { amount: 1, agent: 'a' });
        assert.strictEqual(held.held, true, 'precondition: the hold did not take: ' + JSON.stringify(held));
        assert.strictEqual(e.checkHold('h1').held, true, 'precondition: the hold is not live');
        fake.jump(HOUR);                              // wall +1h, monotonic untouched
        const atJump = attempt(() => e.checkHold('h1'));
        assert.strictEqual(atJump.ok, false, 'the step was not refused at all (#637 regressed)');
        assert.strictEqual(atJump.code, 'E_CLOCK_UNTRUSTED', 'refusal code: ' + atJump.code);
        fake.tick(SETTLE);                            // the guard settles; real time passes
        const after = e.checkHold('h1');
        assert.strictEqual(after.held, true,
            'a live hold with 4m59s left was released by a +1h step: ' + JSON.stringify(after));
        assert.strictEqual(after.clock, 'monotonic',
            'the answer did not come from the monotonic reading: ' + after.clock);
    });
});

// ------------------------------------------------------------------- H2 ---
pin('H2 a dead hold is not kept alive by a backward step', () => {
    useBrain('qc-hc-h2');
    resetGuard();
    const fake = clock.fake(Date.now());
    clock.withSource(fake, () => {
        const e = escrowIn();
        e.hold('h2', { amount: 1, agent: 'a' });
        fake.tick(HOLD + 1000);        // ordinary time passing: the window is over
        fake.jump(-2 * HOUR);          // ...then the wall steps back, before any check
        const out = e.checkHold('h2');
        assert.strictEqual(out.held, false,
            'a hold 1s past its 300s window read live after a -2h step: ' + JSON.stringify(out));
        assert.strictEqual(out.reason, 'expired', 'expiry reason: ' + out.reason);
        assert.strictEqual(out.clock, 'monotonic', 'the expiry did not come from the monotonic reading');
    });
});

// ------------------------------------------------------------------- H3 ---
pin('H3 the disagreement between the two readings is reported, once', () => {
    useBrain('qc-hc-h3');
    resetGuard();
    const seen = [];
    const onInconsistent = (row) => seen.push(row);
    event.on('escrow:hold:inconsistent', onInconsistent);
    try {
        const fake = clock.fake(Date.now());
    clock.withSource(fake, () => {
            const e = escrowIn();
            e.hold('h3', { amount: 1, agent: 'a' });
            assert.strictEqual(e.checkHold('h3').inconsistent, undefined,
                'a hold inside its window was reported inconsistent');
            fake.jump(HOUR);
            attempt(() => e.checkHold('h3'));     // the guard detects the step here
            fake.tick(SETTLE);                    // and settles
            const a = e.checkHold('h3');
            assert.strictEqual(a.held, true, 'the hold was released instead of answered: ' + JSON.stringify(a));
            assert.strictEqual(a.inconsistent, true,
                'the answer does not flag the disagreement between the clocks: ' + JSON.stringify(a));
            // The settle window moves BOTH clocks, so it cancels: the skew the
            // answer reports is the step itself, not the waiting.
            assert.ok(Math.abs(a.skewMs - HOUR) < 5000,
                'the reported skew does not match the step: ' + a.skewMs);
            const b = e.checkHold('h3');
            assert.strictEqual(b.inconsistent, true, 'a later check lost the flag: ' + JSON.stringify(b));
        });
    } finally {
        event.off('escrow:hold:inconsistent', onInconsistent);
    }
    assert.strictEqual(seen.length, 1,
        'the same disagreement was reported ' + seen.length + ' times; one fact is one event');
    assert.strictEqual(seen[0].holdId, 'h3', 'the event does not name the hold: ' + JSON.stringify(seen[0]));
    assert.strictEqual(seen[0].source, 'monotonic', 'the event does not name the reading that decided it');
    assert.strictEqual(seen[0].monoLive, true, 'the event does not carry the monotonic verdict');
    assert.strictEqual(seen[0].wallLive, false, 'the event does not carry the wall verdict');
});

// ------------------------------------------------------------------- H4 ---
pin('H4 a row written ahead of this clock is refused, not answered live', () => {
    const brain = useBrain('qc-hc-h4');
    resetGuard();
    const now = Date.now();
    writeStore(brain, {
        cross: {
            condition: { amount: 1, agent: 'a' },
            timeout: now + HOLD,          // 300s left by its own stamp
            createdWall: now,             // written by another process, now
            agent: 'a', ownerPid: 999999
        }
    });
    const fake = clock.fake(now);
    clock.withSource(fake, () => {
        const e = escrowIn();             // the constructor samples the clock
        fake.jump(-2 * HOUR);             // the wall steps back
        attempt(() => e.checkHold('cross'));   // the guard detects it here
        fake.tick(SETTLE);                     // and settles
        const out = attempt(() => e.checkHold('cross'));
        assert.strictEqual(out.ok, false,
            'a row written 2h in the future of this clock answered: ' + JSON.stringify(out));
        assert.strictEqual(out.code, 'E_CLOCK_UNTRUSTED', 'the refusal is not typed: ' + out.code);
        assert.ok(/future/.test(out.message), 'the refusal does not say why: ' + out.message);
        assert.strictEqual(e._holds.has('cross'), true, 'the refused row was deleted instead of kept');
    });
});

// ------------------------------------------------------------------- H5 ---
pin('H5 (control) a legacy row answers from its absolute expiry, both ways', () => {
    const brain = useBrain('qc-hc-h5');
    resetGuard();
    const now = Date.now();
    writeStore(brain, {
        oldLive: { condition: { amount: 1, agent: 'a' }, timeout: now + HOLD, agent: 'a' },
        oldDead: { condition: { amount: 1, agent: 'b' }, timeout: now - 1000, agent: 'b' }
    });
    const fake = clock.fake(now);
    clock.withSource(fake, () => {
        const e = escrowIn();
        const live = e.checkHold('oldLive');
        assert.strictEqual(live.held, true, 'a legacy row with 300s left read dead: ' + JSON.stringify(live));
        assert.strictEqual(live.clock, 'absolute', 'a legacy row did not use its absolute expiry');
        const dead = e.checkHold('oldDead');
        assert.strictEqual(dead.held, false, 'a legacy row past its expiry read live: ' + JSON.stringify(dead));
        assert.strictEqual(dead.reason, 'expired', 'legacy expiry reason: ' + dead.reason);
    });
});

// ------------------------------------------------------------------- H6 ---
pin('H6 loading the store does not prune a live hold after a forward step', () => {
    useBrain('qc-hc-h6');
    resetGuard();
    let survived = null;
    const fake = clock.fake(Date.now());
    clock.withSource(fake, () => {
        const e = escrowIn();
        e.hold('h6', { amount: 1, agent: 'a' });
        e.checkHold('h6');
        fake.jump(HOUR);
        attempt(() => e.checkHold('h6'));   // detected
        fake.tick(SETTLE);                  // settled
        const reloaded = escrowIn();        // the load path prunes
        assert.strictEqual(reloaded._holds.has('h6'), true,
            'the load PRUNED a live hold because the wall moved: its row was deleted silently');
        survived = attempt(() => reloaded.checkHold('h6'));
    });
    assert.strictEqual(survived.ok && survived.value.held, true,
        'the reloaded hold answered ' + JSON.stringify(survived));
});

// ------------------------------------------------------------------- H7 ---
pin('H7 (control) an honestly expired hold is still pruned at load', () => {
    useBrain('qc-hc-h7');
    resetGuard();
    const e = escrowIn({ holdTimeout: 40 });
    e.hold('h7', { amount: 1, agent: 'a' });
    const t0 = Date.now();
    while (Date.now() - t0 < 80) { /* wait out the 40ms window */ }
    const reloaded = escrowIn({ holdTimeout: 40 });
    assert.strictEqual(reloaded._holds.has('h7'), false,
        'an honestly expired hold survived the load and counts toward maxHolds');

    // A row an OLDER binary wrote carries neither stamp: the absolute reading is
    // all there is, and it still prunes.
    const brain = 'qc-hc-h7';
    writeStore(brain, { legacyDead: { condition: { amount: 1, agent: 'b' }, timeout: Date.now() - 1000, agent: 'b' } });
    const legacy = escrowIn();
    assert.strictEqual(legacy._holds.has('legacyDead'), false, 'a legacy expired row survived the load');
});

// ------------------------------------------------------------------- H8 ---
pin('H8 a hold follows the injectable clock, not Date.now()', () => {
    useBrain('qc-hc-h8');
    resetGuard();
    const fake = clock.fake();          // far from the real wall
    clock.withSource(fake, () => {
        const e = escrowIn();
        e.hold('h8', { amount: 1, agent: 'a' });
        assert.strictEqual(e.checkHold('h8').held, true, 'precondition: the hold is not live');
        fake.tick(HOLD + 1000);
        const out = e.checkHold('h8');
        assert.strictEqual(out.held, false,
            'the hold did not expire on the injected clock - its deadline came from Date.now(): '
            + JSON.stringify(out));
        assert.strictEqual(out.reason, 'expired', 'expiry reason: ' + out.reason);
    });
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
process.exit(results.failed ? 1 : 0);
