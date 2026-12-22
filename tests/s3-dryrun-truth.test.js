#!/usr/bin/env node
/**
 * A dry run that writes (T1061).
 *
 * `vant s3 --push --dry-run` used to prove its write capability by WRITING:
 *
 *     await local.write('.remote-cli-gate-probe', 'gate');
 *     local.delete('.remote-cli-gate-probe');
 *
 * so the mode that prints "DRY RUN — no data will be transferred" created and
 * deleted a file inside the local models tree on every run, and a crash between
 * the write and the delete left `models/.remote-cli-gate-probe` behind. The gate
 * is now ASKED (`gate.requireCapability('canWrite')`), which is the round-11
 * policy: the untouched stub allows with one advisory, a configured sandbox
 * refuses typed, and nothing has to be written to find out.
 *
 * The pins run the real CLI in a child process with a preload that counts
 * FileStorage writes - the storage layer is observed, never replaced - so a
 * write is counted wherever it comes from.
 *
 * S1/S2 discriminate (they fail against the pre-fix bin). S3 is the control
 * that a locked sandbox still refuses both directions with exit 1 and the named
 * message, which is the behaviour the probe existed for.
 */
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, '.agent_tmp', 's3-dryrun-pins');

let passed = 0, failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  ✓ ' + name); }
    else { failed++; console.log('  ✗ ' + name + (detail ? ': ' + detail : '')); }
}

const COUNTER = path.join(TMP, 'count-writes.cjs');
const LOCKER = path.join(TMP, 'lock-writes.cjs');

function prepare() {
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(COUNTER, `'use strict';
// Observe every FileStorage write/delete; report the count on stdout as a line.
const fileMod = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage', 'file.js'))});
const proto = fileMod.FileStorage.prototype;
let n = 0;
for (const m of ['write', 'delete']) {
    const orig = proto[m];
    proto[m] = function (...args) { n++; return orig.apply(this, args); };
}
process.on('exit', () => process.stdout.write('\\n[counted] writes=' + n + '\\n'));
`);
    fs.writeFileSync(LOCKER, `'use strict';
require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))}).defaultSandbox.setCapabilities({ canRead: true, canWrite: false });
`);
}

function runS3(argv, preload) {
    const env = {
        ...process.env,
        VANT_BRAIN: 'vant',
        VANT_GATE_QUIET: '1',
        VANT_REMOTE_BUCKET: 'pin-bucket',
        VANT_REMOTE_KEY: 'pin-key',
        VANT_REMOTE_SECRET: 'pin-secret'
    };
    const args = [path.join(ROOT, 'bin', 's3.js'), ...argv];
    if (preload) args.unshift('-r', preload);
    const r = spawnSync(process.execPath, args, { cwd: ROOT, env, timeout: 120000, encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function counted(out) {
    const m = /\[counted\] writes=(\d+)/.exec(out);
    return m ? Number(m[1]) : null;
}

function main() {
    prepare();

    // ---------------------------------------------------------------- S1 ---
    // A dry-run push writes NOTHING locally, and still reports what it would do.
    const push = runS3(['--push', '--dry-run'], COUNTER);
    const pushWrites = counted(push.stdout);
    ok('S1 s3 --push --dry-run performs zero local writes',
        pushWrites === 0 && /DRY RUN/.test(push.stdout) && push.status === 0,
        JSON.stringify({ writes: pushWrites, status: push.status, head: push.stdout.slice(0, 60) }));

    // ---------------------------------------------------------------- S2 ---
    // Same for the pull direction. The exit status is NOT graded: a pull reads
    // the remote's key list first, and this pin runs with a dummy bucket, so an
    // offline refusal (status 1) is the correct answer here. The property under
    // test is that nothing lands locally on the way to that refusal.
    const pull = runS3(['--pull', '--dry-run'], COUNTER);
    const pullWrites = counted(pull.stdout);
    ok('S2 s3 --pull --dry-run performs zero local writes (offline refusal is fine)',
        pullWrites === 0,
        JSON.stringify({ writes: pullWrites, status: pull.status }));

    // ---------------------------------------------------------------- S3 ---
    // Control: a locked sandbox still refuses BOTH directions up front, with the
    // named message and exit 1 - the behaviour the write-probe existed for. It
    // holds on both trees by design (the probe refused too, for a different
    // reason), which is what makes it a control rather than a second finding pin.
    const lockedPush = runS3(['--push', '--dry-run'], LOCKER);
    const lockedPull = runS3(['--pull', '--dry-run'], LOCKER);
    ok('S3 a locked sandbox refuses push and pull with exit 1 and the named gate',
        lockedPush.status === 1 && lockedPull.status === 1
        && /write gate refused \(push\)/.test(lockedPush.stderr)
        && /write gate refused \(pull\)/.test(lockedPull.stderr),
        JSON.stringify({ push: lockedPush.status, pull: lockedPull.status, err: lockedPush.stderr.slice(-90) }));

    // ---------------------------------------------------------------- S4 ---
    // No probe residue: the file the old probe wrote must not exist.
    ok('S4 no gate-probe residue is left in the models tree',
        !fs.existsSync(path.join(ROOT, 'models', '.remote-cli-gate-probe')));

    console.log('\n=== s3 dry-run pins: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed ? 1 : 0);
}

main();
