#!/usr/bin/env node
/**
 * T1101-VANT-1ZXCW — leftover lib modules hardening pins.
 *
 * H1  config.get/has read own properties only: inherited names (`constructor`,
 *     `__proto__`, `github.toString`) are absent, not returned as functions.
 * H2  health-verdict.classify/verdict grade a missing/malformed check list as
 *     `unknown` (exit 1), never as an empty healthy report.
 * H3  schema.validateState needs own keys and refuses an array where an object
 *     is declared.
 * H4  docs.getModule and conformance.matrix use own properties; prototype names
 *     answer null / typed E_CONFORMANCE_PROFILE, not inherited functions.
 * H5  metrics.toPrometheus emits a legal metric name for a digit-leading name
 *     and strips CR/C0 controls from label values (one line, valid text).
 * H6  shell.exec validates before reserving budget/taking the lock, releases
 *     both on refusal or lock denial, and caps stderr like stdout.
 * H7  objects store refuses malformed/duplicate rows typed (E_OBJECT_STORE)
 *     instead of leaking null rows or throwing raw TypeErrors.
 * H8  compute/branch/docs/theme/legal stack configs read each stack member in
 *     its own active context (pushBrain was a no-op for stacked names).
 *
 * Each finding-shaped pin fails against the pre-fix modules; the controls hold
 * both ways. Run: node tests/harden-misc-lib.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runNode } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const KEY = 'T1101-VANT-1ZXCW';
const MARKER = '__RESULT__';

let passed = 0;
let failed = 0;
const failures = [];

async function pin(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log('  ok   ' + name);
    } catch (e) {
        failed += 1;
        failures.push(name + ': ' + ((e && e.message) || e));
        console.log('  FAIL ' + name + ': ' + ((e && e.message) || e));
    }
}

function cleanEnv() {
    const env = Object.assign({}, process.env, {
        REPO: ROOT,
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1'
    });
    for (const k of ['VANT_BRAIN', 'VANT_BRAIN_STRICT', 'VANT_PUBLIC_PIN', 'MODEL_PATH',
        'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH', 'VANT_SERVER_PORT', 'VANT_SERVER_BIND',
        'VANT_LOG_LEVEL', 'VANT_AUTH_KEY', 'VANT_API_KEY', 'VANT_MCP_API_KEY']) {
        delete env[k];
    }
    return env;
}

async function runChild(cwd, lines) {
    const out = await runNode(lines.join('\n'), {
        cwd,
        env: cleanEnv(),
        timeoutMs: 60000,
        label: KEY + '-child'
    });
    const line = String(out).split('\n').find((l) => l.startsWith(MARKER));
    if (!line) throw new Error('child printed no result marker: ' + String(out).slice(-300));
    return JSON.parse(line.slice(MARKER.length));
}

function mkTmp(tag) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'harden-misc-' + tag + '-'));
}

function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* tmp */ }
}

console.log('\nmisc lib hardening (' + KEY + ')\n');

