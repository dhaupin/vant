#!/usr/bin/env node
// Hermetic: this suite owns its scratch brains; the operator's active brain is never touched.
'use strict';

/**
 * Known-gaps memory checked-write policy (T1196-VANT-FFF6H).
 *
 * THE RESIDUAL: without `expectRev` every memory write stays last-wins, and
 * `memory.recover()` only scanned the active brain's state directory.
 *
 * THE LAW pinned here:
 *   - opt-in VANT_MEMORY_REQUIRE_EXPECT_REV=1|true refuses unchecked learn(),
 *     state() and forget() with a typed MEMORY_INPUT_INVALID refusal before
 *     any document, revision row or intent is written;
 *   - 0|false|unset keep the documented last-wins behavior, and any malformed
 *     policy value fails closed even for checked writes;
 *   - checked writes succeed under strict policy and a stale expectRev still
 *     answers E_MEMORY_CONFLICT;
 *   - memory.recover() keeps its default single-brain shape, while
 *     recover({ allBrains: true }) and `vant memory recover --all --json` scan
 *     every brain under the models tree in sorted order and report per-brain
 *     counters beside the aggregate counters/entries.
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain');
const stamp = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const BRAIN_A = scratch.scratchBrain('kgmem-strict-a-' + stamp());
const BRAIN_B = scratch.scratchBrain('kgmem-strict-b-' + stamp());

const brain = require(path.join(ROOT, 'lib', 'brain'));
const hash = require(path.join(ROOT, 'lib', 'hash'));
const memoryMod = require(path.join(ROOT, 'lib', 'memory'));
const { spawnCollect } = require('./_child');

const ORIGINAL_POLICY = process.env.VANT_MEMORY_REQUIRE_EXPECT_REV;

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e));
    } finally {
        if (ORIGINAL_POLICY === undefined) delete process.env.VANT_MEMORY_REQUIRE_EXPECT_REV;
        else process.env.VANT_MEMORY_REQUIRE_EXPECT_REV = ORIGINAL_POLICY;
    }
}

async function inBrain(name, fn) {
    const prev = process.env.VANT_BRAIN;
    process.env.VANT_BRAIN = name;
    try {
        return await fn();
    } finally {
        if (prev === undefined) delete process.env.VANT_BRAIN;
        else process.env.VANT_BRAIN = prev;
    }
}

async function withPolicy(value, fn) {
    if (value === undefined) delete process.env.VANT_MEMORY_REQUIRE_EXPECT_REV;
    else process.env.VANT_MEMORY_REQUIRE_EXPECT_REV = value;
    try {
        return await fn();
    } finally {
        if (ORIGINAL_POLICY === undefined) delete process.env.VANT_MEMORY_REQUIRE_EXPECT_REV;
        else process.env.VANT_MEMORY_REQUIRE_EXPECT_REV = ORIGINAL_POLICY;
    }
}

function learnParts(key) {
    const parts = key.split('/');
    return { category: parts[0] || 'learnings', fileKey: parts.slice(1).join('/') || 'default.md' };
}
function intentStoreKeyFor(key) {
    const { category, fileKey } = learnParts(key);
    return 'learn-intent.' + hash.sha256(category + '/' + fileKey).slice(0, 32);
}
async function diskIntent(key, brainName) {
    const fileKey = intentStoreKeyFor(key);
    const opts = brainName ? { brain: brainName, fresh: true } : { fresh: true };
    const row = await brain.load('state/' + fileKey + '.json', opts);
    if (!row) return null;
    const raw = (row && typeof row === 'object' && typeof row.content === 'string') ? row.content : row;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
}
async function diskDoc(key, brainName) {
    const { category, fileKey } = learnParts(key);
    const opts = brainName ? { brain: brainName, fresh: true } : { fresh: true };
    const row = await brain.load(category + '/' + fileKey.replace(/\.md$/, ''), opts);
    return row && typeof row.content === 'string' ? row.content : null;
}

function crashLearnScript(key, content, expectedRev) {
    const { category, fileKey } = learnParts(key);
    return [
        '(async () => {',
        '  const ROOT = ' + JSON.stringify(ROOT) + ';',
        '  const brain = require(ROOT + "/lib/brain");',
        '  const origWrite = brain.write;',
        '  brain.write = async (category, fileKey, ...rest) => {',
        '    const isDoc = category === ' + JSON.stringify(category) + ' && fileKey === ' + JSON.stringify(fileKey) + ';',
        '    if (isDoc) process.exit(99);',
        '    return origWrite(category, fileKey, ...rest);',
        '  };',
        '  const m = require(ROOT + "/lib/memory").memory;',
        '  await m.learn(' + JSON.stringify(key) + ', ' + JSON.stringify(content) + ', { ttl: 600000, expectRev: ' + expectedRev + ' });',
        '  process.exit(0);',
        '})().catch((e) => { console.error("CHILD-FAIL:" + ((e && e.stack) || e)); process.exit(1); });'
    ].join('\n');
}

async function runCrash(brainName, key, content, expectedRev) {
    const env = Object.assign({}, process.env, { VANT_BRAIN: brainName });
    delete env.VANT_MEMORY_REQUIRE_EXPECT_REV;
    try {
        await spawnCollect(process.execPath, ['-e', crashLearnScript(key, content, expectedRev)], {
            cwd: ROOT, env, timeoutMs: 30000, label: 'memory-strict-crash'
        });
    } catch (e) {
        assert(!e.timedOut, 'crash child timed out');
        assert.strictEqual(e.code, 99, 'unexpected crash child exit: ' + e.message);
    }
}

(async () => {
    await pin('S1 strict policy refuses unchecked learn, state and forget before any write', async () => {
        await inBrain(BRAIN_B, async () => {
            const m = new memoryMod.Memory();
            await m._ready;
            await withPolicy('1', async () => {
                const key = 'kgstrict/doc-' + stamp();
                await assert.rejects(() => m.learn(key, 'blocked'), (e) => e && e.code === 'MEMORY_INPUT_INVALID' && /VANT_MEMORY_REQUIRE_EXPECT_REV/.test(e.message));
                assert.strictEqual(await m.query(key), null, 'unchecked learn wrote a document');
                assert.strictEqual((await m.learnRev(key)).rev, 0, 'unchecked learn advanced the revision');
                assert.strictEqual(await diskIntent(key), null, 'unchecked learn left an intent row');

                const stateKey = 'kgstrict-state-' + stamp();
                await assert.rejects(() => m.state(stateKey, { body: 'blocked' }), (e) => e && e.code === 'MEMORY_INPUT_INVALID');
                assert.strictEqual(await m.recall(stateKey, { fresh: true }), undefined, 'unchecked state wrote a row');
                assert.strictEqual(await m.stateRevision(stateKey), null, 'unchecked state left a revision row');
            });
            // Seed with policy off, then prove strict forget refuses without writing a tombstone.
            const forgetKey = 'kgstrict-forget-' + stamp();
            await withPolicy('0', async () => {
                await m.state(forgetKey, { body: 'keep' }, { ttl: 600000, workspace: null });
            });
            const before = await m.stateRevision(forgetKey);
            await withPolicy('1', async () => {
                await assert.rejects(() => m.forget(forgetKey), (e) => e && e.code === 'MEMORY_INPUT_INVALID');
            });
            const after = await m.stateRevision(forgetKey);
            assert(after && after.deleted === false && after.rev === before.rev,
                'strict forget mutated the row: ' + JSON.stringify(after));
        });
    });

    await pin('S2 malformed strict policy fails closed even on checked writes', async () => {
        await inBrain(BRAIN_B, async () => {
            const m = new memoryMod.Memory();
            await m._ready;
            for (const bad of ['yes', ' ', '2']) {
                await withPolicy(bad, async () => {
                    const key = 'kgstrict-bad/' + stamp();
                    await assert.rejects(() => m.learn(key, 'v1', { expectRev: 0 }), (e) => e && e.code === 'MEMORY_INPUT_INVALID' && /VANT_MEMORY_REQUIRE_EXPECT_REV/.test(e.message));
                    assert.strictEqual((await m.learnRev(key)).rev, 0, 'malformed policy still wrote learn revision');
                    const stateKey = 'kgstrict-bad-state-' + stamp();
                    await assert.rejects(() => m.state(stateKey, { body: 'x' }, { expectRev: 0 }), (e) => e && e.code === 'MEMORY_INPUT_INVALID');
                    assert.strictEqual(await m.stateRevision(stateKey), null, 'malformed policy still wrote state row');
                });
            }
        });
    });

    await pin('S3 false or unset policy keeps last-wins writes', async () => {
        await inBrain(BRAIN_B, async () => {
            const m = new memoryMod.Memory();
            await m._ready;
            for (const value of ['0', 'false', undefined]) {
                await withPolicy(value, async () => {
                    const stateKey = 'kgstrict-off-state-' + stamp();
                    const s = await m.state(stateKey, { body: 'ok' }, { ttl: 600000, workspace: null });
                    assert(s && s.success === true, 'unchecked state did not succeed for ' + value);
                    const key = 'kgstrict-off/' + stamp();
                    const l = await m.learn(key, 'ok');
                    assert(l && l.success === true, 'unchecked learn did not succeed for ' + value);
                });
            }
        });
    });

    await pin('S4 checked writes succeed under strict and stale expectRev still conflicts', async () => {
        await inBrain(BRAIN_B, async () => {
            const m = new memoryMod.Memory();
            await m._ready;
            await withPolicy('true', async () => {
                const key = 'kgstrict-checked/' + stamp();
                const first = await m.learn(key, 'v1', { expectRev: 0 });
                assert(first && first.rev === 1, 'checked learn did not land rev 1: ' + JSON.stringify(first));
                const stateKey = 'kgstrict-checked-state-' + stamp();
                const s1 = await m.state(stateKey, { body: 'one' }, { expectRev: 0, workspace: null });
                assert(s1 && s1.success === true, 'checked state did not land');
                await assert.rejects(
                    () => m.learn(key, 'v2-stale', { expectRev: 0 }),
                    (e) => e && e.code === 'E_MEMORY_CONFLICT'
                );
                assert.strictEqual(await m.query(key), 'v1', 'conflicting checked write changed the document');
                const s2 = await m.state(stateKey, { body: 'deleted' }, { expectRev: 1, workspace: null });
                assert(s2 && s2.success === true, 'second checked state did not land');
                const f = await m.forget(stateKey, { expectRev: 2 });
                assert(f && f.success === true, 'checked forget did not land');
                const tomb = await m.stateRevision(stateKey);
                assert(tomb && tomb.deleted === true && tomb.rev === 3, 'checked forget did not write tombstone rev 3: ' + JSON.stringify(tomb));
            });
        });
    });

    await pin('S5 strict refusal leaves prior revision, document and intent unchanged', async () => {
        await inBrain(BRAIN_B, async () => {
            const m = new memoryMod.Memory();
            await m._ready;
            const key = 'kgstrict-keep/' + stamp();
            await m.learn(key, 'seed-v1', { expectRev: 0 });
            const before = await m.learnRev(key);
            await withPolicy('1', async () => {
                await assert.rejects(() => m.learn(key, 'blocked-v2'), (e) => e && e.code === 'MEMORY_INPUT_INVALID');
                const stateKey = 'kgstrict-keep-state-' + stamp();
                await m.state(stateKey, { body: 'one' }, { expectRev: 0, workspace: null });
                await assert.rejects(() => m.state(stateKey, { body: 'blocked' }), (e) => e && e.code === 'MEMORY_INPUT_INVALID');
            });
            const after = await m.learnRev(key);
            assert.strictEqual(after.rev, before.rev, 'refusal moved the learn revision');
            assert.strictEqual(await m.query(key), 'seed-v1', 'refusal changed the document');
            assert.strictEqual(await diskDoc(key), 'seed-v1');
            const intent = await diskIntent(key);
            assert(!intent || intent.cleared === true, 'refusal left a pending intent: ' + JSON.stringify(intent));
        });
    });

    await pin('S6 default recover scans only the active brain; allBrains scans every brain in sorted order', async () => {
        const keyA = 'kgstrict-all/a-' + stamp();
        const keyB = 'kgstrict-all/b-' + stamp();
        const seed = new memoryMod.Memory();
        await seed._ready;
        await seed.learn(keyA, 'seed-a', { brain: BRAIN_A, expectRev: 0 });
        await seed.learn(keyB, 'seed-b', { brain: BRAIN_B, expectRev: 0 });
        assert.strictEqual((await seed.learnRev(keyA, { brain: BRAIN_A })).rev, 1, 'seed A did not land');
        assert.strictEqual((await seed.learnRev(keyB, { brain: BRAIN_B })).rev, 1, 'seed B did not land');
        await runCrash(BRAIN_A, keyA, 'crash-a', 1);
        await runCrash(BRAIN_B, keyB, 'crash-b', 1);

        const mA = new memoryMod.Memory({ brain: BRAIN_A });
        await mA._ready;
        const single = await mA.recover();
        assert(!Object.prototype.hasOwnProperty.call(single, 'brains'), 'default recover grew a brains field');
        assert(single.scanned >= 1 && single.rolledBack >= 1 && single.errors.length === 0,
            'default recover did not heal the active brain: ' + JSON.stringify(single));
        assert.strictEqual((await mA.learnRev(keyA, { brain: BRAIN_A })).rev, 1, 'default recover did not roll back active brain');
        assert.strictEqual((await mA.learnRev(keyB, { brain: BRAIN_B })).rev, 2, 'default recover touched another brain');
        const pendingB = await diskIntent(keyB, BRAIN_B);
        assert(pendingB && pendingB.cleared !== true, 'default recover cleared another brain intent: ' + JSON.stringify(pendingB));

        const m = new memoryMod.Memory();
        await m._ready;
        const multi = await m.recover({ allBrains: true });
        assert(Array.isArray(multi.brains), 'allBrains report lacks brains array');
        assert.deepStrictEqual(multi.brains.map((b) => b.name), multi.brains.map((b) => b.name).slice().sort(),
            'allBrains report is not sorted by name');
        const a = multi.brains.find((b) => b.name === BRAIN_A);
        const b = multi.brains.find((b) => b.name === BRAIN_B);
        assert(a && b, 'allBrains did not report both scratch brains: ' + JSON.stringify(multi.brains.map((x) => x.name)));
        assert(a.scanned >= 0 && a.errors === 0 && b.scanned >= 1 && b.rolledBack >= 1 && b.errors === 0,
            'allBrains per-brain counters wrong: ' + JSON.stringify({ a, b }));
        assert(multi.rolledBack >= 1 && multi.errors.length === 0, 'allBrains aggregate wrong: ' + JSON.stringify(multi));
        assert(multi.entries.some((e) => e.brain === BRAIN_B && e.action === 'rolledBack' && e.key === keyB),
            'allBrains entry did not name brain and key: ' + JSON.stringify(multi.entries));
        const mB = new memoryMod.Memory({ brain: BRAIN_B });
        await mB._ready;
        assert.strictEqual((await mB.learnRev(keyB, { brain: BRAIN_B })).rev, 1, 'allBrains did not roll back brain B');
        assert.strictEqual(await mB.query(keyB, { brain: BRAIN_B }), 'seed-b');
    });

    await pin('S7 CLI recover --all --json scans all brains and rejects bad flags with exit 2', async () => {
        const keyB = 'kgstrict-cli/b-' + stamp();
        const seed = new memoryMod.Memory();
        await seed._ready;
        await seed.learn(keyB, 'seed-cli-b', { brain: BRAIN_B, expectRev: 0 });
        await runCrash(BRAIN_B, keyB, 'crash-cli-b', 1);
        const env = Object.assign({}, process.env, { VANT_BRAIN: BRAIN_A });
        delete env.VANT_MEMORY_REQUIRE_EXPECT_REV;
        const out = await spawnCollect(process.execPath, [path.join(ROOT, 'bin', 'memory.js'), 'recover', '--all', '--json'], {
            cwd: ROOT, env, timeoutMs: 30000, label: 'memory-recover-all-cli'
        });
        const parsed = JSON.parse(String(out.stdout || '').trim().split('\n').pop());
        assert(Array.isArray(parsed.brains), 'CLI --all report lacks brains: ' + JSON.stringify(parsed));
        const b = parsed.brains.find((x) => x.name === BRAIN_B);
        assert(b && b.rolledBack >= 1 && b.errors === 0, 'CLI --all did not recover brain B: ' + JSON.stringify(b));
        assert(parsed.rolledBack >= 1 && parsed.errors.length === 0, 'CLI --all aggregate wrong: ' + JSON.stringify(parsed));
        assert.strictEqual((await seed.learnRev(keyB, { brain: BRAIN_B })).rev, 1, 'CLI --all did not roll back brain B');

        const human = await spawnCollect(process.execPath, [path.join(ROOT, 'bin', 'memory.js'), 'recover', '--all'], {
            cwd: ROOT, env, timeoutMs: 30000, label: 'memory-recover-all-human'
        });
        assert(/across \d+ brain\(s\)/.test(human.stdout || ''), 'human --all summary missing: ' + human.stdout);
        let usageErr = null;
        try {
            await spawnCollect(process.execPath, [path.join(ROOT, 'bin', 'memory.js'), 'recover', '--all', '--bogus'], {
                cwd: ROOT, env, timeoutMs: 30000, label: 'memory-recover-all-bad-flag'
            });
        } catch (e) { usageErr = e; }
        assert(usageErr && usageErr.code === 2, 'bad --all flag did not exit 2: ' + (usageErr && usageErr.code));
    });

    console.log('\n=== memory checked-write policy: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed > 0 ? 1 : 0);
})();
