#!/usr/bin/env node
/**
 * Audit round 33 pins - the last two static-verdict sites.
 *
 * `lib/tmp.js` read `sb.can('canWrite')` (false on an untouched stub, so tmp
 * writes/deletes looked dead), and `lib/geometry/quasicrystal.js` read
 * `require('../sandbox').can(...)` — the module does not export `can`, so the
 * check NEVER RAN (not even under an explicit deny), and it lived behind
 * `rls && options.userCtx`, so an ordinary store never reached it at all.
 *
 * Both now ask `lib/gate.js checkCapability`: the untouched stub ALLOWS with
 * ONE advisory, an explicitly configured deny refuses typed. The quasicrystal
 * pins are the discriminating ones — pre-fix the store/retrieve paths never
 * consulted a capability, so an explicit deny changed nothing.
 *
 *   R33-T1  stock sandbox: a tmp space round-trips (put -> get -> delete)
 *   R33-T2  stock phase prints at most ONE advisory (pre-fix: zero, because
 *           neither module asked the gate)
 *   R33-T3  explicit canWrite:false refuses put with tmp's OWN verdict
 *   R33-T4  explicit canDelete:false refuses delete and the file survives
 *   R33-Q1  stock sandbox: quasicrystal store/retrieve/has round-trip exactly
 *   R33-Q2  explicit canWrite:false refuses store and nothing is written
 *   R33-Q3  explicit canRead:false refuses retrieve AND has (write still works)
 *   R33-Q4  CONTROL: an explicitly permitted sandbox round-trips unchanged
 */

'use strict';
// (T1205-VANT-Z1KKV) This suite pins the legacy untouched-stub advisory path.
process.env.VANT_GATE_STRICT = process.env.VANT_GATE_STRICT ?? '0';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// A tmp space anchors at <cwd>/models (lib/tmp.js resolves it from the brain
// storage), so the whole suite runs inside a throwaway cwd — never the repo's
// models directory.
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'r33gate-'));
process.chdir(SCRATCH);

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
const sb = sandbox.defaultSandbox;
const sudo = require(path.join(ROOT, 'lib', 'sudo'));
const tmp = require(path.join(ROOT, 'lib', 'tmp'));
const qc = require(path.join(ROOT, 'lib', 'geometry', 'quasicrystal'));

let advisories = 0;
const realWarn = console.warn;
console.warn = (...args) => {
    if (String(args[0] || '').includes('allowing by default')) advisories++;
    return realWarn.apply(console, args);
};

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

function codeOf(promise) {
    return promise.then(
        (value) => ({ ok: true, value }),
        (e) => ({ ok: false, code: e && e.code, message: e && e.message })
    );
}

const SPACE = 'workspace';

