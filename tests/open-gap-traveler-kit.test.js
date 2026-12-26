#!/usr/bin/env node
/**
 * Traveler kit legacy schemaRize shape parity (open gap: traveler-contract
 * legacy schemaRize shape).
 *
 * THE GAP. web/kit/contracts/traveler-contract.js schemaRize() built the tr/0
 * lift with Object.assign({}, t, ...), so legacy fields leaked through: a
 * missing or stale `v` survived, `from` could be absent, slots defaults were
 * not stamped, and a carried signer ring kept its legacy order. lib/traveler.js
 * schemaRize() emits the canonical current shape (current `v`, default `from`,
 * sorted signers, canonical field set). The kit cannot compute the content
 * address (no crypto by contract), so it keeps the legacy id until the
 * sender's hash layer re-addresses; every other field must agree.
 *
 * THE PINS
 *   P1 a minimal legacy tr/0 packet lifts to the canonical shape (from, v,
 *      seq, rized, rize step) with unknown legacy keys dropped
 *   P2 a legacy packet with stale v:{major:1}, no from and unsorted signers
 *      lifts with v:{major:2}, from default and the ring sorted
 *   P3 kit and lib legacy output agree field-for-field after normalizing the
 *      two allowed differences (kit keeps legacy id; lib stamps Date.now on
 *      the rize step)
 *   P4 the lifted kit packet passes the kit shape law
 *   P5 a current tr/1 packet is untouched (control)
 *
 * Run: node tests/open-gap-traveler-kit.test.js
 */
'use strict';

const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const KIT = require(path.join(ROOT, 'web', 'kit', 'contracts', 'traveler-contract.js'));
const T = require(path.join(ROOT, 'lib', 'traveler.js'));

let pass = 0, fail = 0;
function check(name, fn) {
    try {
        fn();
        pass++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        fail++;
        console.log('  \u2717 ' + name + ' :: ' + (e && e.message ? e.message : e));
    }
}

function normalizeShape(traveler) {
    const out = Object.assign({}, traveler);
    out.id = '<id>';
    out.steps = (traveler.steps || []).map((step, i) => {
        const copy = Object.assign({}, step);
        if (step.op === 'rize' && i === traveler.steps.length - 1) copy.ts = '<ts>';
        return copy;
    });
    return out;
}

console.log('\n\ud83e\uddf3 TRAVELER KIT LEGACY schemaRize SHAPE\n');

check('P1 minimal tr/0 lift emits the canonical shape and drops unknown legacy keys', () => {
    const legacy = {
        tr: 'tr/0',
        id: 'a'.repeat(16),
        slots: { x: 1 },
        steps: [{ seq: 1, op: 'open', by: 'legacy', ts: 0 }],
        legacyOnly: true
    };
    const lifted = KIT.schemaRize(legacy);
    assert.strictEqual(lifted.tr, 'tr/1');
    assert.strictEqual(lifted.av, 2);
    assert.strictEqual(lifted.id, legacy.id);
    assert.strictEqual(lifted.from, 'vant-traveler');
    assert.strictEqual(lifted.seq, 2);
    assert.deepStrictEqual(lifted.slots, { x: 1 });
    assert.deepStrictEqual(lifted.v, { major: 2 });
    assert.deepStrictEqual(lifted.rized, { from: 'tr/0', to: 'tr/1' });
    assert.strictEqual(lifted.steps.length, 2);
    assert.strictEqual(lifted.steps[1].op, 'rize');
    assert.strictEqual(lifted.steps[1].by, 'unknown');
    assert.strictEqual(lifted.steps[1].from, 'tr/0');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(lifted, 'legacyOnly'), false);
});

check('P2 stale v, missing from and unsorted signers lift canonically', () => {
    const legacy = {
        tr: 'tr/0',
        av: 2,
        id: 'b'.repeat(16),
        slots: { y: 2 },
        steps: [{ seq: 1, op: 'open', by: 'old', ts: 0 }],
        v: { major: 1 },
        signers: ['zeta', 'alpha']
    };
    const lifted = KIT.schemaRize(legacy);
    assert.strictEqual(lifted.from, 'vant-traveler');
    assert.deepStrictEqual(lifted.v, { major: 2 });
    assert.deepStrictEqual(lifted.signers, ['alpha', 'zeta']);
    assert.strictEqual(lifted.seq, 2);
});

check('P3 kit and lib legacy shape agree except preserved id and rize timestamp', () => {
    const fixtures = [
        {
            tr: 'tr/0',
            id: 'c'.repeat(16),
            slots: { a: 1 },
            steps: [{ seq: 1, op: 'open', by: 'legacy', ts: 0 }]
        },
        {
            tr: 'tr/0',
            av: 2,
            id: 'd'.repeat(16),
            from: 'old-front',
            slots: {},
            steps: [{ seq: 1, op: 'open', by: 'old-front', ts: 7 }],
            v: { major: 1 },
            signers: ['b', 'a'],
            legacyOnly: true
        }
    ];
    for (const legacy of fixtures) {
        const kitOut = KIT.schemaRize(JSON.parse(JSON.stringify(legacy)));
        const libOut = T.schemaRize(JSON.parse(JSON.stringify(legacy)));
        assert.deepStrictEqual(normalizeShape(kitOut), normalizeShape(libOut));
    }
});

check('P4 the lifted kit packet passes the kit shape law', () => {
    const legacy = {
        tr: 'tr/0',
        id: 'e'.repeat(16),
        slots: {},
        steps: [{ seq: 1, op: 'open', by: 'legacy', ts: 0 }]
    };
    const lifted = KIT.schemaRize(legacy);
    assert.strictEqual(KIT.travelerShape(lifted), null);
});

check('P5 a current tr/1 packet is untouched (control)', () => {
    const current = KIT.wireTraveler({ id: 'f'.repeat(16), from: 'kit-sender', slots: { ok: true } });
    const same = KIT.schemaRize(current);
    assert.strictEqual(same.id, current.id);
    assert.strictEqual(same.tr, 'tr/1');
    assert.strictEqual(same.rized, undefined);
    assert.deepStrictEqual(same.slots, current.slots);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail === 0 ? 0 : 1);
