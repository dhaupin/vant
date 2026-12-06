#!/usr/bin/env node
/**
 * Round 50 — the audit ledger's torn tail, and the lock-path census it lives in
 *
 * Two suites were red on a clean tree before this round:
 *
 *   tests/audit-ledger-truth.test.js  A1 — a torn ledger was "salvaged" from a
 *     FRAGMENT. The salvage kept any object that parsed, so
 *     `{"version":"1.0","entries":[{"action":"keep.me","data":{}}` answered as a
 *     recovered one-row ledger and the next append rewrote the bytes; the
 *     unrecoverable tail was gone with a success receipt (measured: 248 bytes
 *     after, no throw).
 *
 *   tests/audit-ledger-cli.test.js    gate C — `scripts/audit-locks.js` exited 1
 *     on the clean tree with SEVEN findings: three ad-hoc lock-path builders
 *     (lib/state/checkpoint.js, lib/wal.js, bin/lock.js), a dead `.locks`
 *     literal in lib/boot.js, one brain-scoped resource taking the repo-global
 *     root (lib/brain.js brain-dream), and two genuinely repo-scoped resources
 *     missing from the §8.5 allowlist (models/state.json, the circuit
 *     snapshot) — the audit's own message says to add those WITH justification.
 *
 * The fixes: the salvage recovers only a COMPLETE prefix (timestamp + action +
 * hash) and refuses when nothing complete survives; every lock FORMULA moved
 * into its owner (lock.pathBeside / brain-lock.tokenPathFor / lock.LOCK_DIR);
 * the dream lock is per-brain; the two cross-brain kinds are allowlisted with
 * their justification and pinned by the script's inverse check.
 *
 * Pins are DISCRIMINATING: each one fails against the pre-fix file it names
 * (measured in the round report). Run: node tests/audit-round50-ledger.test.js
 */

const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('qc-round50-' + process.pid.toString(36));

const audit = require(path.join(ROOT, 'lib', 'audit'));
const brain = require(path.join(ROOT, 'lib', 'brain'));
const lock = require(path.join(ROOT, 'lib', 'lock'));
const brainLock = require(path.join(ROOT, 'lib', 'brain-lock'));
const { spawnCollect } = require('./_child');

const BRAIN_DIR = brain.getBrainPath();
const LEDGER = path.join(BRAIN_DIR, '.audit.json');

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}

function clearEvidence() {
    for (const name of fs.readdirSync(BRAIN_DIR)) {
        if (name.includes('.audit.json.corrupt-')) {
            try { fs.rmSync(path.join(BRAIN_DIR, name), { force: true }); } catch (e) { /* residue */ }
        }
    }
}
function reset() {
    clearEvidence();
    try { fs.rmSync(LEDGER, { force: true }); } catch (e) { /* absent */ }
}
function readLedger() {
    try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch (e) { return null; }
}
/** Non-comment source lines (a comment that quotes an old shape is not code). */
function codeLines(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
}

