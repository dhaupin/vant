#!/usr/bin/env node
/**
 * (T1267-VANT-XJP6T) A head anchor written BEFORE any audit-head key existed
 * must be adopted by the process that introduces the key, not reported forged.
 *
 * THE SEQUENCE THIS PINS (both halves reproduced on a fresh checkout):
 *
 *   1. `vant qc` runs before `vant init`. The banner advertises the battery, and
 *      an audited write still writes the ledger AND its head anchor - with no
 *      MAC, because no VANT_AUDIT_HEAD_SECRET exists to sign with.
 *   2. `vant init` mints the key. From that moment `readHead()` MUST treat an
 *      unsigned anchor as a downgrade (otherwise an attacker could replace a
 *      signed head with a lower unsigned one and hide a tail cut), so the
 *      install answered `anchorForged: true`:
 *        - `verify().valid` false, `brokenTotal` 0 (every row digest still
 *          matched - the reported reason was simply the wrong one),
 *        - doctor `audit-chain` FAIL (critical) on a healthy trail,
 *        - `init --reanchor-audit-head` refused, because it proves an old head
 *          by its old MAC and this one has none.
 *
 * PRE-FIX DISCRIMINATION: A3/A4/A6/A7 fail on the pre-fix tree (adoptKeylessHead
 * does not exist -> "not a function"; the CLI pin finds no `mac` on the head
 * after init). A1/A2 are the pre-fix SHAPE assertions, so they pass both ways by
 * design and are controls: they prove the trap is real rather than that the fix
 * works. A8-A12 are the fail-closed controls: a FORGED (wrong-MAC) anchor, a
 * CUT anchor and a ledger that does not verify are still refused, and adoption
 * is a no-op without a dedicated key.
 *
 * Run: node tests/audit-anchor-keyless-adopt.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratchBrain = require('./scratch-brain').scratchBrain('t1265audit' + Date.now().toString(36));
const { spawnCollect } = require('./_child');

// A dedicated key that is NOT the token secret (ADR 0007 key separation).
const DEDICATED = 't1265-dedicated-audit-head-key-0123456789';
const TOKEN = 't1265-token-secret-0123456789abcdef';

let pass = 0;
let fail = 0;
const failures = [];

async function pin(name, fn) {
    try {
        await fn();
        pass++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        fail++;
        failures.push(name);
        console.log('  \u2717 ' + name + '\n      ' + (e && e.message ? String(e.message).split('\n')[0] : e));
    }
}

/** Read the audit module fresh (it caches the model root per VANT_BRAIN). */
function auditMod() {
    return require(path.join(ROOT, 'lib', 'audit'));
}

/** No audit-head key at all: exactly the state a fresh checkout is in. */
function noKeys() {
    delete process.env.VANT_AUDIT_HEAD_SECRET;
    delete process.env.VANT_TOKEN_SECRET;
    delete process.env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED;
}

/** The key exists from here on: exactly the state after `vant init` minted it. */
function withDedicatedKey() {
    process.env.VANT_AUDIT_HEAD_SECRET = DEDICATED;
    process.env.VANT_TOKEN_SECRET = TOKEN;
}

/** Drop any ledger/head this brain carries so each phase starts clean. */
function resetTrail() {
    const audit = auditMod();
    try { audit.clear(); } catch (e) { /* a fresh brain has nothing to clear */ }
}

function headFile() {
    return path.join(ROOT, 'models', 'private', scratchBrain, '.audit-head.json');
}

