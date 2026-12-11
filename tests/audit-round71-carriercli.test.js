#!/usr/bin/env node
/**
 * Round 71 - `vant carrier` wrote a plate when the gate could not answer.
 *
 * Both CLI writes (the `plate` define and `encode --out`) asked the gate like
 * this:
 *
 *     try {
 *         const sandbox = require('../lib/sandbox');
 *         const sb = sandbox.defaultSandbox || sandbox;
 *         const verdict = gate.checkCapability('canWrite', { scope: 'carrier-cli', sandbox: sb });
 *         if (verdict.allowed === false) { ... }
 *     } catch (e) { /* gate unavailable = the default allow posture *\/ }
 *
 * Measured defects:
 *   T1/T2 - the blanket catch ate a gate that THREW: the plate row was written
 *           and the CLI exited 0, and `encode --out` (which had no catch at
 *           all) leaked a raw uncaught stack instead of a typed refusal.
 *   T3    - an unloadable sandbox escaped as an uncaught VantError stack from
 *           the top-level require (config.js refuses first), so the operator
 *           saw a traceback, not `refused (CODE)`.
 *   T4/T6 - the denial printed 'sandbox says no' and dropped the typed code
 *           every other bin prints.
 *
 * The fix: one `_checkWrite` that asks lib/gate.js (which resolves its OWN
 * sandbox - passing an override used to skip the gate's "present but broken"
 * refusal), allows only an explicit `allowed === true`, and refuses typed
 * otherwise; plus a top-level require guard that names the load refusal.
 *
 * T5 is the CONTROL: the untouched default stub must still allow a plate
 * write, which is what stops an over-tightened gate from passing this suite.
 *
 * Nothing is written to the real tree: every run is a child with cwd in a
 * throwaway dir, a scratch brain name and a scratch tmp root.
 *
 * Run: node tests/audit-round71-carriercli.test.js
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r71-carriercli-'));
const CARRIER_BIN = path.join(ROOT, 'bin', 'carrier.js');
const SANDBOX_FILE = path.join(ROOT, 'lib', 'sandbox.js');
const GATE_FILE = path.join(ROOT, 'lib', 'gate');

// A packet the svg lane can carry. Minted on the fly so the pin never depends
// on a fixture that can age out of the shape law.
let packetJson = null;
function packet() {
    if (packetJson) return packetJson;
    const traveler = require(path.join(ROOT, 'lib', 'traveler'));
    packetJson = JSON.stringify(traveler.mint({ slots: { body: 'round71-carrier-cli' }, now: 1700000000000 }));
    return packetJson;
}

// ---- preloads ---------------------------------------------------------------

// The gate cannot answer the WRITE question (not the read question, so the
// lib still loads and the CLI reaches its own gate call).
function brokenGatePreload() {
    const p = path.join(TMP, 'broken-gate.cjs');
    fs.writeFileSync(p,
        'const gate = require(' + JSON.stringify(GATE_FILE) + ');\n' +
        'const orig = gate.checkCapability;\n' +
        'const boom = () => { const e = new Error("pin: the capability gate cannot answer"); e.code = "GATE_UNAVAILABLE"; return e; };\n' +
        'gate.checkCapability = function (cap, opts) {\n' +
        '  if (cap === "canWrite" || (opts && opts.scope === "carrier-cli")) throw boom();\n' +
        '  return orig.apply(this, arguments);\n' +
        '};\n');
    return p;
}

// The sandbox module is present and cannot be loaded (round 58's "present but
// broken" case; gate.js records GATE_SANDBOX_UNAVAILABLE).
function poisonSandboxPreload() {
    const p = path.join(TMP, 'poison-sandbox.cjs');
    fs.writeFileSync(p,
        'const Module = require("module");\n' +
        'const TARGET = ' + JSON.stringify(SANDBOX_FILE) + ';\n' +
        'const origResolve = Module._resolveFilename;\n' +
        'const origLoad = Module._load;\n' +
        'Module._load = function (request, parent, isMain) {\n' +
        '  let resolved = null;\n' +
        '  try { resolved = origResolve.call(this, request, parent, isMain); } catch (e) { return origLoad.apply(this, arguments); }\n' +
        '  if (resolved === TARGET) throw new SyntaxError("pin: the sandbox module cannot be loaded (round 71)");\n' +
        '  return origLoad.apply(this, arguments);\n' +
        '};\n');
    return p;
}

// An operator who locked the write down: explicit capabilities, canWrite false.
function denyPreload() {
    const p = path.join(TMP, 'deny-write.cjs');
    fs.writeFileSync(p,
        'const sandbox = require(' + JSON.stringify(path.join(ROOT, 'lib', 'sandbox')) + ');\n' +
        'const sb = sandbox.defaultSandbox || sandbox;\n' +
        'sb.setCapabilities({ canWrite: false });\n');
    return p;
}

const BROKEN_GATE = brokenGatePreload();
const POISON = poisonSandboxPreload();
const DENY = denyPreload();

// ---- the run helper ---------------------------------------------------------

function run(argv, { pre = null, stdin = null, timeout = 30000 } = {}) {
    const args = (pre ? ['-r', pre] : []).concat([CARRIER_BIN], argv);
    return spawnSync(process.execPath, args, {
        cwd: TMP,
        encoding: 'utf8',
        timeout,
        input: stdin === null ? '' : stdin,
        env: {
            ...process.env,
            VANT_BRAIN: 'r71-carriercli-pin',
            VANT_TMP_ROOT: path.join(TMP, 'tmp-space'),
            VANT_GATE_QUIET: '1',
            LANG: 'C'
        }
    });
}

const out = (r) => (r.stdout || '') + (r.stderr || '');
const err = (r) => r.stderr || '';
// A raw throw, not a refusal: the shape the round-63 bins replaced.
const stackLeak = (r) => /VantError:|SyntaxError|^\s+at /m.test(err(r));

/** Every plate store under the throwaway root (a write that must not land). */
function plateStores() {
    const found = [];
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name === 'carrier-plates.json') found.push(p);
        }
    };
    walk(TMP);
    return found;
}

