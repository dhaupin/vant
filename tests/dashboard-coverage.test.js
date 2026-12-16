#!/usr/bin/env node
/**
 * Dashboard coverage map pins (PRD §12.2 / C6).
 *
 * C1 the real map covers every live lib/mcp.js tool and passes the gate.
 * C2 removing one tool classification fails with the missing tool named.
 * C3 adding an unknown tool classification fails with the unknown tool named.
 * C4 an invalid class value fails.
 * C5 a guided entry without module/page fails.
 * C6 a guided entry whose module does not reference the tool fails.
 *
 * Run: node tests/dashboard-coverage.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-dashboard-coverage.js');
const MAP = path.join(ROOT, 'labs', 'dashboard-coverage.json');

const results = { passed: 0, failed: 0 };
function report(name, ok, detail) {
    if (ok) {
        results.passed += 1;
        console.log('  \u2713 ' + name);
    } else {
        results.failed += 1;
        console.log('  \u2717 ' + name + (detail === undefined ? '' : ': ' + detail));
    }
}

function run(mapPath) {
    return cp.spawnSync(process.execPath, [SCRIPT, '--map', mapPath], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, VANT_GATE_QUIET: '1' },
    });
}

const base = JSON.parse(fs.readFileSync(MAP, 'utf8'));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dashboard-coverage-'));

function writeMap(name, value) {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
    return file;
}

function cloneBase() {
    const copy = JSON.parse(JSON.stringify(base));
    delete copy.counts;
    return copy;
}

try {
    const real = run(MAP);
    report(
        'C1 the real map covers the live catalog and passes',
        real.status === 0 && /DASHBOARD COVERAGE: PASS/.test(real.stdout),
        JSON.stringify({ status: real.status, stdout: real.stdout.slice(-300), stderr: real.stderr.slice(-300) })
    );

    const missingTool = Object.keys(base.classifications)[0];
    const missingMap = cloneBase();
    delete missingMap.classifications[missingTool];
    const missing = run(writeMap('missing.json', missingMap));
    report(
        'C2 a missing tool classification fails and names the tool',
        missing.status === 1 && missing.stderr.includes(missingTool) && /missing classification/.test(missing.stderr),
        JSON.stringify({ status: missing.status, stderr: missing.stderr.slice(-400) })
    );

    const unknownMap = cloneBase();
    unknownMap.classifications.not_a_real_tool = { class: 'explorer-only', reason: 'test fixture' };
    const unknown = run(writeMap('unknown.json', unknownMap));
    report(
        'C3 an unknown tool classification fails and names the tool',
        unknown.status === 1 && unknown.stderr.includes('not_a_real_tool') && /unknown tool/.test(unknown.stderr),
        JSON.stringify({ status: unknown.status, stderr: unknown.stderr.slice(-400) })
    );

    const badClassTool = Object.keys(base.classifications)[0];
    const badClassMap = cloneBase();
    badClassMap.classifications[badClassTool] = { class: 'maybe', reason: 'test fixture' };
    const badClass = run(writeMap('bad-class.json', badClassMap));
    report(
        'C4 an invalid class fails and names the tool',
        badClass.status === 1 && badClass.stderr.includes(badClassTool) && /invalid class/.test(badClass.stderr),
        JSON.stringify({ status: badClass.status, stderr: badClass.stderr.slice(-400) })
    );

    const guidedTool = Object.keys(base.classifications).find(
        (name) => base.classifications[name].class === 'guided'
    );
    const badGuidedMap = cloneBase();
    badGuidedMap.classifications[guidedTool] = { class: 'guided', reason: 'test fixture' };
    const badGuided = run(writeMap('bad-guided.json', badGuidedMap));
    report(
        'C5 a guided entry without module/page fails',
        badGuided.status === 1 &&
            badGuided.stderr.includes(guidedTool) &&
            /missing module|missing page/.test(badGuided.stderr),
        JSON.stringify({ status: badGuided.status, stderr: badGuided.stderr.slice(-400) })
    );

    const unmentionedMap = cloneBase();
    unmentionedMap.classifications[guidedTool] = {
        class: 'guided',
        module: 'audit',
        page: '/audit',
        reason: 'test fixture',
    };
    const unmentioned = run(writeMap('bad-target.json', unmentionedMap));
    report(
        'C6 a guided entry whose module does not reference the tool fails',
        unmentioned.status === 1 &&
            unmentioned.stderr.includes(guidedTool) &&
            /does not reference/.test(unmentioned.stderr),
        JSON.stringify({ status: unmentioned.status, stderr: unmentioned.stderr.slice(-400) })
    );
} finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nPassed: ${results.passed}  Failed: ${results.failed}\n`);
process.exit(results.failed === 0 ? 0 : 1);
