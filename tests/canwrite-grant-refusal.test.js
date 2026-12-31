/**
 * A capability the operator DECLARES is enforced (vant#902 follow-up).
 *
 * Measured before the fix, in a fixture install whose brain config held
 * `orgchart.operatorCapabilities = {canRead:true, canWrite:false}`:
 *
 *   $ vant sandbox status      -> canWrite: denied
 *   $ vant org status          -> canWrite: false
 *   $ vant succession log me x -> exit 0, wrote _succession.json
 *
 * The posture was reported and the write went through. The cause is the shape
 * of the grant, not the sandbox: boot hydrates the persisted capabilities
 * WIDEN-ONLY (lib/boot.js), so a declared `false` never reaches the sandbox,
 * the gate sees an untouched stub and takes the standalone "allow with one
 * advisory" branch. A declared deny is a decision, so the gate enforces it now;
 * an ABSENT key is not a declaration, so a fresh install is unchanged.
 *
 * Pins (fixture = copied bin/lib + its own models/ + VANT_BRAIN, so the
 * operator's brain is never touched):
 *   D1 a declared canWrite:false REFUSES a gated CLI write, names the grant and
 *      the command that lifts it, and leaves no row behind
 *   D2 the same write succeeds when the grant allows it (control)
 *   D3 a READ is never blocked by canWrite (control)
 *   D4 an absent declaration keeps the documented standalone posture (control)
 *   D5 the deny is liftable: `org config --set-operator-caps ...=false` writes
 *      it, the write refuses, the grant is re-granted, the write succeeds
 *   D6 doctor and health NAME the declared deny instead of a generic posture
 *   D7 `vant start` says the consequence where it happens (a read-only brain
 *      cannot record its state) instead of only a generic health WARN
 *
 * Run: node tests/canwrite-grant-refusal.test.js
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

const FIXTURES = [];
const BINS = ['vant.js', 'succession.js', 'org.js', 'doctor.js', 'start.js', 'health.js', 'sandbox.js'];

function makeFixture(label) {
    const dir = path.join(ROOT, '.canwrite-' + label + '-' + process.pid);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    for (const b of BINS) fs.copyFileSync(path.join(ROOT, 'bin', b), path.join(dir, 'bin', b));
    fs.mkdirSync(path.join(dir, 'models', 'private', 'grantbrain'), { recursive: true });
    FIXTURES.push(dir);
    return dir;
}

function declareGrant(dir, caps) {
    fs.writeFileSync(path.join(dir, 'models', 'private', 'grantbrain', 'config.json'),
        JSON.stringify({ orgchart: { operatorCapabilities: caps } }, null, 2));
}

function run(dir, bin, argv, extraEnv) {
    const env = { ...process.env, ...(extraEnv || {}) };
    delete env.VANT_BRAIN;                 // the fixture names its own brain
    delete env.VANT_STORAGE_KEY;           // plain JSON config, no encryption
    env.VANT_BRAIN = 'grantbrain';
    env.VANT_GATE_QUIET = '1';
    env.NODE_PATH = [path.join(ROOT, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
    const r = spawnSync(process.execPath, [path.join(dir, 'bin', bin), ...argv], {
        cwd: dir, env, encoding: 'utf8', timeout: 60000
    });
    return { code: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
}

process.on('exit', () => {
    for (const dir of FIXTURES) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
});

const results = { passed: 0, failed: 0 };
function check(name, ok, detail) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${detail}`); }
}

// D1 - a declared deny refuses the write, names the grant, writes nothing.
{
    const dir = makeFixture('deny');
    declareGrant(dir, { canRead: true, canWrite: false });
    const r = run(dir, 'vant.js', ['succession', 'log', 'me', 'd1-probe']);
    const all = r.out + r.err;
    const named = /canWrite is declared false/.test(all)
        && /orgchart\.operatorCapabilities/.test(all)
        && /vant org config --set-operator-caps canRead,canWrite/.test(all);
    check('D1 a declared canWrite:false refuses the CLI write (exit non-zero)', r.code !== 0, 'exit ' + r.code + ' :: ' + all.slice(0, 300));
    check('D1b the refusal names the grant and the command that lifts it', named, all.slice(0, 400));
    const ledger = path.join(dir, 'models', 'private', 'grantbrain', '_succession.json');
    const wrote = fs.existsSync(ledger) && fs.readFileSync(ledger, 'utf8').includes('d1-probe');
    check('D1c the refused write left nothing behind', !wrote, 'the refused write landed a row');
}

// D2 - the same write succeeds when the grant allows it.
{
    const dir = makeFixture('allow');
    declareGrant(dir, { canRead: true, canWrite: true });
    const r = run(dir, 'vant.js', ['succession', 'log', 'me', 'd2-probe']);
    check('D2 an allowed write still works', r.code === 0, 'exit ' + r.code + ' :: ' + (r.out + r.err).slice(0, 300));
}

// D3 - a read is never blocked by canWrite.
{
    const dir = makeFixture('read');
    declareGrant(dir, { canRead: true, canWrite: false });
    const r = run(dir, 'vant.js', ['succession', 'status']);
    check('D3 a read is not blocked by canWrite:false', r.code === 0 && !/ECAP/.test(r.out + r.err),
        'exit ' + r.code + ' :: ' + (r.out + r.err).slice(0, 300));
}

// D4 - an absent declaration keeps the standalone posture (no regression).
{
    const dir = makeFixture('absent');
    fs.rmSync(path.join(dir, 'models', 'private', 'grantbrain', 'config.json'), { force: true });
    const r = run(dir, 'vant.js', ['succession', 'log', 'me', 'd4-probe']);
    check('D4 an absent declaration keeps the standalone allow-with-advisory posture',
        r.code === 0, 'exit ' + r.code + ' :: ' + (r.out + r.err).slice(0, 300));
}

// D5 - the deny is declarable AND liftable through the CLI (a refusal with no
// hatch is a lockout: the grant writer itself must be able to write).
{
    const dir = makeFixture('lift');
    const declare = run(dir, 'vant.js', ['org', 'config', '--set-operator-caps', 'canRead,canWrite=false']);
    const persisted = fs.readFileSync(path.join(dir, 'models', 'private', 'grantbrain', 'config.json'), 'utf8');
    check('D5a `--set-operator-caps canRead,canWrite=false` persists the deny',
        declare.code === 0 && /"canWrite": false/.test(persisted), declare.code + ' :: ' + persisted.slice(0, 200));

    const refused = run(dir, 'vant.js', ['succession', 'log', 'me', 'd5-refused']);
    check('D5b the persisted deny refuses the write', refused.code !== 0 && /declared false/.test(refused.out + refused.err),
        refused.code + ' :: ' + (refused.out + refused.err).slice(0, 300));

    const lift = run(dir, 'vant.js', ['org', 'config', '--set-operator-caps', 'canRead,canWrite']);
    check('D5c the grant can be re-granted under its own deny', lift.code === 0,
        lift.code + ' :: ' + (lift.out + lift.err).slice(0, 300));

    const allowed = run(dir, 'vant.js', ['succession', 'log', 'me', 'd5-allowed']);
    check('D5d the write works again after the lift', allowed.code === 0,
        allowed.code + ' :: ' + (allowed.out + allowed.err).slice(0, 300));
}

// D6 - doctor and health NAME the deny instead of a generic posture.
{
    const dir = makeFixture('doctor');
    declareGrant(dir, { canRead: true, canWrite: false });
    const doc = run(dir, 'vant.js', ['doctor', '--security']);
    check('D6 doctor reports the declared deny and the remedy',
        /declared deny/.test(doc.out + doc.err) && /vant org config --set-operator-caps/.test(doc.out + doc.err),
        (doc.out + doc.err).slice(0, 400));
    // The machine surface: the human renderer summarises failing ids and
    // prints row detail only in its verbose sections, so grade the row itself.
    const health = run(dir, 'vant.js', ['health', '--json']);
    let sandboxRow = null;
    try {
        const parsed = JSON.parse(health.out.slice(health.out.indexOf('{')));
        sandboxRow = (parsed.checks || []).find((c) => c && c.id === 'sandbox') || null;
    } catch (e) { /* graded below */ }
    check('D6b health names the declared deny and the state it costs',
        !!sandboxRow && /declared deny/.test(String(sandboxRow.detail))
        && /cannot record brain state/.test(String(sandboxRow.detail)),
        sandboxRow ? String(sandboxRow.detail).slice(0, 300) : (health.out + health.err).slice(0, 300));
}

// D7 - the read-only consequence is stated where it happens.
{
    const dir = makeFixture('boot');
    declareGrant(dir, { canRead: true, canWrite: false });
    const r = run(dir, 'vant.js', ['start']);
    const all = r.out + r.err;
    check('D7 `vant start` states the read-only consequence at boot',
        /Read-only grant/.test(all) && /cannot record its brain state/.test(all) && /set-operator-caps canRead,canWrite/.test(all),
        all.slice(0, 500));
}

console.log(`\n  ${results.passed} passed, ${results.failed} failed\n`);
if (results.failed > 0) process.exit(1);
