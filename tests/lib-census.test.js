#!/usr/bin/env node
/**
 * lib-census pins (Cerebellum U1).
 *
 * The census exists because a grep gets this tree wrong. These pins hold it to
 * that: every verdict below is one a static-require scan would get WRONG, and
 * the parser pins cover the two loader forms that are invisible to a grep.
 *
 *   C1  every lib module carries a verdict (no unclassified)
 *   C2  connectors are DYNAMIC (name loader through lib/remote.js)
 *   C3  geometry/index.js is LIVE (directory resolution through lib/memory.js)
 *   C4  state/cellstore.js is DYNAMIC (crashtest pack loadAll)
 *   C5  adapters/github-fragmenter.js is DYNAMIC (crashtest pack loadAll)
 *   C6  brain-checksums.js is LIVE (computed path from scripts/)
 *   C7  pass-ledger.js is LIVE (reached through lib/health.js)
 *   C8  security/gates.js is TEST-ONLY (its own tests are the only consumer)
 *   C9  --gate exits 1 exactly when an ORPHAN exists
 *   C10 the parser sees a template-literal name loader
 *   C11 the parser sees a nested path.join(ROOT, 'lib', ...) path
 *   C12 adapters/mycelium.js is LIVE through the vector-mode lane table
 *   C13 adapters/sidecar.js is the only ORPHAN (flips when it is wired)
 *   C14 a module path named in a comment is a mention, not a loader
 *
 * Run: node tests/lib-census.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'lib-census.js');
const census = require(SCRIPT);

let pass = 0;
let fail = 0;

function test(name, fn) {
    try {
        const result = fn();
        if (result === true) { pass++; console.log('  \u2713 ' + name); return; }
        fail++; console.log('  \u2717 ' + name + ' :: ' + (result || 'failed'));
    } catch (e) {
        fail++; console.log('  \u2717 ' + name + ' :: ' + (e && e.message || e));
    }
}

console.log('\n\ud83d\udd0e LIB CENSUS PINS\n');

let report = { rows: [] };
try {
    report = JSON.parse(execFileSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8', timeout: 120000 }));
} catch (e) {
    console.log('  ! census did not run: ' + (e && e.message));
}

const verdict = (id) => (report.rows.find((r) => r.id === id) || {}).verdict;

test('C1 every lib module carries a verdict', () => {
    const allowed = new Set(['LIVE', 'DYNAMIC', 'TEST-ONLY', 'ORPHAN']);
    if (!report.rows.length) return 'no rows';
    const bad = report.rows.filter((r) => !allowed.has(r.verdict));
    return bad.length === 0 || bad.length + ' unclassified: ' + bad.slice(0, 3).map((r) => r.id).join(', ');
});

test('C2 connectors are DYNAMIC through the name loader', () => {
    return verdict('lib/connectors/github.js') === 'DYNAMIC' || 'got ' + verdict('lib/connectors/github.js');
});

test('C3 geometry/index.js is LIVE through directory resolution', () => {
    return verdict('lib/geometry/index.js') === 'LIVE' || 'got ' + verdict('lib/geometry/index.js');
});

test('C4 cellstore is DYNAMIC through a crashtest pack', () => {
    return verdict('lib/state/cellstore.js') === 'DYNAMIC' || 'got ' + verdict('lib/state/cellstore.js');
});

test('C5 github-fragmenter is DYNAMIC through a crashtest pack', () => {
    return verdict('lib/adapters/github-fragmenter.js') === 'DYNAMIC' || 'got ' + verdict('lib/adapters/github-fragmenter.js');
});

test('C6 brain-checksums is LIVE through a computed path', () => {
    return verdict('lib/brain-checksums.js') === 'LIVE' || 'got ' + verdict('lib/brain-checksums.js');
});

test('C7 pass-ledger is LIVE', () => {
    return verdict('lib/pass-ledger.js') === 'LIVE' || 'got ' + verdict('lib/pass-ledger.js');
});

test('C8 security/gates is TEST-ONLY', () => {
    return verdict('lib/security/gates.js') === 'TEST-ONLY' || 'got ' + verdict('lib/security/gates.js');
});

test('C9 --gate exits 1 exactly when an ORPHAN exists', () => {
    const orphans = report.rows.filter((r) => r.verdict === 'ORPHAN').length;
    let code = 0;
    try {
        execFileSync(process.execPath, [SCRIPT, '--gate'], { encoding: 'utf8', timeout: 120000, stdio: 'pipe' });
    } catch (e) {
        code = e.status;
    }
    const expected = orphans > 0 ? 1 : 0;
    return code === expected || 'exit ' + code + ' with ' + orphans + ' orphan(s)';
});

test('C10 the parser sees a template-literal name loader', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-census-tpl-'));
    try {
        fs.mkdirSync(path.join(dir, 'sub'));
        fs.writeFileSync(path.join(dir, 'sub', 'a.js'), 'module.exports = 1;\n');
        const consumer = path.join(dir, 'consumer.js');
        fs.writeFileSync(consumer, 'const n = "a";\nconst m = require(`./sub/${n}`);\n');
        const edges = census.edgesOf(consumer);
        const want = path.join(dir, 'sub');
        return edges.dynamics.includes(want) || 'dynamics=' + JSON.stringify(edges.dynamics);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('C11 the parser sees a nested path.join(ROOT, lib, ...) path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-census-join-'));
    try {
        const consumer = path.join(dir, 'consumer.js');
        fs.writeFileSync(consumer, "const m = require(path.join(ROOT, 'lib', 'state', 'canonical'));\n");
        const edges = census.edgesOf(consumer);
        const want = path.join(ROOT, 'lib', 'state', 'canonical.js');
        return edges.statics.includes(want) || 'statics=' + JSON.stringify(edges.statics);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('C12 mycelium adapter is LIVE through the vector-mode lane table', () => {
    return verdict('lib/adapters/mycelium.js') === 'LIVE' || 'got ' + verdict('lib/adapters/mycelium.js');
});

test('C13 sidecar adapter is the only ORPHAN', () => {
    const orphans = report.rows.filter((r) => r.verdict === 'ORPHAN').map((r) => r.id);
    return (orphans.length === 1 && orphans[0] === 'lib/adapters/sidecar.js') || 'orphans=' + JSON.stringify(orphans);
});

test('C14 a path named in a comment is a mention, not a loader', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-census-comment-'));
    try {
        const consumer = path.join(dir, 'consumer.js');
        fs.writeFileSync(consumer,
            '// const x = require(\'./adapters/mycelium\');\n' +
            '/* const y = require(\'./connectors/mycelium\'); */\n' +
            'const r = /[\'"]/g;\n' +
            'module.exports = r;\n');
        const edges = census.edgesOf(consumer);
        return (edges.statics.length === 0 && edges.dynamics.length === 0) || JSON.stringify(edges);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