function readHeadRaw() {
    const file = headFile();
    if (!fs.existsSync(file)) return null;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function writeHeadRaw(rec) {
    fs.writeFileSync(headFile(), JSON.stringify(rec, null, 2), { mode: 0o600 });
}

/**
 * `vant doctor --json` in a fixture tree. doctor exits non-zero when any row
 * fails, and spawnCollect rejects on a non-zero exit, so read the captured
 * stdout from the rejection too - a failing row is the answer we are grading.
 */
async function doctorJson(tree, env) {
    // The DISPATCHER, not bin/doctor.js: `bin/vant.js` is what loads `.env` for
    // every verb except init, so `vant doctor` is the path that sees the minted
    // audit-head key. Running the bin directly measures a keyless process and
    // would report the anchor as merely "unverifiable".
    //
    // `env` must be a COMPLETE environment. Merging process.env here reintroduces
    // whatever the suite deleted from it, so a fake key set by an earlier pin
    // would override the fixture's .env and the MAC check would fail for the
    // harness's reason.
    const argv = [path.join(tree, 'bin', 'vant.js'), 'doctor', '--json'];
    const options = { cwd: tree, env, timeoutMs: 120000, label: 'vant doctor --json' };
    let out;
    try {
        out = (await spawnCollect(process.execPath, argv, options)).stdout;
    } catch (e) {
        if (e && typeof e.stdout === 'string' && e.stdout.trim()) out = e.stdout;
        else throw e;
    }
    return JSON.parse(out);
}

(async () => {
    // ---------------------------------------------------------------- setup ---
    noKeys();
    resetTrail();

    // ------------------------------------------------- A1/A2: the trap shape ---
    await pin('A1 an audited write with no audit-head key writes the head without a MAC', async () => {
        const audit = auditMod();
        audit.log('t1265_probe', { note: 'a write before any key exists' });
        const rec = readHeadRaw();
        assert(rec, 'no head anchor was written at all');
        assert(!rec.mac || rec.mac === '', 'the head carried a MAC although no key was configured: ' + JSON.stringify(rec.mac));
        assert(audit.verify().valid === true, 'a keyless trail must verify while it is still the current posture');
    });

    await pin('A2 minting the key turns that keyless anchor into anchorForged (the reported defect)', async () => {
        withDedicatedKey();
        const audit = auditMod();
        const head = audit.readHead();
        assert(head && head.verified === false, 'readHead did not report the unsigned anchor as unverified');
        const v = audit.verify();
        assert(v.valid === false, 'verify() accepted an unsigned anchor under a configured key');
        assert(v.anchorForged === true, 'verify() did not name anchorForged');
        assert(v.brokenTotal === 0, 'a row digest was actually broken, so this fixture is not testing the anchor: ' + v.brokenTotal);
        assert(v.entries > 0, 'the ledger lost its rows');
    });

    // ------------------------------------- A3/A4: adoption is reachable now ---
    await pin('A3 adoptKeylessHead adopts an anchor that carries no MAC at all', async () => {
        const audit = auditMod();
        assert(typeof audit.adoptKeylessHead === 'function', 'audit.adoptKeylessHead is not exported');
        const res = audit.adoptKeylessHead();
        assert(res && res.adopted === true, 'adoption was refused: ' + JSON.stringify(res));
        const rec = readHeadRaw();
        assert(rec && typeof rec.mac === 'string' && rec.mac.length > 0, 'the head was not re-written with a MAC');
    });

    await pin('A4 after adoption the trail verifies, the head verifies, and nothing is called tampered', async () => {
        const audit = auditMod();
        const v = audit.verify();
        assert(v.valid === true, 'verify() still fails after adoption: ' + JSON.stringify({ reason: v.reason, broken: v.brokenTotal, forged: v.anchorForged }));
        assert(v.anchorForged === false, 'the anchor is still forged after adoption');
        assert(audit.readHead().verified === true, 'readHead does not verify the adopted anchor under the dedicated key');
        assert(audit.tamperStatus().tampered === false, 'adoption recorded a false tamper alarm');
    });

    await pin('A5 adoption is idempotent and never rewrites a signed anchor', async () => {
        const audit = auditMod();
        const before = fs.readFileSync(headFile(), 'utf8');
        const res = audit.adoptKeylessHead();
        assert(res && res.adopted === false, 'a signed anchor was adopted again');
        assert(fs.readFileSync(headFile(), 'utf8') === before, 'the signed anchor bytes changed');
    });

    // ------------------------------------------- A6/A7: the exact CLI sequence ---
    // A repo-shaped fixture with a ledger and a keyless head, then the REAL
    // `vant init --yes`, then the REAL doctor audit-chain check.
    const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-t1265-'));
    const TREE = path.join(TMP, 'install');
    for (const dir of ['bin', 'lib']) fs.cpSync(path.join(ROOT, dir), path.join(TREE, dir), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(TREE, 'package.json'));
    try { fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(TREE, 'node_modules'), 'dir'); } catch (e) { /* best effort */ }

    const treeEnv = {
        VANT_BRAIN: 'fixture',
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1',
        VANT_ALLOW_SCRATCH_BRAIN: '1'
    };
    // A child env with NO audit-head key at all. Setting the variable to '' is
    // not the same thing: an explicitly empty key is INVALID (fail-closed) and
    // every anchor write refuses, so the key has to be absent.
    const keylessEnv = Object.assign({}, process.env, treeEnv);
    delete keylessEnv.VANT_AUDIT_HEAD_SECRET;
    delete keylessEnv.VANT_TOKEN_SECRET;
    delete keylessEnv.VANT_AUDIT_HEAD_REQUIRE_DEDICATED;

    // The audited write `vant qc` performs, with no key present (the fixture has
    // no .env and the child env carries no secrets).
    let seed = null;
    let seedErr = null;
    try {
        seed = await spawnCollect(process.execPath, ['-e', [
            "const a = require('./lib/audit');",
            "a.log('t1265_qc_like_write', { note: 'a write before init' });",
            "const h = a.readHead();",
            "process.stdout.write(JSON.stringify({ mac: !!h && h.verified }));"
        ].join('')], { cwd: TREE, env: keylessEnv, timeoutMs: 60000, label: 'seed keyless trail' });
    } catch (e) { seedErr = e; }
    const treeHead = path.join(TREE, 'models', 'private', 'fixture', '.audit-head.json');
    const treeLedger = path.join(TREE, 'models', 'private', 'fixture', '.audit.json');

    await pin('A6 the fixture really holds a keyless head (the pre-init state)', async () => {
        assert(!seedErr, 'the seeded keyless write failed: ' + (seedErr && (seedErr.stderr || seedErr.message)));
        assert(fs.existsSync(treeLedger), 'the seeded write did not create a ledger');
        assert(fs.existsSync(treeHead), 'the seeded write did not create a head anchor');
        const rec = JSON.parse(fs.readFileSync(treeHead, 'utf8'));
        assert(!rec.mac, 'the fixture head already carries a MAC, so it cannot test the migration');
        assert(seed && /mac/.test(seed.stdout || ''), 'seed child produced no answer: ' + JSON.stringify(seed).slice(0, 200));
    });

    await pin('A7 the real `vant init --yes` adopts that keyless anchor, so doctor has nothing to flag', async () => {
        await spawnCollect(process.execPath, [path.join(TREE, 'bin', 'init.js'), '--yes'], {
            cwd: TREE,
            env: keylessEnv,
            timeoutMs: 120000,
            label: 'vant init --yes'
        });
        // The head now has to verify under the key init minted. Read it through
        // the store (`.env` loaded) rather than the raw file: init also turns
        // encryption at rest on, so the trail is sealed and the bytes on disk are
        // a `vant-enc:v1:` envelope, not JSON.
        const headOut = await spawnCollect(process.execPath, ['-e', [
            "require('./lib/primitives').loadEnvFile();",
            "const a = require('./lib/audit');",
            "const h = a.readHead();",
            "process.stdout.write(JSON.stringify({ verified: !!(h && h.verified === true), seq: h && h.seq, valid: a.verify().valid }));"
        ].join('')], { cwd: TREE, env: keylessEnv, timeoutMs: 60000, label: 'read adopted head' });
        const head = JSON.parse(headOut.stdout);
        assert(head.verified === true, 'after init the head still does not verify under the minted key: ' + headOut.stdout);
        assert(head.valid === true, 'after init verify() still fails: ' + headOut.stdout);

        const doctor = await doctorJson(TREE, keylessEnv);
        const rows = doctor.rows || [];
        const chain = rows.find((r) => r && r.id === 'audit-chain');
        const anchor = rows.find((r) => r && r.id === 'audit-anchor');
        assert(chain, 'doctor --json did not report an audit-chain row: ' + JSON.stringify(doctor).slice(0, 300));
        assert(chain.status === 'ok', 'audit-chain is ' + chain.status + ': ' + chain.detail);
        assert(anchor && anchor.status === 'ok', 'audit-anchor is ' + (anchor && anchor.status) + ': ' + (anchor && anchor.detail));
    });

    // ------------------------------------------- A8-A12: still fail closed ---
    await pin('A8 a FORGED anchor (a MAC that does not verify) is never adopted', async () => {
        noKeys();
        resetTrail();
        auditMod().log('t1265_forged', { note: 'seed' });
        withDedicatedKey();
        const rec = readHeadRaw();
        rec.mac = 'f'.repeat(64); // signed-looking, wrong key
        writeHeadRaw(rec);
        const res = auditMod().adoptKeylessHead();
        assert(res && res.adopted === false, 'a forged anchor was adopted');
        assert(auditMod().readHead().verified === false, 'the forged anchor now verifies');
    });

    await pin('A9 a CUT (the anchor names a head the ledger no longer has) is never adopted', async () => {
        noKeys();
        resetTrail();
        const audit = auditMod();
        audit.log('t1265_cut_a', { n: 1 });
        audit.log('t1265_cut_b', { n: 2 });
        const rec = readHeadRaw();
        // Delete the newest row and leave the keyless anchor pointing past it.
        const ledgerPath = path.join(ROOT, 'models', 'private', scratchBrain, '.audit.json');
        const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
        ledger.entries = ledger.entries.slice(0, -1);
        fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), { mode: 0o600 });
        withDedicatedKey();
        const res = auditMod().adoptKeylessHead();
        assert(res && res.adopted === false, 'adoption blessed a trail whose head is ahead of the ledger');
        assert(/match|cut|ledger/i.test(String(res.reason)), 'the refusal did not name the mismatch: ' + JSON.stringify(res));
        assert(rec.seq > (ledger.entries[ledger.entries.length - 1] || {}).seq, 'fixture did not actually cut a row');
    });

    await pin('A10 a ledger that does not verify is never adopted', async () => {
        noKeys();
        resetTrail();
        const audit = auditMod();
        audit.log('t1265_bad_a', { n: 1 });
        audit.log('t1265_bad_b', { n: 2 });
        const ledgerPath = path.join(ROOT, 'models', 'private', scratchBrain, '.audit.json');
        const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
        ledger.entries[0].data = { n: 999 }; // digest no longer matches
        fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), { mode: 0o600 });
        withDedicatedKey();
        const res = auditMod().adoptKeylessHead();
        assert(res && res.adopted === false, 'adoption blessed a ledger whose rows do not verify');
    });

    await pin('A11 adoption is a no-op without a dedicated audit-head key', async () => {
        noKeys();
        resetTrail();
        auditMod().log('t1265_nokey', { n: 1 });
        const before = fs.readFileSync(headFile(), 'utf8');
        const res = auditMod().adoptKeylessHead();
        assert(res && res.adopted === false, 'adoption ran with no key configured');
        assert(fs.readFileSync(headFile(), 'utf8') === before, 'the head changed without a key');
    });

    await pin('A12 reanchorHead keeps refusing a keyless anchor (the explicit verb stays strict)', async () => {
        noKeys();
        resetTrail();
        auditMod().log('t1265_strict', { n: 1 });
        withDedicatedKey();
        let err = null;
        try { auditMod().reanchorHead(); } catch (e) { err = e; }
        assert(err, 'reanchorHead blessed a keyless anchor on its own');
        assert(/no MAC|forged/i.test(String(err.message)), 'the refusal does not explain the keyless anchor: ' + err.message);
    });

    // ----------------------------------------------------------------- report ---
    process.env.VANT_AUDIT_HEAD_SECRET = process.env.VANT_AUDIT_HEAD_SECRET || '';
    delete process.env.VANT_AUDIT_HEAD_SECRET;
    delete process.env.VANT_TOKEN_SECRET;
    fs.rmSync(TMP, { recursive: true, force: true });

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    if (fail) console.log('Failed pins: ' + failures.join('; '));
    process.exitCode = fail ? 1 : 0;
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exitCode = 1;
});
