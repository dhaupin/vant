#!/usr/bin/env node
/**
 * Round 70 - five readers/writers in the storage primitives that answered a
 * result nobody had measured.
 *
 * Measured on HEAD (temp roots only):
 *   1. `StateStorage.getCurrent('keep')` / `getStatic('keep')` on a torn
 *      `.state.json` threw a RAW `TypeError: Cannot read properties of null`
 *      with NO code, while `get()` / `getTemp()` answered `undefined` for the
 *      same file (the round-58 contract: `getStatus()` names the tear). Two
 *      readers disagreed about one file, and the disagreeing ones crashed.
 *   2. `setTemp()` on the same torn file threw the same raw TypeError.
 *   3. `FileStorage.readJson('bad.json')` answered `null` for a file whose
 *      body does not parse - the SAME answer as an absent file
 *      (`lib/storage/island.js` documents this triple-null as the class).
 *   4. `write()` runs a post-write lstat; on ENOENT it commented "File wasn't
 *      written - that's fine" and returned `true`, so a write whose own
 *      verification could not see the target reported success.
 *   5. `_walkRel()` swallowed every readdir failure, so `snapshot()` silently
 *      omitted an unreadable subtree and still answered `{files:n}` (and a
 *      restore treated that subtree as extra and deleted it).
 *
 * Which pins discriminate (fail on the pre-fix files): T1, T3, T4, T5, T6.
 * T2 and C1-C3 are controls and pass in BOTH trees.
 *
 * Run: node tests/audit-round70-storagewrite.test.js
 */

'use strict';

process.env.VANT_GATE_QUIET = '1';
process.env.VANT_BRAIN = '';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { StateStorage } = require(path.join(ROOT, 'lib', 'storage', 'state'));
const { FileStorage } = require(path.join(ROOT, 'lib', 'storage', 'file'));

const results = { passed: 0, failed: 0 };
function check(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function tempDir(tag) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r70-' + tag + '-'));
}

function tornState(tag) {
    const dir = tempDir(tag);
    const privatePath = path.join(dir, '.state.json');
    const publicPath = path.join(dir, 'public', '.state.json');
    fs.writeFileSync(privatePath, '{"version":1,"static":{"keep":"me"}');
    return { dir, privatePath, publicPath, store: new StateStorage({ privatePath, publicPath }) };
}

console.log('\n\ud83d\uddc3  ROUND 70 - STORAGE WRITE/READ VERDICTS\n');

// ---- StateStorage readers on a torn file ---------------------------------

check('R70-T1 getCurrent()/getStatic() on a torn file answer undefined, not a raw TypeError', () => {
    const t = tornState('state-read');
    assert(t.store.getStatus().corrupt === true, 'the torn file did not report corrupt');
    let current, statics;
    try {
        current = t.store.getCurrent('keep');
        statics = t.store.getStatic('keep');
    } catch (e) {
        throw new Error('a reader crashed with no code (' + (e && e.code) + '): ' + (e && e.message));
    }
    assert(current === undefined, 'getCurrent answered a value from a file it could not read: ' + JSON.stringify(current));
    assert(statics === undefined, 'getStatic answered a value from a file it could not read: ' + JSON.stringify(statics));
});

check('R70-T2 CONTROL: getTemp() on a torn file already answered undefined', () => {
    const t = tornState('state-temp');
    assert(t.store.getTemp('x') === undefined, 'getTemp invented a temp value for a torn file');
});

check('R70-T3 setTemp() on a torn file refuses E_STATE_CORRUPT instead of a raw TypeError', () => {
    const t = tornState('state-settemp');
    let threw = null;
    try { t.store.setTemp('x', 1); } catch (e) { threw = e; }
    assert(threw, 'setTemp accepted a temp value on a store it refused to read');
    assert(threw.code === 'E_STATE_CORRUPT', 'the refusal carried no typed code: ' + threw.code + ' / ' + threw.message);
});

