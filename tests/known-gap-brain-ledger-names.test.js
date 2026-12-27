#!/usr/bin/env node
/**
 * Guest and operator-seat ledger brain names (T1137-VANT-96FFQ).
 *
 * BEFORE: both modules sanitised a brain name with
 *   brain.toLowerCase().replace(/[^a-z0-9_-]/g, '')
 * so valid brains `TeamA` and `teama` shared one `.guests.json` /
 * `operator-seats.json` roster (a guest or seat issued for one verified and
 * listed under the other), and `my.brain` collided with `mybrain`.
 *
 * AFTER: the brain segment is the canonical brain name (case and dots
 * preserved, max 64, no '..'), used for the ledger path, state-store and lock;
 * an invalid explicit brain name refuses typed instead of falling back to the
 * active brain.
 *
 * Pins:
 *   B1  guests: TeamA and teama keep separate ledgers (verify/list/revoke)
 *   B2  operator seats: TeamA and teama keep separate ledgers (verify/list/revoke)
 *   B3  dotted names: my.brain and mybrain stay separate for both ledgers
 *   B4  invalid brain names refuse typed for guests and operator seats
 *   B5  control: a plain lowercase brain still works and lands at its own path
 *
 * Run: node tests/known-gap-brain-ledger-names.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const guests = require(path.join(ROOT, 'lib', 'guests.js'));
const operatorSeat = require(path.join(ROOT, 'lib', 'operator-seat.js'));

let passed = 0, failed = 0;
const failures = [];
function check(name, fn) {
    try { fn(); passed++; console.log('  OK ' + name); }
    catch (e) {
        failed++;
        const msg = name + ': ' + (e && e.message ? e.message : e);
        failures.push(msg);
        console.log('  FAIL ' + msg.split('\n')[0]);
    }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-ledger-brain-names-'));
fs.mkdirSync(path.join(tmp, 'models', 'private', 'vant'), { recursive: true });
const prevCwd = process.cwd();
const prevBrain = process.env.VANT_BRAIN;
process.env.VANT_BRAIN = 'vant';
process.chdir(tmp);

function invalidBrain(fn, label) {
    assert.throws(fn, (e) => e && e.code === 'VAF_INPUT_INVALID' && /invalid brain name/i.test(String(e.message)),
        label + ': expected typed VAF_INPUT_INVALID invalid brain refusal');
}

console.log('\nGuest and operator-seat ledger brain names (T1137-VANT-96FFQ)\n');

try {
    check('B1 guests: TeamA and teama keep separate ledgers', () => {
        const upper = guests.issue('g-upper', { brain: 'TeamA', role: 'observer' });
        const lower = guests.issue('g-lower', { brain: 'teama', role: 'observer' });
        assert.strictEqual(guests._ledgerPath('TeamA'), path.join(tmp, 'models', 'private', 'TeamA', '.guests.json'));
        assert.strictEqual(guests._ledgerPath('teama'), path.join(tmp, 'models', 'private', 'teama', '.guests.json'));
        assert.ok(fs.existsSync(path.join(tmp, 'models', 'private', 'TeamA', '.guests.json')), 'TeamA ledger not written under TeamA');
        assert.ok(fs.existsSync(path.join(tmp, 'models', 'private', 'teama', '.guests.json')), 'teama ledger not written under teama');
        const upperList = guests.list({ brain: 'TeamA' });
        const lowerList = guests.list({ brain: 'teama' });
        assert.deepStrictEqual(upperList.map((g) => g.name), ['g-upper'], 'TeamA roster leaked: ' + JSON.stringify(upperList.map((g) => g.name)));
        assert.deepStrictEqual(lowerList.map((g) => g.name), ['g-lower'], 'teama roster leaked: ' + JSON.stringify(lowerList.map((g) => g.name)));
        assert.ok(guests.verify(upper.token, { brain: 'TeamA' }), 'TeamA guest did not verify under TeamA');
        assert.strictEqual(guests.verify(upper.token, { brain: 'teama' }), null, 'TeamA guest verified under teama');
        assert.ok(guests.verify(lower.token, { brain: 'teama' }), 'teama guest did not verify under teama');
        assert.strictEqual(guests.verify(lower.token, { brain: 'TeamA' }), null, 'teama guest verified under TeamA');
        assert.strictEqual(guests.revoke(upper.guest.id, { brain: 'teama' }), false, 'revoking under teama hit the TeamA guest');
        assert.ok(guests.verify(upper.token, { brain: 'TeamA' }), 'TeamA guest was revoked from the wrong brain');
    });

    check('B2 operator seats: TeamA and teama keep separate ledgers', () => {
        const upper = operatorSeat.issue('seat-upper', { brain: 'TeamA', expires: '1h' });
        const lower = operatorSeat.issue('seat-lower', { brain: 'teama', expires: '1h' });
        assert.strictEqual(operatorSeat._ledgerPath('TeamA'), path.join('models', 'private', 'TeamA', 'operator-seats.json'));
        assert.ok(fs.existsSync(path.join(tmp, 'models', 'private', 'TeamA', 'operator-seats.json')), 'TeamA seat ledger not written under TeamA');
        assert.ok(fs.existsSync(path.join(tmp, 'models', 'private', 'teama', 'operator-seats.json')), 'teama seat ledger not written under teama');
        assert.deepStrictEqual(operatorSeat.list({ brain: 'TeamA' }).map((s) => s.name), ['seat-upper']);
        assert.deepStrictEqual(operatorSeat.list({ brain: 'teama' }).map((s) => s.name), ['seat-lower']);
        assert.ok(operatorSeat.verify(upper.token, { brain: 'TeamA' }), 'TeamA seat did not verify under TeamA');
        assert.strictEqual(operatorSeat.verify(upper.token, { brain: 'teama' }), null, 'TeamA seat verified under teama');
        assert.ok(operatorSeat.verify(lower.token, { brain: 'teama' }), 'teama seat did not verify under teama');
        assert.strictEqual(operatorSeat.verify(lower.token, { brain: 'TeamA' }), null, 'teama seat verified under TeamA');
        assert.strictEqual(operatorSeat.revoke(upper.seat.id, { brain: 'teama' }), false, 'revoking under teama hit the TeamA seat');
        assert.ok(operatorSeat.verify(upper.token, { brain: 'TeamA' }), 'TeamA seat was revoked from the wrong brain');
    });

    check('B3 dotted brain names stay separate for both ledgers', () => {
        const gDot = guests.issue('g-dot', { brain: 'my.brain', role: 'observer' });
        const gPlain = guests.issue('g-plain', { brain: 'mybrain', role: 'observer' });
        assert.strictEqual(guests._ledgerPath('my.brain'), path.join(tmp, 'models', 'private', 'my.brain', '.guests.json'));
        assert.deepStrictEqual(guests.list({ brain: 'my.brain' }).map((g) => g.name), ['g-dot']);
        assert.deepStrictEqual(guests.list({ brain: 'mybrain' }).map((g) => g.name), ['g-plain']);
        assert.ok(guests.verify(gDot.token, { brain: 'my.brain' }));
        assert.strictEqual(guests.verify(gDot.token, { brain: 'mybrain' }), null, 'my.brain guest verified under mybrain');
        assert.ok(guests.verify(gPlain.token, { brain: 'mybrain' }));
        assert.strictEqual(guests.verify(gPlain.token, { brain: 'my.brain' }), null, 'mybrain guest verified under my.brain');

        const sDot = operatorSeat.issue('seat-dot', { brain: 'my.brain', expires: '1h' });
        operatorSeat.issue('seat-plain', { brain: 'mybrain', expires: '1h' });
        assert.strictEqual(operatorSeat._ledgerPath('my.brain'), path.join('models', 'private', 'my.brain', 'operator-seats.json'));
        assert.deepStrictEqual(operatorSeat.list({ brain: 'my.brain' }).map((s) => s.name), ['seat-dot']);
        assert.deepStrictEqual(operatorSeat.list({ brain: 'mybrain' }).map((s) => s.name), ['seat-plain']);
        assert.ok(operatorSeat.verify(sDot.token, { brain: 'my.brain' }));
        assert.strictEqual(operatorSeat.verify(sDot.token, { brain: 'mybrain' }), null, 'my.brain seat verified under mybrain');
    });

    check('B4 invalid explicit brain names refuse typed (no silent fallback)', () => {
        const g = guests.issue('g-valid', { brain: 'TeamA', role: 'observer' });
        const s = operatorSeat.issue('seat-valid', { brain: 'TeamA', expires: '1h' });
        for (const bad of ['bad name', '../escape', 'a..b', '.hidden', '-dash', 'x'.repeat(65)]) {
            invalidBrain(() => guests.issue('g-bad', { brain: bad }), 'guests.issue ' + bad);
            invalidBrain(() => guests.list({ brain: bad }), 'guests.list ' + bad);
            invalidBrain(() => guests.verify(g.token, { brain: bad }), 'guests.verify ' + bad);
            invalidBrain(() => guests.revoke(g.guest.id, { brain: bad }), 'guests.revoke ' + bad);
            invalidBrain(() => guests.pair('vhpair-whatever', { brain: bad }), 'guests.pair ' + bad);
            invalidBrain(() => guests._ledgerPath(bad), 'guests._ledgerPath ' + bad);
            invalidBrain(() => operatorSeat.issue('seat-bad', { brain: bad, expires: '1h' }), 'operatorSeat.issue ' + bad);
            invalidBrain(() => operatorSeat.list({ brain: bad }), 'operatorSeat.list ' + bad);
            invalidBrain(() => operatorSeat.verify(s.token, { brain: bad }), 'operatorSeat.verify ' + bad);
            invalidBrain(() => operatorSeat.revoke(s.seat.id, { brain: bad }), 'operatorSeat.revoke ' + bad);
            invalidBrain(() => operatorSeat._ledgerPath(bad), 'operatorSeat._ledgerPath ' + bad);
        }
        assert.ok(!fs.existsSync(path.join(tmp, 'models', 'private', 'bad name')), 'an invalid brain wrote a directory');
    });

    check('B5 control: plain lowercase brains still work at their own paths', () => {
        const g = guests.issue('g-lower-ctrl', { brain: 'plainbrain', role: 'observer' });
        assert.strictEqual(guests._ledgerPath('plainbrain'), path.join(tmp, 'models', 'private', 'plainbrain', '.guests.json'));
        assert.deepStrictEqual(guests.list({ brain: 'plainbrain' }).map((x) => x.name), ['g-lower-ctrl']);
        assert.ok(guests.verify(g.token, { brain: 'plainbrain' }));
        const s = operatorSeat.issue('seat-lower-ctrl', { brain: 'plainbrain', expires: '1h' });
        assert.strictEqual(operatorSeat._ledgerPath('plainbrain'), path.join('models', 'private', 'plainbrain', 'operator-seats.json'));
        assert.deepStrictEqual(operatorSeat.list({ brain: 'plainbrain' }).map((x) => x.name), ['seat-lower-ctrl']);
        assert.ok(operatorSeat.verify(s.token, { brain: 'plainbrain' }));
        // Omitting the brain resolves the active (VANT_BRAIN) brain as before.
        const def = guests.issue('g-default', { role: 'observer' });
        assert.deepStrictEqual(guests.list().map((x) => x.name), ['g-default']);
        assert.ok(def.token.startsWith('vguest_'));
    });
} finally {
    process.chdir(prevCwd);
    if (prevBrain === undefined) delete process.env.VANT_BRAIN; else process.env.VANT_BRAIN = prevBrain;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log('\n' + passed + ' passed, ' + failed + ' failed' + (failures.length ? '\n' + failures.map((f) => '  - ' + f).join('\n') : '') + '\n');
process.exit(failed ? 1 : 0);
