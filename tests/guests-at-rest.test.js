#!/usr/bin/env node
/**
 * The guests ledger obeys the at-rest posture it is graded by (vant#902).
 *
 * MEASURED on a packed 0.8.6 install, following the documented first run
 * (`vant init --yes` -> `vant headless` -> `vant doctor`):
 *
 *   ✗ brain-at-rest [high] encryption is on but an at-rest file is still
 *     plaintext: models/private/vant/.guests.json (the migration has not run)
 *     remedy: run brain.migrateAtRest() ... see docs/security/encryption.md
 *
 * The install was healthy; the guests ledger was not. `lib/guests.js` wrote it
 * with raw fs under `encrypt=required` (mode 0644, plaintext), while the
 * module's own header calls the file "the .audit.json precedent" - and
 * `.audit.json` IS sealed. Both halves of the printed remedy were also
 * unreachable, and one was worse than unreachable: `brain.migrateAtRest()`
 * sealed the ledger into a shape the raw reader called CORRUPT, so following
 * the remedy took every guest operation down with `E_GUESTS_LEDGER_CORRUPT`.
 *
 * WHAT THIS SUITE GRADES:
 *   G1  an encryption-on write lands SEALED and mode 0600
 *   G2  the roster round-trips through the sealed file (fresh process)
 *   G3  the printed remedy (migrateAtRest) seals a plaintext ledger and guests
 *       still read it - the regression this pass fixes
 *   G4  a gzip-inside-seal ledger reads (the store's compress-then-encrypt)
 *   G5  a legacy plaintext ledger still reads, and the next write seals it
 *   G6  a corrupt ledger still refuses typed (over-reach control)
 *   G7  doctor grades a fixture tree by what is on disk, both directions
 *
 * G1/G3/G4 fail against the pre-fix `lib/guests.js`; G2/G5/G6/G7 are the
 * controls (a fix that over-tightened the read would fail G5, and one that
 * stopped doctor sampling would fail G7's plaintext half).
 *
 * Run: node tests/guests-at-rest.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { scratchBrain } = require('./scratch-brain');
const guests = require(path.join(ROOT, 'lib', 'guests.js'));
const brain = require(path.join(ROOT, 'lib', 'brain.js'));
const doctor = require(path.join(ROOT, 'lib', 'doctor-security.js'));
const shared = require(path.join(ROOT, 'lib', 'storage', 'shared.js'));

const SUITE = 'gst-rest-' + process.pid.toString(36);
const KEY = 'guests-at-rest-key-902';
const results = { passed: 0, failed: 0 };
const tempDirs = [];

function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function setPosture(on) {
    if (on) {
        process.env.VANT_STORAGE_ENCRYPT = 'required';
        process.env.VANT_STORAGE_KEY = KEY;
    } else {
        delete process.env.VANT_STORAGE_ENCRYPT;
        delete process.env.VANT_STORAGE_KEY;
    }
}

const brainDir = (name) => path.join(ROOT, 'models', 'private', name);
const ledgerFile = (name) => path.join(brainDir(name), '.guests.json');

function freshBrain(tag) {
    setPosture(true);
    return scratchBrain(SUITE + '-' + tag);
}

/** Answer from a FRESH process: the door reads a ledger it never cached. */
function guestsInChild(brainName, expr) {
    const script = [
        'const guests = require(' + JSON.stringify(path.join(ROOT, 'lib', 'guests.js')) + ');',
        'let out;',
        'try { out = (' + expr + ')(guests); } catch (e) { out = { __code: (e && e.code) || "threw" }; }',
        'process.stdout.write("RESULT:" + JSON.stringify(out === undefined ? null : out));'
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, { VANT_BRAIN: brainName, VANT_GATE_STRICT: '0' })
    });
    const out = String(r.stdout || '');
    const marker = out.lastIndexOf('RESULT:');
    assert.ok(marker >= 0, 'child produced no result (status ' + r.status + '): '
        + (out + String(r.stderr || '')).slice(-300));
    return JSON.parse(out.slice(marker + 'RESULT:'.length));
}

// ------------------------------------------------------------------- G1 ---
pin('G1 an encryption-on write lands sealed, mode 0600', () => {
    const b = freshBrain('g1');
    const issued = guests.issue('g1-guest', { role: 'human', brain: b });
    assert.ok(issued && issued.token, 'issue returned no token');
    const raw = fs.readFileSync(ledgerFile(b), 'utf8');
    assert.ok(raw.startsWith(shared.BRAIN_SEAL_PREFIX),
        'the ledger is not sealed: ' + JSON.stringify(raw.slice(0, 24)));
    assert.ok(!/"tokenHash"/.test(raw), 'the roster is readable in the clear');
    const mode = fs.statSync(ledgerFile(b)).mode & 0o777;
    assert.strictEqual(mode.toString(8), '600', 'ledger mode is ' + mode.toString(8) + ', expected 600');
});

// ------------------------------------------------------------------- G2 ---
pin('G2 the roster round-trips through the sealed file', () => {
    const b = freshBrain('g2');
    const issued = guests.issue('g2-guest', { role: 'agent', brain: b });
    const rows = guestsInChild(b, 'g => g.list()');
    assert.strictEqual(rows.length, 1, 'the sealed ledger did not list its guest');
    assert.strictEqual(rows[0].name, 'g2-guest');
    assert.strictEqual(rows[0].role, 'agent');
    const seen = guestsInChild(b, 'g => g.verify(' + JSON.stringify(issued.token) + ')');
    assert.ok(seen && seen.guest && seen.guest.id === rows[0].id,
        'a sealed ledger could not authenticate the token it issued');
});

