#!/usr/bin/env node
/**
 * Round 65 pins - the agent read gate and the spawn privilege gate.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round65-agentgate.test.js
 *
 * THE DEFECTS (both in lib/agents/):
 *
 * 1. `internal._checkRead()` ran the per-record RLS chain as
 *    `if (userCtx && sandbox && sandbox.rls) sandbox.rls.checkRead(...)` with
 *    NO await and NO catch. The call was fired, its rejection became an
 *    unhandled rejection, and the roster was returned as if the policy had
 *    passed - a denial read as an allow, after the read. An `rls` object with
 *    no usable method threw a raw TypeError. This is the round-61
 *    (islands/lineage) and round-64 (storage) class, one module over.
 *
 * 2. `core.spawn()` asked `internal._getSandbox()` - a private
 *    `require('../sandbox')` inside `try { } catch (e) {}` - so a sandbox
 *    module that failed to load answered null, which read as "no sandbox
 *    here" and skipped the privilege gate that mints a crew. The deny-by-
 *    default posture itself is deliberate (docs/security/sandbox.md lists
 *    canSpawn as false) and is preserved; what changed is that the verdict
 *    comes from the gate's accessor, which answers a REFUSING stand-in for a
 *    present-but-unusable module.
 *
 * Which pins are discriminating (measured on the HEAD tree - 6 red):
 *   T1 async-only denying rls refuses RLS_DENIED            (DISCRIMINATING)
 *   T2 an rls with no usable method refuses RLS_DENIED      (DISCRIMINATING)
 *   T3 agents.list(userCtx) rejects RLS_DENIED              (DISCRIMINATING)
 *   T4 spawn asks the gate accessor, not a fallback source   (DISCRIMINATING)
 *   T7 an assertSync denial reaches the caller              (DISCRIMINATING)
 *   T8 a passing assertSync still allows                    (DISCRIMINATING)
 * T7/T8 grade the `assertSync` path, which the old probe never consulted (it
 * always called `checkRead`), so they fail on HEAD too despite their CONTROL
 * name in the run order. T5/T6/T9/T10 are true controls: no-context, absent
 * rls, the deny-by-default spawn posture, and a granted spawn.
 *
 * Every pin runs in a CHILD process with cwd = a temp dir, because
 * lib/agents/internal.js hydrates and (on cleanup) saves the roster at require
 * time; the repo's own models/ must not be touched.
 */

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r65-agentgate-'));

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) {
            passed++;
            console.log('  \u2713 ' + name);
        } else {
            failed++;
            const msg = (r && r.error) || 'assertion failed';
            failures.push(name + ': ' + msg);
            console.log('  \u2717 ' + name + ': ' + msg);
        }
    } catch (e) {
        failed++;
        failures.push(name + ': ' + e.message);
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const PRELUDE = `
const path = require('path');
const ROOT = process.env.PIN_ROOT;
const sb = require(path.join(ROOT, 'lib', 'sandbox'));
const internal = require(path.join(ROOT, 'lib', 'agents', 'internal'));
const CTX = { userId: 'tenant-a', roles: ['user'] };
const out = {};
function grab(key, fn) {
    try { fn(); out[key] = 'allowed'; }
    catch (e) { out[key] = { code: e.code || null, msg: String(e.message || e).slice(0, 200) }; }
}
process.on('unhandledRejection', () => { out.orphanRejection = true; });
`;

function runChild(body) {
    const r = spawnSync(process.execPath, ['-e', PRELUDE + body], {
        cwd: TMP,
        encoding: 'utf8',
        timeout: 30000,
        env: {
            ...process.env,
            VANT_BRAIN: '',
            VANT_TMP_ROOT: path.join(TMP, 'tmp-space'),
            VANT_GATE_QUIET: '1',
            PIN_ROOT: ROOT,
            LANG: 'C'
        }
    });
    const text = String(r.stdout || '') + String(r.stderr || '');
    const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
    return { status: r.status, text, data: m ? JSON.parse(m[1]) : null };
}

console.log('\n\ud83e\udd16 THE AGENT READ GATE AND THE SPAWN PRIVILEGE GATE\n');

// ---- the RLS half of internal._checkRead ------------------------------------

check('T1 async-only denying rls refuses RLS_DENIED', () => {
    const r = runChild(`
sb.defaultSandbox.rls = { checkRead: () => Promise.reject(new Error('denied')) };
grab('read', () => internal._checkRead(CTX, 'agents:list'));
console.log('RESULT ' + JSON.stringify(out));
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    const v = r.data.read;
    if (!v || v === 'allowed') return bad('the read ran past an rls whose only check could not be enforced');
    if (v.code !== 'RLS_DENIED') return bad('refusal was not RLS_DENIED: ' + JSON.stringify(v));
    return ok();
});

check('T2 an rls with no usable method refuses RLS_DENIED', () => {
    const r = runChild(`
sb.defaultSandbox.rls = {};
grab('read', () => internal._checkRead(CTX, 'agents:list'));
console.log('RESULT ' + JSON.stringify(out));
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    const v = r.data.read;
    if (!v || v === 'allowed') return bad('an unusable rls did not produce a named refusal');
    if (v.code !== 'RLS_DENIED') return bad('refusal was not RLS_DENIED: ' + JSON.stringify(v));
    return ok();
});

check('T3 agents.list(userCtx) rejects RLS_DENIED', () => {
    const r = runChild(`
const core = require(path.join(ROOT, 'lib', 'agents', 'core'));
sb.defaultSandbox.rls = { checkRead: () => Promise.reject(new Error('denied')) };
(async () => {
    try { await core.list(CTX); out.list = 'resolved'; }
    catch (e) { out.list = { code: e.code || null, msg: String(e.message || e).slice(0, 200) }; }
    console.log('RESULT ' + JSON.stringify(out));
})();
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    const v = r.data.list;
    if (!v || v === 'resolved') return bad('list() returned the roster past a refused policy');
    if (v.code !== 'RLS_DENIED') return bad('list() rejected with the wrong code: ' + JSON.stringify(v));
    return ok();
});

check('T4 spawn asks the gate accessor, not a fallback source', () => {
    // The real sandbox GRANTS canSpawn here, while the gate accessor answers a
    // refusing stand-in (the "present but unusable" shape). A caller that
    // falls back to its own require still sees the grant and spawns; a caller
    // that asks the gate refuses. Pre-fix: spawned (discriminating).
    const r = runChild(`
const gate = require(path.join(ROOT, 'lib', 'gate'));
const core = require(path.join(ROOT, 'lib', 'agents', 'core'));
sb.defaultSandbox.setCapabilities({ canSpawn: true });
gate.getSandbox = () => ({ _sandboxUnavailable: { message: 'present but unusable (pin)' }, can: () => false });
try { out.spawn = core.spawn({ name: 'unusable' }); } catch (e) { out.spawn = { code: e.code || null, msg: String(e.message).slice(0, 200) }; }
console.log('RESULT ' + JSON.stringify(out));
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    const v = r.data.spawn;
    if (!v || v.id) return bad('spawn proceeded from a source the gate refused to vouch for');
    if (v.code !== 'CAPABILITY_NOT_ALLOWED') return bad('unusable-sandbox refusal was not typed: ' + JSON.stringify(v));
    if (!/unusable/i.test(v.error || '')) return bad('the refusal did not name the unusable sandbox: ' + JSON.stringify(v));
    return ok();
});

// ---- controls that must hold in BOTH trees ----------------------------------

check('T5 absent rls stays open (CONTROL)', () => {
    const r = runChild(`
grab('read', () => internal._checkRead(CTX, 'agents:list'));
console.log('RESULT ' + JSON.stringify(out));
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    return r.data.read === 'allowed' ? ok() : bad('a genuinely absent rls refused: ' + JSON.stringify(r.data.read));
});

check('T6 no userCtx = internal actuator, rls not consulted (CONTROL)', () => {
    const r = runChild(`
sb.defaultSandbox.rls = { assertSync: () => { throw new Error('must not run'); } };
grab('read', () => internal._checkRead(null, 'agents:list'));
console.log('RESULT ' + JSON.stringify(out));
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    return r.data.read === 'allowed' ? ok() : bad('the no-context path consulted the policy: ' + JSON.stringify(r.data.read));
});

check('T7 an assertSync denial reaches the caller', () => {
    const r = runChild(`
const errors = require(path.join(ROOT, 'lib', 'error'));
sb.defaultSandbox.rls = { assertSync: () => { throw new errors.VantError('denied by policy', { code: errors.CODES.RLS_DENIED }); } };
grab('read', () => internal._checkRead(CTX, 'agents:list'));
console.log('RESULT ' + JSON.stringify(out));
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    const v = r.data.read;
    if (!v || v === 'allowed') return bad('an assertSync denial did not reach the caller');
    return v.code === 'RLS_DENIED' ? ok() : bad('wrong code: ' + JSON.stringify(v));
});

check('T8 a passing assertSync still allows', () => {
    const r = runChild(`
sb.defaultSandbox.rls = { assertSync: () => true };
grab('read', () => internal._checkRead(CTX, 'agents:list'));
console.log('RESULT ' + JSON.stringify(out));
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    return r.data.read === 'allowed' ? ok() : bad('a permissive policy refused: ' + JSON.stringify(r.data.read));
});

check('T9 spawn still denies by default (CONTROL - the documented posture)', () => {
    const r = runChild(`
const core = require(path.join(ROOT, 'lib', 'agents', 'core'));
try { out.spawn = core.spawn({ name: 'stock' }); } catch (e) { out.spawn = { code: e.code || null, msg: String(e.message).slice(0, 200) }; }
console.log('RESULT ' + JSON.stringify(out));
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    const v = r.data.spawn;
    if (!v || v.id) return bad('an untouched install spawned a crew (the deny-by-default posture was lost)');
    return v.code === 'CAPABILITY_NOT_ALLOWED' ? ok() : bad('wrong code: ' + JSON.stringify(v));
});

check('T10 a granted canSpawn still spawns (CONTROL)', () => {
    const r = runChild(`
const core = require(path.join(ROOT, 'lib', 'agents', 'core'));
sb.defaultSandbox.setCapabilities({ canSpawn: true });
try { out.spawn = core.spawn({ name: 'granted' }); } catch (e) { out.spawn = { code: e.code || null, msg: String(e.message).slice(0, 200) }; }
console.log('RESULT ' + JSON.stringify(out));
`);
    if (!r.data) return bad('child: ' + r.text.slice(-300));
    const v = r.data.spawn;
    if (!v || !v.id) return bad('a granted canSpawn did not spawn: ' + JSON.stringify(v));
    return ok();
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFAILURES:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
