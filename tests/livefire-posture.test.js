#!/usr/bin/env node
/**
 * The live-fire lanes' capability posture (T1279-VANT-RY3DM).
 *
 * The `slow-timers` job failed on three dispatches with
 * `[brain-lock] Force release refused: STORAGE_READ_DENIED` / `forced=false` in
 * `livefire-lease` gate B, and the job stopped there (bash -e), so
 * `livefire-kill9` never ran at all. Measured cause: `lib/gate.js` is strict by
 * default for a NON-CLI entry (`enabled: !_isCliEntry()` with
 * `VANT_GATE_STRICT` unset), and a strict gate denies an UNCONFIGURED sandbox -
 * so the lease force-release (a `FileStorage.delete`, which asks `canRead`) and
 * the kill9 `FileStorage` writes were refused. Not the runner, not node 22 vs
 * 24: the same two suites fail on any box with a clean environment and pass
 * locally only because a shell exported `VANT_GATE_STRICT=0` (the radioactive
 * env law, in the lane that runs real timers).
 *
 * The refusal is correct. What was missing is a declaration: `livefire-lease2`
 * configured its sandbox in its child PRELUDE from the start, `livefire-kill9`
 * configured its `runChild` children but not its `runChildKilledAfterMarker`
 * children (two spawn helpers, one forgot) nor its own parent process, and
 * `livefire-lease` configured nothing.
 *
 * P1/P2/P3 are behavioural. P4/P5 are shape guards: they cannot prove a suite
 * runs correctly, they keep the declaration from being deleted.
 *
 * Run: node tests/livefire-posture.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function report(name, ok, detail) {
    if (ok) {
        results.passed++;
        console.log(`  ✓ ${name}`);
    } else {
        results.failed++;
        console.log(`  ✗ ${name}: ${detail || 'assertion failed'}`);
    }
}

/** A child environment with NO inherited VANT_* pin, so the posture is the one we set. */
function cleanEnv(extra = {}) {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('VANT_')) delete env[k];
    return { ...env, ...extra };
}

const SCRATCH = `lfire-posture-${process.pid.toString(36)}`;
const LEASE_PROBE = `
const brainLock = require('./lib/brain-lock');
(async () => {
    const token = await brainLock.acquireBrainLock('probe', 5000, { brain: ${JSON.stringify(SCRATCH)} });
    const res = brainLock.forceReleaseBrainLockResult({ brain: ${JSON.stringify(SCRATCH)} });
    console.log('RES:' + JSON.stringify({ acquired: !!token, ...res, stats: brainLock.leaseStats() }));
})().catch((e) => { console.error(e.message); process.exit(1); });
`;

function parseRes(out) {
    const m = out.match(/RES:(\{.*\})/);
    if (!m) return null;
    try {
        return JSON.parse(m[1]);
    } catch (e) {
        return null;
    }
}

function wipeScratch() {
    fs.rmSync(path.join(ROOT, 'models', 'private', SCRATCH), { recursive: true, force: true });
    try {
        fs.rmSync(path.join(ROOT, 'models', 'private', '.locks', `.lock-${SCRATCH}.json`), { force: true });
    } catch (e) {
        /* already gone */
    }
}

