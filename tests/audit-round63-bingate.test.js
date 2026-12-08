#!/usr/bin/env node
/**
 * Round 63 - the bin CLIs that graded their own write permission.
 *
 * `bin/clean.js`, `bin/compress.js` and `bin/snapshot.js` each carried an
 * inline "self-grant" probe:
 *
 *   if (sandbox.canWrite()) return;
 *   if (ds._explicitlyConfigured) throw new Error('Write capability required ...');
 *   ds.setCapabilities({ canRead: true, canWrite: true });
 *
 * Three faults, all one class:
 *   1. It read the STATIC verdict (false on every fresh install) instead of
 *      the enforcement verdict `lib/gate.js` owns.
 *   2. It WROTE a capability to make its own gate pass, which flips the
 *      process into enforcement mode for every capability it did not list.
 *   3. It refused with a bare `Error` that carried no code, and compress /
 *      snapshot swallowed any non-"capability" failure - so a sandbox module
 *      that failed to load read as "no sandbox" and ALLOWED the write.
 *
 * The bins now ask `gate.requireCapability`, which allows the untouched
 * default stub (documented first-run posture) and refuses an explicitly
 * locked-down host with CAPABILITY_NOT_ALLOWED.
 *
 * Which pins are discriminating: T2, T3, T4, T5, T6 and T8 fail on the
 * pre-fix tree; T1 and T7 are controls that must pass in BOTH trees.
 *
 * Run: node tests/audit-round63-bingate.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  \u2717 ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r63-bingate-'));
const LOCK = path.join(TMP, 'lock-sandbox.cjs');
const IN = path.join(TMP, 'in.txt');
fs.writeFileSync(IN, 'hello entropy world\n');
fs.writeFileSync(LOCK,
    'const sb = require(' + JSON.stringify(path.join(ROOT, 'lib', 'sandbox')) + ');\n' +
    'if (sb.defaultSandbox && sb.defaultSandbox.setCapabilities) {\n' +
    '    sb.defaultSandbox.setCapabilities({ canRead: true, canWrite: false });\n' +
    '}\n');

function run(bin, args, { locked = false } = {}) {
    const argv = locked ? ['-r', LOCK, path.join(ROOT, 'bin', bin), ...args] : [path.join(ROOT, 'bin', bin), ...args];
    return spawnSync(process.execPath, argv, {
        cwd: TMP,
        encoding: 'utf8',
        timeout: 30000,
        env: {
            ...process.env,
            VANT_BRAIN: '',
            VANT_TMP_ROOT: path.join(TMP, 'tmp-space'),
            VANT_GATE_QUIET: '1',
            LANG: 'C'
        }
    });
}

const text = (r) => (r.stdout || '') + (r.stderr || '');
const cleanup = (name) => { try { fs.rmSync(path.join(TMP, name), { recursive: true, force: true }); } catch (_e) { /* pin residue */ } };

console.log('\n\ud83d\udd12 THE BIN GATE ASKS THE GATE\n');

test('a fresh install still cleans (CONTROL)', () => {
    const r = run('clean.js', ['logs']);
    if (r.status !== 0) return bad(`exit ${r.status}: ${text(r).split('\n').filter(Boolean).slice(-2).join(' | ')}`);
    return ok();
});

test('a locked sandbox refuses clean with a typed code and grants nothing', () => {
    const r = run('clean.js', ['logs'], { locked: true });
    if (r.status === 0) return bad('a locked sandbox was allowed to clean');
    const all = text(r);
    if (!/CAPABILITY_NOT_ALLOWED/.test(all)) return bad('refusal named no code: ' + all.split('\n').filter(Boolean).slice(-1)[0]);
    if (/granted write capability/.test(all)) return bad('the CLI still self-granted a capability');
    return ok();
});

test('a locked sandbox refuses snapshot with a typed code and writes nothing', () => {
    const r = run('snapshot.js', ['--output', 'snap.svg', '--password', 'pin', '--no-verify'], { locked: true });
    const wrote = fs.existsSync(path.join(TMP, 'snap.svg'));
    cleanup('snap.svg');
    if (r.status === 0) return bad('a locked sandbox was allowed to snapshot');
    if (wrote) return bad('a refused snapshot still produced the file');
    return /CAPABILITY_NOT_ALLOWED/.test(text(r)) ? ok() : bad('refusal named no code: ' + text(r).split('\n').filter(Boolean).slice(-1)[0]);
});

test('a locked sandbox refuses compress with a typed code, not a raw crash', () => {
    // The module-scope VAF path check is the first gate this bin meets, so the
    // refusal may name either code; what it must never do is crash out of a
    // stack trace ("Node.js v...") instead of answering a refusal.
    const r = run('compress.js', [IN, '--adaptive', '--output', path.join(TMP, 'out')], { locked: true });
    cleanup('out');
    if (r.status === 0) return bad('a locked sandbox was allowed to compress');
    const all = text(r);
    if (!/(CAPABILITY_NOT_ALLOWED|WRITE_PERMISSION_REQUIRED)/.test(all)) {
        return bad('refusal named no code: ' + all.split('\n').filter(Boolean).slice(-1)[0]);
    }
    if (/^Node\.js v\d/m.test(all)) return bad('the refusal was an uncaught crash, not a verdict');
    return ok();
});

test('a locked sandbox refuses msg send with a typed code', () => {
    const r = run('msg.js', ['send', 'pin', 'hello'], { locked: true });
    if (r.status === 0) return bad('a locked sandbox still sent a message (the CLI self-granted)');
    return /CAPABILITY_NOT_ALLOWED/.test(text(r)) ? ok() : bad('refusal named no code: ' + text(r).split('\n').filter(Boolean).slice(-1)[0]);
});

test('no bin CLI self-grants a capability to pass its own gate (structural)', () => {
    const dir = path.join(ROOT, 'bin');
    const offenders = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).filter((f) => {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        return /setCapabilities\(\{\s*canRead:\s*true,\s*canWrite:\s*true\s*\}\)/.test(src);
    });
    return offenders.length ? bad('self-granting probes remain: ' + offenders.join(', ')) : ok();
});

test('no bin CLI throws an untyped "Write capability required" (structural)', () => {
    const dir = path.join(ROOT, 'bin');
    const offenders = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).filter((f) => {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        return /new Error\(['"`]Write capability required/.test(src);
    });
    // succession.js keeps its own first-run policy inline and rethrows the
    // refusal it raises (round 11 recorded that exception); it is not a probe.
    const allowed = new Set(['succession.js']);
    const badOnes = offenders.filter((f) => !allowed.has(f));
    return badOnes.length ? bad('untyped refusals remain: ' + badOnes.join(', ')) : ok();
});

test('--help stays reachable before the gate (CONTROL)', () => {
    const r = run('snapshot.js', ['--help']);
    if (r.status !== 0) return bad(`help exited ${r.status}`);
    return /usage|snapshot/i.test(text(r)) ? ok() : bad('help printed no usage');
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* pin residue */ }

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
