#!/usr/bin/env node
/**
 * child-bounds.test.js — every suite that starts a child names its deadline.
 *
 * `child exit null` cost hours twice (the SIGABRT, then the qc watchdog). A
 * suite that spawns without a bound can hang the wall until the harness kills
 * it 120s later, with no name attached. This census reads the tree and fails
 * when a suite grows an unbounded child.
 *
 * A file passes when it either:
 *   - requires ./_child (the shared helper, which bounds every call), or
 *   - passes a numeric timeout/timeoutMs to its spawn/exec call, or
 *   - sets a killer timer (`setTimeout(... child.kill ...)`).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const TESTS = __dirname;

const results = { passed: 0, failed: 0, total: 0 };
function test(name, fn) {
    results.total++;
    try {
        const r = fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else if (r && r.skipped) {
            results.passed++;
            console.log(`  ✓ ${name} (skipped: ${r.skipped})`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const USES_CHILD = /require\(\s*['"]child_process['"]\s*\)|from\s+['"]child_process['"]/;
const CALLS = /\b(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(/;
const BOUND = /\btimeout(Ms)?\b\s*[:=]/;
const KILLER = /setTimeout\([\s\S]{0,200}?\.kill\(/;
const HELPER = /require\(\s*['"]\.\/_child['"]\s*\)/;
const EXEMPT = /child-bounds:\s*long-lived by design/;

function boundedSources(dir) {
    const offenders = [];
    const scanned = [];
    for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.js')) continue;
        const file = path.join(dir, name);
        const src = fs.readFileSync(file, 'utf8');
        if (!USES_CHILD.test(src)) continue;
        scanned.push(name);
        if (!CALLS.test(src)) continue;
        if (HELPER.test(src) || BOUND.test(src) || KILLER.test(src) || EXEMPT.test(src)) continue;
        offenders.push(name);
    }
    return { scanned, offenders };
}

console.log('\n⏱  CHILD-BOUND CENSUS\n');

test('every suite that imports child_process bounds its children', () => {
    const { scanned, offenders } = boundedSources(TESTS);
    if (!scanned.length) return { error: 'no suite imports child_process — the census is reading the wrong tree' };
    if (offenders.length) {
        return { error: `${offenders.length} of ${scanned.length} unbounded: ${offenders.join(', ')}` };
    }
    return true;
});

test('the census is discriminating (an unbounded fixture is caught)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-bounds-'));
    try {
        fs.writeFileSync(path.join(dir, 'loose.test.js'), [
            "const { spawn } = require('child_process');",
            "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);",
        ].join('\n'));
        const { offenders } = boundedSources(dir);
        if (!offenders.includes('loose.test.js')) return { error: 'the scan missed an unbounded spawn' };

        fs.writeFileSync(path.join(dir, 'tight.test.js'), [
            "const { spawnSync } = require('child_process');",
            "spawnSync(process.execPath, ['-e', '1'], { timeout: 30000 });",
        ].join('\n'));
        fs.writeFileSync(path.join(dir, 'killer.test.js'), [
            "const { spawn } = require('child_process');",
            "const child = spawn(process.execPath, ['-e', '1']);",
            "setTimeout(() => child.kill('SIGKILL'), 30000);",
        ].join('\n'));
        const again = boundedSources(dir).offenders;
        if (again.includes('tight.test.js') || again.includes('killer.test.js')) {
            return { error: 'the scan rejected a bounded child: ' + again.join(', ') };
        }
        if (again.length !== 1) return { error: 'expected only the loose fixture to fail, got ' + again.join(', ') };
        return true;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the shared helper bounds by default', () => {
    const src = fs.readFileSync(path.join(TESTS, '_child.js'), 'utf8');
    if (!/DEFAULT_TIMEOUT_MS\s*=\s*\d+/.test(src)) return { error: '_child.js has no default bound' };
    if (!KILLER.test(src) && !/kill\(\s*['"]SIGKILL['"]\s*\)/.test(src)) return { error: '_child.js never kills a hung child' };
    return true;
});

test('the six migrated crossprocess suites use the helper', () => {
    const suites = ['habitat', 'roster', 'state-store', 'teams', 'consensus-reap', 'market'];
    const missing = suites.filter((s) => !HELPER.test(fs.readFileSync(path.join(TESTS, `${s}-crossprocess.test.js`), 'utf8')));
    if (missing.length) return { error: 'not migrated: ' + missing.join(', ') };
    return true;
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.total}`);
process.exit(results.failed ? 1 : 0);