(async () => {
    // ---------- H1: config own-property lookup ----------
    await pin('H1 config.get/has ignore inherited prototype keys', async () => {
        const dir = mkTmp('config');
        try {
            const out = await runChild(dir, [
                'const config = require(process.env.REPO + "/lib/config");',
                'const out = {',
                '  ctor: config.get("constructor", "DFLT"),',
                '  githubToString: config.get("github.toString", "DFLT"),',
                '  proto: config.get("__proto__", "DFLT"),',
                '  hasCtor: config.has("constructor"),',
                '  controlPort: config.get("server.port"),',
                '  controlHasPort: config.has("server.port")',
                '};',
                'console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify(out));'
            ]);
            assert.strictEqual(out.ctor, 'DFLT', 'constructor answered a value: ' + out.ctor);
            assert.strictEqual(out.githubToString, 'DFLT', 'github.toString answered a value: ' + out.githubToString);
            assert.strictEqual(out.proto, 'DFLT', '__proto__ answered a value');
            assert.strictEqual(out.hasCtor, false, 'has(constructor) was true');
            assert.strictEqual(out.controlPort, 3456, 'own key server.port broke: ' + out.controlPort);
            assert.strictEqual(out.controlHasPort, true, 'has(server.port) was false');
        } finally { cleanup(dir); }
    });

    // ---------- H2-H5: pure module pins ----------
    await pin('H2-H5 verdict, schema, docs, conformance, metrics', async () => {
        const dir = mkTmp('pure');
        try {
            const out = await runChild(dir, [
                'const fs = require("fs");',
                'const hv = require(process.env.REPO + "/lib/health-verdict");',
                'const schema = require(process.env.REPO + "/lib/schema");',
                'const docs = require(process.env.REPO + "/lib/docs");',
                'const conf = require(process.env.REPO + "/lib/conformance");',
                'const metrics = require(process.env.REPO + "/lib/metrics");',
                'const out = {};',
                'const u = hv.classify(undefined);',
                'out.hvUndefined = { status: u.status, exitCode: u.exitCode, unknowns: u.unknowns };',
                'const s = hv.classify("nope");',
                'out.hvString = { status: s.status, exitCode: s.exitCode };',
                'const v = hv.verdict(null);',
                'out.hvNull = { status: v.status, exitCode: v.exitCode };',
                'const ok = hv.classify([{ id: "a", status: "ok" }]);',
                'out.hvControl = { status: ok.status, exitCode: ok.exitCode };',
                'out.hvEmpty = hv.classify([]).status;',
                'const proto = Object.create({ version: "1", identity: {}, learnings: [], decisions: [], preferences: {}, updated: "x" });',
                'out.schemaInherited = schema.validateState(proto, schema.BRAIN_SCHEMA);',
                'out.schemaArray = schema.validateState({ version: "1", identity: [], learnings: [], decisions: [], preferences: {}, updated: "x" }, schema.BRAIN_SCHEMA);',
                'out.schemaControl = schema.validateState({ version: "1", identity: {}, learnings: [], decisions: [], preferences: {}, updated: "x" }, schema.BRAIN_SCHEMA);',
                'out.docsCtor = docs.getModule("constructor");',
                'out.docsToString = docs.getModule("toString");',
                'out.docsBrain = docs.getModule("brain") && docs.getModule("brain").name;',
                'const io = { readFile: (f) => fs.readFileSync(f, "utf8"), readdir: (d) => fs.readdirSync(d) };',
                'for (const p of ["constructor", "__proto__"]) {',
                '  try { conf.matrix(p, { io }); out["conf_" + p] = "NO_THROW"; }',
                '  catch (e) { out["conf_" + p] = e.code || "RAW"; }',
                '}',
                'out.confControl = conf.matrix("iso9001", { io }).profile;',
                'metrics.reset();',
                'metrics.inc("9bad name", { x: "a\\rb\\u0000c" });',
                'metrics.inc("good_name", { ok: "yes" });',
                'out.prom = metrics.toPrometheus();',
                'console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify(out));'
            ]);

            // H2 health verdict
            assert.strictEqual(out.hvUndefined.status, 'unknown', 'classify(undefined) status ' + out.hvUndefined.status);
            assert.strictEqual(out.hvUndefined.exitCode, 1, 'classify(undefined) exit ' + out.hvUndefined.exitCode);
            assert.ok(out.hvUndefined.unknowns.includes('(checks)'), 'unknown row not named');
            assert.strictEqual(out.hvString.status, 'unknown', 'classify(string) status ' + out.hvString.status);
            assert.strictEqual(out.hvString.exitCode, 1, 'classify(string) exit ' + out.hvString.exitCode);
            assert.strictEqual(out.hvNull.status, 'unknown', 'verdict(null) status ' + out.hvNull.status);
            assert.strictEqual(out.hvNull.exitCode, 1, 'verdict(null) exit ' + out.hvNull.exitCode);
            assert.strictEqual(out.hvControl.status, 'ok');
            assert.strictEqual(out.hvControl.exitCode, 0);
            assert.strictEqual(out.hvEmpty, 'ok', 'classify([]) control changed');

            // H3 schema.validateState
            assert.strictEqual(out.schemaInherited.valid, false, 'inherited keys passed validation');
            assert.ok(out.schemaInherited.errors.some((e) => e.includes('Missing key: version')),
                'inherited version not reported missing: ' + JSON.stringify(out.schemaInherited.errors));
            assert.strictEqual(out.schemaArray.valid, false, 'array passed as object');
            assert.ok(out.schemaArray.errors.some((e) => e.includes('got array')),
                'array type not named: ' + JSON.stringify(out.schemaArray.errors));
            assert.strictEqual(out.schemaControl.valid, true, 'valid state refused');

            // H4 docs + conformance
            assert.strictEqual(out.docsCtor, null, 'docs.getModule(constructor) answered ' + typeof out.docsCtor);
            assert.strictEqual(out.docsToString, null, 'docs.getModule(toString) answered ' + typeof out.docsToString);
            assert.strictEqual(out.docsBrain, 'Brain', 'docs.getModule(brain) control broke');
            assert.strictEqual(out.conf_constructor, 'E_CONFORMANCE_PROFILE',
                'matrix(constructor) code ' + out.conf_constructor);
            assert.strictEqual(out.conf___proto__, 'E_CONFORMANCE_PROFILE',
                'matrix(__proto__) code ' + out.conf___proto__);
            assert.strictEqual(out.confControl, 'iso9001', 'matrix control broke');

            // H5 metrics Prometheus text
            const prom = out.prom;
            assert.ok(!prom.includes('\r') && !prom.includes('\u0000'), 'raw control byte leaked into exposition');
            assert.ok(prom.includes('# TYPE _9bad_name counter'), 'digit-leading name was not made legal: ' + prom);
            assert.ok(prom.includes('_9bad_name{x="abc"} 1'), 'label controls were not stripped: ' + prom);
            assert.ok(prom.includes('good_name{ok="yes"} 1'), 'label control series missing');
        } finally { cleanup(dir); }
    });

    // ---------- H6: shell resource release + stderr cap ----------
    await pin('H6 shell.exec releases budget/lock on refusal and caps stderr', async () => {
        const out = await runChild(ROOT, [
            'const fs = require("fs"), path = require("path"), os = require("os");',
            'const ROOT = process.env.REPO;',
            'const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harden-shell-"));',
            'process.chdir(tmp);',
            'const sudo = require(ROOT + "/lib/sudo");',
            'sudo.can = () => true;',
            'const audit = require(ROOT + "/lib/audit");',
            'audit.log = () => {}; audit.info = () => {}; audit.warn = () => {};',
            'const lock = require(ROOT + "/lib/brain-lock");',
            'let lockAcquire = 0, lockRelease = 0, lockMode = "ok";',
            'lock.acquireBrainLock = async () => { lockAcquire++; return lockMode === "ok" ? "tok" : null; };',
            'lock.releaseBrainLock = () => { lockRelease++; };',
            'let reserveCount = 0, releaseCount = 0;',
            'global._sandbox = { can: () => true };',
            'global._qos = { canProceed: () => true };',
            'global._escrow = {',
            '  canSpend: () => ({ allowed: true }),',
            '  hold: (id) => { reserveCount++; return { held: true, holdId: id }; },',
            '  release: () => { releaseCount++; return { released: true }; }',
            '};',
            'const shell = require(ROOT + "/lib/shell");',
            '(async () => {',
            '  const out = {};',
            '  const b1 = { reserveCount, releaseCount, lockAcquire, lockRelease };',
            '  try { await shell.exec("not-allowed-cmd"); } catch (e) { out.refusalCode = e.code; }',
            '  out.afterRefusal = {',
            '    reserve: reserveCount - b1.reserveCount, release: releaseCount - b1.releaseCount,',
            '    lockAcquire: lockAcquire - b1.lockAcquire, lockRelease: lockRelease - b1.lockRelease',
            '  };',
            '  lockMode = "deny";',
            '  const b2 = { reserveCount, releaseCount, lockAcquire, lockRelease };',
            '  try { await shell.exec("echo ok"); } catch (e) { out.lockCode = e.code; }',
            '  out.lockDeny = {',
            '    reserve: reserveCount - b2.reserveCount, release: releaseCount - b2.releaseCount,',
            '    lockAcquire: lockAcquire - b2.lockAcquire, lockRelease: lockRelease - b2.lockRelease',
            '  };',
            '  lockMode = "ok";',
            '  const small = path.join(tmp, "small.js");',
            '  fs.writeFileSync(small, "process.stdout.write(\\"ok\\"); process.stderr.write(\\"tiny\\");");',
            '  const ctrl = await shell.exec("node " + small, { timeout: 5000 });',
            '  out.control = { code: ctrl.code, stdout: ctrl.stdout, stderr: ctrl.stderr };',
            '  const big = path.join(tmp, "big.js");',
            '  fs.writeFileSync(big, "process.stderr.write(\\"x\\".repeat(2 * 1024 * 1024));");',
            '  const b3 = { reserveCount, releaseCount, lockAcquire, lockRelease };',
            '  const t0 = Date.now();',
            '  try {',
            '    const r = await shell.exec("node " + big, { timeout: 5000 });',
            '    out.flood = { resolved: true, stderrLen: r.stderr.length };',
            '  } catch (e) {',
            '    out.flood = { resolved: false, message: String(e.message || e), ms: Date.now() - t0 };',
            '  }',
            '  out.afterFlood = {',
            '    reserve: reserveCount - b3.reserveCount, release: releaseCount - b3.releaseCount,',
            '    lockAcquire: lockAcquire - b3.lockAcquire, lockRelease: lockRelease - b3.lockRelease',
            '  };',
            '  fs.rmSync(tmp, { recursive: true, force: true });',
            '  console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify(out));',
            '})();'
        ]);

        assert.strictEqual(out.refusalCode, 'SHELL_EXEC_DENIED', 'refusal code ' + out.refusalCode);
        assert.strictEqual(out.afterRefusal.reserve, out.afterRefusal.release,
            'refused command leaked escrow: ' + JSON.stringify(out.afterRefusal));
        assert.strictEqual(out.afterRefusal.lockAcquire, out.afterRefusal.lockRelease,
            'refused command leaked lock: ' + JSON.stringify(out.afterRefusal));
        assert.strictEqual(out.lockCode, 'LOCK_FAILED', 'lock denial code ' + out.lockCode);
        assert.strictEqual(out.lockDeny.reserve, 1, 'lock denial did not reserve: ' + JSON.stringify(out.lockDeny));
        assert.strictEqual(out.lockDeny.release, out.lockDeny.reserve,
            'lock denial leaked escrow: ' + JSON.stringify(out.lockDeny));
        assert.strictEqual(out.control.code, 0, 'small stderr control failed');
        assert.strictEqual(out.control.stdout, 'ok');
        assert.strictEqual(out.control.stderr, 'tiny');
        assert.strictEqual(out.flood.resolved, false, '2 MiB stderr resolved instead of refusing');
        assert.ok(/output too large|EOUTPUT/i.test(out.flood.message),
            'flood refusal did not name the output cap: ' + out.flood.message);
        assert.strictEqual(out.afterFlood.reserve, out.afterFlood.release,
            'stderr flood leaked escrow: ' + JSON.stringify(out.afterFlood));
        assert.strictEqual(out.afterFlood.lockAcquire, out.afterFlood.lockRelease,
            'stderr flood leaked lock: ' + JSON.stringify(out.afterFlood));
    });

    // ---------- H7: malformed object store rows ----------
    await pin('H7 objects store refuses malformed rows typed and leaves them intact', async () => {
        const out = await runChild(ROOT, [
            'const fs = require("fs"), path = require("path"), os = require("os");',
            'const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harden-objects-"));',
            'process.env.VANT_BRAIN = ""; process.env.VANT_GATE_QUIET = "1";',
            'process.chdir(tmp);',
            'const objects = require(process.env.REPO + "/lib/objects");',
            'const hash = require(process.env.REPO + "/lib/hash");',
            'const p = objects._storePath();',
            'fs.mkdirSync(path.dirname(p), { recursive: true });',
            'const pin = (raw) => fs.writeFileSync(p + ".sha256", hash.sha256(Buffer.from(raw, "utf8")) + "  " + p + "\\n");',
            'const out = { codes: {} };',
            'const valid = JSON.stringify({ v: "obj/1", objects: [{ id: "aa", kind: "k", title: "t", attaches: [] }] });',
            'fs.writeFileSync(p, valid); pin(valid);',
            'out.control = objects.list().map((o) => o.id);',
            'const cases = {',
            '  nullRow: JSON.stringify({ v: "obj/1", objects: [null, { id: "aa", kind: "k", title: "t", attaches: [] }] }),',
            '  dupId: JSON.stringify({ v: "obj/1", objects: [{ id: "aa", kind: "k", title: "t", attaches: [] }, { id: "aa", kind: "k", title: "t2", attaches: [] }] }),',
            '  badAttach: JSON.stringify({ v: "obj/1", objects: [{ id: "aa", kind: "k", title: "t", attaches: [7] }] })',
            '};',
            'for (const [name, raw] of Object.entries(cases)) {',
            '  fs.writeFileSync(p, raw); pin(raw);',
            '  const ops = [',
            '    ["list", () => objects.list()],',
            '    ["get", () => objects.get("aa")],',
            '    ["define", () => objects.define({ id: "bb", kind: "k", title: "t" })]',
            '  ];',
            '  for (const [op, fn] of ops) {',
            '    try { fn(); out.codes[name + "." + op] = "NO_THROW"; }',
            '    catch (e) { out.codes[name + "." + op] = e.code || "RAW"; }',
            '  }',
            '  out.codes[name + ".bytesSame"] = fs.readFileSync(p, "utf8") === raw;',
            '}',
            'fs.rmSync(tmp, { recursive: true, force: true });',
            'console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify(out));'
        ]);

        assert.deepStrictEqual(out.control, ['aa'], 'valid store control failed');
        for (const name of ['nullRow', 'dupId', 'badAttach']) {
            for (const op of ['list', 'get', 'define']) {
                assert.strictEqual(out.codes[name + '.' + op], 'E_OBJECT_STORE',
                    name + '.' + op + ' answered ' + out.codes[name + '.' + op]);
            }
            assert.strictEqual(out.codes[name + '.bytesSame'], true, name + ' was overwritten');
        }
    });

    // ---------- H8: per-brain stack configs ----------
    await pin('H8 compute/branch/docs/theme/legal stack configs read each brain', async () => {
        const dir = mkTmp('stack');
        try {
            fs.mkdirSync(path.join(dir, 'models', 'private', 'alpha'), { recursive: true });
            fs.mkdirSync(path.join(dir, 'models', 'private', 'beta'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'models', 'state.json'),
                JSON.stringify({ stack: ['alpha', 'beta'], currentBrain: 'alpha', currentBrainType: 'private' }));
            const out = await runChild(dir, [
                'const ROOT = process.env.REPO;',
                'const brain = require(ROOT + "/lib/brain");',
                'const mods = {',
                '  compute: [require(ROOT + "/lib/compute"), "setBrainComputeConfig", "getStackComputeConfigs"],',
                '  branch: [require(ROOT + "/lib/branch"), "setBrainBranchConfig", "getStackBranchConfigs"],',
                '  docs: [require(ROOT + "/lib/docs"), "setBrainDocsConfig", "getStackDocsConfigs"],',
                '  theme: [require(ROOT + "/lib/theme"), "setBrainThemeConfig", "getStackThemeConfigs"],',
                '  legal: [require(ROOT + "/lib/legal"), "setBrainLegalConfig", "getStackLegalConfigs"]',
                '};',
                'const out = {};',
                'for (const [name, [mod, set, get]] of Object.entries(mods)) {',
                '  brain.withActiveBrain("alpha", () => mod[set]({ who: "alpha" }));',
                '  brain.withActiveBrain("beta", () => mod[set]({ who: "beta" }));',
                '  const result = mod[get]();',
                '  out[name] = result.byBrain;',
                '  out[name + ".brains"] = result.brains;',
                '}',
                'console.log(' + JSON.stringify(MARKER) + ' + JSON.stringify(out));'
            ]);
            for (const name of ['compute', 'branch', 'docs', 'theme', 'legal']) {
                assert.deepStrictEqual(out[name], { alpha: { who: 'alpha' }, beta: { who: 'beta' } },
                    name + ' repeated the active brain: ' + JSON.stringify(out[name]));
                assert.deepStrictEqual(out[name + '.brains'], ['alpha', 'beta'], name + ' brains list drifted');
            }
        } finally { cleanup(dir); }
    });

    console.log('\nresults: ' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})();
