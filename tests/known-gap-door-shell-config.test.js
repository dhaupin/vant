#!/usr/bin/env node
/**
 * Wave v4 door/shell/config pins (T1147-VANT-P2S8C).
 *
 *   S1  a mutating REST request really spends the escrow budget: with a small
 *       positive budget two POSTs succeed, the third refuses 429 ESCROW_DENIED,
 *       and the handler is not called again (the old door called canSpend() but
 *       never charged, so every admitted write was free).
 *   S2  shell.spawn applies the same preflight chain as exec: QoS refusal,
 *       canSpend/hold refusal, lock refusal (releasing the hold), and refuses
 *       invalid cwd / dangerous env keys before reserving anything. The happy
 *       path reserves + releases the hold and lock, validates options, and uses
 *       detached stdio ignore.
 *   S3  under encryption-on, loadBrainConfig propagates the storage refusal
 *       STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED instead of returning {}, and
 *       saveBrainConfig returns false without overwriting the plaintext file.
 *       Controls: default plaintext reads/writes and invalid-JSON fallback keep
 *       their existing behavior.
 *
 * Run: node tests/known-gap-door-shell-config.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function runChild(code, opts = {}) {
    const env = { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1', ...(opts.env || {}) };
    for (const k of opts.unset || []) delete env[k];
    const r = spawnSync(process.execPath, ['-e', code], {
        cwd: opts.cwd || ROOT,
        env,
        encoding: 'utf8',
        timeout: 30000
    });
    if (r.status !== 0) {
        throw new Error('child failed (' + r.status + '): ' + (r.stderr || r.stdout || '').slice(0, 800));
    }
    return r.stdout.trim().split('\n').pop();
}

function mkTemp(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

(async () => {
    console.log('\n=== door/shell/config pins (T1147-VANT-P2S8C) ===\n');

    await check('S1 admitted mutating POSTs charge the REST request budget until 429', async () => {
        const code = `
            const { Server } = require(${JSON.stringify(path.join(ROOT, 'lib', 'server'))});
            const { Escrow } = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow'))});
            (async () => {
                const s = new Server({ port: 0, host: '127.0.0.1' });
                s._escrow = new Escrow({ defaultBudget: 20, persistBudgets: false });
                let handled = 0;
                s.route('/charge', async (req, res) => { handled++; res.json({ charged: handled }); }, 'post');
                await s.listen(0, '127.0.0.1');
                const base = 'http://127.0.0.1:' + s._server.address().port;
                const post = () => fetch(base + '/charge', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: '{}',
                    signal: AbortSignal.timeout(5000)
                });
                const out = [];
                try {
                    for (let i = 0; i < 3; i++) {
                        const r = await post();
                        let body = {};
                        try { body = await r.json(); } catch (e) {}
                        out.push({ status: r.status, code: body.code || null, error: body.error || null });
                    }
                    const after = s._escrow.canSpend('request', 10);
                    console.log(JSON.stringify({ out, handled, spent: s._escrow.getBudget('request').spent, after }));
                } finally {
                    await s.stop();
                }
            })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
        `;
        const res = JSON.parse(runChild(code));
        assert.deepStrictEqual(res.out.map((x) => x.status), [200, 200, 429],
            'budget did not run out on the third admitted POST: ' + JSON.stringify(res));
        assert.strictEqual(res.handled, 2, 'the refused POST still reached the handler: ' + JSON.stringify(res));
        assert.strictEqual(res.spent, 20, 'two admitted requests did not charge 10 each: ' + JSON.stringify(res));
        assert.strictEqual(res.out[2].code, 'ESCROW_DENIED', 'third refusal is not ESCROW_DENIED: ' + JSON.stringify(res.out[2]));
        assert.strictEqual(res.after.allowed, false, 'budget still reads as available after exhaustion');
    });

    await check('S1b metered request budget bypasses the 30/min agent runaway window while normal spends still trip it', async () => {
        const code = `
            const { Server } = require(${JSON.stringify(path.join(ROOT, 'lib', 'server'))});
            const { Escrow } = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow'))});
            (async () => {
                const s = new Server({ port: 0, host: '127.0.0.1' });
                s._escrow = new Escrow({ defaultBudget: 400, persistBudgets: false });
                let handled = 0;
                s.route('/metered', async (req, res) => { handled++; res.json({ n: handled }); }, 'post');
                await s.listen(0, '127.0.0.1');
                const base = 'http://127.0.0.1:' + s._server.address().port;
                const statuses = [];
                try {
                    for (let i = 0; i < 31; i++) {
                        const r = await fetch(base + '/metered', {
                            method: 'POST',
                            headers: { 'content-type': 'application/json' },
                            body: '{}',
                            signal: AbortSignal.timeout(5000)
                        });
                        statuses.push(r.status);
                        try { await r.text(); } catch (e) {}
                    }
                } finally {
                    await s.stop();
                }
                const probe = new Escrow({ defaultBudget: 1000, persistBudgets: false });
                let last = null;
                for (let i = 0; i < 31; i++) last = probe.recordSpend('runaway-probe', 1);
                console.log(JSON.stringify({ statuses, handled, spent: s._escrow.getBudget('request').spent, last }));
            })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
        `;
        const res = JSON.parse(runChild(code));
        assert.strictEqual(res.statuses.length, 31, 'did not receive 31 responses');
        assert.ok(res.statuses.every((s) => s === 200), 'metered POST was refused: ' + JSON.stringify(res.statuses));
        assert.strictEqual(res.handled, 31, 'a metered POST skipped the handler: ' + JSON.stringify(res));
        assert.strictEqual(res.spent, 310, 'metered request budget did not charge 10 each: ' + JSON.stringify(res));
        assert.strictEqual(res.last.recorded, false, 'normal recordSpend did not trip runaway: ' + JSON.stringify(res.last));
        assert.strictEqual(res.last.code, 'E_RUNAWAY', 'normal runaway code changed: ' + JSON.stringify(res.last));
    });

    await check('S2 shell.spawn runs QoS, escrow hold/release, lock and option validation', async () => {
        const tmp = mkTemp('vant-spawn-cwd-');
        try {
            const code = `
                const ROOT = ${JSON.stringify(ROOT)};
                const cp = require('child_process');
                const spawned = [];
                cp.spawn = (bin, args, opts) => {
                    spawned.push({ bin, args, opts });
                    return { pid: 4242, unref() {}, kill() {} };
                };
                const sudo = require(ROOT + '/lib/sudo');
                sudo.can = () => true;
                const audit = require(ROOT + '/lib/audit');
                audit.log = () => {}; audit.info = () => {}; audit.warn = () => {};
                const lock = require(ROOT + '/lib/brain-lock');
                const lockAcq = [], lockRel = [];
                let lockMode = 'ok';
                lock.acquireBrainLock = async (name) => { lockAcq.push(name); return lockMode === 'ok' ? 'tok' : null; };
                lock.releaseBrainLock = (name, tok) => { lockRel.push([name, tok]); };
                const state = {
                    qos: true, canSpend: true, hold: true, canRecord: true,
                    spend: 0, holds: 0, releases: 0, record: 0
                };
                global._sandbox = { can: () => true };
                global._qos = { canProceed: () => state.qos };
                global._escrow = {
                    canSpend: () => { state.spend++; return { allowed: state.canSpend }; },
                    hold: (id) => { state.holds++; return state.hold ? { held: true, holdId: id } : { held: false, reason: 'max_holds_exceeded' }; },
                    release: () => { state.releases++; return { released: true }; },
                    recordSpend: () => { state.record++; return state.canRecord ? { recorded: true } : { recorded: false, code: 'E_RUNAWAY', reason: 'Runaway spending detected' }; }
                };
                const shell = require(ROOT + '/lib/shell');
                (async () => {
                    const out = {};
                    const ctrl = await shell.spawn('echo ok', { cwd: ${JSON.stringify(tmp)}, env: { FOO: 'bar' } });
                    out.ctrl = {
                        pid: ctrl.pid, cmd: ctrl.cmd,
                        calls: { spend: state.spend, holds: state.holds, releases: state.releases, record: state.record, lockAcq: lockAcq.slice(), lockRel: lockRel.slice(), spawned: spawned.length },
                        last: spawned[spawned.length - 1]
                    };
                    const snap = () => ({ spawned: spawned.length, spend: state.spend, holds: state.holds, releases: state.releases, record: state.record, lockAcq: lockAcq.length });
                    const tryRefuse = async (name, fn) => {
                        const before = snap();
                        try { await fn(); out[name] = { ok: false, why: 'NO_THROW' }; }
                        catch (e) { out[name] = { ok: true, code: e && e.code, delta: Object.fromEntries(Object.keys(before).map((k) => [k, snap()[k] - before[k]])) }; }
                    };
                    state.qos = false;
                    await tryRefuse('qos', () => shell.spawn('echo ok'));
                    state.qos = true;
                    state.canSpend = false;
                    await tryRefuse('canSpend', () => shell.spawn('echo ok'));
                    state.canSpend = true;
                    state.hold = false;
                    await tryRefuse('hold', () => shell.spawn('echo ok'));
                    state.hold = true;
                    lockMode = 'deny';
                    await tryRefuse('lock', () => shell.spawn('echo ok'));
                    lockMode = 'ok';
                    state.canRecord = false;
                    await tryRefuse('spend', () => shell.spawn('echo ok'));
                    state.canRecord = true;
                    await tryRefuse('badCwd', () => shell.spawn('echo ok', { cwd: ${JSON.stringify(path.join(tmp, 'missing'))} }));
                    await tryRefuse('badEnv', () => shell.spawn('echo ok', { env: { NODE_OPTIONS: '--eval 1' } }));
                    console.log(JSON.stringify(out));
                })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
            `;
            const res = JSON.parse(runChild(code));
            assert.strictEqual(res.ctrl.pid, 4242, 'spawn did not return the child pid: ' + JSON.stringify(res.ctrl));
            assert.strictEqual(res.ctrl.cmd, 'echo ok', 'spawn did not return the validated command');
            assert.deepStrictEqual(res.ctrl.calls.lockAcq, ['shell:spawn'], 'spawn did not take the lock');
            assert.deepStrictEqual(res.ctrl.calls.lockRel, [['shell:spawn', 'tok']], 'spawn did not release the lock');
            assert.strictEqual(res.ctrl.calls.spend, 1, 'spawn did not call escrow.canSpend');
            assert.strictEqual(res.ctrl.calls.holds, 1, 'spawn did not reserve a hold');
            assert.strictEqual(res.ctrl.calls.releases, 1, 'spawn did not release the hold');
            assert.strictEqual(res.ctrl.calls.record, 1, 'spawn did not charge escrow budget once');
            assert.strictEqual(res.ctrl.last.bin, 'echo');
            assert.deepStrictEqual(res.ctrl.last.args, ['ok']);
            assert.strictEqual(res.ctrl.last.opts.cwd, fs.realpathSync(tmp), 'spawn cwd was not resolved/validated');
            assert.strictEqual(res.ctrl.last.opts.env.FOO, 'bar', 'safe spawn env was dropped');
            assert.strictEqual(res.ctrl.last.opts.detached, true);
            assert.strictEqual(res.ctrl.last.opts.stdio, 'ignore', 'background output is not ignored/capped');
            assert.strictEqual(res.qos.ok, true);
            assert.strictEqual(res.qos.code, 'RATE_LIMIT_EXCEEDED', 'QoS refusal code: ' + JSON.stringify(res.qos));
            assert.strictEqual(res.qos.delta.spawned, 0);
            assert.strictEqual(res.canSpend.ok, true);
            assert.strictEqual(res.canSpend.code, 'SANDBOX_BUDGET_EXCEEDED', 'canSpend refusal code: ' + JSON.stringify(res.canSpend));
            assert.strictEqual(res.canSpend.delta.holds, 0);
            assert.strictEqual(res.hold.ok, true);
            assert.strictEqual(res.hold.code, 'SANDBOX_BUDGET_EXCEEDED', 'hold refusal code: ' + JSON.stringify(res.hold));
            assert.strictEqual(res.hold.delta.lockAcq, 0);
            assert.strictEqual(res.lock.ok, true);
            assert.strictEqual(res.lock.code, 'LOCK_FAILED', 'lock refusal code: ' + JSON.stringify(res.lock));
            assert.strictEqual(res.lock.delta.releases, 1, 'a refused lock leaked the escrow hold');
            assert.strictEqual(res.lock.delta.record, 0, 'a refused lock charged budget');
            assert.strictEqual(res.lock.delta.spawned, 0);
            assert.strictEqual(res.spend.ok, true);
            assert.strictEqual(res.spend.code, 'SANDBOX_BUDGET_EXCEEDED', 'spend refusal code: ' + JSON.stringify(res.spend));
            assert.strictEqual(res.spend.delta.record, 1, 'spend refusal did not attempt the debit');
            assert.strictEqual(res.spend.delta.releases, 1, 'spend refusal leaked the escrow hold');
            assert.strictEqual(res.spend.delta.spawned, 0, 'spend refusal still spawned');
            assert.strictEqual(res.badCwd.ok, true);
            assert.strictEqual(res.badCwd.code, 'SHELL_EXEC_DENIED', 'bad cwd refusal code: ' + JSON.stringify(res.badCwd));
            assert.strictEqual(res.badCwd.delta.holds, 0, 'bad cwd reserved budget before validation');
            assert.strictEqual(res.badEnv.ok, true);
            assert.strictEqual(res.badEnv.code, 'SHELL_EXEC_DENIED', 'blocked env refusal code: ' + JSON.stringify(res.badEnv));
            assert.strictEqual(res.badEnv.delta.holds, 0, 'blocked env reserved budget before validation');
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await check('S3 encryption-on config load refuses typed and save does not overwrite plaintext', async () => {
        const encDir = mkTemp('vant-cfg-enc-');
        const plainDir = mkTemp('vant-cfg-plain-');
        try {
            const encBrain = path.join(encDir, 'models', 'private', 'encbrain');
            fs.mkdirSync(encBrain, { recursive: true });
            const encCfg = path.join(encBrain, 'config.json');
            const original = JSON.stringify({ keep: 1 }, null, 2);
            fs.writeFileSync(encCfg, original);
            const encCode = `
                const cfg = require(${JSON.stringify(path.join(ROOT, 'lib', 'config'))});
                let loadCode = null, loadMsg = null;
                try { cfg.loadBrainConfig('encbrain'); } catch (e) { loadCode = e && e.code || 'ERR'; loadMsg = String(e && e.message || e); }
                let saved = null, saveCode = null;
                try { saved = cfg.saveBrainConfig('encbrain', { overwritten: true }); } catch (e) { saveCode = e && e.code || 'ERR'; }
                console.log(JSON.stringify({ loadCode, loadMsg, saved, saveCode }));
            `;
            const enc = JSON.parse(runChild(encCode, {
                cwd: encDir,
                env: { VANT_STORAGE_ENCRYPT: '1', VANT_STORAGE_KEY: 'test-key-for-config-pins-0123456789' }
            }));
            assert.strictEqual(enc.loadCode, 'STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED',
                'loadBrainConfig did not propagate the storage refusal: ' + JSON.stringify(enc));
            assert.strictEqual(enc.saved, false, 'saveBrainConfig claimed success under a storage refusal: ' + JSON.stringify(enc));
            assert.strictEqual(fs.readFileSync(encCfg, 'utf8'), original,
                'saveBrainConfig overwrote a plaintext config it was refused to read');

            const plainBrain = path.join(plainDir, 'models', 'private', 'plainbrain');
            fs.mkdirSync(plainBrain, { recursive: true });
            const plainCfg = path.join(plainBrain, 'config.json');
            fs.writeFileSync(plainCfg, JSON.stringify({ keep: 1 }));
            const badBrain = path.join(plainDir, 'models', 'private', 'badjson');
            fs.mkdirSync(badBrain, { recursive: true });
            fs.writeFileSync(path.join(badBrain, 'config.json'), '{not-json');
            const plainCode = `
                const cfg = require(${JSON.stringify(path.join(ROOT, 'lib', 'config'))});
                const loaded = cfg.loadBrainConfig('plainbrain');
                const saved = cfg.saveBrainConfig('plainbrain', { added: 2 });
                const bad = cfg.loadBrainConfig('badjson');
                console.log(JSON.stringify({ loaded, saved, bad }));
            `;
            const plain = JSON.parse(runChild(plainCode, {
                cwd: plainDir,
                unset: ['VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_KEY']
            }));
            assert.deepStrictEqual(plain.loaded, { keep: 1 }, 'default plaintext config load changed');
            assert.strictEqual(plain.saved, true, 'default plaintext config save failed');
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(plainCfg, 'utf8')), { keep: 1, added: 2 },
                'saveBrainConfig did not merge plaintext config keys');
            assert.deepStrictEqual(plain.bad, {}, 'invalid JSON fallback changed');
        } finally {
            fs.rmSync(encDir, { recursive: true, force: true });
            fs.rmSync(plainDir, { recursive: true, force: true });
        }
    });

    console.log('\n=== door/shell/config pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