function clearStores() {
    for (const p of plateStores()) {
        try { fs.rmSync(p, { force: true }); } catch (_e) { /* best effort */ }
        try { fs.rmSync(p + '.sha256', { force: true }); } catch (_e) { /* best effort */ }
    }
}

console.log('\n\ud83c\udf00 THE CARRIER CLI ASKS THE GATE ONCE, AND BELIEVES IT\n');

test('T1 a gate that THROWS refuses the plate define (it used to write the row)', () => {
    clearStores();
    const r = run(['plate', 'r71-gatebroken', 'full-object', '--prefix', '+R71 ', '--suffix', ' END'], { pre: BROKEN_GATE });
    const all = out(r);
    if (r.status === 0) return bad('exit 0 when the gate threw: ' + all.slice(0, 300));
    if (/'plate defined'|plate defined:/.test(r.stdout || '')) return bad('reported the plate as defined');
    if (plateStores().length) return bad('the plate store was written: ' + plateStores().join(','));
    if (!/\[carrier\] refused \(GATE_UNAVAILABLE\)/.test(err(r))) return bad('no typed refusal on stderr: ' + all.slice(0, 400));
    return ok();
});

test('T2 a gate that THROWS refuses `encode --out` typed (no stack, no file)', () => {
    const dest = path.join(TMP, 'r71-gatebroken.svg');
    try { fs.rmSync(dest, { force: true }); } catch (_e) { /* absent */ }
    const r = run(['encode', 'svg', '--out', dest], { pre: BROKEN_GATE, stdin: packet() });
    const all = out(r);
    if (r.status === 0) return bad('exit 0 when the gate threw: ' + all.slice(0, 300));
    if (fs.existsSync(dest)) return bad('the artifact was written anyway: ' + dest);
    if (!/\[carrier\] refused \(GATE_UNAVAILABLE\)/.test(err(r))) return bad('no typed refusal on stderr: ' + all.slice(0, 400));
    if (stackLeak(r)) return bad('the CLI leaked a raw stack: ' + err(r).slice(0, 300));
    return ok();
});

