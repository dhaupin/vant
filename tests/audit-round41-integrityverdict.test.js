#!/usr/bin/env node
/**
 * Round 41 — the integrity verdict must stay a tripwire, and the JSON surface
 * must name the cure.
 *
 * THE FINDING, measured twice by sibling lanes: after a normal write
 * (`vant learn`, the `org demo` path) `vant health` reports
 * `brain-integrity fail: DIVERGED from the last anchor` and exits 1, so with
 * round 40's honest `vant start` exit, an ordinary install refuses to boot and
 * `tests/second-boot` went red on its boot-2 step.
 *
 * THE TEMPTING FIX — downgrade a divergence to `warn` when the tree looks like
 * it was written by vant — is refused here on purpose. `AGENTS.md` states the
 * law ("a tripwire may not excuse itself - move the baseline to the writer,
 * never soften the check"), and the `vant-state-wiring/brainverify-*`
 * crashtest rows plus `tests/health-report` H3 and `tests/health-verdict` V5
 * pin the divergence as a hard fail. A verifier that excuses recent changes
 * stops detecting the tamper that happens right after a legitimate write.
 *
 * WHAT THIS LANE DID INSTEAD (inside lib/health-report.js only): the divergence
 * row now carries `diverged: true` and `nextAction: 'vant horcrux anchor'`, and
 * the ok/warn rows carry `diverged: false`, so a `--json` consumer no longer
 * has to string-match "DIVERGED" to know what it is looking at, and it gets the
 * same remedy `lib/health-human` already prints. The STATUS is untouched.
 *
 *   I1  a divergence is still `fail`, ok:false, even for a change made
 *       seconds ago by the writer path ................ CONTROL (holds pre-fix)
 *   I2  the divergence row names the divergence and the CLI cure
 *       machine-readably ............................. DISCRIMINATING
 *   I3  a clean brain and an unanchored fresh brain both say `diverged:false`
 *       and offer no remedy .......................... DISCRIMINATING
 *   I4  `vant health --json` on a diverged brain exits 1 and carries the same
 *       fields end-to-end ............................ DISCRIMINATING
 *   I5  unreadable content is still a hard FAIL with UNREADABLE, never the
 *       "re-anchor" advice (an anchor cannot fix an unreadable file)
 *       .............................................. CONTROL
 *
 * Run: node tests/audit-round41-integrityverdict.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HEALTH_BIN = path.join(ROOT, 'bin', 'health.js');
const scratchBrain = require('./scratch-brain').scratchBrain;

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

function tmpDir(tag) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r41-int-' + tag + '-'));
    return d;
}

function mkBrain(tag) {
    const d = tmpDir(tag);
    fs.mkdirSync(path.join(d, 'state'), { recursive: true });
    fs.writeFileSync(path.join(d, 'identity.md'),
        '# identity.md\n\nNAME: r41 integrity verdict\nROLE: round-41 pin fixture\n');
    return d;
}

function collect(dir) {
    return require(path.join(ROOT, 'lib', 'health-report')).collect({ brainPath: dir });
}

function rowOf(report, id) {
    return (report.checks || []).find((c) => c.id === id) || null;
}

// ---- I1/I2/I3: the library row ---------------------------------------------

test('I1 (CONTROL) a divergence is still fail / ok:false, never a warned "recent write"', () => {
    const { BrainVerifier } = require(path.join(ROOT, 'lib', 'state', 'brain-verify'));
    const dir = mkBrain('i1');
    new BrainVerifier(dir).anchorNow('round-41 pin baseline');
    // A write that lands a moment after the anchor is exactly the shape a
    // softening rule would excuse ("somebody was writing"), and exactly the
    // shape a tamper takes. Both must stay fail.
    fs.appendFileSync(path.join(dir, 'identity.md'), '\n- written right after the anchor\n');
    const report = collect(dir);
    const row = rowOf(report, 'brain-integrity');
    assert.ok(row, 'no brain-integrity row');
    assert.strictEqual(report.ok, false, 'a diverged brain must fail the report');
    assert.strictEqual(row.status, 'fail', 'the divergence status was softened to ' + row.status);
});

test('I2 (DISCRIMINATING) the divergence row names itself and the cure machine-readably', () => {
    const { BrainVerifier } = require(path.join(ROOT, 'lib', 'state', 'brain-verify'));
    const dir = mkBrain('i2');
    new BrainVerifier(dir).anchorNow('round-41 pin baseline');
    fs.appendFileSync(path.join(dir, 'identity.md'), '\n- moved\n');
    const row = rowOf(collect(dir), 'brain-integrity');
    assert.strictEqual(row.status, 'fail', 'the status under test changed shape');
    assert.strictEqual(row.data && row.data.diverged, true,
        'the JSON row does not say diverged:true (a consumer must not have to string-match DIVERGED)');
    assert.strictEqual(row.data && row.data.nextAction, 'vant horcrux anchor',
        'the JSON row does not carry the CLI remedy the human surface prints: ' +
        JSON.stringify(row.data && row.data.nextAction));
    assert.ok(/DIVERGED/.test(String(row.detail)), 'the detail stopped naming the divergence');
});

test('I3 (DISCRIMINATING) clean and unanchored brains say diverged:false and offer no remedy', () => {
    const { BrainVerifier } = require(path.join(ROOT, 'lib', 'state', 'brain-verify'));
    const clean = mkBrain('i3clean');
    new BrainVerifier(clean).anchorNow('round-41 pin baseline');
    const okRow = rowOf(collect(clean), 'brain-integrity');
    assert.strictEqual(okRow.status, 'ok', 'an anchored, unchanged brain must verify');
    assert.strictEqual(okRow.data.diverged, false, 'an ok row claimed a divergence');
    assert.strictEqual(okRow.data.nextAction, undefined, 'an ok row offered a re-anchor remedy');

    const fresh = mkBrain('i3fresh');
    const warnRow = rowOf(collect(fresh), 'brain-integrity');
    assert.strictEqual(warnRow.status, 'warn', 'a fresh install must stay a warn, not a divergence');
    assert.strictEqual(warnRow.data.diverged, false, 'an unanchored brain claimed a divergence');
    assert.strictEqual(warnRow.data.nextAction, undefined, 'an unanchored brain offered a re-anchor remedy');
});

// ---- I4: the JSON surface end-to-end ---------------------------------------

test('I4 (DISCRIMINATING) `vant health --json` exits 1 on a divergence and carries the row fields', () => {
    const name = scratchBrain('r41-int-' + Date.now().toString(36));
    let dir = null;
    try {
        const brain = require(path.join(ROOT, 'lib', 'brain'));
        dir = brain.getBrainPath();
        fs.writeFileSync(path.join(dir, 'identity.md'),
            '# identity.md\n\nNAME: r41 cli fixture\nROLE: round-41 end-to-end pin\n');
        const { BrainVerifier } = require(path.join(ROOT, 'lib', 'state', 'brain-verify'));
        new BrainVerifier(dir).anchorNow('round-41 cli baseline');
        fs.appendFileSync(path.join(dir, 'identity.md'), '\n- changed after the anchor\n');

        const r = spawnSync(process.execPath, [HEALTH_BIN, '--json'], {
            cwd: ROOT,
            encoding: 'utf8',
            timeout: 60000,
            env: { ...process.env, VANT_BRAIN: name, VANT_GATE_QUIET: '1', NO_COLOR: '1' },
        });
        assert.strictEqual(r.status, 1, 'health --json exited ' + r.status + ' on a diverged brain');
        const parsed = JSON.parse(String(r.stdout).trim());
        const row = (parsed.checks || []).find((c) => c.id === 'brain-integrity');
        assert.ok(row, 'the JSON report has no brain-integrity row');
        assert.strictEqual(row.status, 'fail', 'the JSON row status is ' + row.status);
        assert.strictEqual(row.data && row.data.diverged, true, 'the JSON row lost diverged:true');
        assert.strictEqual(row.data && row.data.nextAction, 'vant horcrux anchor',
            'the JSON row lost the remedy');
    } finally {
        try { require('./scratch-brain').reapScratchBrain(name); } catch (_e) { /* best effort */ }
    }
});

