#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-sync-rewrite');

/**
 * Remote-history rewrite guard (vant#628).
 *
 * THE DEFECT, measured on `164bbeff` (before this change): a provider whose
 * `pull()` was reached accepted a remote whose tip had been force-pushed. The
 * sync layer never compared the remote tip with the last one it accepted, so
 * "the remote advanced" and "the remote was rewritten" were the same answer:
 * success. A push leaned on git's non-fast-forward refusal, which says nothing
 * when the remote was REWOUND and nothing at all to a non-git provider.
 *
 * THE FIX: every sync records the accepted remote tip per branch (in the
 * provider's `.providers.json` row) and the next sync classifies the move:
 *
 *   first    no recorded tip -> accept (control; a new install, a new branch)
 *   same     tip unchanged    -> accept
 *   advance  prev is an ancestor of next -> accept (the remote moved forward)
 *   rewind   next is an ancestor of prev -> REFUSE (SYNC_CONFLICT)
 *   rewrite  neither reaches the other   -> REFUSE (SYNC_CONFLICT)
 *
 * The explicit override is `force: true` (MCP), `--allow-rewrite` where a CLI
 * offers it, or `VANT_SYNC_ALLOW_REWRITE=1`. The push side refuses a remote
 * that advanced unseen ("pull before pushing") and a remote that was rewritten
 * before the local commit, so a refusal never publishes anything first.
 *
 * Pins R1 is pure. R2-R10 drive the real `pullAny`/`pushAll` with the standard
 * `_setTestProvider` fake (the same hermetic seam tests/sync-pull.test.js uses).
 * Pre-fix, R4/R5/R8/R9 fail on behaviour (the pull/push is reached); R2/R3/R7
 * are the controls and hold on both trees.
 *
 * Run: node tests/sync-rewrite-guard.test.js
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const sync = require(path.join(ROOT, 'lib', 'sync'));

const A = 'a'.repeat(40);   // last accepted tip
const B = 'b'.repeat(40);   // a local/ahead commit
const C = 'c'.repeat(40);   // an unseen remote tip
const D = 'd'.repeat(40);   // a second unseen remote tip
const Z = '0'.repeat(40);   // an older remote tip (the rewind target)

let pass = 0, fail = 0;
let _seq = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
function section(t) { console.log('\n' + t); }

/**
 * A provider double exposing the three git reads the guard asks for.
 * `anchors` maps "x>y" -> true when x is an ancestor of y.
 */
function makeFake(opts) {
    clearAll();                       // exactly one provider per pin
    const name = 'rw-fake-' + (++_seq);
    const seen = { pull: 0, push: 0, commit: 0, fetch: 0, head: 0 };
    const fake = {
        getType: () => name,
        isConfigured: () => true,
        getRepoInfo: async () => ({ owner: 'o', repo: 'r' }),
        currentBranch: async () => 'main',
        fetchBranch: async () => { seen.fetch++; return 'main'; },
        remoteHead: async () => opts.remote,
        headSha: async () => opts.head,
        isAncestor: async (x, y) => !!(opts.anchors && opts.anchors[x + '>' + y]),
        pull: async () => { seen.pull++; return 'main'; },
        commit: async () => { seen.commit++; return true; },
        push: async () => { seen.push++; return 'main'; }
    };
    sync._setTestProvider(name, fake);
    return { name, fake, seen };
}

function clearAll() { sync._clearTestProviders(); }

console.log('\n\ud83d\udd10 SYNC REMOTE-MOVE GUARD (vant#628)\n');

// ---------------------------------------------------------------- R1 ---
section('R1 classification (pure)');
ok('R1a first: no recorded tip', sync.classifyRemoteMove(null, A, false, false) === 'first');
ok('R1b same: the tip did not move', sync.classifyRemoteMove(A, A, false, false) === 'same');
ok('R1c advance: the old tip reaches the new one', sync.classifyRemoteMove(A, C, true, false) === 'advance');
ok('R1d rewind: the new tip reaches the old one', sync.classifyRemoteMove(C, A, false, true) === 'rewind');
ok('R1e rewrite: neither reaches the other', sync.classifyRemoteMove(A, C, false, false) === 'rewrite');

