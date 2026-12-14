#!/usr/bin/env node
/**
 * ISO 9001 conformance registry pins (vant#567, scripts/conformance-registry.js).
 *
 * The registry claims "this clause has a mechanism in this tree, a record to
 * read, and a test that walks it". A claim like that means something only if
 * the validator REFUSES the ways it can go false: a deleted module, a renamed
 * function, a test that stopped walking the clause, a row nobody wrote an
 * assertion for.
 *
 * Which pins discriminate: D1 and D2 grade the committed file, so they hold on
 * any tree that ships the registry. D4 to D9 are behavioural - each hand-builds
 * a broken registry and asserts the named refusal, so a validator that only
 * checked JSON syntax fails them. D10 grades the CLI exit codes, because a gate
 * that always exits 0 cannot fail a build. D3 keeps the shipped JSON Schema and
 * the validator's required-key lists from drifting apart.
 *
 * Run: node tests/conformance-registry.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { runBin } = require('./_child');
const {
    validate, loadRegistry, declaredClauses, CODES, REQUIRED_ROW, REQUIRED_GAP,
    REGISTRY_REL, SCHEMA_REL
} = require(path.join(ROOT, 'scripts', 'conformance-registry'));

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String(e.message).split(String.fromCharCode(10))[0]);
    }
}

function codes(result) {
    return result.problems.map((p) => p.code);
}

/** A copy of the committed registry, mutated by the caller. */
function draft() {
    return JSON.parse(JSON.stringify(loadRegistry(path.join(ROOT, REGISTRY_REL))));
}

console.log(String.fromCharCode(10) + '📋 ISO 9001 conformance registry pins' + String.fromCharCode(10));

const committed = loadRegistry(path.join(ROOT, REGISTRY_REL));
const schema = JSON.parse(fs.readFileSync(path.join(ROOT, SCHEMA_REL), 'utf8'));

pin('D1 the committed registry validates against the tree', () => {
    const result = validate(committed);
    assert.deepStrictEqual(result.problems, []);
    assert.strictEqual(result.ok, true);
    assert.ok(result.counts.clauses >= 10, 'expected at least 10 mapped clauses, got ' + result.counts.clauses);
    assert.strictEqual(result.counts.bound, result.counts.clauses,
        'every mapped clause must be walked by its test');
    assert.ok(result.counts.gaps >= 3, 'gaps must be named, not hidden: got ' + result.counts.gaps);
});

pin('D2 every row names a mechanism, a record and a test that exists', () => {
    for (const row of committed.clauses) {
        assert.ok(row.mechanism && row.mechanism.path, row.clause + ' has no mechanism path');
        assert.ok(row.mechanism.contains, row.clause + ' points at a file but not at a symbol');
        assert.ok(row.record && row.record.length > 20, row.clause + ' has no record to read');
        assert.ok(row.test, row.clause + ' has no test');
        assert.ok(fs.existsSync(path.join(ROOT, row.test)), row.clause + ' test missing: ' + row.test);
        assert.ok(row.note && row.note.length > 20, row.clause + ' has no note explaining the mapping');
    }
});

pin('D3 the shipped schema and the validator agree on the required keys', () => {
    assert.deepStrictEqual(
        schema.definitions.clause.required.slice().sort(),
        REQUIRED_ROW.slice().sort(),
        'the schema and REQUIRED_ROW disagree about a clause row'
    );
    assert.deepStrictEqual(
        schema.definitions.gap.required.slice().sort(),
        REQUIRED_GAP.slice().sort(),
        'the schema and REQUIRED_GAP disagree about a gap row'
    );
    assert.strictEqual(schema.definitions.clause.additionalProperties, false,
        'the schema must refuse unknown keys, as the validator does');
    assert.deepStrictEqual(schema.required.slice().sort(), ['clauses', 'law', 'schema', 'standard'],
        'the registry-level required list moved');
});

pin('D4 a mechanism path that does not exist refuses E_MECHANISM_MISSING', () => {
    const reg = draft();
    reg.clauses[0].mechanism = { path: 'lib/this-module-does-not-exist.js', contains: 'anything' };
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.MECHANISM), 'got ' + JSON.stringify(codes(result)));
});

pin('D5 a renamed function refuses E_MECHANISM_SYMBOL (the file exists, the text does not)', () => {
    const reg = draft();
    reg.clauses[0].mechanism = { path: 'lib/carriers.js', contains: 'function carryRenamedAndGone(' };
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.SYMBOL), 'got ' + JSON.stringify(codes(result)));
});

pin('D6 a duplicate clause id refuses E_CLAUSE_DUPLICATE', () => {
    const reg = draft();
    reg.clauses.push(JSON.parse(JSON.stringify(reg.clauses[0])));
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.DUPLICATE), 'got ' + JSON.stringify(codes(result)));
});

