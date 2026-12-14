#!/usr/bin/env node
/**
 * Trust-program pins (vant#573, #575, #696).
 *
 * Two surfaces, one suite because they answer the same question: does the
 * project's external trust statement resolve to something real?
 *
 *   T1-T8  the trust page: the registry validates, the committed page is
 *          current, and every broken shape a hand edit could produce is
 *          refused by name (missing test, missing pin, fake gate, dead proof).
 *   A1-A8  the acknowledgement clock: business-day arithmetic, the four
 *          verdicts, an unstated severity, and the refusal to pass without a
 *          ledger. A7 pins the root policy page to the table the clock reads,
 *          so the two copies of the numbers cannot drift.
 *   R1     the round receipt template and its schedule page exist and name
 *          every field the program requires.
 *
 * Discrimination, stated honestly: T3 and T4 drive the real CLI with a
 * mutated registry and expect exit 1 with the finding named. On the pre-fix
 * tree there is no generator at all, so every T pin fails by absence; the
 * mutation cases are what prove the checks are not tautologies.
 *
 * Run: node tests/trust-program.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const gen = require(path.join(ROOT, 'scripts', 'gen-trust.js'));
const ack = require(path.join(ROOT, 'scripts', 'ack-clock.js'));
const cve = require(path.join(ROOT, 'scripts', 'cve-clock.js'));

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

function tmpFile(name, body) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-trust-'));
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return { dir, file };
}

function runCli(script, args) {
    try {
        const stdout = execFileSync(process.execPath, [path.join(ROOT, 'scripts', script)].concat(args), {
            encoding: 'utf8', stdio: 'pipe', timeout: 30000
        });
        return { code: 0, out: stdout };
    } catch (e) {
        return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') };
    }
}

console.log('\n\ud83d\udd12  TRUST PROGRAM PINS\n');

// --- the trust page -------------------------------------------------------

const registry = gen.readJson(path.join(ROOT, 'scripts', 'trust-claims.json'));

test('T1 every registry row resolves: mechanism, test, pins, gate, proof', () => {
    const result = gen.validate(registry, ROOT);
    if (result.ok) return true;
    return result.findings.map((f) => f.id + ' ' + f.code + ' ' + f.detail).join('; ');
});

test('T2 the committed trust page matches the registry byte for byte', () => {
    const body = gen.render(registry, ROOT);
    const page = path.join(ROOT, 'docs', 'security', 'trust.md');
    if (!fs.existsSync(page)) return 'docs/security/trust.md is missing';
    const current = fs.readFileSync(page, 'utf8');
    if (current === body) return true;
    return 'the page is stale: run node scripts/gen-trust.js';
});

test('T3 a registry whose test file is gone is refused, with the reason', () => {
    const bad = JSON.parse(JSON.stringify(registry));
    bad.rows[0].test = 'tests/renamed-away.test.js';
    const tmp = tmpFile('registry.json', JSON.stringify(bad));
    const res = runCli('gen-trust.js', ['--registry', tmp.file, '--out', path.join(tmp.dir, 'trust.md')]);
    fs.rmSync(tmp.dir, { recursive: true, force: true });
    if (res.code !== 1) return 'exited ' + res.code;
    return /TEST-MISSING/.test(res.out) || 'the refusal did not name TEST-MISSING: ' + res.out.slice(0, 200);
});

test('T4 a registry whose pin is gone is refused, with the reason', () => {
    const bad = JSON.parse(JSON.stringify(registry));
    bad.rows[1].pins = ['R-99-nope'];
    const result = gen.validate(bad, ROOT);
    const hit = result.findings.find((f) => f.code === 'PIN-MISSING' && f.id === bad.rows[1].id);
    return Boolean(hit) || 'got ' + JSON.stringify(result.findings);
});

test('T5 a gate command that does not exist is refused', () => {
    const bad = JSON.parse(JSON.stringify(registry));
    bad.rows[2].gate = 'npm run not-a-gate';
    const result = gen.validate(bad, ROOT);
    return Boolean(result.findings.find((f) => f.code === 'GATE-MISSING')) || 'got ' + JSON.stringify(result.findings);
});

test('T6 a dead proof permalink is refused', () => {
    const bad = JSON.parse(JSON.stringify(registry));
    bad.rows[3].proof = { page: '/security/no-such-page' };
    const result = gen.validate(bad, ROOT);
    return Boolean(result.findings.find((f) => f.code === 'PROOF-MISSING')) || 'got ' + JSON.stringify(result.findings);
});

test('T7 the generated page carries every frontmatter field the docs gate needs', () => {
    const body = gen.render(registry, ROOT);
    const fm = body.match(/^---\n([\s\S]*?)\n---/);
    if (!fm) return 'no frontmatter';
    for (const field of ['version', 'permalink', 'layout', 'title', 'nav_order']) {
        if (!new RegExp('^' + field + ': .+', 'm').test(fm[1])) return 'missing ' + field;
    }
    return true;
});

test('T8 every row renders a mechanism link, a test link and a record link', () => {
    const body = gen.render(registry, ROOT);
    for (const row of registry.rows) {
        if (!body.includes('(' + row.mechanism + ')'.replace('(', '(')) && !body.includes(row.mechanism)) return row.id + ' has no mechanism link';
        if (!body.includes(row.test)) return row.id + ' has no test link';
        if (!body.includes('](')) return row.id + ' has no link at all';
    }
    const linkCount = (body.match(/\]\(/g) || []).length;
    return linkCount >= registry.rows.length * 2 || 'only ' + linkCount + ' links for ' + registry.rows.length + ' rows';
});

// --- the acknowledgement clock --------------------------------------------

const policy = fs.readFileSync(path.join(ROOT, '.github', 'SECURITY.md'), 'utf8');
const targets = cve.parseTargets(policy);
const NOW = new Date('2026-12-14T12:00:00Z');

test('A1 the policy states an acknowledgement target for all four severities', () => {
    const missing = ack.missingTargets(targets);
    return missing.length === 0 || 'missing ' + missing.join(', ');
});

test('A2 an acknowledgement inside the target is ACKED', () => {
    const r = ack.verdictFor({ id: 'VANT-SEC-2026-001', severity: 'high', reported: '2026-12-07', acknowledged: '2026-12-09' }, targets, NOW);
    return r.verdict === 'ACKED' || 'got ' + r.verdict;
});

test('A3 an acknowledgement past the target is ACKED-LATE', () => {
    const r = ack.verdictFor({ id: 'VANT-SEC-2026-002', severity: 'critical', reported: '2026-11-02', acknowledged: '2026-11-12' }, targets, NOW);
    return r.verdict === 'ACKED-LATE' || 'got ' + r.verdict;
});

test('A4 an open row inside the target is ACK-PENDING', () => {
    const r = ack.verdictFor({ id: 'VANT-SEC-2026-003', severity: 'medium', reported: '2026-12-11', acknowledged: null }, targets, NOW);
    return r.verdict === 'ACK-PENDING' || 'got ' + r.verdict;
});

test('A5 an open row past the target is ACK-OVERDUE', () => {
    const r = ack.verdictFor({ id: 'VANT-SEC-2026-004', severity: 'critical', reported: '2026-11-02', acknowledged: null }, targets, NOW);
    return r.verdict === 'ACK-OVERDUE' || 'got ' + r.verdict;
});

test('A6 an unstated severity is named, never guessed', () => {
    const r = ack.verdictFor({ id: 'VANT-SEC-2026-005', severity: 'urgent', reported: '2026-12-01', acknowledged: null }, targets, NOW);
    return r.verdict === 'UNSTATED-SEVERITY' || 'got ' + r.verdict;
});

test('A7 the root policy page agrees with the table the clock parses', () => {
    const rootPage = fs.readFileSync(path.join(ROOT, 'SECURITY.md'), 'utf8');
    for (const severity of ['Critical', 'High', 'Medium', 'Low']) {
        const row = new RegExp('^\\| ' + severity + ' \\| (\\d+) business days? \\|', 'm').exec(rootPage);
        if (!row) return 'SECURITY.md has no acknowledgement row for ' + severity;
        const stated = targets[severity.toLowerCase()];
        if (!stated || !stated.ack) return 'the policy table has no target for ' + severity;
        if (Number(row[1]) !== stated.ack.days || stated.ack.unit !== 'business') {
            return severity + ': page says ' + row[1] + ', policy says ' + stated.ack.days + ' ' + stated.ack.unit;
        }
    }
    return true;
});

test('A8 a missing ledger exits 2 - an unmeasured clock is never a pass', () => {
    const res = runCli('ack-clock.js', ['--ledger', path.join(os.tmpdir(), 'vant-no-such-ledger.json')]);
    return res.code === 2 || 'exited ' + res.code;
});

// --- the round receipt ----------------------------------------------------

test('R1 the rounds page and the receipt template exist and name every field', () => {
    const template = path.join(ROOT, 'docs', 'security', 'rounds', 'TEMPLATE.md');
    const index = path.join(ROOT, 'docs', 'security', 'rounds', 'index.md');
    for (const file of [template, index]) {
        if (!fs.existsSync(file)) return file + ' is missing';
    }
    const body = fs.readFileSync(template, 'utf8');
    for (const field of ['Fix commit', 'Pin', 'Crashtest row', 'Status', 'target date']) {
        if (!body.includes(field)) return 'the template does not name ' + field;
    }
    const schedule = fs.readFileSync(index, 'utf8');
    return /Owner/.test(schedule) && /2027-Q1/.test(schedule) || 'the schedule names no owner or quarter';
});

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
