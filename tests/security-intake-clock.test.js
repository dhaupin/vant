#!/usr/bin/env node
/**
 * Disclosure-clock pins (vant#696).
 *
 * scripts/security-intake-clock.js holds the half of the response policy a
 * machine can measure: how long an advisory has been open, in the business
 * days .github/SECURITY.md is written in, against the fix target for its
 * severity. These pins grade the arithmetic and the verdicts, and grade the
 * CLI's refusal to pass when it could not measure anything.
 *
 *   C1-C4  business-day arithmetic (weekend, same day, inverted range, bad input)
 *   C5-C9  verdicts: published, inside target, past target, low (no deadline),
 *          an unstated severity
 *   C10    the clock's exit code follows the overdue count
 *   C11    no token is exit 2 - an unmeasured clock is never a pass
 *
 * Run: node tests/security-intake-clock.test.js
 */

'use strict';

const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const clock = require(path.join(ROOT, 'scripts', 'security-intake-clock.js'));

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

console.log('\n\u23f1  DISCLOSURE CLOCK PINS\n');

// A frozen Friday so the arithmetic never depends on when the suite runs.
const NOW = new Date('2026-03-06T12:00:00Z');

test('C1 Friday to Monday is one business day', () => {
    const n = clock.businessDaysBetween('2026-03-06T12:00:00Z', '2026-03-09T12:00:00Z');
    return n === 1 || 'got ' + n;
});

test('C2 a same-day age is zero', () => {
    const n = clock.businessDaysBetween(NOW, NOW);
    return n === 0 || 'got ' + n;
});

test('C3 an inverted range is zero, not negative', () => {
    const n = clock.businessDaysBetween('2026-03-09T12:00:00Z', NOW);
    return n === 0 || 'got ' + n;
});

test('C4 an unreadable date is null, not NaN', () => {
    const n = clock.businessDaysBetween('not-a-date', NOW);
    return n === null || 'got ' + n;
});

test('C5 a published advisory is PUBLISHED however old it is', () => {
    const r = clock.verdictFor({ severity: 'critical', state: 'published', created_at: '2026-01-01T00:00:00Z', ghsa_id: 'GHSA-x' }, NOW);
    return r.verdict === 'PUBLISHED' || 'got ' + r.verdict;
});

test('C6 a critical inside 30 business days is OK', () => {
    const r = clock.verdictFor({ severity: 'critical', state: 'triage', created_at: '2026-02-02T12:00:00Z', ghsa_id: 'GHSA-y' }, NOW);
    return r.verdict === 'OK' || 'got ' + r.verdict + ' at ' + r.ageBusinessDays + 'bd';
});

test('C7 a critical past 30 business days is FIX-OVERDUE', () => {
    const r = clock.verdictFor({ severity: 'critical', state: 'triage', created_at: '2026-01-05T12:00:00Z', ghsa_id: 'GHSA-z' }, NOW);
    return r.verdict === 'FIX-OVERDUE' || 'got ' + r.verdict + ' at ' + r.ageBusinessDays + 'bd';
});

test('C8 low carries no fix deadline, so age alone never breaches', () => {
    const r = clock.verdictFor({ severity: 'low', state: 'triage', created_at: '2025-01-05T12:00:00Z', ghsa_id: 'GHSA-l' }, NOW);
    return r.verdict === 'OK' && r.fixTargetBusinessDays === null || 'got ' + r.verdict + ' / ' + r.fixTargetBusinessDays;
});

test('C9 an unstated severity is named, not guessed', () => {
    const r = clock.verdictFor({ state: 'triage', created_at: '2026-01-05T12:00:00Z', ghsa_id: 'GHSA-u' }, NOW);
    return r.verdict === 'UNSTATED-SEVERITY' || 'got ' + r.verdict;
});

test('C10 the exit code follows the overdue count', () => {
    const clean = clock.clock([{ severity: 'high', state: 'triage', created_at: '2026-03-02T12:00:00Z', ghsa_id: 'GHSA-a' }], NOW);
    const dirty = clock.clock([{ severity: 'critical', state: 'triage', created_at: '2026-01-05T12:00:00Z', ghsa_id: 'GHSA-b' }], NOW);
    if (clean.exitCode !== 0) return 'clean set exited ' + clean.exitCode;
    if (dirty.exitCode !== 1) return 'overdue set exited ' + dirty.exitCode;
    return true;
});

test('C11 no token exits 2 - an unmeasured clock is never a pass', () => {
    const env = Object.assign({}, process.env);
    delete env.GITHUB_TOKEN;
    delete env.GH_TOKEN;
    try {
        execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'security-intake-clock.js')], {
            env, encoding: 'utf8', stdio: 'pipe', timeout: 30000
        });
        return 'exited 0 with no token';
    } catch (e) {
        return e.status === 2 || 'exited ' + e.status;
    }
});

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