check('C1 CONTROL: a valid state file round-trips through all three readers', () => {
    const dir = tempDir('state-ok');
    const privatePath = path.join(dir, '.state.json');
    const store = new StateStorage({ privatePath, publicPath: path.join(dir, 'public', '.state.json') });
    // Temp is in-process until the next save carries it into the file; set it
    // first, then let setCurrent's save persist the block.
    assert(store.setTemp('t', 7) === true, 'setTemp refused a healthy store');
    store.setCurrent('task', 'probe');
    store.setStatic('tier', 'v1');
    assert(store.getTemp('t') === 7, 'getTemp lost the temp value after a save carried it');
    const again = new StateStorage({ privatePath, publicPath: path.join(dir, 'public', '.state.json') });
    assert(again.getCurrent('task') === 'probe', 'getCurrent lost the value');
    assert(again.getStatic('tier') === 'v1', 'getStatic lost the value');
    // setTemp alone never saves; the next save carries the temp block into
    // the file (the module's `_refresh` documents that carry-over), so a
    // fresh instance reads it back. That is the contract, not a leak.
    assert(again.getTemp('t') === 7, 'the temp block did not survive the save that carried it');
});

// ---- FileStorage.readJson -------------------------------------------------

check('R70-T4 readJson() refuses a body that does not parse (corruption is not absence)', () => {
    const dir = tempDir('json-corrupt');
    fs.writeFileSync(path.join(dir, 'bad.json'), '{"a":');
    const store = new FileStorage({ basePath: dir });
    let threw = null, value;
    try { value = store.readJson('bad.json'); } catch (e) { threw = e; }
    assert(threw, 'readJson answered ' + JSON.stringify(value) + ' for a corrupt body (same answer as absent)');
    assert(threw.code === 'STORAGE_FORMAT_INVALID', 'the refusal carried no typed code: ' + threw.code);
});

check('C2 CONTROL: readJson() still answers null for an absent file and parses a valid one', () => {
    const dir = tempDir('json-ok');
    const store = new FileStorage({ basePath: dir });
    assert(store.readJson('absent.json') === null, 'an absent file no longer answers null');
    fs.writeFileSync(path.join(dir, 'ok.json'), JSON.stringify({ a: 1 }));
    const parsed = store.readJson('ok.json');
    assert(parsed && parsed.a === 1, 'a valid JSON file did not parse: ' + JSON.stringify(parsed));
});

// ---- write() post-write verification -------------------------------------

check('R70-T5 a write whose own verification sees ENOENT refuses instead of answering true', () => {
    const dir = tempDir('write-verify');
    const store = new FileStorage({ basePath: dir });
    const realLstat = fs.lstatSync;
    fs.lstatSync = function (p) {
        if (String(p).endsWith('gone.json')) {
            const e = new Error('ENOENT: simulated missing target');
            e.code = 'ENOENT';
            throw e;
        }
        return realLstat.apply(this, arguments);
    };
    let threw = null, value;
    try {
        value = store.write('gone.json', 'x');
    } catch (e) {
        threw = e;
    } finally {
        fs.lstatSync = realLstat;
    }
    assert(threw, 'write answered ' + JSON.stringify(value) + ' although its verification saw no file');
    assert(threw.code === 'STORAGE_ERROR', 'the refusal carried no typed code: ' + threw.code);
});

// ---- snapshot walk -------------------------------------------------------

check('R70-T6 snapshot() refuses when a subtree cannot be enumerated', () => {
    const dir = tempDir('walk');
    fs.writeFileSync(path.join(dir, 'one.txt'), 'one');
    fs.mkdirSync(path.join(dir, 'secure'));
    fs.writeFileSync(path.join(dir, 'secure', 'two.txt'), 'two');
    const store = new FileStorage({ basePath: dir });
    const realReaddir = fs.readdirSync;
    fs.readdirSync = function (p) {
        if (String(p).endsWith('secure')) {
            const e = new Error('EACCES: simulated unreadable directory');
            e.code = 'EACCES';
            throw e;
        }
        return realReaddir.apply(this, arguments);
    };
    let threw = null, value;
    try {
        value = store.snapshot('r70');
    } catch (e) {
        threw = e;
    } finally {
        fs.readdirSync = realReaddir;
    }
    assert(threw, 'snapshot answered ' + JSON.stringify(value) + ' while it could not enumerate a subtree');
    assert(threw.code === 'STORAGE_READ_DENIED', 'the refusal carried no typed code: ' + threw.code);
});

check('C3 CONTROL: a snapshot of a healthy tree still captures every file', () => {
    const dir = tempDir('walk-ok');
    fs.writeFileSync(path.join(dir, 'one.txt'), 'one');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'two.txt'), 'two');
    const store = new FileStorage({ basePath: dir });
    const snap = store.snapshot('r70-ok');
    assert(snap && snap.files === 2, 'the healthy snapshot did not capture both files: ' + JSON.stringify(snap));
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed ? 1 : 0);
