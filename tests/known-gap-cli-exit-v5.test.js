#!/usr/bin/env node
/**
 * Wave v5 CLI truth pins (T1159-VANT-NAXZZ).
 *
 * Pins five audited refusal/exit gaps:
 *   C1  `vant stream list` / `pull` exit 1 on a canRead refusal instead of
 *       printing `Streams: 0` or the refusal object as a work item.
 *   C2  `vant audit-ledger <file>` includes skipped/complete and exits 1 on a
 *       corrupt archive; a readable archive still exits 0.
 *   C3  `vant org grant` exits 1 when brain-config persistence fails and does
 *       not print the fresh-process inheritance claim; working control exits 0.
 *   C4  `vant prune` exits 1 when stats.errors is non-empty; control exits 0.
 *   C5  `vant clean prune` surfaces prune errors and exits 1; control exits 0.
 *
 * Run: node tests/known-gap-cli-exit-v5.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('cli-exit-v5-' + process.pid.toString(36));
const BRAIN = path.join(ROOT, 'models', 'private', SCRATCH);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cli-exit-v5-'));
const ARCHIVE_DIR = path.join(ROOT, 'models', 'audit-rotate');
const ARCHIVE_NAME = `audit-${Date.now()}${process.pid % 1000}.json`;
const ARCHIVE_PATH = path.join(ARCHIVE_DIR, ARCHIVE_NAME);
const CONFIG_PATH = path.join(BRAIN, 'config.json');
const LEARNINGS_DIR = path.join(BRAIN, 'learnings');
const UNREADABLE = path.join(LEARNINGS_DIR, 'v5-unreadable.md');

let plantedArchive = false;
let madeConfigDir = false;
let modeTouched = false;

function cleanup() {
    if (plantedArchive) { try { fs.rmSync(ARCHIVE_PATH, { force: true }); } catch (_e) {} plantedArchive = false; }
    if (madeConfigDir) { try { fs.rmSync(CONFIG_PATH, { recursive: true, force: true }); } catch (_e) {} madeConfigDir = false; }
    if (modeTouched) { try { fs.chmodSync(UNREADABLE, 0o600); } catch (_e) {} modeTouched = false; }
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) {}
}
process.on('exit', cleanup);

function env(extra = {}) {
    return {
        ...process.env,
        VANT_BRAIN: SCRATCH,
        VANT_BRAIN_QUIET: '1',
        VANT_ALLOW_SCRATCH_BRAIN: '1',
        VANT_GATE_QUIET: '1',
        LANG: 'C',
        ...extra
    };
}

function run(binPath, args, opts = {}) {
    const argv = [...(opts.nodeArgs || []), binPath, ...args];
    const r = spawnSync(process.execPath, argv, {
        cwd: ROOT,
        env: env(opts.env),
        encoding: 'utf8',
        timeout: opts.timeoutMs || 60000
    });
    const out = (r.stdout || '') + (r.stderr || '');
    if (r.error && r.error.code === 'ETIMEDOUT') throw new Error(binPath + ' timed out');
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', out };
}

function parseJson(stdout) {
    const start = String(stdout || '').indexOf('{');
    assert.ok(start >= 0, 'no JSON object in stdout: ' + JSON.stringify(String(stdout).slice(0, 200)));
    return JSON.parse(String(stdout).slice(start));
}

const results = { passed: 0, failed: 0 };
const failures = [];
function check(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        failures.push(name + ': ' + ((e && e.message) || e));
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e).split('\n')[0]);
    }
}

const STREAM_BIN = path.join(ROOT, 'bin', 'stream.js');
const AUDIT_BIN = path.join(ROOT, 'bin', 'audit-ledger.js');
const ORG_BIN = path.join(ROOT, 'bin', 'org.js');
const PRUNE_BIN = path.join(ROOT, 'bin', 'prune.js');
const CLEAN_BIN = path.join(ROOT, 'bin', 'clean.js');
const DENY_READ_PRELOAD = path.join(TMP, 'deny-read.cjs');

fs.writeFileSync(DENY_READ_PRELOAD,
    'const sandbox = require(' + JSON.stringify(path.join(ROOT, 'lib', 'sandbox')) + ');\n' +
    "sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: true, canDelete: true });\n");

console.log('\n=== wave v5 CLI exit truth: pins ===\n');

check('C1 stream list and pull exit 1 on canRead refusals; valid controls exit 0', () => {
    const deniedList = run(STREAM_BIN, ['list'], { nodeArgs: ['-r', DENY_READ_PRELOAD] });
    assert.strictEqual(deniedList.status, 1, 'list refusal exit ' + deniedList.status + ': ' + deniedList.out.slice(0, 200));
    assert.ok(/sandbox_denied|CAPABILITY_NOT_ALLOWED/.test(deniedList.stderr), 'list refusal not named: ' + deniedList.out.slice(0, 200));
    assert.ok(!/^Streams: 0/m.test(deniedList.stdout), 'list still printed Streams: 0 on refusal: ' + deniedList.stdout);

    const deniedPull = run(STREAM_BIN, ['pull', 'v5-denied'], { nodeArgs: ['-r', DENY_READ_PRELOAD] });
    assert.strictEqual(deniedPull.status, 1, 'pull refusal exit ' + deniedPull.status + ': ' + deniedPull.out.slice(0, 200));
    assert.ok(/sandbox_denied|CAPABILITY_NOT_ALLOWED/.test(deniedPull.stderr), 'pull refusal not named: ' + deniedPull.out.slice(0, 200));
    assert.ok(!/"capability"\s*:/.test(deniedPull.stdout), 'pull printed the refusal object as a work item: ' + deniedPull.stdout);

    const okList = run(STREAM_BIN, ['list']);
    assert.strictEqual(okList.status, 0, 'control list exit ' + okList.status + ': ' + okList.out.slice(0, 200));
    assert.ok(/^Streams: \d+/m.test(okList.stdout), 'control list output changed: ' + okList.stdout.slice(0, 120));

    const okPull = run(STREAM_BIN, ['pull', 'v5-empty']);
    assert.strictEqual(okPull.status, 0, 'control pull exit ' + okPull.status + ': ' + okPull.out.slice(0, 200));
    assert.ok(/No pending work/.test(okPull.stdout), 'control pull output changed: ' + okPull.stdout.slice(0, 120));
});

check('C2 audit-ledger exits 1 with complete:false and skipped on corrupt archive; readable control exits 0', () => {
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    fs.writeFileSync(ARCHIVE_PATH, 'not-json');
    plantedArchive = true;

    const bad = run(AUDIT_BIN, [ARCHIVE_NAME]);
    assert.strictEqual(bad.status, 1, 'corrupt archive exit ' + bad.status + ': ' + bad.out.slice(0, 240));
    const parsed = parseJson(bad.stdout);
    assert.strictEqual(parsed.complete, false, 'complete must be false: ' + JSON.stringify(parsed).slice(0, 240));
    assert.ok(Array.isArray(parsed.skipped) && parsed.skipped.some((s) => s && s.file === ARCHIVE_NAME),
        'skipped must name the corrupt archive: ' + JSON.stringify(parsed.skipped));
    assert.ok(/unreadable archive/.test(bad.stderr) && bad.stderr.includes(ARCHIVE_NAME),
        'stderr must name the unreadable archive: ' + bad.stderr.slice(0, 200));

    fs.writeFileSync(ARCHIVE_PATH, JSON.stringify([{ timestamp: '2026-12-27T00:00:00.000Z', action: 'v5:control', data: {} }]));
    const ok = run(AUDIT_BIN, [ARCHIVE_NAME]);
    assert.strictEqual(ok.status, 0, 'control archive exit ' + ok.status + ': ' + ok.out.slice(0, 240));
    const parsedOk = parseJson(ok.stdout);
    assert.strictEqual(parsedOk.complete, true, 'control complete must be true: ' + JSON.stringify(parsedOk).slice(0, 240));
    assert.deepStrictEqual(parsedOk.skipped, [], 'control skipped must be empty');
    assert.strictEqual(parsedOk.returned, 1, 'control returned count changed: ' + JSON.stringify(parsedOk).slice(0, 240));

    fs.rmSync(ARCHIVE_PATH, { force: true });
    plantedArchive = false;
});

check('C3 org grant exits 1 when brain config cannot persist and omits fresh-process claim; control exits 0', () => {
    fs.rmSync(CONFIG_PATH, { recursive: true, force: true });
    fs.mkdirSync(CONFIG_PATH, { recursive: true });
    madeConfigDir = true;

    const bad = run(ORG_BIN, ['grant']);
    assert.strictEqual(bad.status, 1, 'failed persistence exit ' + bad.status + ': ' + bad.out.slice(0, 300));
    assert.ok(/could not persist|refused|failed/i.test(bad.out), 'refusal not named: ' + bad.out.slice(0, 300));
    assert.ok(!/every future process|fresh processes inherit/.test(bad.out),
        'future-process inheritance was claimed after a failed save: ' + bad.out.slice(0, 400));

    fs.rmSync(CONFIG_PATH, { recursive: true, force: true });
    madeConfigDir = false;
    const ok = run(ORG_BIN, ['grant']);
    assert.strictEqual(ok.status, 0, 'control grant exit ' + ok.status + ': ' + ok.out.slice(0, 300));
    assert.ok(/persisted to brain config/.test(ok.stdout), 'control persistence line missing: ' + ok.out.slice(0, 300));
    const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    assert.ok(saved && saved.orgchart && Array.isArray(saved.orgchart.operatorScopes),
        'control config not persisted: ' + JSON.stringify(saved).slice(0, 200));
    fs.rmSync(CONFIG_PATH, { force: true });
});

function chmodUnreadable() {
    fs.mkdirSync(LEARNINGS_DIR, { recursive: true });
    fs.rmSync(UNREADABLE, { recursive: true, force: true });
    fs.writeFileSync(UNREADABLE,
        'A learning long enough for prune to inspect instead of treating it as fluff. The engine must report an unreadable file and exit non-zero rather than hiding the error.\n');
    fs.chmodSync(UNREADABLE, 0o000);
    modeTouched = true;
    let readableAsRoot = false;
    try { fs.readFileSync(UNREADABLE, 'utf8'); readableAsRoot = true; } catch (_e) {}
    if (readableAsRoot) {
        fs.chmodSync(UNREADABLE, 0o600);
        modeTouched = false;
        return false;
    }
    return true;
}

check('C4 prune exits 1 when stats.errors is non-empty; readable control exits 0', () => {
    if (!chmodUnreadable()) {
        console.log('  - C4 skipped unreadable fixture (running as root can read mode 000)');
        return;
    }
    const bad = run(PRUNE_BIN, ['--dry-run', '--stale-days=1']);
    assert.strictEqual(bad.status, 1, 'prune error exit ' + bad.status + ': ' + bad.out.slice(0, 300));
    assert.ok(/\[Prune\] Errors:/.test(bad.out) && /unreadable:/.test(bad.out),
        'prune error list missing: ' + bad.out.slice(0, 400));

    fs.chmodSync(UNREADABLE, 0o600);
    modeTouched = false;
    const ok = run(PRUNE_BIN, ['--dry-run', '--stale-days=1']);
    assert.strictEqual(ok.status, 0, 'control prune exit ' + ok.status + ': ' + ok.out.slice(0, 300));
    assert.ok(!/\[Prune\] Errors:/.test(ok.out), 'control prune reported errors: ' + ok.out.slice(0, 300));
});

check('C5 clean prune surfaces prune errors and exits 1; readable control exits 0', () => {
    if (!chmodUnreadable()) {
        console.log('  - C5 skipped unreadable fixture (running as root can read mode 000)');
        return;
    }
    const bad = run(CLEAN_BIN, ['prune', '--dry-run']);
    assert.strictEqual(bad.status, 1, 'clean prune error exit ' + bad.status + ': ' + bad.out.slice(0, 300));
    assert.ok(/ERROR\] prune:.*unreadable:/.test(bad.out), 'clean prune error not surfaced: ' + bad.out.slice(0, 400));

    fs.chmodSync(UNREADABLE, 0o600);
    modeTouched = false;
    const ok = run(CLEAN_BIN, ['prune', '--dry-run']);
    assert.strictEqual(ok.status, 0, 'control clean prune exit ' + ok.status + ': ' + ok.out.slice(0, 300));
    assert.ok(!/ERROR\] prune:/.test(ok.out), 'control clean prune reported errors: ' + ok.out.slice(0, 300));
});

cleanup();
console.log('\n=== wave v5 CLI exit truth: ' + results.passed + ' passed, ' + results.failed + ' failed ===\n');
if (results.failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(results.failed ? 1 : 0);
