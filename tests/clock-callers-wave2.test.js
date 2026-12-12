#!/usr/bin/env node
/**
 * Clock-guard callers, wave 2 (vant#637)
 *
 * THE GAP: `lib/clock-guard.js` refuses a freshness answer while the wall clock
 * is untrusted, and round 80 wired it into three sites (sudo, qos, api). Five
 * more decision points still compared `Date.now()` with a stored deadline:
 *
 *   lib/network.js          isExpired(timestamp, maxAge)
 *   lib/memory.js           _isExpired(entry)          (TTL rows and the cache)
 *   lib/escrow.js           a hold's timeout, the load-time hold prune, the
 *                            approval window, and the spend-rate window
 *   lib/persistent-grants.js list({ activeOnly })      (grant expiry)
 *   lib/habitat.js          a token's expiresAt and the cached identity `_exp`
 *
 * Each one inverts silently when the wall clock moves: a BACKWARD step
 * re-admits an expired token/approval/grant, a FORWARD step voids a live hold,
 * a live approval and a live grant at once. THE FIX: each decision asks the
 * guard first, and while the clock is untrusted it REFUSES with the guard's own
 * code (`E_CLOCK_UNTRUSTED`) instead of answering. The escrow load-time prune
 * deletes nothing while the clock is untrusted, so a forward step cannot erase
 * live holds. An ordinary clock behaves exactly as before.
 *
 * DISCRIMINATION, stated honestly. Every pin injects the jump through
 * `clock.fake()` and never sleeps: one decision takes the baseline sample, then
 * the fake moves ONLY the wall clock, then the same decision is asked again.
 * Against the pre-fix tree the jump pins do not fail with a wrong answer in the
 * old code path - they fail because the pre-fix site ANSWERS (false/null/expired)
 * where the fixed site REFUSES, and each pin asserts the refusal by its code.
 * The honest-clock pins are CONTROLS and pass on both trees. Verified by
 * temporarily replacing each site's guard call with the old `Date.now()`
 * comparison in a scratch copy under /tmp (never on disk here): N2, M5, M6,
 * E8, E10, G12 and H14 flip to a silent answer; the controls hold.
 *
 * The suite writes only to temp paths and a scratch brain (`qc-clock2`), never
 * to the operator's brain.
 *
 * Run: node tests/clock-callers-wave2.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

require('./scratch-brain').scratchBrain('qc-clock2');

const ROOT = path.resolve(__dirname, '..');
const clock = require(path.join(ROOT, 'lib', 'clock'));
const network = require(path.join(ROOT, 'lib', 'network'));
const memory = require(path.join(ROOT, 'lib', 'memory'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
const grants = require(path.join(ROOT, 'lib', 'persistent-grants'));
const Habitat = require(path.join(ROOT, 'lib', 'habitat'));

const HOUR = 3600 * 1000;

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else { results.failed++; console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err)); }
}

/** Run `fn` on a fake clock, then always restore the real source. */
async function withFake(fn) {
    const fake = clock.fake(Date.now());
    clock.setSource(fake);
    try {
        return await fn(fake);
    } finally {
        clock.resetSource();
    }
}

/** Did `fn` refuse with the guard's own code? */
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

const tempDirs = [];
function tempDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-clock2-'));
    tempDirs.push(d);
    return d;
}

