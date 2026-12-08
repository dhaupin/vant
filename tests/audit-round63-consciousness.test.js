#!/usr/bin/env node
/**
 * Round 63 pins - the per-record ACL on quasicrystal storage, and the dead
 * capability probe on lib/consciousness.js.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round63-consciousness.test.js
 *
 * THE DEFECT (quasicrystal, the round-61 class in a different shape):
 * `_checkWrite`/`_checkRead` fired `sandbox.rls.checkWrite(...)` through
 * `Promise.resolve(...)` and RETURNED the promise ungraded, so a policy that
 * RESOLVED a denial (`{ allowed:false }`, `false`) let `store()` write the
 * record. Two more holes sat beside it: `_getSandbox()` answered null when
 * `require('../gate')` threw (a gate that could not be loaded read as "no
 * policy here"), and `sandbox.rls` present with no usable check method was
 * skipped for the same reason. `lib/rls.js` denies by THROWING, so the graded
 * path keeps that contract and treats anything that is not an explicit yes as
 * a refusal.
 *
 *   T1  async checkWrite resolving { allowed:false } refuses the store   (was: wrote)
 *   T2  async checkWrite resolving false refuses the store               (was: wrote)
 *   T3  async checkRead resolving { allowed:false } refuses the read     (was: read)
 *   T4  an rls with no usable method refuses typed RLS_DENIED            (was: skipped)
 *   T5  a throwing checkWrite still refuses, record not written         (CONTROL)
 *   T6  no rls configured + a userCtx still writes                      (CONTROL)
 *   T7  no userCtx means the internal-actuator convention: not consulted (CONTROL)
 *   T8  a sync assertSync-only deny refuses the store                   (was: skipped)
 *
 * Measured pre-fix: T1, T2, T3, T4, T8 and C2 fail; T5, T6, T7 and C1 hold
 * in both trees. T8 is NOT a control: the old chain only knew `checkWrite`,
 * so an rls that offers assertSync alone was skipped entirely.
 *
 * Consciousness: the module carried `_getSandbox()` - a lazy sandbox probe
 * that NOTHING called (the module persists nothing; its state is in-memory).
 *   C1  the public surface still works                                  (CONTROL)
 *   C2  no private sandbox probe remains in the file                    (shape guard; red pre-fix)
 */

'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const gate = require(path.join(ROOT, 'lib', 'gate'));
const sandboxMod = require(path.join(ROOT, 'lib', 'sandbox'));
const errors = require(path.join(ROOT, 'lib', 'error'));
const qc = require(path.join(ROOT, 'lib', 'geometry', 'quasicrystal'));
const consciousness = require(path.join(ROOT, 'lib', 'consciousness'));

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

const CTX = { userId: 'tenant-a', roles: ['user'], workspace: 'acme' };

/** Run fn with a fake rls installed on the shared default sandbox, restoring
 *  after it SETTLES (a promise answer must not outlive its own fixture). */
function withRls(rls, fn) {
    const sb = sandboxMod.defaultSandbox;
    const had = Object.prototype.hasOwnProperty.call(sb, 'rls');
    const was = sb.rls;
    sb.rls = rls;
    const restore = () => {
        if (had) sb.rls = was;
        else delete sb.rls;
    };
    let out;
    try {
        out = fn();
    } catch (e) {
        restore();
        throw e;
    }
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
}

/** Resolve a refusal to { ok, code } and resolve a success to { ok:true }. */
async function outcome(promise) {
    try {
        const value = await promise;
        return { ok: true, value };
    } catch (e) {
        return { ok: false, code: e && e.code, message: e && e.message };
    }
}

function freshDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'r63-qc-'));
}

function barcodeFor(tag) {
    return qc.generateBarcodeFromContent({ round63: tag });
}