// ------------------------------------------------------------------- G3 ---
pin('G3 the printed remedy seals the ledger and guests still read it', () => {
    const b = freshBrain('g3');
    setPosture(false); // the 0.8.6 shape: plaintext roster
    guests.issue('g3-legacy', { role: 'human', brain: b });
    const plain = fs.readFileSync(ledgerFile(b), 'utf8');
    assert.ok(!plain.startsWith(shared.BRAIN_SEAL_PREFIX), 'the fixture is not plaintext');
    assert.ok(/"tokenHash"/.test(plain), 'the fixture does not look like a roster');

    setPosture(true);
    const report = brain.migrateAtRest({ root: brainDir(b) });
    assert.strictEqual(report.ok, true, 'migrateAtRest refused: ' + JSON.stringify(report.errors));
    assert.ok(fs.readFileSync(ledgerFile(b), 'utf8').startsWith(shared.BRAIN_SEAL_PREFIX),
        'the remedy did not seal the ledger');

    const rows = guestsInChild(b, 'g => g.list()');
    assert.ok(Array.isArray(rows),
        'the sealed ledger is unreadable (pre-fix: E_GUESTS_LEDGER_CORRUPT) - got ' + JSON.stringify(rows));
    assert.strictEqual(rows.length, 1, 'the roster did not survive the migration');
    assert.strictEqual(rows[0].name, 'g3-legacy');
});

// ------------------------------------------------------------------- G4 ---
pin('G4 a gzip-inside-seal ledger reads', () => {
    const b = freshBrain('g4');
    const ledger = {
        brain: b,
        guests: [{
            id: 'g4id', name: 'g4-guest', role: 'human', scopeOwner: null, trustLevel: 'medium',
            tools: null, tokenHash: 'a'.repeat(64), createdAt: Date.now(),
            expiresAt: null, lastSeenAt: null, revokedAt: null, brain: b
        }],
        pendingPairing: null
    };
    const gz = shared.BRAIN_GZIP_PREFIX
        + require('zlib').gzipSync(Buffer.from(JSON.stringify(ledger), 'utf8')).toString('base64');
    fs.writeFileSync(ledgerFile(b), shared.sealBrainContent(gz, KEY), { mode: 0o600 });
    const rows = guestsInChild(b, 'g => g.list()');
    assert.ok(Array.isArray(rows), 'a compressed sealed ledger was refused: ' + JSON.stringify(rows));
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].id, 'g4id');
});

// ------------------------------------------------------------------- G5 ---
pin('G5 a legacy plaintext ledger still reads, and the next write seals it', () => {
    const b = freshBrain('g5');
    setPosture(false);
    guests.issue('g5-legacy', { role: 'human', brain: b });
    setPosture(true); // encryption turned on, migration not run yet
    const before = guestsInChild(b, 'g => g.list()');
    assert.ok(Array.isArray(before) && before.length === 1,
        'a legacy plaintext roster must stay readable - got ' + JSON.stringify(before));

    const issued = guests.issue('g5-second', { role: 'human', brain: b });
    assert.ok(issued && issued.token, 'issue refused on a legacy ledger');
    assert.ok(fs.readFileSync(ledgerFile(b), 'utf8').startsWith(shared.BRAIN_SEAL_PREFIX),
        'the write did not heal the plaintext ledger');
    assert.strictEqual(guestsInChild(b, 'g => g.list()').length, 2, 'the healed ledger lost a row');
});

// ------------------------------------------------------------------- G6 ---
pin('G6 a corrupt ledger still refuses typed', () => {
    const b = freshBrain('g6');
    fs.writeFileSync(ledgerFile(b), '{ not a ledger', { mode: 0o600 });
    const out = guestsInChild(b, 'g => g.list()');
    assert.ok(out && out.__code === 'E_GUESTS_LEDGER_CORRUPT',
        'a corrupt ledger must still refuse typed - got ' + JSON.stringify(out));
});

// ------------------------------------------------------------------- G7 ---
function atRestRow(cwd) {
    const rows = doctor.evaluate(doctor.collect({ cwd }));
    return rows.find((r) => r && r.id === 'brain-at-rest')
        || { status: 'missing', detail: 'no brain-at-rest row' };
}

function fixtureTree(sealed) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-gst-doctor-'));
    tempDirs.push(dir);
    const bdir = path.join(dir, 'models', 'private', 'vant');
    fs.mkdirSync(bdir, { recursive: true });
    const body = JSON.stringify({ brain: 'vant', guests: [], pendingPairing: null }, null, 2);
    fs.writeFileSync(path.join(bdir, '.guests.json'),
        sealed ? shared.sealBrainContent(body, KEY) : body, { mode: 0o600 });
    return dir;
}

pin('G7 doctor grades the tree by what is on disk (both directions)', () => {
    setPosture(true);
    const okRow = atRestRow(fixtureTree(true));
    assert.strictEqual(okRow.status, 'ok',
        'a sealed-only tree must read ok - got ' + okRow.status + ': ' + okRow.detail);
    const badRow = atRestRow(fixtureTree(false));
    assert.strictEqual(badRow.status, 'fail',
        'a plaintext at-rest file must still fail - got ' + badRow.status);
});

// ------------------------------------------------------------------ end ---
for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
}
console.log('\n=== ' + SUITE + ' guests at-rest pins: ' + results.passed + ' passed, '
    + results.failed + ' failed ===');
process.exit(results.failed ? 1 : 0);
