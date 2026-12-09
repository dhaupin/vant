#!/usr/bin/env node
/**
 * Round 67 - sync bookkeeping graded its own RLS requirement, and the genesis
 * ceremonies acked membership the host had refused.
 *
 * `lib/sync.js` `saveProviderState()` / `getProviderState()` opened with
 *
 *   // RLS check (REQUIRED)
 *   const sandbox = _getSandbox();
 *   if (sandbox && sandbox.rls) {
 *       _checkWrite(options.userCtx, '_sync:provider:' + provider);
 *   }
 *   _checkWrite();
 *
 * and `_checkWrite()` takes NO arguments: the context and the resource were
 * dropped, so the only check that ran was the global capability gate. A
 * policy that denied the row was never consulted (and an `rls` with no
 * `assertSync` was skipped entirely) - the REQUIRED context read as
 * enforcement. `_checkNetwork()` had the same presence-as-absence shape: its
 * private `_getSandbox()` answered null for "no sandbox" and "sandbox failed
 * to load" alike, so an unusable module allowed the transfer.
 *
 * `lib/genesis.js` wrapped the registry anchor and the JV assignment of both
 * hello handlers in a try/catch that DISCARDED their `{ error }` answers and
 * then acked `acked:true` with the resolved `jv`. The ack is the member's
 * live proof of membership, so a quarantined principal (or a refused
 * assignment) was acked as vetted, and `admit()` handed out the ring secret
 * after the same ignored refusal.
 *
 * Which pins are discriminating (fail on HEAD): T1, T2, T3, T5, T6, T7, T9.
 * T4 and T8 are controls that must hold in BOTH trees.
 *
 * Run: node tests/audit-round67-syncgenesis.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r67-syncgenesis-'));

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

function runChild(body, { preload = null } = {}) {
    const argv = preload ? ['-r', preload, '-e', body] : ['-e', body];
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

function parsed(r) {
    const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (e) { return null; }
}
const text = (r) => String(r.stdout || '') + String(r.stderr || '');

// Shared prefix: point the sandbox instance at a supplied policy.
const SYNC_PRELUDE = `
    const sb = require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))});
    const sync = require(${JSON.stringify(path.join(ROOT, 'lib', 'sync'))});
    const out = {};
    const user = { userId: 'round67', role: 'viewer', workspace: 'default' };
`;

console.log('\n\u{1F510} ROUND 67 - SYNC RLS AND THE GENESIS ACK\n');

// ---- T1: a denied read policy refuses instead of returning the row -------
test('R67-L3-T1 a policy that denies the provider row makes getProviderState refuse', () => {
    const body = SYNC_PRELUDE + `
        sb.defaultSandbox.rls = { assertSync(u, resource, op) {
            if (op === 'read') {
                const e = new Error('RLS: provider row denied for ' + resource);
                e.code = 'RLS_DENIED';
                throw e;
            }
        } };
        try { out.row = sync.getProviderState('gh', { userCtx: user }); }
        catch (e) { out.err = e.message; out.code = e.code || null; }
        console.log('RESULT ' + JSON.stringify(out));
    `;
    const r = runChild(body);
    const o = parsed(r);
    if (!o) return bad('child produced no verdict: ' + text(r).slice(0, 400));
    if (o.row !== undefined) return bad('the row was answered despite a denied policy: ' + JSON.stringify(o.row));
    if (o.code !== 'RLS_DENIED') return bad('refusal was not RLS_DENIED: ' + JSON.stringify(o));
    return ok();
});

// ---- T2: the write half refuses and writes nothing ----------------------
test('R67-L3-T2 a denied write policy makes saveProviderState refuse and write nothing', () => {
    const body = SYNC_PRELUDE + `
        const fs = require('fs');
        const p = require('path');
        sb.defaultSandbox.rls = { assertSync(u, resource, op) {
            if (op === 'write') {
                const e = new Error('RLS: provider row denied for ' + resource);
                e.code = 'RLS_DENIED';
                throw e;
            }
        } };
        try { sync.saveProviderState('gh', 'healthy', 123, { userCtx: user }); out.wrote = true; }
        catch (e) { out.err = e.message; out.code = e.code || null; }
        const brainPath = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))}).getBrainPath();
        out.file = fs.existsSync(p.join(brainPath, '.providers.json'));
        console.log('RESULT ' + JSON.stringify(out));
    `;
    const r = runChild(body);
    const o = parsed(r);
    if (!o) return bad('child produced no verdict: ' + text(r).slice(0, 400));
    if (o.wrote === true) return bad('the write proceeded despite a denied policy');
    if (o.code !== 'RLS_DENIED') return bad('refusal was not RLS_DENIED: ' + JSON.stringify(o));
    if (o.file === true) return bad('the refused write still left .providers.json on disk');
    return ok();
});

// ---- T3: an async-only policy cannot be enforced synchronously ----------
test('R67-L3-T3 an async-only policy refuses instead of being skipped', () => {
    const body = SYNC_PRELUDE + `
        sb.defaultSandbox.rls = { checkRead() { return Promise.resolve(true); } };
        try { out.row = sync.getProviderState('gh', { userCtx: user }); }
        catch (e) { out.err = e.message; out.code = e.code || null; }
        console.log('RESULT ' + JSON.stringify(out));
    `;
    const r = runChild(body);
    const o = parsed(r);
    if (!o) return bad('child produced no verdict: ' + text(r).slice(0, 400));
    if (o.row !== undefined) return bad('the read was answered by an unenforceable policy: ' + JSON.stringify(o.row));
    if (o.code !== 'RLS_DENIED') return bad('refusal was not RLS_DENIED: ' + JSON.stringify(o));
    return ok();
});

// ---- T4: CONTROL - the required-context contract still holds ------------
test('R67-L3-T4 CONTROL: no userCtx still refuses with VAF_REQUIRED_FIELD', () => {
    const body = SYNC_PRELUDE + `
        try { sync.getProviderState('gh', {}); out.read = true; } catch (e) { out.readCode = e.code || null; }
        try { sync.saveProviderState('gh', 'healthy', 1, {}); out.write = true; } catch (e) { out.writeCode = e.code || null; }
        console.log('RESULT ' + JSON.stringify(out));
    `;
    const r = runChild(body);
    const o = parsed(r);
    if (!o) return bad('child produced no verdict: ' + text(r).slice(0, 400));
    if (o.read === true || o.write === true) return bad('a state call without a context proceeded');
    if (o.readCode !== 'VAF_REQUIRED_FIELD' || o.writeCode !== 'VAF_REQUIRED_FIELD') {
        return bad('the required-context refusal changed: ' + JSON.stringify(o));
    }
    return ok();
});

// ---- T5: an unusable sandbox module must not read as "no sandbox" ------
// Measured: a REAL load failure cannot reach `_checkNetwork()` - lib/config.js
// refuses first (round 64's cause-naming refusal), so the process never loads
// sync. The reachable state is the gate's refusing stand-in, so the pin
// replaces `gate.getSandbox` with exactly that object. On HEAD sync never asks
// the gate here (its private require answered the real module), so the stub is
// inert and the transfer is allowed: the pin still discriminates.
test('R67-L3-T5 _checkNetwork refuses when the sandbox module is present but unusable', () => {
    const body = `
        const gate = require(${JSON.stringify(path.join(ROOT, 'lib', 'gate'))});
        gate.getSandbox = () => Object.freeze({
            _sandboxUnavailable: { code: 'GATE_SANDBOX_UNAVAILABLE', message: 'sandbox module failed to load (pin)' },
            _explicitlyConfigured: true,
            can: () => false
        });
        const sync = require(${JSON.stringify(path.join(ROOT, 'lib', 'sync'))});
        const out = {};
        try { sync._checkNetwork(); out.allowed = true; }
        catch (e) { out.err = e.message; out.code = e.code || null; }
        console.log('RESULT ' + JSON.stringify(out));
    `;
    const r = runChild(body);
    const o = parsed(r);
    if (!o) return bad('child produced no verdict: ' + text(r).slice(0, 400));
    if (o.allowed === true) return bad('an unloadable sandbox allowed the transfer');
    if (o.code !== 'NETWORK_DENIED') return bad('refusal was not NETWORK_DENIED: ' + JSON.stringify(o));
    return ok();
});

// ---- T6: admit refuses when the member anchor is refused ---------------
const REFUSING_REGISTRY = `
    const reg = require(${JSON.stringify(path.join(ROOT, 'lib', 'node-registry'))});
    const origRegister = reg.register;
    const origGet = reg.get;
    reg.get = () => null;
    reg.register = () => ({ error: 'Agent quarantined', code: 'E_QUARANTINED' });
`;

test('R67-L3-T6 admit refuses, and hands out no secret, when the member anchor is refused', () => {
    const body = REFUSING_REGISTRY + `
        process.env.VANT_MESH_SECRET = 'round67-ring-secret-0123456789';
        const bus = require(${JSON.stringify(path.join(ROOT, 'lib', 'crew-bus'))});
        bus.configure({ name: 'host67', port: 4931, secret: 'round67-bus-secret-0123456789' });
        const genesis = require(${JSON.stringify(path.join(ROOT, 'lib', 'genesis'))});
        (async () => {
            const out = {};
            try {
                const r = await genesis.admit({ member: { name: 'member67', agentId: 'q-67', port: 4932 } });
                out.ok = r.ok; out.reason = r.reason || null;
                out.hasSecret = typeof r.secret === 'string';
            } catch (e) { out.threw = e.message; }
            console.log('RESULT ' + JSON.stringify(out));
        })();
    `;
    const r = runChild(body);
    const o = parsed(r);
    if (!o) return bad('child produced no verdict: ' + text(r).slice(0, 400));
    if (o.ok === true) return bad('admit reported success after a refused registry anchor');
    if (o.hasSecret === true) return bad('the ring secret was handed out after a refused anchor');
    if (!/member_registry_refused/.test(String(o.reason || ''))) {
        return bad('refusal did not name the refused anchor: ' + JSON.stringify(o));
    }
    return ok();
});

// ---- T7: the graded vetting helper reports the refusal ------------------
test('R67-L3-T7 _vetMembership reports ok:false and names the refused write', () => {
    const body = REFUSING_REGISTRY + `
        const genesis = require(${JSON.stringify(path.join(ROOT, 'lib', 'genesis'))});
        const out = {};
        try {
            out.verdict = genesis._vetMembership({ agentId: 'q-67', name: 'member67', jv: { org: 'o', dept: 'd', team: 't' } });
        } catch (e) { out.err = e.message; }
        console.log('RESULT ' + JSON.stringify(out));
    `;
    const r = runChild(body);
    const o = parsed(r);
    if (!o) return bad('child produced no verdict: ' + text(r).slice(0, 400));
    if (!o.verdict) return bad('_vetMembership is missing: ' + JSON.stringify(o));
    if (o.verdict.ok !== false) return bad('a refused registration was graded ok: ' + JSON.stringify(o.verdict));
    if (!Array.isArray(o.verdict.errors) || o.verdict.errors.length === 0) {
        return bad('the refusal carried no reason: ' + JSON.stringify(o.verdict));
    }
    return ok();
});

// ---- T8: CONTROL - a healthy anchor still admits ------------------------
test('R67-L3-T8 CONTROL: a healthy registry still admits and returns the secret', () => {
    const body = `
        process.env.VANT_MESH_SECRET = 'round67-ring-secret-0123456789';
        const bus = require(${JSON.stringify(path.join(ROOT, 'lib', 'crew-bus'))});
        bus.configure({ name: 'host68', port: 4933, secret: 'round67-bus-secret-0123456789' });
        const genesis = require(${JSON.stringify(path.join(ROOT, 'lib', 'genesis'))});
        (async () => {
            const out = {};
            try {
                const r = await genesis.admit({ member: { name: 'member68', agentId: 'ok-68', port: 4934 } });
                out.ok = r.ok; out.reason = r.reason || null;
                out.hasSecret = typeof r.secret === 'string';
                out.introFailed = r.introFailed === undefined ? 'missing' : r.introFailed;
            } catch (e) { out.threw = e.message; }
            console.log('RESULT ' + JSON.stringify(out));
        })();
    `;
    const r = runChild(body);
    const o = parsed(r);
    if (!o) return bad('child produced no verdict: ' + text(r).slice(0, 400));
    if (o.ok !== true || o.hasSecret !== true) return bad('a healthy admission was refused: ' + JSON.stringify(o));
    return ok();
});

// ---- T9: the standing-members leg is graded, not assumed ----------------
test('R67-L3-T9 admit reports the standing-members verdict instead of implying delivery', () => {
    const body = `
        process.env.VANT_MESH_SECRET = 'round67-ring-secret-0123456789';
        const bus = require(${JSON.stringify(path.join(ROOT, 'lib', 'crew-bus'))});
        bus.configure({ name: 'host69', port: 4935, secret: 'round67-bus-secret-0123456789' });
        const genesis = require(${JSON.stringify(path.join(ROOT, 'lib', 'genesis'))});
        (async () => {
            const out = {};
            try {
                const r = await genesis.admit({ member: { name: 'member69', agentId: 'ok-69', port: 4936 } });
                out.ok = r.ok;
                out.introFailed = r.introFailed === undefined ? 'missing' : r.introFailed;
                out.introRows = Array.isArray(r.intro) ? r.intro.length : null;
            } catch (e) { out.threw = e.message; }
            console.log('RESULT ' + JSON.stringify(out));
        })();
    `;
    const r = runChild(body);
    const o = parsed(r);
    if (!o) return bad('child produced no verdict: ' + text(r).slice(0, 400));
    if (o.introFailed === 'missing') return bad('admit did not report the standing-members verdict');
    // The member is registered as a peer but nothing listens there, so the
    // intro leg must be counted as failed, not silently reported as complete.
    if (o.introFailed !== 1) return bad('an unreachable standing member was not counted as failed: ' + JSON.stringify(o));
    return ok();
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