(async () => {
    // TmpSpace is sudo-secured: a bare process (taskId 'default') is refused
    // before the sandbox is even consulted, so register the task the way
    // bin/tmp.js does (a CLI-scoped task, then point the module at it).
    sudo.createTask('r33-gate', ['read', 'write', 'exec']);
    tmp.setTaskId('r33-gate');

    const qcDir = fs.mkdtempSync(path.join(SCRATCH, 'qc-'));
    // Quasicrystal barcodes validate as 12 digits — use the module's generator.
    const bc = (tag) => qc.generateBarcodeFromContent('round33-' + tag + '-' + Date.now());
    const barcode = bc('gate');
    const payload = { hello: 'world', n: 42, nested: { list: [1, 2, 3] } };

    // ---- stock arms first: setCapabilities() makes the stub explicit forever
    await check('R33-T1 stock sandbox: a tmp space round-trips', async () => {
        assert.strictEqual(sb._explicitlyConfigured, false,
            'setup: the default sandbox must be untouched for the stock arm');
        const put = await tmp.put(SPACE, 'r33-a.txt', 'hello r33');
        assert.ok(put && put.saved === 'r33-a.txt', 'put did not answer saved: ' + JSON.stringify(put));
        const got = await tmp.get(SPACE, 'r33-a.txt');
        assert.strictEqual(got.content, 'hello r33', 'get did not return the body: ' + JSON.stringify(got));
        await tmp.delete(SPACE, 'r33-a.txt');
        const gone = await tmp.get(SPACE, 'r33-a.txt');
        assert.ok(gone && gone.error === 'not found', 'delete did not remove the file: ' + JSON.stringify(gone));
    });

    await check('R33-Q1 stock sandbox: quasicrystal store/retrieve/has round-trip', async () => {
        await qc.store(barcode, payload, qcDir);
        const back = await qc.retrieve(barcode, qcDir);
        assert.deepStrictEqual(back.data, payload, 'retrieve lost the payload: ' + JSON.stringify(back));
        assert.strictEqual(await qc.has(barcode, qcDir), true, 'has denied a stored barcode');
    });

    await check('R33-T2 stock phase printed at most ONE advisory (the gate was consulted)', () => {
        assert.ok(advisories >= 1,
            'no advisory at all: neither tmp nor quasicrystal asked the gate on a stock install');
        assert.ok(advisories <= 1,
            'the stock install printed ' + advisories + ' advisories, expected exactly one');
    });

    // ---- explicit denies -------------------------------------------------
    await check('R33-T3 explicit canWrite:false refuses put with tmp\'s own verdict', async () => {
        sb.setCapabilities({ canWrite: false, canRead: true, canDelete: true });
        const r = await codeOf(tmp.put(SPACE, 'r33-b.txt', 'should not land'));
        assert.strictEqual(r.ok, false, 'an explicit canWrite:false still wrote through tmp');
        assert.strictEqual(r.code, 'STORAGE_WRITE_DENIED',
            'refused with ' + r.code + ', expected STORAGE_WRITE_DENIED');
        assert.ok(/^EPERM: canWrite not allowed$/.test(r.message || ''),
            'the refusal did not come from tmp\'s own gate: ' + JSON.stringify(r.message));
        sb.setCapabilities({ canWrite: true, canRead: true, canDelete: true });
        const got = await tmp.get(SPACE, 'r33-b.txt');
        assert.ok(got && got.error === 'not found',
            'the denied put left a file behind: ' + JSON.stringify(got));
    });

    await check('R33-T4 explicit canDelete:false refuses delete and the file survives', async () => {
        sb.setCapabilities({ canWrite: true, canRead: true, canDelete: false });
        const put = await tmp.put(SPACE, 'r33-c.txt', 'keep me');
        assert.ok(put && put.saved === 'r33-c.txt', 'put failed in the delete-deny arm: ' + JSON.stringify(put));
        const r = await codeOf(tmp.delete(SPACE, 'r33-c.txt'));
        assert.strictEqual(r.ok, false, 'an explicit canDelete:false still deleted through tmp');
        assert.strictEqual(r.code, 'STORAGE_DELETE_DENIED',
            'refused with ' + r.code + ', expected STORAGE_DELETE_DENIED');
        sb.setCapabilities({ canDelete: true });
        const got = await tmp.get(SPACE, 'r33-c.txt');
        assert.strictEqual(got.content, 'keep me',
            'the refused delete removed the file anyway: ' + JSON.stringify(got));
    });

    await check('R33-Q2 explicit canWrite:false refuses store and writes nothing', async () => {
        sb.setCapabilities({ canWrite: false, canRead: true, canDelete: true });
        const b2 = bc('deny');
        const r = await codeOf(qc.store(b2, { nope: true }, qcDir));
        assert.strictEqual(r.ok, false, 'an explicit canWrite:false still stored through quasicrystal');
        assert.strictEqual(r.code, 'STORAGE_WRITE_DENIED',
            'refused with ' + r.code + ', expected STORAGE_WRITE_DENIED');
        assert.strictEqual(await qc.has(b2, qcDir), false, 'the denied store wrote a record');
    });

    await check('R33-Q3 explicit canRead:false refuses retrieve AND has (write still works)', async () => {
        sb.setCapabilities({ canWrite: true, canRead: false, canDelete: true });
        const b3 = bc('read');
        await qc.store(b3, { written: true }, qcDir);       // write is still allowed
        const read = await codeOf(qc.retrieve(b3, qcDir));
        assert.strictEqual(read.ok, false, 'an explicit canRead:false still retrieved a record');
        assert.strictEqual(read.code, 'STORAGE_READ_DENIED',
            'retrieve refused with ' + read.code + ', expected STORAGE_READ_DENIED');
        const exists = await codeOf(qc.has(b3, qcDir));
        assert.strictEqual(exists.ok, false, 'has() bypassed the read deny');
        assert.strictEqual(exists.code, 'STORAGE_READ_DENIED',
            'has refused with ' + exists.code + ', expected STORAGE_READ_DENIED');
    });

    await check('R33-Q4 CONTROL: an explicitly permitted sandbox round-trips unchanged', async () => {
        sb.setCapabilities({ canWrite: true, canRead: true, canDelete: true });
        const b4 = bc('ok');
        await qc.store(b4, payload, qcDir);
        const back = await qc.retrieve(b4, qcDir);
        assert.deepStrictEqual(back.data, payload, 'permitted round-trip lost the payload');
        assert.strictEqual(await qc.has(b4, qcDir), true, 'permitted has() denied the record');
        const put = await tmp.put(SPACE, 'r33-d.txt', 'ok');
        assert.ok(put && put.saved === 'r33-d.txt', 'permitted tmp put failed: ' + JSON.stringify(put));
    });

    console.warn = realWarn;
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
