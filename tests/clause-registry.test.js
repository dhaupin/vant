#!/usr/bin/env node
/**
 * Clause registry pins (vant#567, scripts/clause-registry.js).
 *
 * The registry is a claim that "this control has a mechanism in this tree".
 * A claim like that only means something if the validator REFUSES the ways it
 * can go false: a deleted script, a renamed function, a clause that lists an
 * evidence file nobody wrote, a gap dressed up as a mapped clause.
 *
 * Which pins discriminate: C1 and C2 hold on any tree that ships the registry
 * (they grade the committed file, not a code change). C3 to C8 are behavioural:
 * each one hand-builds a broken registry and asserts the named refusal, so a
 * validator that only checked JSON syntax fails them. C9 proves the CLI exit
 * code, because a gate nobody wires into CI cannot fail a build.
 *
 * Run: node tests/clause-registry.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { runBin } = require('./_child');
const { validate, loadRegistry, CODES, REGISTRY_REL } = require(path.join(ROOT, 'scripts', 'clause-registry'));

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

function codes(result) {
    return result.problems.map((p) => p.code);
}

/** A copy of the committed registry, mutated by the caller. */
function draft() {
    return JSON.parse(JSON.stringify(loadRegistry(path.join(ROOT, REGISTRY_REL))));
}

console.log('\n\ud83d\udccb Clause registry pins\n');

const committed = loadRegistry(path.join(ROOT, REGISTRY_REL));

pin('C1 the committed registry validates against the tree', () => {
    const result = validate(committed);
    assert.deepStrictEqual(result.problems, []);
    assert.strictEqual(result.ok, true);
    assert.ok(result.counts.clauses >= 15, 'expected at least 15 mapped clauses, got ' + result.counts.clauses);
});

pin('C2 every mapped clause names a mechanism and an evidence artefact', () => {
    const result = validate(committed);
    assert.strictEqual(result.clauses.length, committed.clauses.length,
        'a clause dropped out of the resolved set');
    for (const row of result.clauses) {
        assert.ok(row.mechanism.path, row.id + ' has no mechanism path');
        assert.ok(row.evidence.path, row.id + ' has no evidence path');
        assert.ok(row.note && row.note.length > 20, row.id + ' has no note explaining the mapping');
    }
    assert.ok(result.counts.gaps >= 3, 'gaps must be named, not hidden: got ' + result.counts.gaps);
});

pin('C3 a mechanism path that does not exist refuses E_MECHANISM_MISSING', () => {
    const reg = draft();
    reg.clauses[0].mechanism = { kind: 'doc', path: 'docs/this-page-does-not-exist.md' };
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.MISSING), 'got ' + JSON.stringify(codes(result)));
});

pin('C4 a renamed function refuses E_MECHANISM_SYMBOL (the file exists, the text does not)', () => {
    const reg = draft();
    reg.clauses[0].mechanism = { kind: 'code', path: 'lib/gate.js', contains: 'function checkCapabilityRenamed(' };
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.SYMBOL), 'got ' + JSON.stringify(codes(result)));
});

pin('C5 a duplicate clause id refuses E_CLAUSE_DUPLICATE', () => {
    const reg = draft();
    reg.clauses.push(JSON.parse(JSON.stringify(reg.clauses[0])));
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.DUPLICATE), 'got ' + JSON.stringify(codes(result)));
});

pin('C6 a clause with no mechanism refuses E_CLAUSE_NO_MECHANISM', () => {
    const reg = draft();
    delete reg.clauses[0].mechanism;
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.NO_MECHANISM), 'got ' + JSON.stringify(codes(result)));
});

pin('C7 an evidence artefact nobody wrote refuses E_EVIDENCE_MISSING', () => {
    const reg = draft();
    reg.clauses[0].evidence = { kind: 'test', path: 'tests/no-such-evidence.test.js' };
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.EVIDENCE), 'got ' + JSON.stringify(codes(result)));
});

pin('C8 a gap that names a mechanism refuses E_GAP_OVERLAP, and a mapped id cannot be a gap', () => {
    const reg = draft();
    reg.gaps[0] = { id: reg.gaps[0].id, title: 'x', why: 'a mechanism exists after all', mechanism: { kind: 'script', path: 'scripts/cadence.js' } };
    assert.ok(codes(validate(reg)).includes(CODES.GAP_OVERLAP), 'a gap with a mechanism must refuse');

    const reg2 = draft();
    reg2.gaps[0] = { id: reg2.clauses[0].id, title: 'x', why: 'the same clause twice in two lists' };
    assert.ok(codes(validate(reg2)).includes(CODES.GAP_OVERLAP), 'a mapped id listed as a gap must refuse');
});

pin('C9 a path that escapes the tree refuses E_PATH_ESCAPE', () => {
    const reg = draft();
    reg.clauses[0].mechanism = { kind: 'doc', path: '../../etc/passwd' };
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.ESCAPE), 'got ' + JSON.stringify(codes(result)));
});

(async () => {
    // C10: the CLI is the gate. Exit 0 on the committed registry, 1 on a broken
    // copy passed with --registry. A gate that always exits 0 would pass C1-C9.
    try {
        const good = await runBin(path.join(ROOT, 'scripts', 'clause-registry.js'), ['--check'], { timeoutMs: 30000 });
        assert.ok(/CLAUSE REGISTRY: ok/.test(good), 'expected an ok line, got: ' + good.trim().slice(0, 200));
        passed++;
        console.log('  \u2713 C10 the CLI exits 0 on the committed registry');
    } catch (e) {
        failed++;
        console.log('  \u2717 C10 the CLI exits 0 on the committed registry: ' + e.message.split('\n')[0]);
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clause-registry-'));
    const broken = path.join(dir, 'broken.json');
    const reg = draft();
    reg.clauses[3].evidence = { kind: 'test', path: 'tests/no-such-evidence.test.js' };
    fs.writeFileSync(broken, JSON.stringify(reg, null, 2));
    try {
        await runBin(path.join(ROOT, 'scripts', 'clause-registry.js'), ['--check', '--registry', broken], { timeoutMs: 30000 });
        failed++;
        console.log('  \u2717 C11 the CLI exits 1 on a broken registry (it exited 0)');
    } catch (e) {
        if (String(e.stderr || e.message).includes(CODES.EVIDENCE)) {
            passed++;
            console.log('  \u2713 C11 the CLI exits 1 on a broken registry, naming ' + CODES.EVIDENCE);
        } else {
            failed++;
            console.log('  \u2717 C11 the CLI exits 1 on a broken registry: ' + e.message.split('\n')[0]);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    console.log('\n=== clause-registry: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exit(failed ? 1 : 0);
})();