async function main() {
    console.log('\n\u2593 Round 63: quasicrystal RLS verdicts + the dead consciousness probe\n');

    // Sanity: the fresh-process default sandbox must allow the capability
    // floor, or every RLS pin below would fail for the wrong reason.
    assert(gate.checkCapability('canWrite', { scope: 'round63-setup' }).allowed === true,
        'setup: the default sandbox is not in the allow posture');
    assert(gate.checkCapability('canRead', { scope: 'round63-setup' }).allowed === true,
        'setup: the default sandbox does not allow reads');

    await check('T1 async checkWrite resolving { allowed:false } refuses the store', async () => {
        const dir = freshDir();
        const bc = barcodeFor('t1');
        let consulted = null;
        await withRls({
            checkWrite: async (ctx, resource) => { consulted = { ctx, resource }; return { allowed: false }; }
        }, async () => {
            const r = await outcome(qc.store(bc, { shouldNotLand: true }, dir, { userCtx: CTX }));
            assert.strictEqual(r.ok, false, 'the store succeeded over a resolved denial: ' + JSON.stringify(r.value));
            assert.strictEqual(r.code, 'RLS_DENIED', 'refused with ' + r.code + ', expected RLS_DENIED');
        });
        assert.ok(consulted && consulted.ctx === CTX, 'the rls check was not consulted with the caller context');
        assert.strictEqual(fs.existsSync(qc.getFilePath(bc, dir)), false,
            'the refused store wrote a record');
    });

    await check('T2 async checkWrite resolving false refuses the store', async () => {
        const dir = freshDir();
        const bc = barcodeFor('t2');
        await withRls({ checkWrite: async () => false }, async () => {
            const r = await outcome(qc.store(bc, { nope: true }, dir, { userCtx: CTX }));
            assert.strictEqual(r.ok, false, 'the store succeeded over a bare false: ' + JSON.stringify(r.value));
            assert.strictEqual(r.code, 'RLS_DENIED', 'refused with ' + r.code + ', expected RLS_DENIED');
        });
        assert.strictEqual(fs.existsSync(qc.getFilePath(bc, dir)), false,
            'the refused store wrote a record');
    });

    await check('T3 async checkRead resolving { allowed:false } refuses the read', async () => {
        const dir = freshDir();
        const bc = barcodeFor('t3');
        // Write it with no RLS attached (the internal-actuator path), so the
        // read pin grades ONLY the read half.
        await qc.store(bc, { secret: 'tenant-a only' }, dir);
        assert.strictEqual(fs.existsSync(qc.getFilePath(bc, dir)), true, 'setup store did not land');

        await withRls({ checkRead: async () => ({ allowed: false }) }, async () => {
            const read = await outcome(qc.retrieve(bc, dir, { userCtx: CTX }));
            assert.strictEqual(read.ok, false, 'retrieve answered over a resolved denial: ' + JSON.stringify(read.value));
            assert.strictEqual(read.code, 'RLS_DENIED', 'retrieve refused with ' + read.code);
            const has = await outcome(qc.has(bc, dir, { userCtx: CTX }));
            assert.strictEqual(has.ok, false, 'has answered over a resolved denial: ' + JSON.stringify(has.value));
            assert.strictEqual(has.code, 'RLS_DENIED', 'has refused with ' + has.code);
        });
    });

    await check('T4 an rls with no usable method refuses typed RLS_DENIED', async () => {
        const dir = freshDir();
        const bc = barcodeFor('t4');
        await withRls({}, async () => {
            const r = await outcome(qc.store(bc, { nope: true }, dir, { userCtx: CTX }));
            assert.strictEqual(r.ok, false,
                'an rls with no usable check was read as "no policy" and the record landed');
            assert.strictEqual(r.code, 'RLS_DENIED', 'refused with ' + r.code + ', expected RLS_DENIED');
            assert.ok(/no usable/.test(r.message || ''), 'the refusal did not name the missing method: ' + r.message);
        });
        assert.strictEqual(fs.existsSync(qc.getFilePath(bc, dir)), false,
            'the refused store wrote a record');
    });

    await check('T5 a throwing checkWrite still refuses and writes nothing (CONTROL)', async () => {
        const dir = freshDir();
        const bc = barcodeFor('t5');
        await withRls({
            checkWrite: async (ctx, resource) => {
                throw new errors.VantError('RLS: tenant mismatch on ' + resource,
                    { code: errors.CODES.RLS_DENIED, retryable: false });
            }
        }, async () => {
            const r = await outcome(qc.store(bc, { nope: true }, dir, { userCtx: CTX }));
            assert.strictEqual(r.ok, false, 'a throwing denier let the store through: ' + JSON.stringify(r.value));
            assert.strictEqual(r.code, 'RLS_DENIED', 'the refusal lost its code (' + r.code + ')');
        });
        assert.strictEqual(fs.existsSync(qc.getFilePath(bc, dir)), false,
            'the refused store wrote a record');
    });

    await check('T6 no rls configured + a userCtx still writes (CONTROL)', async () => {
        const dir = freshDir();
        const bc = barcodeFor('t6');
        await withRls(undefined, async () => {
            const r = await outcome(qc.store(bc, { open: true }, dir, { userCtx: CTX }));
            assert.strictEqual(r.ok, true, 'a missing rls refused an ordinary store: ' + JSON.stringify(r));
        });
        assert.strictEqual(fs.existsSync(qc.getFilePath(bc, dir)), true, 'the control store did not land');
    });

    await check('T7 no userCtx: the denying rls is not consulted (CONTROL)', async () => {
        const dir = freshDir();
        const bc = barcodeFor('t7');
        let consulted = 0;
        await withRls({ checkWrite: async () => { consulted++; return { allowed: false }; } }, async () => {
            const r = await outcome(qc.store(bc, { internal: true }, dir));
            assert.strictEqual(r.ok, true, 'the internal-actuator store was refused: ' + JSON.stringify(r));
        });
        assert.strictEqual(consulted, 0, 'the rls was consulted for an operation with no caller context');
    });

    await check('T8 an assertSync-only deny refuses the store (CONTROL)', async () => {
        const dir = freshDir();
        const bc = barcodeFor('t8');
        await withRls({
            assertSync: () => {
                throw new errors.VantError('RLS: sync deny', { code: errors.CODES.RLS_DENIED, retryable: false });
            }
        }, async () => {
            const r = await outcome(qc.store(bc, { nope: true }, dir, { userCtx: CTX }));
            assert.strictEqual(r.ok, false, 'the sync-only denier was skipped: ' + JSON.stringify(r.value));
            assert.strictEqual(r.code, 'RLS_DENIED', 'the refusal lost its code (' + r.code + ')');
        });
        assert.strictEqual(fs.existsSync(qc.getFilePath(bc, dir)), false,
            'the refused store wrote a record');
    });

    await check('C1 consciousness still works with the probe gone (CONTROL)', () => {
        const before = consciousness.getStatus();
        assert.ok(before && before.identity && before.identity.name, 'getStatus lost its identity');
        const said = consciousness.intend('finish round 63');
        assert.strictEqual(said.what, 'finish round 63', 'intend did not record the intention');
        const verdict = consciousness.evaluateValue('help the operator');
        assert.strictEqual(verdict.aligned, true, 'evaluateValue stopped matching a value word');
    });

    await check('C2 lib/consciousness.js holds no private sandbox probe (shape guard)', () => {
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'consciousness.js'), 'utf8');
        assert.ok(!/_getSandbox/.test(src),
            'a private _getSandbox probe is back; a dead capability helper reads as a gate');
        assert.ok(!/require\(['"]\.\/sandbox['"]\)/.test(src),
            'consciousness.js still lazy-requires the sandbox module');
    });

    console.log('\n' + (failed === 0 ? '\u2713 All pins passed' : '\u2717 ' + failed + ' pin(s) failed') +
        ' \u2014 ' + passed + ' passed, ' + failed + ' failed\n');
    if (failed) {
        for (const f of failures) console.log('   - ' + f);
        process.exit(1);
    }
}

main().catch(e => {
    console.error('\u2717 harness error: ' + (e && e.stack || e));
    process.exit(1);
});
