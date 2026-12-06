#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('r43-syncverbs');

/**
 * (round 43) Sync's verdicts, measured rather than assumed.
 *
 * S1  pushPublic()/pushPrivate() could never push: the selection compared
 *     provider NAMES to provider OBJECTS (`new Set(getConfiguredProviders())`),
 *     so `--public/--private` always answered "no public repo is a configured
 *     sync provider" while getConfiguredProviders() named one.
 * S2  verifyProvider() answered verified:true from reachability alone — the
 *     docblock promises a through-provider corpus digest comparison, but
 *     `pull` was never called and `drift` never set. An empty/unrelated
 *     remote was "verified".
 * S3  a failed corpus snapshot faked an all-zero diff: `_corpusSnapshot`
 *     returned [] and the pull reported `applied:{added:[],updated:[],...}`
 *     while files had landed (loadCorpusFresh swallowed the read error too).
 * S4  diffCorpus() had no deletion lane: a vanished file was never named.
 * S5  a denied provider-state write demoted a push that HAD landed to
 *     success:false, and the failure-path write could escape the loop.
 *
 * Provider DI: sync._setTestProvider (authoritative + exclusive), so no real
 * connector and no network is involved. Scratch brain; temp dirs only.
 *
 * Run: node tests/audit-round43-syncverbs.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sync = require(path.join(ROOT, 'lib', 'sync'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

const BRAIN_DIR = brain.getBrainPath();

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

function fakeProvider(name, overrides = {}) {
    const p = {
        calls: { commit: 0, push: 0, pull: 0 },
        getType() { return name; },
        isConfigured() { return true; },
        async getRepoInfo() { return { owner: 'o', repo: name }; },
        async currentBranch() { return 'main'; },
        async listBranches() { return ['main']; },
        async commit() { p.calls.commit++; },
        async push() { p.calls.push++; },
        async pull() { p.calls.pull++; return 'main'; }
    };
    return Object.assign(p, overrides);
}

async function localSnapshot() {
    brain.invalidateCorpusCache();
    const corpus = await brain.loadCorpus();
    return corpus.map(c => ({ id: c.id, content: c.content }));
}

(async () => {
    console.log('\n▓ round 43 — sync verbs/verify/snapshot verdicts\n');

    // Seed content so the corpus is non-empty (a scratch brain starts blank).
    fs.mkdirSync(BRAIN_DIR, { recursive: true });
    fs.writeFileSync(path.join(BRAIN_DIR, 'identity.md'), '# identity.md\n\nNAME: r43 sync pins\n');
    fs.writeFileSync(path.join(BRAIN_DIR, 'goals.md'), '# goals.md\n\n- keep sync verdicts honest\n');
    brain.invalidateCorpusCache();

    await test('S1: a configured public provider is actually pushed by pushPublic()', async () => {
        const gh = fakeProvider('github');
        sync._setTestProvider('github', gh);
        try {
            sync.setPrivacy('github', 'public');
            const out = await sync.pushPublic();
            assert.strictEqual(out.success, true, JSON.stringify(out));
            assert.deepStrictEqual(out.repos, ['github'], 'repos should name the provider');
            assert.strictEqual(gh.calls.push, 1, 'provider.push was never called');
            assert.strictEqual(gh.calls.commit, 1, 'provider.commit was never called');
            assert.ok(out.results && out.results.github && out.results.github.success === true,
                'per-provider verdict missing: ' + JSON.stringify(out.results));
        } finally {
            sync._clearTestProviders();
        }
    });

    await test('S1b: a private provider is not pushed by pushPublic()', async () => {
        const gh = fakeProvider('github');
        const gt = fakeProvider('gitea');
        sync._setTestProvider('github', gh);
        sync._setTestProvider('gitea', gt);
        try {
            sync.setPrivacy('github', 'public');
            sync.setPrivacy('gitea', 'private');
            const pub = await sync.pushPublic();
            assert.strictEqual(pub.success, true, JSON.stringify(pub));
            assert.deepStrictEqual(pub.repos, ['github']);
            assert.strictEqual(gt.calls.push, 0, 'a private provider was pushed by --public');
            const priv = await sync.pushPrivate();
            assert.deepStrictEqual(priv.repos, ['gitea']);
            assert.strictEqual(gt.calls.push, 1);
        } finally {
            sync._clearTestProviders();
        }
    });

    await test('S2: an EMPTY remote is not verified (no digest comparison = no bless)', async () => {
        const gh = fakeProvider('gh-empty', {
            async getRemoteCorpus() { return []; }
        });
        sync._setTestProvider('gh-empty', gh);
        try {
            const r = await sync.verifyProvider('gh-empty');
            assert.strictEqual(r.verified, false, 'an empty remote was reported verified: ' + JSON.stringify(r));
            assert.strictEqual(r.reason, 'drift');
            assert.ok(r.drift && Array.isArray(r.drift.removed) && r.drift.removed.length > 0,
                'the missing local files must be named: ' + JSON.stringify(r.drift));
        } finally {
            sync._clearTestProviders();
        }
    });

    await test('S2b: an empty repo caught through getTree() is not verified', async () => {
        const gh = fakeProvider('gh-tree', { async getTree() { return []; } });
        sync._setTestProvider('gh-tree', gh);
        try {
            const r = await sync.verifyProvider('gh-tree');
            assert.strictEqual(r.verified, false, JSON.stringify(r));
            assert.strictEqual(r.reason, 'empty_remote');
        } finally {
            sync._clearTestProviders();
        }
    });

    await test('S2c (contract pin): a matching through-provider corpus verifies with basis digest', async () => {
        const local = await localSnapshot();
        assert.ok(local.length >= 2, 'seed corpus missing');
        const gh = fakeProvider('gh-match', {
            async getRemoteCorpus() { return local; }
        });
        sync._setTestProvider('gh-match', gh);
        try {
            const r = await sync.verifyProvider('gh-match');
            assert.strictEqual(r.verified, true, JSON.stringify(r));
            assert.strictEqual(r.basis, 'digest');
            assert.strictEqual(r.digestVerified, true);
        } finally {
            sync._clearTestProviders();
        }
    });

    await test('S2d: a remote with DIFFERENT content is drift, not verified', async () => {
        const local = await localSnapshot();
        const drifted = local.map(c => ({ id: c.id, content: c.content + '\nremote edit' }));
        const gh = fakeProvider('gh-drift', { async getRemoteCorpus() { return drifted; } });
        sync._setTestProvider('gh-drift', gh);
        try {
            const r = await sync.verifyProvider('gh-drift');
            assert.strictEqual(r.verified, false, JSON.stringify(r));
            assert.strictEqual(r.reason, 'drift');
            assert.ok(r.drift.updated.length > 0, JSON.stringify(r.drift));
        } finally {
            sync._clearTestProviders();
        }
    });

    await test('S3: a failed corpus snapshot is flagged, never an all-zero clean diff', async () => {
        const gh = fakeProvider('gh-pull', { async pull() { return 'main'; } });
        sync._setTestProvider('gh-pull', gh);
        const realLoad = brain.loadCorpus;
        brain.loadCorpus = async () => { throw new Error('corpus read exploded'); };
        try {
            // pullAny throws when EVERY provider failed (its contract); the
            // throw must still carry the per-provider rows or the reason is
            // unreachable in the only-provider case.
            let out = null, thrown = null;
            try { out = await sync.pullAny({ provider: 'gh-pull' }); } catch (e) { thrown = e; }
            const row = (out && out.results && out.results['gh-pull']) ||
                        (thrown && thrown.results && thrown.results['gh-pull']);
            assert.ok(row, 'no per-provider row: ' + JSON.stringify(out || (thrown && thrown.message)));
            assert.strictEqual(row.snapshotFailed, true, 'snapshot failure not flagged: ' + JSON.stringify(row));
            assert.strictEqual(row.success, false, 'a failed snapshot claimed success: ' + JSON.stringify(row));
            assert.ok(out ? out.success === false : /All providers failed/.test(thrown.message));
        } finally {
            brain.loadCorpus = realLoad;
            sync._clearTestProviders();
        }
    });

    await test('S4: a removed file is named by diffCorpus()', async () => {
        const d = sync.diffCorpus(
            [{ id: 'a.md', content: '1' }, { id: 'b.md', content: '2' }],
            [{ id: 'a.md', content: '1' }]
        );
        assert.deepStrictEqual(d.removed, ['b.md'], JSON.stringify(d));
        assert.strictEqual(d.total, 1);
        assert.deepStrictEqual(d.added, []);
        // Control: no removals when nothing vanished.
        const same = sync.diffCorpus([{ id: 'a.md', content: '1' }], [{ id: 'a.md', content: '1' }]);
        assert.deepStrictEqual(same.removed, []);
    });

    await test('S5: a denied state write cannot demote a push that landed (or escape)', async () => {
        const gh = fakeProvider('gh-push');
        sync._setTestProvider('gh-push', gh);
        fs.mkdirSync(BRAIN_DIR, { recursive: true });
        const origMode = fs.statSync(BRAIN_DIR).mode & 0o777;
        try {
            fs.chmodSync(BRAIN_DIR, 0o500); // bookkeeping writes now fail
            const out = await sync.pushAll({ providers: [gh] });
            assert.strictEqual(out.success, true, 'push verdict was rewritten by bookkeeping: ' + JSON.stringify(out));
            const row = out.results['gh-push'];
            assert.strictEqual(row.success, true, JSON.stringify(row));
            assert.ok(row.stateError, 'the bookkeeping failure must be reported: ' + JSON.stringify(row));
            assert.strictEqual(gh.calls.push, 1);
        } finally {
            fs.chmodSync(BRAIN_DIR, origMode);
            sync._clearTestProviders();
        }
    });

    await test('CONTROL: a healthy push/pull still succeeds', async () => {
        const gh = fakeProvider('gh-ok');
        sync._setTestProvider('gh-ok', gh);
        try {
            const pushed = await sync.pushAll({ providers: [gh] });
            assert.strictEqual(pushed.success, true, JSON.stringify(pushed));
            assert.strictEqual(pushed.results['gh-ok'].stateError, undefined);
            const pulled = await sync.pullAny({ provider: 'gh-ok' });
            assert.strictEqual(pulled.success, true, JSON.stringify(pulled));
            assert.strictEqual(pulled.results['gh-ok'].snapshotFailed, undefined);
        } finally {
            sync._clearTestProviders();
        }
    });

    await test('S4b (contract pin): a normal pull reports a diff that has a removed lane', async () => {
        const gh = fakeProvider('gh-ok2');
        sync._setTestProvider('gh-ok2', gh);
        try {
            const pulled = await sync.pullAny({ provider: 'gh-ok2' });
            const row = pulled.results['gh-ok2'];
            assert.ok(row.applied && Array.isArray(row.applied.removed), JSON.stringify(row.applied));
            assert.deepStrictEqual(row.applied.removed, [], 'nothing was removed by this pull');
        } finally {
            sync._clearTestProviders();
        }
    });

    console.log(`\n=== round 43 sync verdicts: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed === 0 ? 0 : 1);
})().catch(e => {
    console.error('suite crashed: ' + e.stack);
    process.exit(1);
});
