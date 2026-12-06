#!/usr/bin/env node
/**
 * Round 58 — state-store evidence and the corruption-vs-absence verdict.
 *
 *   S1  `treeFor` answers CORRUPT for a file that does not parse (cold and
 *       warm) instead of ABSENT — "start fresh" must not include "it was torn".
 *   S2  a parseable payload without the protocol marker is UNMARKED, and a
 *       missing file is still ABSENT (control).
 *   S3  `verifyStateRoot` carries the CORRUPT state through (it used to hand
 *       back ABSENT + a reason).
 *   S4  `clearVerdict` keeps `.corrupt-*` evidence for bytes that do not parse,
 *       names it in the verdict, and only then deletes the file.
 *   S5  a normal clear is unchanged and carries no evidence (control); an
 *       absent file is still `{ok:true, removed:false}`.
 *   S6  an UNMARKED (foreign but parseable) file is evidence too — a clear must
 *       not be the one path that destroys bytes it cannot read.
 *
 * Run: node tests/audit-round58-statestore.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { brainPath } = require('./brain-path');
// Hermetic: this suite owns its brain; it never reads or writes the operator's.
require('./scratch-brain').scratchBrain('r58statestore' + Date.now().toString(36));

const stateStore = require(path.join(ROOT, 'lib', 'state-store'));

let passed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function write(rel, content) {
    const abs = brainPath(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    return abs;
}

(async () => {
    console.log('\n\u26a0 ROUND 58 (state-store evidence / verdict) PINS\n');

    require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
        canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
    });

    await test('S1 treeFor: a torn file is CORRUPT, never ABSENT', async () => {
        const rel = 'state/r58-torn.json';
        write(rel, '{"version":1,"static":{"keep":"me"}');
        if (stateStore.treeHot && stateStore.treeHot.clear) stateStore.treeHot.clear();
        for (const pass of ['cold', 'warm']) {
            const r = stateStore.treeFor(rel);
            assert(r.state === 'CORRUPT', pass + ': expected CORRUPT, got ' + JSON.stringify(r));
            assert(r.reason === 'corrupt', pass + ': expected reason corrupt, got ' + JSON.stringify(r));
        }
        fs.rmSync(brainPath(rel), { force: true });
    });

    await test('S2 treeFor: UNMARKED is its own state; ABSENT still means missing', async () => {
        const rel = 'state/r58-foreign.json';
        write(rel, JSON.stringify({ hello: 1 }));
        if (stateStore.treeHot && stateStore.treeHot.clear) stateStore.treeHot.clear();
        const r = stateStore.treeFor(rel);
        assert(r.state === 'UNMARKED' && r.reason === 'unmarked', 'got ' + JSON.stringify(r));
        fs.rmSync(brainPath(rel), { force: true });
        const missing = stateStore.treeFor('state/r58-never-existed.json');
        assert(missing.state === 'ABSENT' && missing.reason === 'missing',
            'a missing file must still be ABSENT: ' + JSON.stringify(missing));
    });

    await test('S3 verifyStateRoot carries CORRUPT through', async () => {
        const rel = 'state/r58-verify.json';
        write(rel, '{not json');
        if (stateStore.treeHot && stateStore.treeHot.clear) stateStore.treeHot.clear();
        const v = stateStore.verifyStateRoot(rel);
        assert(v.state === 'CORRUPT', 'verifyStateRoot flattened corruption: ' + JSON.stringify(v));
        assert(v.ok === false, 'a corrupt file must not verify');
        fs.rmSync(brainPath(rel), { force: true });
    });

    await test('S4 clearVerdict: torn bytes are kept as .corrupt-* evidence, then removed', async () => {
        const rel = 'state/r58-clear.json';
        const raw = '{"version":1,"entries":[{"action":"keep.me"}';
        write(rel, raw);
        const v = stateStore.clearVerdict(rel);
        assert(v.ok === true && v.removed === true, 'clear refused: ' + JSON.stringify(v));
        assert(v.corrupt === true, 'the verdict did not name the bytes as corrupt: ' + JSON.stringify(v));
        assert(typeof v.evidence === 'string' && v.evidence.includes('.corrupt-'),
            'no evidence was named: ' + JSON.stringify(v));
        assert(!fs.existsSync(brainPath(rel)), 'the state file should be gone');
        const evidenceAbs = path.join(path.dirname(brainPath(rel)), v.evidence);
        assert(fs.existsSync(evidenceAbs), 'the evidence file does not exist at ' + evidenceAbs);
        assert(fs.readFileSync(evidenceAbs, 'utf8') === raw, 'evidence bytes are not the torn bytes');
        fs.rmSync(evidenceAbs, { force: true });
    });

    await test('S5 control: a normal clear is unchanged and keeps no evidence', async () => {
        const rel = 'state/r58-normal.json';
        write(rel, JSON.stringify({ kind: 'vant-protocol-state', module: 'r58', version: 1, data: {} }));
        const v = stateStore.clearVerdict(rel);
        assert(v.ok === true && v.removed === true, 'a normal clear was refused: ' + JSON.stringify(v));
        assert(v.corrupt === false && v.evidence === null,
            'a normal clear claimed evidence: ' + JSON.stringify(v));
        const absent = stateStore.clearVerdict('state/r58-clear-never.json');
        assert(absent.ok === true && absent.removed === false && absent.corrupt === false,
            'an absent file must be ok/not-removed: ' + JSON.stringify(absent));
    });

    await test('S6 clearVerdict: a foreign-but-parseable file is evidence too', async () => {
        const rel = 'state/r58-unmarked.json';
        const raw = JSON.stringify({ foreign: true, rows: [1, 2, 3] });
        write(rel, raw);
        const v = stateStore.clearVerdict(rel);
        assert(v.removed === true, 'clear refused: ' + JSON.stringify(v));
        assert(v.corrupt === true && v.evidence, 'foreign bytes were deleted without evidence: ' + JSON.stringify(v));
        const evidenceAbs = path.join(path.dirname(brainPath(rel)), v.evidence);
        assert(fs.readFileSync(evidenceAbs, 'utf8') === raw, 'evidence bytes are not the original');
        fs.rmSync(evidenceAbs, { force: true });
    });

    console.log('\n=== round 58 state-store: ' + passed + ' passed, ' + failures.length + ' failed ===');
    if (failures.length) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failures.length ? 1 : 0);
})();