(async () => {
    // ---------------------------------------------------------------- N1 ---
    // CONTROL: on an honest clock the freshness answer is the old one.
    await withFake(async (fake) => {
        network._resetNetworkClockGuard();
        const now = fake.wallNow;
        const fresh = network.isExpired(now - 1000, 60000);
        const stale = network.isExpired(now - 120000, 60000);
        report('N1 control: a fresh stamp is not expired and an old one is, on an honest clock',
            fresh === false && stale === true, JSON.stringify({ fresh, stale }));
        network._resetNetworkClockGuard();
    });

    // ---------------------------------------------------------------- N2 ---
    // A forward step makes an expired stamp look fresh (a captured response read
    // as current). The fixed site refuses; the pre-fix one answers `false`.
    await withFake(async (fake) => {
        network._resetNetworkClockGuard();
        const stamp = fake.wallNow - 120000;
        network.isExpired(stamp, 60000);          // the baseline sample
        fake.jump(HOUR);
        const out = refusesWithClock(() => network.isExpired(stamp, 60000));
        const census = network.clockRefusals();
        report('N2 a forward clock step refuses the network freshness check instead of reading stale as fresh',
            out.refused === true && census >= 1,
            JSON.stringify({ out, census }));
        network._resetNetworkClockGuard();
    });

    // ---------------------------------------------------------------- M3 ---
    // CONTROL: the memory TTL answer is unchanged on an honest clock.
    await withFake(async (fake) => {
        memory._resetMemoryClockGuard();
        const live = memory.memory._isExpired({ expiresAt: fake.wallNow + 60000 });
        const dead = memory.memory._isExpired({ expiresAt: fake.wallNow - 60000 });
        const noTtl = memory.memory._isExpired({});
        report('M3 control: a live TTL row is not expired, a past one is, and no TTL asks the clock nothing',
            live === false && dead === true && noTtl === false, JSON.stringify({ live, dead, noTtl }));
        memory._resetMemoryClockGuard();
    });

    // ---------------------------------------------------------------- M4 ---
    // A forward step would make every live row look dead: the cache empties and
    // a stored state row vanishes. The TTL answer must refuse instead.
    await withFake(async (fake) => {
        memory._resetMemoryClockGuard();
        const entry = { expiresAt: fake.wallNow + 60000 };
        memory.memory._isExpired(entry);          // the baseline sample
        fake.jump(HOUR);
        const out = refusesWithClock(() => memory.memory._isExpired(entry));
        const census = memory.clockRefusals();
        report('M4 a forward clock step refuses the memory TTL check instead of emptying a live row',
            out.refused === true && census >= 1,
            JSON.stringify({ out, census }));
        memory._resetMemoryClockGuard();
    });

    // ---------------------------------------------------------------- M5 ---
    // The refusal must REACH the caller: `recall()` treats any error on its disk
    // branch as a miss, so a swallowed clock refusal answered as "no such row".
    await withFake(async (fake) => {
        memory._resetMemoryClockGuard();
        await memory.state('clock2-key', 'clock2-value', { ttl: 60000 });
        const first = await memory.recall('clock2-key');
        fake.jump(HOUR);
        const out = await refusesAsyncWithClock(() => memory.recall('clock2-key'));
        report('M5 a clock refusal is not swallowed by recall(): it is not reported as a miss',
            first === 'clock2-value' && out.refused === true,
            JSON.stringify({ first, out }));
        memory._resetMemoryClockGuard();
    });

    // ---------------------------------------------------------------- E6 ---
    // CONTROL: a live hold is held and an expired one reads expired, honestly.
    await withFake(async (fake) => {
        escrow._resetEscrowClockGuard();
        const live = new escrow.Escrow({ persistBudgets: false, holdTimeout: 60000 });
        live.hold('clock2-live', { agent: 'pin' });
        const held = live.checkHold('clock2-live');
        // Ordinary time passing (both clocks) is what expires a hold; the pin
        // does not fake that with a negative timeout.
        const stale = new escrow.Escrow({ persistBudgets: false, holdTimeout: 1000 });
        stale.hold('clock2-stale', { agent: 'pin' });
        fake.tick(5000);
        const expired = stale.checkHold('clock2-stale');
        report('E6 control: a live hold answers held, and an honestly expired hold answers expired',
            held.held === true && expired.held === false && expired.reason === 'expired',
            JSON.stringify({ held, expired }));
        escrow._resetEscrowClockGuard();
    });

    // ---------------------------------------------------------------- E7 ---
    // A forward step expires every live hold at once. The fixed site refuses,
    // and - the half that matters - the hold is still there afterwards.
    await withFake(async (fake) => {
        escrow._resetEscrowClockGuard();
        const e = new escrow.Escrow({ persistBudgets: false, holdTimeout: 60000 });
        e.hold('clock2-jump', { agent: 'pin' });
        e.checkHold('clock2-jump');               // the baseline sample
        fake.jump(HOUR);
        const out = refusesWithClock(() => e.checkHold('clock2-jump'));
        const stillHeld = e._holds.has('clock2-jump');
        const census = escrow.clockRefusals();
        report('E7 a forward clock step refuses the hold check, and the live hold is NOT silently voided',
            out.refused === true && stillHeld === true && census >= 1,
            JSON.stringify({ out, stillHeld, census }));
        escrow._resetEscrowClockGuard();
    });

    // ---------------------------------------------------------------- E8 ---
    // The approval window in the replay direction: a backward step makes an
    // expired approval look live again, so the check must refuse.
    await withFake(async (fake) => {
        escrow._resetEscrowClockGuard();
        const e = new escrow.Escrow({ persistBudgets: false, approvalTtlMs: 60000 });
        const minted = e.requestApproval('delete', 'clock2 pin', { ttlMs: 60000 });
        // The expiry question is asked for an APPROVED record (an unapproved one
        // answers `not_satisfied` before any clock is read), so approve it: that
        // is the row a backward step would re-admit.
        e.approve(minted.approvalId, 'operator');
        const control = e.checkApproval(minted.approvalId);
        e.checkApproval(minted.approvalId);        // the baseline sample
        fake.jump(-HOUR);
        const out = refusesWithClock(() => e.checkApproval(minted.approvalId));
        report('E8 a backward clock step refuses the approval check instead of re-admitting it',
            control && control.approved === true && out.refused === true,
            JSON.stringify({ control, out }));
        escrow._resetEscrowClockGuard();
    });

    // ---------------------------------------------------------------- E9 ---
    // CONTROL: on an honest clock the approval lifecycle still answers.
    await withFake(async () => {
        escrow._resetEscrowClockGuard();
        const e = new escrow.Escrow({ persistBudgets: false, approvalTtlMs: 60000 });
        const minted = e.requestApproval('delete', 'clock2 pin', { ttlMs: 60000 });
        const approved = e.approve(minted.approvalId, 'operator');
        const checked = e.checkApproval(minted.approvalId);
        report('E9 control: an honest clock approves and still reports the approval',
            approved.approved === true && checked && checked.approved === true,
            JSON.stringify({ approved, checked }));
        escrow._resetEscrowClockGuard();
    });

    // --------------------------------------------------------------- G10 ---
    // CONTROL: a live grant allows, and an honestly expired one answers expired.
    await withFake(async (fake) => {
        grants._resetGrantsClockGuard();
        const ledgerPath = path.join(tempDir(), 'grants.jsonl');
        const g = new grants.PersistentGrants({ ledgerPath, ttlMs: 60000, now: () => clock.nowWall() });
        g.persist({ capability: 'canExec', grantor: 'clock2-pin' });
        const live = g.allows('canExec');
        fake.tick(120000);                        // ordinary time passing
        const expired = g.allows('canExec');
        report('G10 control: a live grant allows, and ordinary passing time expires it by name',
            live.allowed === true && expired.allowed === false && expired.reason === 'expired',
            JSON.stringify({ live, expired }));
        grants._resetGrantsClockGuard();
    });

    // --------------------------------------------------------------- G11 ---
    // A backward step revives an expired grant (authority returns). Refuse.
    await withFake(async (fake) => {
        grants._resetGrantsClockGuard();
        const ledgerPath = path.join(tempDir(), 'grants.jsonl');
        const g = new grants.PersistentGrants({ ledgerPath, ttlMs: 60000, now: () => clock.nowWall() });
        g.persist({ capability: 'canExec', grantor: 'clock2-pin' });
        g.allows('canExec');                       // the baseline sample
        fake.jump(-HOUR);
        const out = refusesWithClock(() => g.allows('canExec'));
        const census = grants.clockRefusals();
        report('G11 a backward clock step refuses the grant check instead of reviving an expired grant',
            out.refused === true && census >= 1,
            JSON.stringify({ out, census }));
        grants._resetGrantsClockGuard();
    });

    // ---------------------------------------------------------------- E10 ---
    // (vant#639 follow-up) The MINT and the CHECK must read the same clock.
    // `requestApproval` stamped `createdAt` from `Date.now()` while
    // `_approvalExpired()` compared against `clock.nowWall()`, so a mint under
    // an injected clock was stamped with the REAL time and its own window
    // measured a different span. Measured pre-fix: the stamp carries the real
    // wall time, and an approval 61 s past its window still reads live.
    await withFake(async (fake) => {
        escrow._resetEscrowClockGuard();
        fake.jump(-HOUR);                          // the injected clock is 1 h off the real one
        const e = new escrow.Escrow({ persistBudgets: false, approvalTtlMs: 60000 });
        const minted = e.requestApproval('delete', 'clock2 stamp pin', { ttlMs: 60000 });
        const row = e._approvals.get(minted.approvalId);
        const stamped = row && row.createdAt === fake.wallNow;
        e.approve(minted.approvalId, 'operator');
        fake.tick(61000);                          // honestly past the record window
        const after = e.checkApproval(minted.approvalId);
        report('E10 the approval is stamped by the clock surface, and its own window expires it',
            stamped === true && after && after.approved === false && after.reason === 'expired',
            JSON.stringify({ stamped, at: row && row.createdAt, wall: fake.wallNow, after }));
        escrow._resetEscrowClockGuard();
    });

    // --------------------------------------------------------------- H12 ---
    // CONTROL: on an honest clock an expired token still answers null. The guard
    // gates the answer; it does not replace the expiry rule.
    await withFake(async (fake) => {
        Habitat._resetHabitatClockGuard();
        const h = new Habitat({ persistence: false });
        const raw = 'vant_clock2_control';
        h.tokens[h._tokenHash(raw)] = { hash: h._tokenHash(raw), agentId: 'clock2-agent', mintedAt: fake.wallNow, expiresAt: fake.wallNow + 1000 };
        fake.tick(5000);                           // honestly past the expiry
        const expired = h.verifyToken(raw);
        const unknown = h.verifyToken('vant_clock2_unknown');
        report('H12 control: an honestly expired token reads null, and an unknown token needs no clock',
            expired === null && unknown === null, JSON.stringify({ expired, unknown }));
        Habitat._resetHabitatClockGuard();
    });

    // --------------------------------------------------------------- H13 ---
    // A backward step re-admits an expired token. `verifyToken` must refuse.
    await withFake(async (fake) => {
        Habitat._resetHabitatClockGuard();
        const h = new Habitat({ persistence: false });
        const raw = 'vant_clock2_jump';
        h.tokens[h._tokenHash(raw)] = { hash: h._tokenHash(raw), agentId: 'clock2-agent', mintedAt: fake.wallNow, expiresAt: fake.wallNow + 60000 };
        h.verifyToken(raw);                        // the baseline sample
        fake.jump(-HOUR);
        const out = refusesWithClock(() => h.verifyToken(raw));
        const census = Habitat.clockRefusals();
        report('H13 a backward clock step refuses the token check instead of re-admitting an expired token',
            out.refused === true && census >= 1,
            JSON.stringify({ out, census }));
        Habitat._resetHabitatClockGuard();
    });

    // --------------------------------------------------------------- H14 ---
    // The cached identity dies with its token: the same decision behind
    // `context()` must refuse too, or a cached principal outlives its token.
    await withFake(async (fake) => {
        Habitat._resetHabitatClockGuard();
        const h = new Habitat({ persistence: false });
        const token = 'vant_clock2_ctx';
        h.contexts.set(token, { userId: 'clock2-user', roles: [], _exp: fake.wallNow + 60000 });
        const control = await h.context(token);
        fake.jump(HOUR);
        const out = await refusesAsyncWithClock(() => h.context(token));
        report('H14 a forward clock step refuses the cached-token check instead of serving an unverifiable identity',
            control && control.userId === 'clock2-user' && out.refused === true,
            JSON.stringify({ control: control && control.userId, out }));
        Habitat._resetHabitatClockGuard();
    });
})()
    .catch((e) => {
        results.failed++;
        console.log('  ✗ the suite threw before it finished: ' + (e && e.stack ? e.stack.split('\n')[0] : String(e)));
    })
    .finally(() => {
        for (const d of tempDirs) {
            try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ }
        }
        console.log('\n=== clock callers wave 2: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
        process.exit(results.failed > 0 ? 1 : 0);
    });