// ---- I5: unreadable content is not a re-anchor problem ---------------------

test('I5 (DISCRIMINATING) unreadable content FAILS with UNREADABLE, it does not vanish into a warn', () => {
    const dir = mkBrain('i5');
    const { BrainVerifier } = require(path.join(ROOT, 'lib', 'state', 'brain-verify'));
    new BrainVerifier(dir).anchorNow('round-41 pin baseline');
    const victim = path.join(dir, 'identity.md');
    fs.chmodSync(victim, 0o000);
    // A privileged runner (root/cap_dac_override) would read straight through
    // the chmod; the pin only means something when the EACCES is real.
    let readable = true;
    try { fs.readFileSync(victim); } catch (_e) { readable = false; }
    if (!readable) {
        const row = rowOf(collect(dir), 'brain-integrity');
        assert.strictEqual(row.status, 'fail',
            'an unreadable content file answered ' + row.status + ' (pre-fix: guarded() turned the ' +
            'verifier throw into a warn "check unavailable" and health exited 0)');
        assert.ok(/UNREADABLE/.test(String(row.detail)),
            'the row did not name UNREADABLE: ' + row.detail);
        assert.strictEqual(row.data && row.data.unreadable, true, 'the JSON row lost unreadable:true');
        assert.strictEqual(row.data.nextAction, undefined,
            'an unreadable file offered "re-anchor" as the cure, which cannot fix it');
    }
    fs.chmodSync(victim, 0o644);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed === 0 ? 0 : 1);
