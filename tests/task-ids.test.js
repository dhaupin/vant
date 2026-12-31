#!/usr/bin/env node
/**
 * Task-key gate pins (vant#790).
 *
 * `scripts/task-ids.js` is the port of mycelium's `scripts/task_ids.py`: the
 * allocator that hands out `T<number>-<LANE>-<nonce>` before a branch starts,
 * and the `check` that refuses a duplicate key, a missing lane or nonce, a
 * duplicate base, and an artifact with no ledger mention.
 *
 * This suite grades the gate, not the ledger. Every fixture is a temp tree fed
 * through `--root`, so no git write and no network happens here; the GitHub
 * scan is graded through its pure `checkGithub()` half with a fake scan.
 *
 *   K1  grammar: lanes, key shape, nonce alphabet (no I, L, O, U)
 *   K2  parse: table rows, `Task key:` lines, bold, and prose that is not a key
 *   K3  allocate: starts at T1000, skips a used base, honours an injected nonce
 *   K4  check: duplicate key/base, missing lane/nonce, artifact without mention
 *   K5  checkGithub: no key, key already in the ledger, two PRs, a batch PR
 *   K6  CLI: exit codes (0 clean, 1 findings, 2 usage) and `next --offline`
 *   K7  control: the real ledger passes, and the namespace starts at T1000
 *
 * Run: node tests/task-ids.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'task-ids.js');
const ids = require(SCRIPT);

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; failures.push(name); console.log('  \u2717 ' + name + (detail ? ' :: ' + String(detail).slice(0, 300) : '')); }
}
function eq(name, actual, expected) {
    ok(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-task-ids-'));

function fixture(name, ledger, artifacts = {}) {
    const root = path.join(TMP, name);
    fs.mkdirSync(path.join(root, 'labs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'labs', 'TASKS.md'), ledger);
    for (const [dir, files] of Object.entries(artifacts)) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
        for (const file of files) fs.writeFileSync(path.join(root, dir, file), '{}\n');
    }
    return root;
}

function cli(argv) {
    try {
        const out = execFileSync(process.execPath, [SCRIPT, ...argv], {
            encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe']
        });
        return { code: 0, out };
    } catch (e) {
        return { code: e.status === undefined ? -1 : e.status, out: String(e.stdout || ''), err: String(e.stderr || '') };
    }
}

console.log('\n\ud83e\uddfe TASK-KEY GATE (#790)\n');

// ------------------------------------------------------------------ K1 ---
console.log('K1: the key grammar');
eq('K1.1 canonical lanes resolve from words', [ids.canonicalLane('vant'), ids.canonicalLane('security'), ids.canonicalLane('brain')], ['VANT', 'SEC', 'BRAIN']);
eq('K1.2 an unknown lane passes through uppercase', ids.canonicalLane('weird-lane'), 'WEIRD-LANE');
eq('K1.3 an empty lane is null', [ids.canonicalLane(''), ids.canonicalLane(null)], [null, null]);
eq('K1.4 a key is T<number>-<LANE>-<nonce>', ids.buildKey(1000, 'VANT', 'W4ERA'), 'T1000-VANT-W4ERA');
eq('K1.5 the base is the key without the nonce', ids.baseOf('T1000-VANT-W4ERA'), 'T1000-VANT');
ok('K1.6 a valid nonce is five Crockford chars', ids.validNonce('W4ERA') === true);
ok('K1.7 I, L, O and U are refused', ['W4ERI', 'W4ERL', 'W4ERO', 'W4ERU'].every((n) => ids.validNonce(n) === false));
ok('K1.8 a short or lowercase nonce is refused', ids.validNonce('W4ER') === false && ids.validNonce('w4era') === false);
ok('K1.9 a generated nonce is always valid', Array.from({ length: 200 }, () => ids.newNonce()).every(ids.validNonce));

// ------------------------------------------------------------------ K2 ---
console.log('K2: the ledger dialect');
{
    const rows = ids.parseTaskRows([
        '| T1000-VANT-W4ERA | a table row |',
        'Task key: T1001-VANT-7Z3KQ',
        '**Task key:** T1002-SEC-9PMN2',
        'We discussed T1003-VANT-ABCDE in prose, which is a mention, not a row.',
        '| T1004-VANT | a row with no nonce |'
    ].join('\n'));
    eq('K2.1 four rows parse (three keys and one nonce-less row)', rows.length, 4);
    eq('K2.2 the table row is a key', ids.rowKey(rows[0]), 'T1000-VANT-W4ERA');
    eq('K2.3 a Task key: line is a key', ids.rowKey(rows[1]), 'T1001-VANT-7Z3KQ');
    eq('K2.4 a bold Task key: line is a key', ids.rowKey(rows[2]), 'T1002-SEC-9PMN2');
    ok('K2.5 a prose mention is not a row', !rows.some((r) => r.number === 1003));

    const bad = ids.collectLocal(fixture('malformed', '## Pass 400\nTask key: T1000-VANT-BAD'));
    ok('K2.6 a Task key: line that does not parse is a finding, not silence',
        ids.checkLocal(bad).some((e) => /malformed task key/.test(e)), ids.checkLocal(bad).join(' | '));
}

// ------------------------------------------------------------------ K3 ---
console.log('K3: allocation');
{
    const state = { ids: new Set(), keys: new Set() };
    const first = ids.nextKey(state, 'VANT', { nonceFactory: () => 'AAAAA' });
    eq('K3.1 the vant namespace starts at T1000', first, 'T1000-VANT-AAAAA');

    const used = { ids: new Set([1000, 1004]), keys: new Set(['T1005-VANT-AAAAA']) };
    const next = ids.nextKey(used, 'VANT', { nonceFactory: () => 'BBBBB' });
    eq('K3.2 the next number clears both the highest id and a claimed base', next, 'T1006-VANT-BBBBB');

    const taken = { ids: new Set([1000]), keys: new Set(['T1001-VANT-ZZZZZ']) };
    eq('K3.3 a claimed base moves to the next number (never a second nonce on one base)',
        ids.nextKey(taken, 'VANT', { nonceFactory: () => 'YYYYY' }), 'T1002-VANT-YYYYY');

    let threw = false;
    try { ids.nextKey({ ids: new Set(), keys: new Set() }, 'VANT', { nonceFactory: () => 'bad' }); } catch (e) { threw = true; }
    ok('K3.4 an invalid nonce factory is refused, not papered over', threw);
}

// ------------------------------------------------------------------ K4 ---
console.log('K4: the local check');
{
    const clean = ids.collectLocal(fixture('clean', [
        '## Pass 400',
        'Task key: T1000-VANT-W4ERA',
        '',
        '## Pass 401',
        'Task key: T1001-VANT-7Z3KQ'
    ].join('\n')));
    eq('K4.1 a clean ledger has no findings', ids.checkLocal(clean), []);

    const dupKey = ids.collectLocal(fixture('dup-key', [
        'Task key: T1000-VANT-W4ERA',
        'Task key: T1000-VANT-W4ERA'
    ].join('\n')));
    ok('K4.2 a duplicate full key is refused',
        ids.checkLocal(dupKey).some((e) => /duplicate task key T1000-VANT-W4ERA/.test(e)),
        ids.checkLocal(dupKey).join(' | '));

    const dupBase = ids.collectLocal(fixture('dup-base', [
        'Task key: T1000-VANT-W4ERA',
        'Task key: T1000-VANT-7Z3KQ'
    ].join('\n')));
    ok('K4.3 two nonces on one base is a near-collision',
        ids.checkLocal(dupBase).some((e) => /duplicate task base T1000-VANT/.test(e)),
        ids.checkLocal(dupBase).join(' | '));

    const noNonce = ids.collectLocal(fixture('no-nonce', '| T1000-VANT | a row without a nonce |'));
    ok('K4.4 a key with no nonce is refused',
        ids.checkLocal(noNonce).some((e) => /lacks a nonce suffix/.test(e)),
        ids.checkLocal(noNonce).join(' | '));

    const noLane = ids.collectLocal(fixture('no-lane', '| T1000 | a row with no lane |'));
    ok('K4.5 a key with no lane is refused',
        ids.checkLocal(noLane).some((e) => /lacks a lane suffix/.test(e)),
        ids.checkLocal(noLane).join(' | '));

    const orphan = ids.collectLocal(fixture('orphan', '## Pass 400\nTask key: T1000-VANT-W4ERA',
        { 'labs/reports': ['T1001_VANT_ORPHAN.md'] }));
    ok('K4.6 an artifact with no ledger mention is refused',
        ids.checkLocal(orphan).some((e) => /T1001 has artifacts but no TASKS\.md mention/.test(e)),
        ids.checkLocal(orphan).join(' | '));

    const mentioned = ids.collectLocal(fixture('mentioned', '## Pass 400\nTask key: T1001-VANT-W4ERA',
        { 'labs/reports': ['T1001_VANT_ORPHAN.md'] }));
    eq('K4.7 a mentioned artifact passes', ids.checkLocal(mentioned), []);
}

// ------------------------------------------------------------------ K5 ---
console.log('K5: the pull-request check');
{
    const state = ids.collectLocal(fixture('prs', '## Pass 400\nTask key: T1000-VANT-W4ERA'));
    const scan = (prs) => ({ prs, ids: new Set(), keys: new Map() });

    const noKey = ids.checkGithub(state, scan([{ number: 1, title: 'fix: a thing', body: 'no key here' }]));
    ok('K5.1 a PR with no key is refused', noKey.some((e) => /PR #1 .*no canonical/.test(e)), noKey.join(' | '));

    const reused = ids.checkGithub(state, scan([{ number: 2, title: 'fix: x (T1000-VANT-W4ERA)', body: '' }]));
    ok('K5.2 a key already in the ledger is refused',
        reused.some((e) => /already used in the task ledger/.test(e)), reused.join(' | '));

    const sameBase = ids.checkGithub(state, scan([{ number: 3, title: 'fix: x (T1000-VANT-7Z3KQ)', body: '' }]));
    ok('K5.3 a PR reusing a base with a different nonce is refused',
        sameBase.some((e) => /whose base is already used/.test(e)), sameBase.join(' | '));

    const collided = ids.checkGithub(state, scan([
        { number: 4, title: 'a (T1001-VANT-AAAAA)', body: '' },
        { number: 5, title: 'b (T1001-VANT-AAAAA)', body: '' }
    ]));
    ok('K5.4 two PRs declaring one key are refused',
        collided.some((e) => /both declare T1001-VANT-AAAAA/.test(e)), collided.join(' | '));

    const batch = ids.checkGithub(state, scan([{
        number: 6,
        title: 'batch: three lanes (T1001-VANT-AAAAA, T1002-SEC-BBBBB)',
        body: 'Closes #1 with T1003-VANT-CCCCC.'
    }]));
    eq('K5.5 a batch PR carrying several keys passes', batch, []);

    const noNonce = ids.checkGithub(state, scan([{ number: 7, title: 'x (T1001-VANT)', body: '' }]));
    ok('K5.6 a PR key with no nonce is refused',
        noNonce.some((e) => /without a nonce suffix/.test(e)), noNonce.join(' | '));
}

// ------------------------------------------------------------------ K6 ---
console.log('K6: the CLI');
{
    const real = cli(['check']);
    ok('K6.1 the real ledger passes', real.code === 0, real.code + ' ' + real.err);

    const brokenRoot = fixture('cli-broken', 'Task key: T1000-VANT-W4ERA\nTask key: T1000-VANT-W4ERA');
    const broken = cli(['--root', brokenRoot, 'check']);
    ok('K6.2 findings exit 1', broken.code === 1, 'code ' + broken.code);

    const next = cli(['--root', fixture('cli-next', '## Pass 400\nTask key: T1000-VANT-W4ERA'), 'next', '--lane', 'VANT', '--offline']);
    ok('K6.3 next --offline prints a valid key above the used number',
        next.code === 0 && /^T100[1-9]-VANT-[0-9A-HJKMNP-TV-Z]{5}$/.test(next.out.trim()), JSON.stringify(next.out));

    ok('K6.4 next without --lane exits 2', cli(['next', '--offline']).code === 2);
    ok('K6.5 an unknown argument exits 2', cli(['--nope']).code === 2);
    ok('K6.6 used prints the highest id', /^T\d{3,}$/.test(cli(['--root', fixture('cli-used', 'Task key: T1007-VANT-W4ERA'), 'used']).out.trim()));
}

// ------------------------------------------------------------------ K7 ---
console.log('K7: the real tree is the control');
{
    const real = ids.collectLocal(ROOT);
    ok('K7.1 every real ledger row is a full key (lane and nonce)',
        real.rows.every((r) => r.lane && r.nonce && ids.validNonce(r.nonce)),
        JSON.stringify(real.rows));
    eq('K7.2 the namespace starts at T1000', ids.NAMESPACE_START, 1000);
    const next = ids.nextKey(real, 'VANT');
    const highest = Math.max(0, ...[...real.ids]);
    ok('K7.3 the next key is above everything already used',
        Number(/^T(\d+)-/.exec(next)[1]) > highest && /^T\d+-VANT-[0-9A-HJKMNP-TV-Z]{5}$/.test(next),
        next + ' vs highest T' + highest);
}

// ------------------------------------------------------------------ K9 ---
console.log('K9: the store is the ledger (T1265)');
{
    const storeDir = path.join(ROOT, ids.TASK_STORE);
    ok('K9.1 the store exists beside the pointer', fs.existsSync(storeDir) && fs.statSync(storeDir).isDirectory(), ids.TASK_STORE);

    const laneFiles = fs.existsSync(storeDir) ? fs.readdirSync(storeDir).filter((n) => n.endsWith('.md') && n !== 'README.md') : [];
    ok('K9.2 the store holds at least one lane file', laneFiles.length >= 1, laneFiles.join(', '));

    const real = ids.collectLocal(ROOT);
    ok('K9.3 the gate reads rows out of the store', real.rows.length > 0 && real.rows.every((r) => typeof r.file === 'string'),
        `${real.rows.length} row(s)`);
    ok('K9.4 a row is attributed to a lane file, not to the pointer',
        real.rows.some((r) => r.file && r.file.startsWith(ids.TASK_STORE + '/')), [...new Set(real.rows.map((r) => r.file))].join(', '));
    ok('K9.5 the generated index is not read (no key counted twice)',
        new Set(real.rows.map(ids.rowKey)).size === real.rows.length,
        `${real.rows.length} row(s), ${new Set(real.rows.map(ids.rowKey)).size} key(s)`);

    const pointer = fs.readFileSync(path.join(ROOT, ids.TASK_LOG), 'utf8');
    ok('K9.6 labs/TASKS.md is a pointer, not the table',
        pointer.split('\n').length < 60 && /labs\/tasks\//.test(pointer) && !/^\|\s*T\d{3,}/m.test(pointer),
        `${pointer.split('\n').length} line(s)`);

    const cfgPath = path.join(storeDir, 'tasks.config.json');
    let cfg = null;
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) { cfg = null; }
    ok('K9.7 the config mints slot AND still reads the serial history',
        !!cfg && cfg.id && cfg.id.family === 'slot' && Array.isArray(cfg.id.accepts) && cfg.id.accepts.includes('serial') && cfg.id.numbers === 'lane',
        JSON.stringify(cfg));

    // Control: a root with no store still reads its pointer doc, so the store
    // half is additive - a fixture that never had one cannot fail here.
    const plain = fixture('k9-plain', 'Task key: T1000-VANT-W4ERA\n');
    const plainRows = ids.collectLocal(plain).rows;
    ok('K9.8 control: a root with no store reads its ledger doc as before', plainRows.length === 1 && !plainRows[0].file.startsWith(ids.TASK_STORE),
        JSON.stringify(plainRows));
}

// ------------------------------------------------------------------ K8 ---
console.log('K8: the GitHub scan reads changed files, not just prose');
(async () => {
    // A key can be claimed by an unmerged PR in a file nobody has merged yet:
    // a new report, or a ledger row added to labs/TASKS.md. A titles-and-bodies
    // scan cannot see it, so `next` would hand the number to a second task.
    const calls = [];
    const fakeFetch = (url) => {
        calls.push(url);
        if (/\/pulls\?/.test(url)) {
            return Promise.resolve([{ number: 42, title: 'fix: something', body: 'no key in the prose' }]);
        }
        if (/\/pulls\/42\/files/.test(url)) {
            return Promise.resolve([
                {
                    filename: 'labs/TASKS.md',
                    patch: '+| T1007-VANT-QW3RT | a row an unmerged PR adds | landed |'
                }
            ]);
        }
        return Promise.resolve([]);
    };
    let scan = null;
    try {
        scan = await ids.collectGithub({ root: ROOT, token: 'test-token', repo: 'dhaupin/vant', fetchImpl: fakeFetch });
    } catch (e) {
        ok('K8.1 the file scan runs and reports', false, e.message);
    }
    if (scan) {
        ok('K8.1 a key inside an unmerged PR file is collected',
            scan.keys.has('T1007-VANT-QW3RT') && scan.keys.get('T1007-VANT-QW3RT') === 42,
            JSON.stringify([...scan.keys]));
        eq('K8.2 the file list was fetched for the PR', calls.filter((u) => /\/files/.test(u)).length, 1);
        eq('K8.3 the number of files read is reported', scan.filesScanned, 1);
        ok('K8.4 a file-only key is skipped by the allocator',
            ids.nextKey({ ids: scan.ids, keys: scan.keys }, 'VANT', { nonceFactory: () => 'ZZZZZ' }).startsWith('T1008-'),
            [...scan.ids].join(','));
    }

    // Fail closed: an unreadable file list is a key this scan cannot see.
    const brokenFetch = (url) => {
        if (/\/pulls\?/.test(url)) return Promise.resolve([{ number: 43, title: 'x', body: '' }]);
        return Promise.resolve(null);
    };
    let refused = false;
    try {
        await ids.collectGithub({ root: ROOT, token: 'test-token', repo: 'dhaupin/vant', fetchImpl: brokenFetch });
    } catch (e) { refused = /cannot prove its keys are unclaimed/.test(e.message); }
    ok('K8.5 an unreadable file list fails closed, never an empty list', refused);

    // Control: prose still counts.
    const proseFetch = (url) => {
        if (/\/pulls\?/.test(url)) return Promise.resolve([{ number: 44, title: 'chore: x (T1009-VANT-AB2CD)', body: '' }]);
        return Promise.resolve([]);
    };
    const prose = await ids.collectGithub({ root: ROOT, token: 'test-token', repo: 'dhaupin/vant', fetchImpl: proseFetch });
    ok('K8.6 the title scan still works (control)', prose.keys.has('T1009-VANT-AB2CD'), JSON.stringify([...prose.keys]));

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* temp dir */ }
    console.log(`\nRESULTS: ${pass} passed, ${fail} failed`);
    if (fail > 0) {
        console.error('failed: ' + failures.join(', '));
        process.exit(1);
    }
})();

