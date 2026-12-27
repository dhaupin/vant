#!/usr/bin/env node
/**
 * Wave v5 escrow accounting pins (T1157-VANT-5XTBX).
 *
 *   E1  sync reads canSpend's verdict object correctly (zero budget refuses
 *       push and pull without calling the provider) and an admitted pull/push
 *       actually debits 10 credits, so the next request refuses.
 *   E2  sandbox.execute() debits before the operation runs: at the 31st
 *       per-minute spend the callback never runs and the call refuses.
 *   E3  shell.exec and shell.spawn debit on accepted work; a 2-credit budget
 *       admits two runs, refuses the third before spawning, and a refused
 *       recordSpend releases the hold/lock.
 *   E4  tmp put/get debit; a 2-credit budget admits two operations and refuses
 *       the third before it can mutate the temp space.
 *
 * Run: node tests/known-gap-escrow-accounting.test.js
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
    const r = spawnSync(process.execPath, ['-e', code], {
        cwd: opts.cwd || ROOT,
        env,
        encoding: 'utf8',
        timeout: 30000
    });
    if (r.status !== 0) {
        throw new Error('child failed (' + r.status + '): ' + (r.stderr || r.stdout || '').slice(0, 1000));
    }
    return r.stdout.trim().split('\n').pop();
}

function mkTemp(prefix, brain) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.mkdirSync(path.join(dir, 'models', 'private', brain), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'private', brain, 'identity.md'), '# identity\n');
    return dir;
}

(async () => {
    console.log('\n=== escrow accounting pins (T1157-VANT-5XTBX) ===\n');

    await check('E1 sync refuses zero budget without provider calls and debits admitted push/pull', async () => {
        const dir = mkTemp('vant-acct-sync-', 'syncacc5');
        try {
            const code = `
                const fs = require('fs');
                const path = require('path');
                const ROOT = ${JSON.stringify(ROOT)};
                const sync = require(ROOT + '/lib/sync');
                const escrow = require(ROOT + '/lib/escrow');
                const counts = { commit: 0, push: 0, pull: 0, repoInfo: 0 };
                const fake = {
                    getType: () => 'fake',
                    isConfigured: () => true,
                    async getRepoInfo() { counts.repoInfo++; return { owner: 'o', repo: 'r' }; },
                    async currentBranch() { return 'main'; },
                    async fetchBranch() { return 'main'; },
                    async remoteHead() { return null; },
                    async headSha() { return null; },
                    async commit() { counts.commit++; return true; },
                    async push() { counts.push++; return 'main'; },
                    async pull() { counts.pull++; return 'main'; }
                };
                sync._setTestProvider('fake', fake);
                const spent = () => new escrow.Escrow().getBudget('sync').spent;
                (async () => {
                    const out = {};
                    escrow.resetBudget('sync', 0);
                    const push0 = await sync.pushAll({ providers: [fake] });
                    out.push0 = { success: push0.success, row: push0.results && push0.results.fake, counts: { ...counts } };
                    let pullErr = null;
                    try { await sync.pullAny(); } catch (e) { pullErr = e; }
                    out.pull0 = {
                        threw: !!pullErr,
                        row: pullErr && pullErr.results && pullErr.results.fake,
                        counts: { ...counts },
                        spent: spent()
                    };

                    escrow.resetBudget('sync', 20);
                    counts.commit = 0; counts.push = 0; counts.pull = 0; counts.repoInfo = 0;
                    const rises = [];
                    for (let i = 0; i < 3; i++) {
                        try {
                            const r = await sync.pullAny();
                            rises.push({ ok: r && r.success, pulls: counts.pull, spent: spent() });
                        } catch (e) {
                            rises.push({ threw: true, pulls: counts.pull, spent: spent(), row: e.results && e.results.fake });
                        }
                    }
                    out.rises = rises;

                    escrow.resetBudget('sync', 20);
                    counts.commit = 0; counts.push = 0; counts.pull = 0; counts.repoInfo = 0;
                    const pushed = await sync.pushAll({ providers: [fake] });
                    out.pushFunded = {
                        success: pushed.success,
                        commits: counts.commit,
                        pushes: counts.push,
                        spent: spent(),
                        row: pushed.results && pushed.results.fake
                    };
                    console.log(JSON.stringify(out));
                })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
            `;
            const res = JSON.parse(runChild(code, { cwd: dir, env: { VANT_BRAIN: 'syncacc5' } }));
            assert.strictEqual(res.push0.success, false, 'zero-budget push succeeded: ' + JSON.stringify(res.push0));
            assert.match(String(res.push0.row && res.push0.row.error), /Budget exceeded/);
            assert.deepStrictEqual(res.push0.counts, { commit: 0, push: 0, pull: 0, repoInfo: 0 },
                'zero-budget push reached the provider: ' + JSON.stringify(res.push0.counts));
            assert.strictEqual(res.pull0.threw, true, 'zero-budget pull did not refuse');
            assert.match(String(res.pull0.row && res.pull0.row.error), /Budget exceeded/);
            assert.deepStrictEqual(res.pull0.counts, { commit: 0, push: 0, pull: 0, repoInfo: 0 },
                'zero-budget pull reached the provider: ' + JSON.stringify(res.pull0.counts));
            assert.strictEqual(res.pull0.spent, 0, 'zero-budget pull charged the budget');
            assert.strictEqual(res.rises[0].ok, true, 'first funded pull failed: ' + JSON.stringify(res.rises));
            assert.strictEqual(res.rises[0].spent, 10, 'first pull did not debit 10: ' + JSON.stringify(res.rises));
            assert.strictEqual(res.rises[1].ok, true, 'second funded pull failed: ' + JSON.stringify(res.rises));
            assert.strictEqual(res.rises[1].spent, 20, 'second pull did not debit 10: ' + JSON.stringify(res.rises));
            assert.strictEqual(res.rises[2].threw, true, 'third pull should refuse the exhausted budget: ' + JSON.stringify(res.rises));
            assert.match(String(res.rises[2].row && res.rises[2].row.error), /Budget exceeded/);
            assert.strictEqual(res.rises[2].pulls, 2, 'third pull still called provider.pull');
            assert.strictEqual(res.rises[2].spent, 20, 'exhausted pull changed the spend');
            assert.strictEqual(res.pushFunded.success, true, 'funded push failed: ' + JSON.stringify(res.pushFunded));
            assert.strictEqual(res.pushFunded.commits, 1, 'funded push did not commit');
            assert.strictEqual(res.pushFunded.pushes, 1, 'funded push did not push');
            assert.strictEqual(res.pushFunded.spent, 10, 'funded push did not debit 10: ' + JSON.stringify(res.pushFunded));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('E2 sandbox refuses the 31st spend before the callback runs', async () => {
        const dir = mkTemp('vant-acct-sb-', 'sbacc5');
        try {
            const code = `
                const ROOT = ${JSON.stringify(ROOT)};
                const { Sandbox } = require(ROOT + '/lib/sandbox');
                const { Escrow } = require(ROOT + '/lib/escrow');
                (async () => {
                    const sb = new Sandbox({ agentId: 'acct-sb', capabilities: { canRead: true }, readQuota: 100 });
                    const esc = new Escrow({ defaultBudget: 1000, persistBudgets: false });
                    sb._escrow = esc;
                    let ran = 0;
                    const refused = [];
                    for (let i = 0; i < 35; i++) {
                        try {
                            await sb.execute(async () => { ran++; return i; }, { type: 'read', cost: 1 });
                        } catch (e) {
                            refused.push({ code: e && e.code, message: String((e && e.message) || e) });
                        }
                    }
                    const budget = esc.getBudget('acct-sb');
                    console.log(JSON.stringify({
                        ran,
                        refusedCount: refused.length,
                        codes: Array.from(new Set(refused.map((r) => r.code))),
                        first: refused[0] || null,
                        spent: budget.spent,
                        limit: budget.limit,
                        active: sb._activeOps
                    }));
                })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
            `;
            const res = JSON.parse(runChild(code, { cwd: dir, env: { VANT_BRAIN: 'sbacc5' } }));
            assert.strictEqual(res.ran, 30, 'callback ran after spend refusal: ' + JSON.stringify(res));
            assert.strictEqual(res.refusedCount, 5, 'expected 5 refused calls: ' + JSON.stringify(res));
            assert.deepStrictEqual(res.codes, ['SANDBOX_BUDGET_EXCEEDED'], 'wrong refusal code: ' + JSON.stringify(res));
            assert.match(String(res.first && res.first.message), /budget refused/i);
            assert.strictEqual(res.spent, 30, 'sandbox did not debit 30 admitted operations: ' + JSON.stringify(res));
            assert.strictEqual(res.limit, 1000, 'unexpected budget limit: ' + JSON.stringify(res));
            assert.strictEqual(res.active, 0, 'refused calls leaked an active operation slot');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('E3 shell.exec and shell.spawn debit accepted work and refuse the third run', async () => {
        const dir = mkTemp('vant-acct-shell-', 'shacc5');
        try {
            const code = `
                const ROOT = ${JSON.stringify(ROOT)};
                const cp = require('child_process');
                const { EventEmitter } = require('events');
                const spawned = [];
                cp.spawn = (bin, args, opts) => {
                    spawned.push({ bin, args, opts });
                    const child = new EventEmitter();
                    child.stdout = new EventEmitter();
                    child.stderr = new EventEmitter();
                    child.pid = 4242;
                    child.unref = () => {};
                    child.kill = () => {};
                    process.nextTick(() => child.emit('close', 0));
                    return child;
                };
                const sudo = require(ROOT + '/lib/sudo');
                sudo.can = () => true;
                const audit = require(ROOT + '/lib/audit');
                audit.log = () => {}; audit.info = () => {}; audit.warn = () => {};
                const lock = require(ROOT + '/lib/brain-lock');
                lock.acquireBrainLock = async () => 'tok';
                lock.releaseBrainLock = () => {};
                global._sandbox = { can: () => true };
                global._qos = { canProceed: () => true };
                const { Escrow } = require(ROOT + '/lib/escrow');
                const shell = require(ROOT + '/lib/shell');
                (async () => {
                    const out = {};
                    global._escrow = new Escrow({ defaultBudget: 2, persistBudgets: false });
                    let execOk = 0;
                    let execCode = null;
                    for (let i = 0; i < 3; i++) {
                        try { await shell.exec('echo ok', { timeout: 5000 }); execOk++; }
                        catch (e) { execCode = e && e.code; }
                    }
                    out.exec = { ok: execOk, code: execCode, spawned: spawned.length, spent: global._escrow.getBudget('exec').spent };

                    global._escrow = new Escrow({ defaultBudget: 2, persistBudgets: false });
                    let spawnOk = 0;
                    let spawnCode = null;
                    for (let i = 0; i < 3; i++) {
                        try { await shell.spawn('echo ok'); spawnOk++; }
                        catch (e) { spawnCode = e && e.code; }
                    }
                    out.spawn = {
                        ok: spawnOk, code: spawnCode, spawned: spawned.length,
                        spent: global._escrow.getBudget('exec').spent
                    };
                    console.log(JSON.stringify(out));
                })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
            `;
            const res = JSON.parse(runChild(code, { cwd: dir, env: { VANT_BRAIN: 'shacc5' } }));
            assert.strictEqual(res.exec.ok, 2, 'exec did not admit two runs: ' + JSON.stringify(res.exec));
            assert.strictEqual(res.exec.code, 'SANDBOX_BUDGET_EXCEEDED', 'exec third-run refusal: ' + JSON.stringify(res.exec));
            assert.strictEqual(res.exec.spawned, 2, 'exec third run still spawned: ' + JSON.stringify(res.exec));
            assert.strictEqual(res.exec.spent, 2, 'exec did not debit 2: ' + JSON.stringify(res.exec));
            assert.strictEqual(res.spawn.ok, 2, 'spawn did not admit two runs: ' + JSON.stringify(res.spawn));
            assert.strictEqual(res.spawn.code, 'SANDBOX_BUDGET_EXCEEDED', 'spawn third-run refusal: ' + JSON.stringify(res.spawn));
            assert.strictEqual(res.spawn.spawned, 4, 'spawn third run still spawned: ' + JSON.stringify(res.spawn));
            assert.strictEqual(res.spawn.spent, 2, 'spawn did not debit 2: ' + JSON.stringify(res.spawn));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('E4 tmp debits put/get and refuses the third operation before mutating', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-acct-tmp-'));
        try {
            const code = `
                const fs = require('fs');
                const path = require('path');
                const ROOT = ${JSON.stringify(ROOT)};
                process.env.VANT_TMP_ROOT = path.join(process.cwd(), 'models');
                process.env.VANT_BRAIN = '';
                const tmp = require(ROOT + '/lib/tmp');
                const sandbox = require(ROOT + '/lib/sandbox');
                sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canDelete: true });
                const { Escrow } = require(ROOT + '/lib/escrow');
                (async () => {
                    const space = new tmp.TmpSpace({ name: 'workspace', secured: false });
                    const out = {};
                    global._escrow = new Escrow({ defaultBudget: 2, persistBudgets: false });
                    let putOk = 0;
                    let putCode = null;
                    for (let i = 0; i < 3; i++) {
                        try { await space.put('f' + i + '.txt', 'x'); putOk++; }
                        catch (e) { putCode = e && e.code; }
                    }
                    out.puts = {
                        ok: putOk, code: putCode,
                        names: space._entries().map((e) => e.name).sort(),
                        spent: global._escrow.getBudget('tmp:workspace').spent
                    };

                    global._escrow = new Escrow({ defaultBudget: 2, persistBudgets: false });
                    await space.put('g.txt', 'hello');
                    const got = await space.get('g.txt');
                    let delCode = null;
                    try { await space.delete('g.txt'); } catch (e) { delCode = e && e.code; }
                    out.reads = {
                        content: got && got.content,
                        deleteCode: delCode,
                        names: space._entries().map((e) => e.name).sort(),
                        spent: global._escrow.getBudget('tmp:workspace').spent
                    };
                    console.log(JSON.stringify(out));
                })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
            `;
            const res = JSON.parse(runChild(code, { cwd: dir }));
            assert.strictEqual(res.puts.ok, 2, 'tmp put did not admit two writes: ' + JSON.stringify(res.puts));
            assert.strictEqual(res.puts.code, 'BUDGET_INSUFFICIENT', 'tmp third put did not refuse: ' + JSON.stringify(res.puts));
            assert.deepStrictEqual(res.puts.names, ['f0.txt', 'f1.txt'], 'tmp third put still wrote a file: ' + JSON.stringify(res.puts));
            assert.strictEqual(res.puts.spent, 2, 'tmp put did not debit 2: ' + JSON.stringify(res.puts));
            assert.strictEqual(res.reads.content, 'hello', 'tmp get failed under budget: ' + JSON.stringify(res.reads));
            assert.strictEqual(res.reads.deleteCode, 'BUDGET_INSUFFICIENT', 'tmp third op (delete) did not refuse: ' + JSON.stringify(res.reads));
            assert.deepStrictEqual(res.reads.names, ['f0.txt', 'f1.txt', 'g.txt'], 'refused tmp delete still removed the file: ' + JSON.stringify(res.reads));
            assert.strictEqual(res.reads.spent, 2, 'tmp put/get did not debit 2: ' + JSON.stringify(res.reads));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('E5 sync.rebase refuses zero budget without provider calls and debits admitted rebase', async () => {
        const dir = mkTemp('vant-acct-rebase-', 'rbacc5');
        try {
            const code = `
                const ROOT = ${JSON.stringify(ROOT)};
                const sync = require(ROOT + '/lib/sync');
                const escrow = require(ROOT + '/lib/escrow');
                const counts = { repoInfo: 0, currentBranch: 0, fetch: 0, remoteHead: 0, headSha: 0, commit: 0, push: 0, pull: 0 };
                const fake = {
                    getType: () => 'fake',
                    isConfigured: () => true,
                    async getRepoInfo() { counts.repoInfo++; return { owner: 'o', repo: 'r' }; },
                    async currentBranch() { counts.currentBranch++; return 'main'; },
                    async fetchBranch() { counts.fetch++; return 'main'; },
                    async remoteHead() { counts.remoteHead++; return null; },
                    async headSha() { counts.headSha++; return null; },
                    async isAncestor() { return false; },
                    async commit() { counts.commit++; return true; },
                    async push() { counts.push++; return 'main'; },
                    async pull() { counts.pull++; return 'main'; }
                };
                sync._setTestProvider('fake', fake);
                const spent = () => new escrow.Escrow().getBudget('sync').spent;
                const resetCounts = () => { for (const k of Object.keys(counts)) counts[k] = 0; };
                (async () => {
                    const out = {};
                    escrow.resetBudget('sync', 0);
                    const zero = await sync.rebase('fake');
                    out.zero = { success: zero.success, error: zero.error, code: zero.code || null, counts: { ...counts }, spent: spent() };

                    escrow.resetBudget('sync', 10);
                    resetCounts();
                    const funded = await sync.rebase('fake');
                    out.funded = { success: funded.success, error: funded.error || null, counts: { ...counts }, spent: spent(), pushed: funded.pushed === true };

                    resetCounts();
                    const exhausted = await sync.rebase('fake');
                    out.exhausted = { success: exhausted.success, error: exhausted.error, code: exhausted.code || null, counts: { ...counts }, spent: spent() };
                    console.log(JSON.stringify(out));
                })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
            `;
            const res = JSON.parse(runChild(code, { cwd: dir, env: { VANT_BRAIN: 'rbacc5' } }));
            const zeroCounts = { repoInfo: 0, currentBranch: 0, fetch: 0, remoteHead: 0, headSha: 0, commit: 0, push: 0, pull: 0 };
            assert.strictEqual(res.zero.success, false, 'zero-budget rebase succeeded: ' + JSON.stringify(res.zero));
            assert.match(String(res.zero.error), /Budget exceeded/);
            assert.deepStrictEqual(res.zero.counts, zeroCounts, 'zero-budget rebase reached the provider: ' + JSON.stringify(res.zero.counts));
            assert.strictEqual(res.zero.spent, 0, 'zero-budget rebase charged the budget');
            assert.strictEqual(res.funded.success, true, 'funded rebase failed: ' + JSON.stringify(res.funded));
            assert.strictEqual(res.funded.counts.pull, 1, 'funded rebase did not pull: ' + JSON.stringify(res.funded.counts));
            assert.strictEqual(res.funded.counts.push, 1, 'funded rebase did not push: ' + JSON.stringify(res.funded.counts));
            assert.strictEqual(res.funded.spent, 10, 'funded rebase did not debit 10: ' + JSON.stringify(res.funded));
            assert.strictEqual(res.funded.pushed, true, 'funded rebase did not report pushed');
            assert.strictEqual(res.exhausted.success, false, 'exhausted rebase succeeded: ' + JSON.stringify(res.exhausted));
            assert.match(String(res.exhausted.error), /Budget exceeded/);
            assert.deepStrictEqual(res.exhausted.counts, zeroCounts, 'exhausted rebase reached the provider: ' + JSON.stringify(res.exhausted.counts));
            assert.strictEqual(res.exhausted.spent, 10, 'exhausted rebase changed the spend: ' + JSON.stringify(res.exhausted));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('E6 tmp refused names, missing reads, and denied locks do not burn budget', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-acct-tmp-refuse-'));
        try {
            const code = `
                const fs = require('fs');
                const path = require('path');
                const ROOT = ${JSON.stringify(ROOT)};
                process.env.VANT_TMP_ROOT = path.join(process.cwd(), 'models');
                process.env.VANT_BRAIN = '';
                const tmp = require(ROOT + '/lib/tmp');
                const sandbox = require(ROOT + '/lib/sandbox');
                sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canDelete: true });
                const lock = require(ROOT + '/lib/brain-lock');
                let deny = false;
                lock.acquireBrainLock = async () => (deny ? null : 'tok');
                lock.releaseBrainLock = async () => {};
                const { Escrow } = require(ROOT + '/lib/escrow');
                (async () => {
                    const space = new tmp.TmpSpace({ name: 'workspace', secured: false });
                    global._escrow = new Escrow({ defaultBudget: 5, persistBudgets: false });
                    const spent = () => global._escrow.getBudget('tmp:workspace').spent;
                    const attempt = async (fn) => { try { await fn(); return { ok: true }; } catch (e) { return { ok: false, code: (e && e.code) || 'RAW' }; } };
                    const out = {};
                    out.badPut = await attempt(() => space.put('../bad', 'x'));
                    out.badGet = await attempt(() => space.get('../bad'));
                    out.badDelete = await attempt(() => space.delete('../bad'));
                    const missing = await space.get('missing.txt');
                    out.missingCode = missing && missing.code;
                    out.afterRefused = spent();
                    deny = true;
                    out.lockPut = await attempt(() => space.put('locked.txt', 'x'));
                    out.lockDelete = await attempt(() => space.delete('locked.txt'));
                    out.afterLockDenied = spent();
                    deny = false;
                    const put = await space.put('good.txt', 'x');
                    const got = await space.get('good.txt');
                    const del = await space.delete('good.txt');
                    out.good = { saved: put && put.saved, content: got && got.content, deleted: del && del.deleted, spent: spent() };
                    console.log(JSON.stringify(out));
                })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
            `;
            const res = JSON.parse(runChild(code, { cwd: dir }));
            for (const key of ['badPut', 'badGet', 'badDelete']) {
                assert.strictEqual(res[key].ok, false, key + ' did not refuse: ' + JSON.stringify(res[key]));
                assert.strictEqual(res[key].code, 'VAF_PATH_TRAVERSAL', key + ' wrong code: ' + JSON.stringify(res[key]));
            }
            assert.strictEqual(res.missingCode, 'NOT_FOUND', 'missing get did not answer NOT_FOUND: ' + JSON.stringify(res));
            assert.strictEqual(res.afterRefused, 0, 'refused names/missing read burned budget: ' + JSON.stringify(res));
            assert.strictEqual(res.lockPut.code, 'LOCK_ACQUIRE_FAILED', 'denied lock put wrong code: ' + JSON.stringify(res.lockPut));
            assert.strictEqual(res.lockDelete.code, 'LOCK_ACQUIRE_FAILED', 'denied lock delete wrong code: ' + JSON.stringify(res.lockDelete));
            assert.strictEqual(res.afterLockDenied, 0, 'denied lock burned budget: ' + JSON.stringify(res));
            assert.deepStrictEqual(res.good, { saved: 'good.txt', content: 'x', deleted: 'good.txt', spent: 3 },
                'admitted tmp round-trip spent wrong: ' + JSON.stringify(res.good));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failures.length) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE CRASH:', e && e.stack ? e.stack : e);
    process.exit(1);
});