pin('D7 a row whose test never walks that clause refuses E_TEST_UNBOUND', () => {
    const reg = draft();
    reg.clauses[0].clause = '9.9';
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.UNBOUND), 'got ' + JSON.stringify(codes(result)));
});

pin('D8 a clause the test walks with no row refuses E_TEST_ORPHAN', () => {
    const reg = draft();
    const dropped = reg.clauses.shift();
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.ORPHAN),
        'dropping ' + dropped.clause + ' must orphan it; got ' + JSON.stringify(codes(result)));
});

pin('D9 a gap that names a mechanism refuses E_GAP_OVERLAP, and a mapped id cannot be a gap', () => {
    const reg = draft();
    reg.gaps[0] = { clause: reg.gaps[0].clause, title: reg.gaps[0].title, why: 'a mechanism exists after all', mechanism: { path: 'scripts/cadence.js' } };
    assert.ok(codes(validate(reg)).includes(CODES.OVERLAP), 'a gap with a mechanism must refuse');

    const reg2 = draft();
    reg2.gaps[0] = { clause: reg2.clauses[0].clause, title: 'x', why: 'the same clause twice in two lists' };
    assert.ok(codes(validate(reg2)).includes(CODES.OVERLAP), 'a mapped id listed as a gap must refuse');
});

pin('D10 a path that escapes the tree refuses E_PATH_ESCAPE', () => {
    const reg = draft();
    reg.clauses[0].mechanism = { path: '../../etc/passwd' };
    const result = validate(reg);
    assert.strictEqual(result.ok, false);
    assert.ok(codes(result).includes(CODES.ESCAPE), 'got ' + JSON.stringify(codes(result)));
});

pin('D11 the test file the rows name is the file this suite reads', () => {
    const walked = new Set(declaredClauses(path.join(ROOT, 'tests', 'iso9001-carriers.test.js')));
    const listed = new Set(committed.clauses.map((r) => r.clause));
    assert.strictEqual(walked.size, listed.size, 'the walked and listed clause counts differ');
    for (const id of listed) assert.ok(walked.has(id), 'registry lists ' + id + ' but the test walks no such clause');
    for (const id of walked) assert.ok(listed.has(id), 'the test walks ' + id + ' but no row lists it');
});

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conformance-registry-'));
    const cli = path.join(ROOT, 'scripts', 'conformance-registry.js');

    try {
        const good = await runBin(cli, ['--check'], { timeoutMs: 30000 });
        assert.ok(/CONFORMANCE REGISTRY: ok/.test(good), 'expected an ok line, got: ' + good.trim().slice(0, 200));
        passed++;
        console.log('  ✓ D12 the CLI exits 0 on the committed registry');
    } catch (e) {
        failed++;
        console.log('  ✗ D12 the CLI exits 0 on the committed registry: ' + e.message.split(String.fromCharCode(10))[0]);
    }

    const broken = path.join(dir, 'broken.json');
    const reg = draft();
    reg.clauses[1].test = 'tests/no-such-evidence.test.js';
    fs.writeFileSync(broken, JSON.stringify(reg, null, 2));
    try {
        await runBin(cli, ['--check', '--registry', broken], { timeoutMs: 30000 });
        failed++;
        console.log('  ✗ D13 the CLI exits 1 on a broken registry (it exited 0)');
    } catch (e) {
        const text = String(e.stderr || e.message);
        if (text.includes(CODES.TEST)) {
            passed++;
            console.log('  ✓ D13 the CLI exits 1 on a broken registry, naming ' + CODES.TEST);
        } else {
            failed++;
            console.log('  ✗ D13 the CLI exits 1 on a broken registry: ' + text.split(String.fromCharCode(10))[0]);
        }
    }

    const unreadable = path.join(dir, 'not-json.json');
    fs.writeFileSync(unreadable, '{ this is not json');
    try {
        await runBin(cli, ['--check', '--registry', unreadable], { timeoutMs: 30000 });
        failed++;
        console.log('  ✗ D14 a non-JSON registry exits 2 (it exited 0)');
    } catch (e) {
        const text = String(e.stderr || e.message);
        if (/E_REGISTRY_JSON/.test(text)) {
            passed++;
            console.log('  ✓ D14 a non-JSON registry exits 2, because unmeasurable is not all clear');
        } else {
            failed++;
            console.log('  ✗ D14 a non-JSON registry exits 2: ' + text.split(String.fromCharCode(10))[0]);
        }
    }

    fs.rmSync(dir, { recursive: true, force: true });

    console.log(String.fromCharCode(10) + '=== conformance-registry: ' + passed + ' passed, ' + failed + ' failed ===' + String.fromCharCode(10));
    process.exit(failed ? 1 : 0);
})();
