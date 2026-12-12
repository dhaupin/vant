#!/usr/bin/env node
/**
 * Mutation gate pins (scripts/mutation-gate.js, vant#648)
 *
 * THE CONTRACT: a pin is worth what it can catch. The gate applies one declared
 * mutation to a security module, runs that module's own suite against it, and
 * answers KILLED or SURVIVED. These pins grade the GATE against fixture trees
 * this file builds itself, so a fixture can go red without the repository's own
 * suites being the subject.
 *
 * DISCRIMINATION:
 *   P1  the real declared set is fully killed on this tree (fails the moment a
 *       suite stops discriminating a line the gate names)
 *   P2/P3 the SAME fixture and module, one mutation apart: a mutation the suite
 *       sees is KILLED (exit 0), one it cannot see is SURVIVED (exit 1)
 *   P4  a suite that throws after loading the module still leaves the tree
 *       byte-identical and no temp hook behind (the "restore" property)
 *   P5  a mutation whose target the suite never loads is NOT_REACHED, exit 1:
 *       "the suite passed" is not reported when nothing was graded
 *   P6  a `find` text that is no longer in the module is STALE, exit 2
 *   P7  a `find` text that matches twice is AMBIGUOUS, exit 2
 *   P8  --list names every id and exits 0
 *   P9  an unknown --only id exits 2
 *   P10 --json reports one verdict per mutation with its status
 *
 * THE MECHANISM UNDER TEST, stated so P4 is not a mystery: the gate never
 * writes the source. It installs a `--require` hook with NODE_OPTIONS that
 * patches `Module._extensions['.js']` for the target path only, so the mutated
 * bytes live in the child's memory. P4 proves the disk never sees them.
 *
 * Run: node tests/mutation-gate.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'scripts', 'mutation-gate.js');

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

const roots = [];

const SUBJECT = [
    "'use strict';",
    '',
    'function allow(value) {',
    "    return value === 'yes';",
    '}',
    '',
    'module.exports = { allow };',
    ''
].join('\n');

const SUITE = [
    '#!/usr/bin/env node',
    "const assert = require('assert');",
    "const path = require('path');",
    "const subject = require(path.join(process.cwd(), 'lib', 'subject'));",
    "assert.strictEqual(subject.allow('yes'), true, 'yes must allow');",
    "assert.strictEqual(subject.allow('no'), false, 'no must refuse');",
    "console.log('fixture suite passed');",
    ''
].join('\n');

// Two identical lines, so a mutation of one of them cannot say which it graded.
const DOUBLE_SUBJECT = [
    "'use strict';",
    '',
    "const YES = 'yes';",
    "const ALSO = 'yes';",
    'function allow(value) {',
    '    return value === YES;',
    '}',
    '',
    'module.exports = { allow };',
    ''
].join('\n');

const BLIND_SUITE = [
    '#!/usr/bin/env node',
    "const assert = require('assert');",
    'assert.strictEqual(1, 1);',
    ''
].join('\n');

const CRASH_SUITE = [
    '#!/usr/bin/env node',
    "const path = require('path');",
    "require(path.join(process.cwd(), 'lib', 'subject'));",
    "throw new Error('fixture suite explodes on purpose');",
    ''
].join('\n');

const KILL = {
    id: 'F-KILL',
    module: 'lib/subject.js',
    suite: 'tests/subject.test.js',
    find: "    return value === 'yes';",
    replace: '    return true;',
    proves: 'the suite sees the refusal disappear'
};

const SURVIVE = {
    id: 'F-SURVIVE',
    module: 'lib/subject.js',
    suite: 'tests/subject.test.js',
    find: "    return value === 'yes';",
    replace: "    return value === 'yes' || value === 'maybe';",
    proves: 'the suite cannot see a widened accept'
};

function fixture(files, mutations) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-mutation-pin-'));
    roots.push(root);
    for (const [rel, body] of Object.entries(files)) {
        const p = path.join(root, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, body);
    }
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(mutations, null, 2) + '\n');
    return root;
}

function runGate(root, args = []) {
    const r = cp.spawnSync(process.execPath, [
        GATE, '--root', root, '--manifest', path.join(root, 'manifest.json'), ...args
    ], { encoding: 'utf8', timeout: 120000 });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch (e) { json = null; }
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

function hash(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listing(dir) {
    const out = [];
    (function walk(d) {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, entry.name);
            out.push(path.relative(dir, p).split(path.sep).join('/'));
            if (entry.isDirectory()) walk(p);
        }
    })(dir);
    return out.sort();
}

try {
    console.log('\n🧬 MUTATION GATE (scripts/mutation-gate.js)\n');

    // ---------------------------------------------------------------- P1 ---
    // The real set against the real tree. This is the pin that makes the gate
    // a wall entry: if a security suite stops discriminating, this goes red.
    {
        const r = cp.spawnSync(process.execPath, [GATE, '--json'], { encoding: 'utf8', timeout: 180000 });
        let json = null;
        try { json = JSON.parse(r.stdout); } catch (e) { json = null; }
        const statuses = json && json.mutations ? json.mutations.map((m) => m.status) : [];
        report('P1 the declared set is fully KILLED on this tree',
            r.status === 0 && json && json.ok === true && statuses.length > 0
                && statuses.every((s) => s === 'KILLED'),
            JSON.stringify({ status: r.status, statuses, stderr: (r.stderr || '').slice(0, 300) }));
    }

    // ---------------------------------------------------------------- P2 ---
    {
        const root = fixture({ 'lib/subject.js': SUBJECT, 'tests/subject.test.js': SUITE }, [KILL]);
        const r = runGate(root);
        report('P2 a mutation the suite sees is KILLED and the gate exits 0',
            r.status === 0 && /KILLED/.test(r.stdout) && /F-KILL/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout.slice(0, 300), err: r.stderr.slice(0, 300) }));
    }

    // ---------------------------------------------------------------- P3 ---
    // Same module, same suite, one field apart: the suite cannot see the
    // widened accept, so the gate must say so and exit 1.
    {
        const root = fixture({ 'lib/subject.js': SUBJECT, 'tests/subject.test.js': SUITE }, [SURVIVE]);
        const r = runGate(root);
        report('P3 a mutation the suite cannot see is SURVIVED, exit 1, id named',
            r.status === 1 && /SURVIVED/.test(r.stdout) && /F-SURVIVE/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout.slice(0, 300) }));
    }

    // ---------------------------------------------------------------- P4 ---
    // The restore property. The gate never writes the tree, so a crashing
    // suite must leave every byte and every path exactly as it was, and no
    // hook file behind. This is the pin that would catch a future gate that
    // rewrites lib/ in place.
    {
        const root = fixture({ 'lib/subject.js': SUBJECT, 'tests/subject.test.js': CRASH_SUITE }, [KILL]);
        const modulePath = path.join(root, 'lib', 'subject.js');
        const before = hash(modulePath);
        const beforeList = listing(root);
        const r = runGate(root);
        const after = hash(modulePath);
        const afterList = listing(root);
        const added = afterList.filter((f) => !beforeList.includes(f));
        report('P4 a crashing suite still leaves the tree byte-identical and adds no file',
            before === after && added.length === 0 && r.status !== null,
            JSON.stringify({ status: r.status, changed: before !== after, added }));
    }

    // ---------------------------------------------------------------- P5 ---
    {
        const root = fixture({ 'lib/subject.js': SUBJECT, 'tests/subject.test.js': BLIND_SUITE }, [KILL]);
        const r = runGate(root);
        report('P5 a suite that never loads the module answers NOT_REACHED, exit 1',
            r.status === 1 && /NOT_REACHED/.test(r.stdout) && /F-KILL/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout.slice(0, 300) }));
    }

    // ---------------------------------------------------------------- P6 ---
    {
        const stale = Object.assign({}, KILL, { find: "    return value === 'NEVER_WAS';" });
        const root = fixture({ 'lib/subject.js': SUBJECT, 'tests/subject.test.js': SUITE }, [stale]);
        const r = runGate(root);
        report('P6 a find text that is no longer in the module is STALE, exit 2',
            r.status === 2 && /STALE_MUTATION/.test(r.stdout) && /F-KILL/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout.slice(0, 300) }));
    }

    // ---------------------------------------------------------------- P7 ---
    {
        const ambiguous = Object.assign({}, KILL, { find: "= 'yes';" });
        const root = fixture({ 'lib/subject.js': DOUBLE_SUBJECT, 'tests/subject.test.js': SUITE }, [ambiguous]);
        const r = runGate(root);
        report('P7 a find text that matches twice is AMBIGUOUS, exit 2',
            r.status === 2 && /AMBIGUOUS_MUTATION/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout.slice(0, 300) }));
    }

    // ---------------------------------------------------------------- P8 ---
    {
        const root = fixture({ 'lib/subject.js': SUBJECT, 'tests/subject.test.js': SUITE }, [KILL, SURVIVE]);
        const r = runGate(root, ['--list']);
        report('P8 --list names every id and exits 0',
            r.status === 0 && /F-KILL/.test(r.stdout) && /F-SURVIVE/.test(r.stdout),
            JSON.stringify({ status: r.status, out: r.stdout.slice(0, 300) }));
    }

    // ---------------------------------------------------------------- P9 ---
    {
        const root = fixture({ 'lib/subject.js': SUBJECT, 'tests/subject.test.js': SUITE }, [KILL]);
        const r = runGate(root, ['--only', 'NO-SUCH-ID']);
        report('P9 an unknown --only id exits 2 and names the id',
            r.status === 2 && /NO-SUCH-ID/.test(r.stdout + r.stderr),
            JSON.stringify({ status: r.status, out: (r.stdout + r.stderr).slice(0, 300) }));
    }

    // --------------------------------------------------------------- P10 ---
    {
        const root = fixture({ 'lib/subject.js': SUBJECT, 'tests/subject.test.js': SUITE }, [KILL]);
        const r = runGate(root, ['--json']);
        const verdict = r.json && r.json.mutations && r.json.mutations[0];
        report('P10 --json reports one verdict per mutation with its status and id',
            r.status === 0 && verdict && verdict.id === 'F-KILL' && verdict.status === 'KILLED'
                && r.json.counts && r.json.counts.killed === 1,
            JSON.stringify({ status: r.status, verdict, counts: r.json && r.json.counts }));
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\nPassed: ${results.passed}`);
console.log(`Failed: ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