// ---------------------------------------------------------------- R2 ---
section('R2 control: the first pull of a branch is accepted');
(async () => {
    clearAll();
    const { name, seen } = makeFake({ remote: A, head: B, anchors: {} });
    let r;
    try { r = await sync.pullAny(); }
    catch (e) { r = e; }
    const row = r && r.results && r.results[name];
    ok('R2a the pull is reached', seen.pull === 1, JSON.stringify(row));
    ok('R2b the answer names the verdict', !!(row && row.remote && row.remote.verdict === 'first'), JSON.stringify(row));

    // ------------------------------------------------------------ R3 ---
    section('R3 control: a remote that advanced is accepted');
    const one = makeFake({ remote: A, head: B, anchors: {} });
    await sync.pullAny().catch(() => {});
    one.fake.remoteHead = async () => C;
    one.fake.isAncestor = async (x, y) => (x === A && y === C);
    let r3;
    try { r3 = await sync.pullAny(); } catch (e) { r3 = e; }
    const row3 = r3 && r3.results && r3.results[one.name];
    ok('R3a the advance is pulled', one.seen.pull === 2, JSON.stringify(row3));
    ok('R3b the verdict is advance', !!(row3 && row3.remote && row3.remote.verdict === 'advance'), JSON.stringify(row3));

    // ------------------------------------------------------------ R4 ---
    section('R4 a rewritten remote is refused');
    const f4 = makeFake({ remote: A, head: B, anchors: {} });
    await sync.pullAny().catch(() => {});
    const before4 = f4.seen.pull;
    f4.fake.remoteHead = async () => C;
    f4.fake.isAncestor = async () => false;   // neither reaches the other: a rewrite
    let r4;
    try { r4 = await sync.pullAny(); } catch (e) { r4 = e; }
    const row4 = r4 && r4.results && r4.results[f4.name];
    ok('R4a the pull is NOT reached again', f4.seen.pull === before4, JSON.stringify(row4));
    ok('R4b the refusal is typed SYNC_CONFLICT', !!(row4 && row4.code === 'SYNC_CONFLICT'), JSON.stringify(row4));
    ok('R4c the refusal names both tips', /rewritten/i.test(String(row4 && row4.error)) && String(row4.error).includes(A.slice(0, 12)) && String(row4.error).includes(C.slice(0, 12)), String(row4 && row4.error));

    // ------------------------------------------------------------ R5 ---
    section('R5 a rewound remote is refused');
    const f5 = makeFake({ remote: A, head: B, anchors: {} });
    await sync.pullAny().catch(() => {});
    const before5 = f5.seen.pull;
    f5.fake.remoteHead = async () => Z;
    f5.fake.isAncestor = async (x, y) => (x === Z && y === A);   // remote went backwards
    let r5;
    try { r5 = await sync.pullAny(); } catch (e) { r5 = e; }
    const row5 = r5 && r5.results && r5.results[f5.name];
    ok('R5a the pull is NOT reached again', f5.seen.pull === before5, JSON.stringify(row5));
    ok('R5b the refusal is typed and says rewind', !!(row5 && row5.code === 'SYNC_CONFLICT' && /rewind/i.test(String(row5.error))), JSON.stringify(row5));

    // ------------------------------------------------------------ R6 ---
    section('R6 the explicit override accepts the rewrite');
    const f6 = makeFake({ remote: A, head: B, anchors: {} });
    await sync.pullAny().catch(() => {});
    const before6 = f6.seen.pull;
    f6.fake.remoteHead = async () => C;
    f6.fake.isAncestor = async () => false;
    let r6;
    try { r6 = await sync.pullAny({ force: true }); } catch (e) { r6 = e; }
    const row6 = r6 && r6.results && r6.results[f6.name];
    ok('R6a force pulls the rewritten remote', f6.seen.pull === before6 + 1, JSON.stringify(row6));
    ok('R6b the answer marks the override', !!(row6 && row6.remote && row6.remote.override === true), JSON.stringify(row6));

    // ------------------------------------------------------------ R7 ---
    section('R7 control: a push fast-forwards a remote that is behind');
    const f7 = makeFake({ remote: A, head: B, anchors: { [A + '>' + B]: true } });
    let r7;
    try { r7 = await sync.pushAll({ commitMessage: 'p', providers: [f7.fake] }); } catch (e) { r7 = e; }
    const row7 = r7 && r7.results && r7.results[f7.name];
    ok('R7a the commit + push are reached', f7.seen.commit === 1 && f7.seen.push === 1, JSON.stringify(row7));
    ok('R7b the push is reported successful', !!(row7 && row7.success === true), JSON.stringify(row7));

    // ------------------------------------------------------------ R8 ---
    section('R8 a push over a rewritten remote is refused before publishing');
    const f8 = makeFake({ remote: A, head: B, anchors: {} });
    await sync.pullAny().catch(() => {});            // records tip A
    f8.fake.remoteHead = async () => C;
    f8.fake.headSha = async () => B;
    f8.fake.isAncestor = async () => false;          // C is unrelated to B/A
    let r8;
    try { r8 = await sync.pushAll({ commitMessage: 'p', providers: [f8.fake] }); } catch (e) { r8 = e; }
    const row8 = r8 && r8.results && r8.results[f8.name];
    ok('R8a nothing is committed or pushed', f8.seen.commit === 0 && f8.seen.push === 0, JSON.stringify(row8));
    ok('R8b the refusal is typed SYNC_CONFLICT', !!(row8 && row8.code === 'SYNC_CONFLICT'), JSON.stringify(row8));

    // ------------------------------------------------------------ R9 ---
    section('R9 a push over a remote that advanced unseen is refused');
    const f9 = makeFake({ remote: A, head: B, anchors: {} });
    await sync.pullAny().catch(() => {});            // records tip A
    f9.fake.remoteHead = async () => C;
    f9.fake.headSha = async () => B;
    f9.fake.isAncestor = async (x, y) => (x === B && y === C);   // local is behind remote
    let r9;
    try { r9 = await sync.pushAll({ commitMessage: 'p', providers: [f9.fake] }); } catch (e) { r9 = e; }
    const row9 = r9 && r9.results && r9.results[f9.name];
    ok('R9a nothing is committed or pushed', f9.seen.commit === 0 && f9.seen.push === 0, JSON.stringify(row9));
    ok('R9b the message says pull first', !!(row9 && /pull before pushing/i.test(String(row9.error))), String(row9 && row9.error));

    // ----------------------------------------------------------- R10 ---
    section('R10 the environment override also accepts a rewrite');
    const f10 = makeFake({ remote: A, head: B, anchors: {} });
    await sync.pullAny().catch(() => {});
    const before10 = f10.seen.pull;
    f10.fake.remoteHead = async () => C;
    f10.fake.isAncestor = async () => false;
    process.env.VANT_SYNC_ALLOW_REWRITE = '1';
    let r10;
    try { r10 = await sync.pullAny(); } catch (e) { r10 = e; }
    delete process.env.VANT_SYNC_ALLOW_REWRITE;
    const row10 = r10 && r10.results && r10.results[f10.name];
    ok('R10a the env override pulls the rewrite', f10.seen.pull === before10 + 1, JSON.stringify(row10));

    // ----------------------------------------------------------- R11 ---
    section('R11 dry-run lists the diff when the provider can read its corpus');
    const f11 = makeFake({ remote: A, head: B, anchors: {} });
    f11.fake.getRemoteCorpus = async () => [
        { id: 'remote-only', content: '# only on the remote\n' }
    ];
    let r11;
    try { r11 = await sync.pullAny({ dryRun: true }); } catch (e) { r11 = e; }
    const row11 = r11 && r11.results && r11.results[f11.name];
    ok('R11a the dry run applies nothing', f11.seen.pull === 0, JSON.stringify(row11));
    ok('R11b it lists the remote-only file as added', !!(row11 && row11.applied && row11.applied.added && row11.applied.added.includes('remote-only')), JSON.stringify(row11 && row11.applied));
    ok('R11c it still names the remote verdict', !!(row11 && row11.remote && row11.remote.verdict === 'first'), JSON.stringify(row11 && row11.remote));

    // ----------------------------------------------------------- R12 ---
    section('R12 rebase runs the pull guard, records tips and honors force');
    const f12 = makeFake({ remote: A, head: B, anchors: {} });
    await sync.pullAny().catch(() => {});            // records tip A
    const pullBefore12 = f12.seen.pull;
    f12.fake.remoteHead = async () => C;
    f12.fake.isAncestor = async () => false;         // rewrite: neither reaches the other
    let r12;
    try { r12 = await sync.rebase(f12.name); } catch (e) { r12 = e; }
    ok('R12a rebase refuses a rewritten remote', !!(r12 && r12.success === false && r12.code === 'SYNC_CONFLICT'), JSON.stringify(r12));
    ok('R12b the refusal reaches no pull and no push', f12.seen.pull === pullBefore12 && f12.seen.push === 0, JSON.stringify(f12.seen));
    let r12f;
    try { r12f = await sync.rebase(f12.name, { force: true }); } catch (e) { r12f = e; }
    ok('R12c explicit force rebases the rewritten remote', !!(r12f && r12f.success === true && r12f.pushed === true), JSON.stringify(r12f));
    ok('R12d the override pulled and pushed once', f12.seen.pull === pullBefore12 + 1 && f12.seen.push === 1, JSON.stringify(f12.seen));
    f12.fake.remoteHead = async () => D;
    let r12e;
    try { r12e = await sync.rebase(f12.name); } catch (e) { r12e = e; }
    ok('R12e the tip recorded by the forced rebase guards the next rewrite', !!(r12e && r12e.success === false && r12e.code === 'SYNC_CONFLICT'), JSON.stringify(r12e));

    // ----------------------------------------------------------- R13 ---
    section('R13 rebase push guard refuses a remote that moved unseen');
    const f13 = makeFake({ remote: A, head: B, anchors: { [A + '>' + B]: true } });
    await sync.pullAny().catch(() => {});            // records tip A
    const pullBefore13 = f13.seen.pull;
    let headCalls = 0;
    f13.fake.remoteHead = async () => (++headCalls <= 1 ? B : C);
    f13.fake.headSha = async () => B;
    f13.fake.isAncestor = async (x, y) => (x === A && y === B);
    let r13;
    try { r13 = await sync.rebase(f13.name); } catch (e) { r13 = e; }
    ok('R13a rebase push guard refuses the unseen remote move', !!(r13 && r13.success === false && r13.code === 'SYNC_CONFLICT'), JSON.stringify(r13));
    ok('R13b pull landed once and push never ran', f13.seen.pull === pullBefore13 + 1 && f13.seen.push === 0, JSON.stringify(f13.seen));

    // ----------------------------------------------------------- R14 ---
    section('R14 prototype-chain provider names are not providers');
    clearAll();
    for (const key of ['__proto__', 'constructor', 'toString']) {
        const v = await sync.verifyProvider(key);
        ok('R14 verifyProvider(' + key + ') answers not_found', !!(v && v.verified === false && v.reason === 'not_found'), JSON.stringify(v));
        let rb;
        try { rb = await sync.rebase(key); } catch (e) { rb = { threw: e.message }; }
        ok('R14b rebase(' + key + ') answers NOT_FOUND without throwing', !!(rb && rb.success === false && rb.code === 'NOT_FOUND'), JSON.stringify(rb));
    }

    // ------------------------------------------------------------ end ---
    clearAll();
    console.log(`\n=== sync-rewrite-guard: ${pass} passed, ${fail} failed ===`);
    process.exit(fail === 0 ? 0 : 1);
})();