(async () => {
    console.log('\n🔒 LIVE-FIRE POSTURE: a suite declares the sandbox it needs\n');

    // ---------- P1: strict + declared posture -> the force release lands ----------
    try {
        const out = await spawnCollect(process.execPath, ['-e', require('./_posture').PRELUDE + LEASE_PROBE], {
            cwd: ROOT,
            env: cleanEnv({ VANT_BRAIN: SCRATCH }),
            label: 'posture-declared',
            timeoutMs: 30000,
        });
        const res = parseRes(out.stdout);
        report(
            'P1 strict gate + a declared posture: the lease force-release lands (removed, state forced)',
            res && res.acquired === true && res.removed === true && res.state === 'forced' && res.stats.forced === 1,
            `res=${JSON.stringify(res)}`
        );
    } catch (e) {
        report('P1 strict gate + a declared posture: the lease force-release lands (removed, state forced)', false, e.message);
    }

    // ---------- P2: strict + NO posture -> refused, and it says which capability ----------
    try {
        const out = await spawnCollect(process.execPath, ['-e', LEASE_PROBE], {
            cwd: ROOT,
            env: cleanEnv({ VANT_BRAIN: SCRATCH }),
            label: 'posture-undeclared',
            timeoutMs: 30000,
        });
        const res = parseRes(out.stdout);
        report(
            'P2 strict gate + no posture: the release is refused with the storage code (the CI shape)',
            res && res.acquired === true && res.removed === false && res.state === 'refused' && res.reason === 'STORAGE_READ_DENIED',
            `res=${JSON.stringify(res)}`
        );
    } catch (e) {
        report('P2 strict gate + no posture: the release is refused with the storage code (the CI shape)', false, e.message);
    }

    // ---------- P3: the legacy posture still works (the control both ways) ----------
    try {
        const out = await spawnCollect(process.execPath, ['-e', LEASE_PROBE], {
            cwd: ROOT,
            env: cleanEnv({ VANT_BRAIN: SCRATCH, VANT_GATE_STRICT: '0' }),
            label: 'posture-legacy',
            timeoutMs: 30000,
        });
        const res = parseRes(out.stdout);
        report(
            'P3 legacy posture (VANT_GATE_STRICT=0) with no declaration: still forced (the fix did not depend on the legacy path)',
            res && res.removed === true && res.state === 'forced',
            `res=${JSON.stringify(res)}`
        );
    } catch (e) {
        report('P3 legacy posture (VANT_GATE_STRICT=0) with no declaration: still forced (the fix did not depend on the legacy path)', false, e.message);
    }

    // ---------- P4: every storage-touching live-fire suite declares a posture ----------
    try {
        const STORAGE = /forceReleaseBrainLock|new FileStorage|FileStorage\(|\.write\(|\.read\(/;
        const DECLARED = /setCapabilities\(|require\(['"]\.\/_posture['"]\)/;
        const files = fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => /^livefire-.*\.test\.js$/.test(f));
        const offenders = [];
        const declared = [];
        for (const f of files) {
            const text = fs.readFileSync(path.join(ROOT, 'tests', f), 'utf8');
            if (!STORAGE.test(text)) continue;
            if (DECLARED.test(text)) declared.push(f);
            else offenders.push(f);
        }
        report(
            'P4 a live-fire suite that touches storage declares its capability posture',
            offenders.length === 0 && declared.length >= 2,
            `undeclared=${JSON.stringify(offenders)} declared=${JSON.stringify(declared)} (the census must find at least two, or it is reading nothing)`
        );
    } catch (e) {
        report('P4 a live-fire suite that touches storage declares its capability posture', false, e.message);
    }

    // ---------- P5: the slow-timers job STATES the posture, never relaxes it ----------
    try {
        const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8').split('\n');
        const start = wf.findIndex((l) => /^ {2}slow-timers:\s*$/.test(l));
        let end = wf.length;
        for (let i = start + 1; i < wf.length; i += 1) {
            if (/^ {2}[a-z][a-z0-9-]*:\s*$/.test(wf[i])) {
                end = i;
                break;
            }
        }
        const head = start < 0 ? '' : wf.slice(start, end).join('\n');
        const setsStrict1 = /VANT_GATE_STRICT:\s*'1'/.test(head);
        const setsStrict0 = /VANT_GATE_STRICT:\s*'0'/.test(head);
        report(
            "P5 the slow-timers job states VANT_GATE_STRICT: '1' and never relaxes it to '0'",
            start >= 0 && setsStrict1 && !setsStrict0,
            `jobFound=${start >= 0} strict1=${setsStrict1} strict0=${setsStrict0} (relaxing the lane would hide the strict path from the one place that runs real timers)`
        );
    } catch (e) {
        report("P5 the slow-timers job states VANT_GATE_STRICT: '1' and never relaxes it to '0'", false, e.message);
    }

    wipeScratch();
    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exitCode = results.failed > 0 ? 1 : 0;
})().catch((e) => {
    console.error('HARNESS:', e.message);
    wipeScratch();
    process.exit(1);
});