async function main() {
    console.log('\n📜 ROUND 50 — LEDGER TORN-TAIL TRUTH + LOCK-PATH CENSUS\n');

    // ------------------------------------------------------------------ P1 ---
    // A torn ledger with ZERO complete rows is unrecoverable: refuse (typed)
    // and leave every byte where the operator left it.
    reset();
    const torn = '{"version":"1.0","entries":[{"action":"keep.me","data":{}}';
    fs.writeFileSync(LEDGER, torn);
    let p1Threw = null;
    try { audit.log('probe.after-fragment'); } catch (e) { p1Threw = e.code || e.message; }
    let p1Bytes = null;
    try { p1Bytes = fs.readFileSync(LEDGER, 'utf8'); } catch (e) { p1Bytes = null; }
    report('P1 a torn ledger with no complete row is REFUSED, bytes untouched',
        p1Threw === 'E_AUDIT_LEDGER_CORRUPT' && p1Bytes === torn,
        'threw=' + p1Threw + ' bytesAfter=' + (p1Bytes === null ? 'gone' : p1Bytes.length));

    // ------------------------------------------------------------------ P2 ---
    // Anti-over-tightening control: a ledger whose COMPLETE PREFIX is intact and
    // whose tail was cut is still recoverable — the round-21 repair path stays
    // alive, the prefix is kept, and the operator gets evidence bytes.
    reset();
    audit.log('probe.one', { n: 1 });
    audit.log('probe.two', { n: 2 });
    const whole = fs.readFileSync(LEDGER, 'utf8');
    fs.writeFileSync(LEDGER, whole.replace(/\}\s*$/, '')); // cut the outer brace only
    let p2Threw = null;
    try { audit.log('probe.three', { n: 3 }); } catch (e) { p2Threw = e.code || e.message; }
    const p2 = readLedger();
    const p2Actions = p2 && Array.isArray(p2.entries) ? p2.entries.map((e) => e.action) : null;
    const p2Evidence = fs.readdirSync(BRAIN_DIR).filter((n) => n.includes('.audit.json.corrupt-'));
    report('P2 a complete prefix is still salvaged (control: repair path alive)',
        p2Threw === null && JSON.stringify(p2Actions) === JSON.stringify(['probe.one', 'probe.two', 'probe.three'])
            && p2Evidence.length === 1,
        'threw=' + p2Threw + ' actions=' + JSON.stringify(p2Actions) + ' evidence=' + p2Evidence.length);

    // ------------------------------------------------------------------ P3 ---
    // The two ad-hoc builders (checkpoint log, WAL journal) now share ONE
    // formula, owned by the mutex module.
    let p3 = null;
    try {
        p3 = {
            wal: lock.pathBeside(path.join('d', 'wal-dir'), 'wal'),
            checkpoint: lock.pathBeside('d', '.checkpoint'),
            refused: (() => { try { lock.pathBeside('', 'wal'); return null; } catch (e) { return e.code || e.message; } })()
        };
    } catch (e) { p3 = { error: e.message }; }
    report('P3 lock.pathBeside is the ONE formula for a lock beside a caller dir',
        p3 && p3.wal === path.join('d', 'wal-dir', 'wal.lock')
            && p3.checkpoint === path.join('d', '.checkpoint.lock')
            && p3.refused === 'INPUT_VALIDATION_FAILED',
        JSON.stringify(p3));

    // P3b: the call sites USE it, and the inline formulas are gone. Shape pins,
    // so a later edit that re-inlines one is caught even if it still works.
    const checkpointCode = codeLines('lib/state/checkpoint.js').join('\n');
    const walCode = codeLines('lib/wal.js').join('\n');
    const cliCode = codeLines('bin/lock.js').join('\n');
    report('P3b checkpoint/WAL/CLI build no lock path of their own',
        /lock\.pathBeside\(this\.dir, '\.checkpoint'\)/.test(checkpointCode)
            && !/['"]\.checkpoint\.lock['"]/.test(checkpointCode)
            && /pathBeside\(this\.dir, 'wal'\)/.test(walCode)
            && !/path\.join\(this\.dir, 'wal\.lock'\)/.test(walCode)
            && /lock\.tokenPathFor\(/.test(cliCode) && !/_lockBasePath/.test(cliCode),
        'checkpoint=' + /lock\.pathBeside/.test(checkpointCode)
            + ' wal=' + /pathBeside/.test(walCode) + ' cli=' + /tokenPathFor/.test(cliCode));

    // ------------------------------------------------------------------ P4 ---
    // The mutex dir name is the lock module's to declare; boot classifies
    // directory names, so it must not carry a second copy of the literal.
    const bootCode = codeLines('lib/boot.js').join('\n');
    report('P4 lock.LOCK_DIR owns the mutex dir name (boot holds no copy)',
        lock.LOCK_DIR === '.locks' && !/['"]\.locks['"]/.test(bootCode),
        'LOCK_DIR=' + lock.LOCK_DIR + ' bootLiteral=' + /['"]\.locks['"]/.test(bootCode));

    // ------------------------------------------------------------------ P5 ---
    // The CLI's ownership token lands beside the lease it describes; the
    // formula (and its traversal guard) live in the lease module.
    let p5 = null;
    try {
        p5 = {
            alpha: brainLock.tokenPathFor('alpha').split(path.sep).join('/'),
            fallback: brainLock.tokenPathFor('').split(path.sep).join('/'),
            escaped: (() => {
                try { brainLock.tokenPathFor('../evil'); return null; } catch (e) { return e.message; }
            })()
        };
    } catch (e) { p5 = { error: e.message }; }
    report('P5 brain-lock.tokenPathFor is the token record\'s ONE formula',
        p5 && /(^|\/)models\/private\/\.locks\/\.lock-token-alpha$/.test(p5.alpha)
            && /(^|\/)models\/private\/\.locks\/\.lock-token-default$/.test(p5.fallback)
            && typeof p5.escaped === 'string' && /Invalid brain name/.test(p5.escaped),
        JSON.stringify(p5));

    // ------------------------------------------------------------------ P6 ---
    // The dream appends to ONE brain's file, so its lock must not serialize
    // unrelated brains: per-brain root, not the repo-global one.
    const brainCode = codeLines('lib/brain.js').join('\n');
    report('P6 the dream lock is per-brain (brain-dream left the global root)',
        !/pathForGlobal\(\s*['"]brain-dream['"]/.test(brainCode)
            && lock.pathFor('brain-dream', 'identity', { brain: 'alpha' })
                !== lock.pathFor('brain-dream', 'identity', { brain: 'beta' }),
        'globalCall=' + /pathForGlobal\(\s*['"]brain-dream['"]/.test(brainCode));

    // ------------------------------------------------------------------ P7 ---
    // The census itself is green, and its receipt names every allowed kind —
    // the allowlist grew by two justified repo-scoped resources, it did not
    // stop being printed.
    let p7 = { code: null, out: '', err: '' };
    try {
        const run = await spawnCollect(process.execPath, [path.join(ROOT, 'scripts', 'audit-locks.js')],
            { cwd: ROOT, timeoutMs: 60000, label: 'audit-locks' });
        p7 = { code: 0, out: run.stdout, err: run.stderr };
    } catch (e) {
        p7 = { code: e.code === undefined ? 'threw' : e.code, out: e.stdout || '', err: e.message || '' };
    }
    report('P7 the real lock audit is green with every allowed kind on the receipt',
        p7.code === 0
            && p7.out.includes('global kinds (allowlist):            auth-lockout, vaf-blocked, mcp-insights, brain-state, qos-circuit')
            && p7.out.includes('LOCK-AUDIT PASS'),
        'code=' + p7.code + ' ' + String(p7.out || p7.err).slice(-160).replace(/\n/g, ' '));

    reset();
    console.log(`\n=== round 50 ledger/locks: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error('suite crashed: ' + (e && e.stack || e));
    process.exit(1);
});