test('T3 an unloadable sandbox is a typed refusal, not a traceback', () => {
    clearStores();
    const r = run(['plate', 'r71-poison', 'full-object', '--prefix', '+R71 ', '--suffix', ' END'], { pre: POISON });
    const all = out(r);
    if (r.status === 0) return bad('exit 0 with an unloadable sandbox: ' + all.slice(0, 300));
    if (!/\[carrier\] refused \([A-Z_]+\)/.test(err(r))) return bad('no typed refusal on stderr: ' + all.slice(0, 400));
    if (!/sandbox/i.test(err(r))) return bad('the refusal did not name the sandbox: ' + err(r).slice(0, 300));
    if (stackLeak(r)) return bad('the CLI leaked a raw stack: ' + err(r).slice(0, 300));
    if (plateStores().length) return bad('the plate store was written: ' + plateStores().join(','));
    return ok();
});

test('T4 an explicit canWrite denial refuses the plate define with its code', () => {
    clearStores();
    const r = run(['plate', 'r71-denied', 'full-object', '--prefix', '+R71 ', '--suffix', ' END'], { pre: DENY });
    const all = out(r);
    if (r.status === 0) return bad('exit 0 with canWrite denied: ' + all.slice(0, 300));
    if (!/\[carrier\] refused \(CAPABILITY_NOT_ALLOWED\)/.test(err(r))) {
        return bad('the denial lost its typed code: ' + all.slice(0, 400));
    }
    if (plateStores().length) return bad('the plate store was written under a denial');
    return ok();
});

test('T5 CONTROL: the untouched default stub still allows a plate write', () => {
    clearStores();
    const r = run(['plate', 'r71-control', 'full-object', '--prefix', '+R71 ', '--suffix', ' END']);
    const all = out(r);
    if (r.status !== 0) return bad('a first-run plate write was refused: ' + all.slice(0, 400));
    if (!/plate defined: r71-control/.test(r.stdout || '')) return bad('the define was not reported: ' + all.slice(0, 300));
    if (!plateStores().length) return bad('the persisted row did not land in the brain store');
    return ok();
});

test('T6 an explicit canWrite denial refuses `encode --out` with its code', () => {
    const dest = path.join(TMP, 'r71-denied.svg');
    try { fs.rmSync(dest, { force: true }); } catch (_e) { /* absent */ }
    const r = run(['encode', 'svg', '--out', dest], { pre: DENY, stdin: packet() });
    const all = out(r);
    if (r.status === 0) return bad('exit 0 with canWrite denied: ' + all.slice(0, 300));
    if (!/\[carrier\] refused \(CAPABILITY_NOT_ALLOWED\)/.test(err(r))) {
        return bad('the denial lost its typed code: ' + all.slice(0, 400));
    }
    if (fs.existsSync(dest)) return bad('the artifact was written under a denial: ' + dest);
    return ok();
});

test('T7 a DAMAGED plate store is a typed refusal on `plates`, not a stack', () => {
    clearStores();
    const seed = run(['plate', 'r71-damaged', 'full-object', '--prefix', '+R71 ', '--suffix', ' END']);
    if (seed.status !== 0) return bad('seed plate did not land: ' + out(seed).slice(0, 300));
    const stores = plateStores();
    if (!stores.length) return bad('the seed store was not found under the throwaway root');
    // Damage every copy: a torn file must not read as 'no plates defined'.
    for (const p of stores) fs.writeFileSync(p, '{ torn: ');
    const r = run(['plates']);
    const all = out(r);
    if (r.status === 0) return bad('exit 0 on a damaged store: ' + all.slice(0, 300));
    if (/No plates defined/.test(r.stdout || '')) return bad('damage read as an empty roster');
    if (!/\[carrier\] refused \([A-Z_]+\)/.test(err(r))) return bad('no typed refusal on stderr: ' + all.slice(0, 400));
    if (stackLeak(r)) return bad('the CLI leaked a raw stack: ' + err(r).slice(0, 300));
    return ok();
});

test('T8 a DAMAGED plate store refuses `list` typed as well', () => {
    // T7 leaves the store torn on purpose; this pin re-uses that state.
    const stores = plateStores();
    if (!stores.length) return bad('no damaged store left by T7');
    for (const p of stores) fs.writeFileSync(p, '{ torn: ');
    const r = run(['list']);
    const all = out(r);
    if (r.status === 0) return bad('exit 0 on a damaged store: ' + all.slice(0, 300));
    if (!/\[carrier\] refused \([A-Z_]+\)/.test(err(r))) return bad('no typed refusal on stderr: ' + all.slice(0, 400));
    if (stackLeak(r)) return bad('the CLI leaked a raw stack: ' + err(r).slice(0, 300));
    return ok();
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
