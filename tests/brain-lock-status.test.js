#!/usr/bin/env node
/**
 * Brain-lease TRUTH gates (lib/brain-lock.js, 2026-12-04)
 *
 * The lease answers "who may write this brain". Every surface here used to
 * answer `null` for facts that are not the same fact:
 *
 *   - `brainLockStatus()` returned null for an absent lease AND for one it
 *     could not read, could not parse, or found reachable only through a
 *     planted symlink. `security.validateLock` turned that into
 *     `{valid:false, reason:'no_lock'}` (reads as "nobody holds it") and
 *     health printed "no active lease (the brain is free to write)".
 *   - `acquireBrainLock()` returned null for "a peer holds it" AND for "I could
 *     not read or write the lease", so a caller could not tell contention from
 *     a broken brain and retried neither.
 *   - the pinned-sweep in acquire counted a READ FAILURE (EACCES/EISDIR) as
 *     corruption and unlinked a lease it had just failed to read - a live
 *     holder's chmod-000 lease was destroyed by a peer.
 *   - `isLockValid` trusted the lease body's own TTL and timestamp, so
 *     `timeout: 1e15` was valid for 31,700 years and a timestamp 400 days in
 *     the future was valid until the wall clock caught up (measured).
 *   - `releaseBrainLock` answered `success: true` when `delete()` returned
 *     false (nothing unlinked) and wiped the cached token when the delete
 *     FAILED, i.e. it forgot an ownership it still had.
 *   - `forceReleaseBrainLock` computed its boolean from `has()` (which answers
 *     false for a symlink), and a delete that THREW escaped the admin path.
 *
 * Pins: one per finding (T1..T12), each proved to FAIL on the reverted
 * lib/brain-lock.js, plus T13/T14 as controls that hold both ways. Every pin
 * drives the real module against real files in the scratch brain's lease dir -
 * nothing is mocked except T10/T11's `delete()`, which is stubbed to answer
 * "nothing removed" / "refused" precisely to prove the module stops claiming a
 * release that did not happen.
 *
 * Run: node tests/brain-lock-status.test.js
 * (scratch brain qc-blstatus, reaped on exit)
 */

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('qc-blstatus-' + process.pid.toString(36));
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const bl = require(path.join(ROOT, 'lib', 'brain-lock'));
const storage = require(path.join(ROOT, 'lib', 'storage'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

// The lease root is <brain path>/../.locks: models/private/.locks/.lock-<brain>.json
const LEASE_DIR = path.join(brain.getBrainPath(), '..', '.locks');
const LEASE_FILE = path.join(LEASE_DIR, '.lock-' + SCRATCH_BRAIN + '.json');

// Call the named-state helpers when they exist, and degrade to the OLD surface
// when they do not: a pin suite that crashes on the reverted lib hides every
// pin after the first, and the revert measurement is the evidence.
const acquireResult = typeof bl.acquireBrainLockResult === 'function'
    ? (a, t, o) => bl.acquireBrainLockResult(a, t, o)
    : async (a, t, o) => ({ token: await bl.acquireBrainLock(a, t, o), state: 'legacy' });
const forceResult = typeof bl.forceReleaseBrainLockResult === 'function'
    ? (o) => bl.forceReleaseBrainLockResult(o)
    : (o) => ({ removed: bl.forceReleaseBrainLock(o), state: 'legacy', reason: null });

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

function leaseBody(overrides = {}) {
    return JSON.stringify({
        token: 'tok-A',
        agentId: 'agent-A',
        timestamp: Date.now(),
        timeout: 60000,
        pid: process.pid,
        ...overrides
    }, null, 2) + '\n---\ntok-A';
}

function clearLease() {
    fs.mkdirSync(LEASE_DIR, { recursive: true });
    try { fs.rmSync(LEASE_FILE, { recursive: true, force: true }); } catch (e) { /* already gone */ }
}

console.log('\n🔑 BRAIN LEASE TRUTH (lib/brain-lock.js)\n');

(async () => {
    // ---------------------------------------------------------------- T1/T2 ---
    // T1: a lease path that is a directory (present, unreadable: EISDIR).
    // Pre-fix: status null, i.e. indistinguishable from "no lease at all".
    clearLease();
    fs.mkdirSync(LEASE_FILE);
    const s1 = bl.brainLockStatus();
    report('T1 unreadable lease is NAMED, not null',
        !!s1 && s1.state === 'unreadable' && s1.present === true && s1.readable === false
            && s1.valid === false && s1.reason === 'lease-path-is-a-directory',
        JSON.stringify(s1));

    // T2: corrupt body (present, unparseable).
    fs.rmSync(LEASE_FILE, { recursive: true, force: true });
    fs.writeFileSync(LEASE_FILE, '{not json at all');
    const s2 = bl.brainLockStatus();
    report('T2 corrupt lease is NAMED, not null',
        !!s2 && s2.state === 'corrupt' && s2.readable === false && s2.reason === 'unparseable-lease',
        JSON.stringify(s2));

    // T3: a planted symlink is a REFUSAL, not an absence (and the target is
    // untouched). `lockStore.has()` answers false for a link, which is how a
    // replant used to read as "no lease".
    const victim = path.join(os_tmp(), 'blstatus-victim-' + process.pid + '.txt');
    fs.writeFileSync(victim, leaseBody({ agentId: 'agent-VICTIM' }));
    fs.rmSync(LEASE_FILE, { recursive: true, force: true });
    fs.symlinkSync(victim, LEASE_FILE);
    const s3 = bl.brainLockStatus();
    report('T3 symlinked lease is refused, victim intact',
        !!s3 && s3.state === 'refused' && s3.reason === 'lease-path-is-a-symlink'
            && fs.readFileSync(victim, 'utf8').includes('agent-VICTIM'),
        JSON.stringify(s3));
    fs.unlinkSync(LEASE_FILE);
    fs.rmSync(victim, { force: true });

    // T4 (control): absent is still `null` - the one and only null.
    clearLease();
    report('T4 absent lease is still exactly null (control)', bl.brainLockStatus() === null,
        JSON.stringify(bl.brainLockStatus()));

    // ---------------------------------------------------------------- T5-T7 ---
    // T5: a lease body with an unbounded TTL is not proof anyone is alive.
    // Pre-fix: status valid:true with timeout 1e15 (31,700 years) and acquire
    // refused, so a crashed writer was never reclaimed.
    clearLease();
    fs.writeFileSync(LEASE_FILE, leaseBody({ timeout: 1e15 }));
    const s5 = bl.brainLockStatus();
    const a5 = await acquireResult('agent-B');
    report('T5 an out-of-range TTL is invalid, not immortal',
        !!s5 && s5.state === 'invalid' && s5.reason === 'ttl-out-of-range' && s5.valid === false
            && !!a5.token,
        'status=' + JSON.stringify(s5) + ' acquired=' + !!a5.token);

    // T6: a timestamp far in the future (clock skew / a hand-edited body) is
    // the same immortality by another route. Pre-fix: age -34559999999,
    // valid:true, acquire refused.
    clearLease();
    fs.writeFileSync(LEASE_FILE, leaseBody({ timestamp: Date.now() + 400 * 24 * 3600 * 1000, timeout: 3600000 }));
    const s6 = bl.brainLockStatus();
    const a6 = await acquireResult('agent-B');
    report('T6 a future timestamp is invalid, not immortal',
        !!s6 && s6.state === 'invalid' && s6.reason === 'future-timestamp' && s6.valid === false && !!a6.token,
        'status=' + JSON.stringify(s6) + ' acquired=' + !!a6.token);

    // T7: a non-numeric timestamp used to be "expired" (NaN) with no reason:
    // the holder was silently evicted on a parse accident.
    clearLease();
    fs.writeFileSync(LEASE_FILE, leaseBody({ timestamp: 'not-a-date' }));
    const s7 = bl.brainLockStatus();
    report('T7 an unusable timestamp names its reason',
        !!s7 && s7.state === 'invalid' && s7.reason === 'invalid-timestamp' && s7.agentId === 'agent-A',
        JSON.stringify(s7));

    // ------------------------------------------------------------------- T8 ---
    // T8: acquire says WHY it failed. Pre-fix: acquireBrainLockResult absent,
    // acquireBrainLock answered a bare null for both "held" and "unreadable".
    clearLease();
    fs.writeFileSync(LEASE_FILE, leaseBody({ agentId: 'agent-A', timestamp: Date.now(), timeout: 600000 }));
    const a8 = await acquireResult('agent-B');
    report('T8 a held lease is named "held", with the holder',
        typeof bl.acquireBrainLockResult === 'function' && a8.token === null
            && a8.state === 'held' && a8.reason === 'lease-held-by-peer' && a8.holder === 'agent-A',
        JSON.stringify(a8));

    // ------------------------------------------------------------------- T9 ---
    // T9: acquire must never unlink a lease it could not read. Pre-fix the
    // EISDIR read was caught as "corrupt", `sawStale` stayed true, and the
    // sweep tried to unlink it (on a chmod-000 lease as a normal user, that
    // SUCCEEDS and destroys a live holder's lease).
    clearLease();
    fs.mkdirSync(LEASE_FILE);
    const a9 = await acquireResult('agent-B');
    const survived = fs.existsSync(LEASE_FILE) && fs.lstatSync(LEASE_FILE).isDirectory();
    report('T9 acquire refuses an unreadable lease and leaves it alone',
        !!a9 && a9.token === null && a9.state === 'unreadable'
            && /lease-path-is-a-directory/.test(String(a9.reason)) && survived,
        JSON.stringify(a9) + ' survived=' + survived);
    fs.rmSync(LEASE_FILE, { recursive: true, force: true });

    // ------------------------------------------------------------------ T10 ---
    // T10: a delete that removed nothing is not a release. Pre-fix:
    // success:true ("Lock released") while the lease was still on disk.
    clearLease();
    fs.writeFileSync(LEASE_FILE, leaseBody());
    const origDelete = storage.FileStorage.prototype.delete;
    storage.FileStorage.prototype.delete = function () { return false; };
    const r10 = await bl.releaseBrainLock('agent-A', 'tok-A');
    storage.FileStorage.prototype.delete = origDelete;
    report('T10 a delete that removed nothing is NOT reported as released',
        !!r10 && r10.success === false && r10.state === 'vanished' && fs.existsSync(LEASE_FILE),
        JSON.stringify(r10) + ' stillThere=' + fs.existsSync(LEASE_FILE));

    // ------------------------------------------------------------------ T11 ---
    // T11: a REFUSED delete keeps the cached token (we still own the lease).
    // Pre-fix: the catch cleared the token cache, so the very next release
    // with no token answered "Invalid token" - the module forgot an ownership
    // it still had.
    clearLease();
    const a11 = await acquireResult('agent-A', 60000);   // caches the token
    storage.FileStorage.prototype.delete = function () {
        const e = new Error('EPERM: operation not permitted, unlink');
        e.code = 'EPERM';
        throw e;
    };
    const r11a = await bl.releaseBrainLock('agent-A');               // token comes from the cache
    storage.FileStorage.prototype.delete = origDelete;
    const r11b = await bl.releaseBrainLock('agent-A');               // cache only, again
    report('T11 a refused release is named and keeps ownership',
        !!a11.token && !!r11a && r11a.success === false && r11a.state === 'delete-failed' && /EPERM/.test(r11a.message)
            && !!r11b && r11b.success === true && r11b.state === 'released',
        'first=' + JSON.stringify(r11a) + ' second=' + JSON.stringify(r11b));
    clearLease();

    // ------------------------------------------------------------------ T12 ---
    // T12: force release never throws and never claims a removal it did not
    // make. Pre-fix: the EISDIR delete threw out of the admin path (crashing
    // `vant lock force`), and a symlink lease answered `false` (an absence).
    clearLease();
    fs.mkdirSync(LEASE_FILE);
    let forced;
    let threw = null;
    try { forced = forceResult(); } catch (e) { threw = e.message; }
    report('T12 force release answers a refusal instead of throwing',
        threw === null && !!forced && forced.removed === false
            && ['refused', 'failed'].includes(forced.state) && !!forced.reason,
        threw ? ('threw: ' + threw) : JSON.stringify(forced));
    fs.rmSync(LEASE_FILE, { recursive: true, force: true });

    const victim2 = path.join(os_tmp(), 'blstatus-victim2-' + process.pid + '.txt');
    fs.writeFileSync(victim2, 'do-not-delete');
    fs.symlinkSync(victim2, LEASE_FILE);
    const forcedLink = forceResult();
    // A planted link is a lease the old `has()` could not see, so `vant lock
    // force` answered "nothing there" and left the link in place. Removing a
    // LINK never touches its target, so the honest admin answer is removed:true
    // with the victim byte-identical.
    report('T12b force release removes the LINK (never the target) and says so',
        forcedLink.removed === true && forcedLink.state === 'forced'
            && !fs.existsSync(LEASE_FILE)
            && fs.readFileSync(victim2, 'utf8') === 'do-not-delete',
        JSON.stringify(forcedLink));
    fs.rmSync(victim2, { force: true });

    // ------------------------------------------------------------------ T13 ---
    // T13: the TTL the module WRITES is always usable. Pre-fix, acquire stored
    // whatever it was handed (`'abc'` -> a string in the body; `1e15` -> a
    // 31,700-year lease) and read it back as valid.
    clearLease();
    const a13 = await acquireResult('agent-C', 1e15);
    const s13 = bl.brainLockStatus();
    const body13 = fs.readFileSync(LEASE_FILE, 'utf8');
    report('T13 acquire clamps an out-of-range TTL it is handed',
        !!a13.token && !!s13 && s13.timeout === bl.DEFAULT_TIMEOUT_MS
            && !/1e\+?15|1000000000000000/.test(body13) && s13.valid === true,
        'status=' + JSON.stringify(s13) + ' body=' + body13.slice(0, 120));
    await bl.releaseBrainLock('agent-C', a13.token);
    clearLease();

    // ------------------------------------------------------------------ T14 ---
    // T14 (control): a healthy lease still reads valid and releases cleanly -
    // the named states must not turn a working lease into a refusal.
    const a14 = await acquireResult('agent-D', 30000);
    const s14 = bl.brainLockStatus();
    const r14 = await bl.releaseBrainLock('agent-D', a14.token);
    const s14b = bl.brainLockStatus();
    report('T14 a healthy lease reads valid and releases cleanly (control)',
        // Deliberately only the facts that must hold BEFORE and AFTER the fix:
        // a working lease is still granted, still reads valid, still releases,
        // and then reads as absent. (The state names are T8's business.)
        !!a14.token && !!s14 && s14.valid === true && s14.agentId === 'agent-D'
            && !!r14 && r14.success === true && s14b === null,
        'acquire=' + JSON.stringify(a14) + ' status=' + JSON.stringify(s14) + ' release=' + JSON.stringify(r14));

    // ------------------------------------------------ C1..C3 the consumers ---
    // A named state is only worth having if the surfaces that READ it stop
    // inventing an answer. A corrupt lease (present, unparseable):
    //   pre-fix health printed "no active lease (the brain is free to write)",
    //   security.validateLock answered {reason:'no_lock'} - which its callers
    //   read as permission - and `vant lock status` printed "Agent: null".
    clearLease();
    fs.writeFileSync(LEASE_FILE, '{not json at all');

    const healthReport = require(path.join(ROOT, 'lib', 'health-report'));
    const lockRow = healthReport.collect({ brainPath: brain.getBrainPath() }).checks.find((c) => c.id === 'lock');
    report('C1 health WARNs on a lease it could not read (does not call the brain free)',
        !!lockRow && lockRow.status === 'warn' && /corrupt/.test(String(lockRow.detail)),
        JSON.stringify(lockRow && { status: lockRow.status, detail: lockRow.detail }));

    const security = require(path.join(ROOT, 'lib', 'security'));
    const verdict = await security.validateLock('tok-A', 'agent-A');
    report('C2 security.validateLock names the state instead of answering no_lock',
        !!verdict && verdict.valid === false && /corrupt/.test(String(verdict.reason)),
        JSON.stringify(verdict));

    const cli = require('child_process').spawnSync(process.execPath, [path.join(ROOT, 'bin', 'lock.js'), 'status'], {
        encoding: 'utf8',
        env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN }
    });
    const cliOut = String(cli.stdout || '') + String(cli.stderr || '');
    report('C3 `vant lock status` prints the named state, not "Agent: null"',
        /State: corrupt/.test(cliOut) && !/Agent: null/.test(cliOut), cliOut.trim().slice(0, 200));

    clearLease();
    console.log(`\n=== brain-lock status: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack || e);
    process.exit(1);
});

function os_tmp() {
    const os = require('os');
    return os.tmpdir();
}
