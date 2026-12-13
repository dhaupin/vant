#!/usr/bin/env node
/**
 * Data subject access (vant#668, lane legal)
 *
 * THE GAP, measured before this file: no command found what a brain holds about
 * one person, no command exported it, and no delete produced a receipt anyone
 * could check. `lib/erasure.js` (vant#667) erases the files an operator NAMES,
 * so the search was still the operator's memory.
 *
 * THE RULE under test (docs/legal/subject-access.md): an export names all four
 * categories with a count each and contains ONLY the subject's rows; a delete
 * runs through the eraser (receipt first, tombstone last); the receipt verifies
 * offline from its bytes plus the key; a delete without a key is refused before
 * anything leaves.
 *
 * DISCRIMINATION, stated honestly: `lib/subject.js` is new, so a pre-fix tree
 * fails every pin with a missing command, which is not a behavioural proof. The
 * pin that discriminates INSIDE the new code is X3: a sibling subject's file and
 * rows must stay out of the export. MEASURED by making `_names()` always answer
 * true - X3 fails alone while X1, X2, X4-X10 hold. The receipt pins (X7, X8) are
 * measured by flipping one byte and by deleting the signature.
 *
 * Every pin runs in its own temp cwd with its own `models/` tree, so the measure
 * never reads or writes the operator's brain.
 *
 * Run: node tests/subject-access.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const KEY = 'subject-export-test-key';
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

let passed = 0;
let failed = 0;
const failures = [];

function report(name, ok, detail) {
    if (ok) { passed++; console.log('  \u2713 ' + name); }
    else {
        failed++;
        failures.push(name + ': ' + (detail === undefined ? 'assertion failed' : detail));
        console.log('  \u2717 ' + name + (detail === undefined ? '' : ': ' + detail));
    }
}

function assert(cond, detail) { if (!cond) throw new Error(detail || 'assertion failed'); }
function eq(a, b, detail) { if (a !== b) throw new Error((detail || 'not equal') + ' (got ' + JSON.stringify(a) + ')'); }

async function check(name, fn) {
    try { await fn(); report(name, true); } catch (e) { report(name, false, e && e.message ? e.message : String(e)); }
}

function buildTree() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-subject-'));
    const brain = path.join(root, 'models', 'private', 'demo');
    fs.mkdirSync(path.join(brain, 'state'), { recursive: true });
    fs.writeFileSync(path.join(brain, 'alice.md'),
        '# Alice\n\nWho: ' + ALICE + '\nThe therapist is on Thursdays.\n');
    fs.writeFileSync(path.join(brain, 'bob.md'),
        '# Bob\n\nWho: ' + BOB + '\nThe therapist is on Mondays.\n');
    fs.writeFileSync(path.join(brain, 'state', 'traveler-ledger.json'), JSON.stringify([
        { id: 't-1', subject: ALICE, note: 'landed in mesh-a' },
        { id: 't-2', subject: BOB, note: 'landed in mesh-b' }
    ], null, 2));
    fs.writeFileSync(path.join(brain, 'state', 'msg-conversations.json'), JSON.stringify([
        { id: 'm-1', from: ALICE, text: 'hello' },
        { id: 'm-2', from: BOB, text: 'hi' }
    ], null, 2));
    fs.writeFileSync(path.join(root, 'models', '.audit.json'), JSON.stringify([
        { seq: 1, action: 'brain:write', data: { by: ALICE } },
        { seq: 2, action: 'brain:write', data: { by: BOB } }
    ], null, 2));
    return { root, brain };
}

function sh(args, world, extraEnv) {
    const res = cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'subject.js')].concat(args), {
        cwd: world.root,
        encoding: 'utf8',
        timeout: 30000,
        env: Object.assign({}, process.env, {
            VANT_BRAIN: 'demo',
            VANT_TOKEN_SECRET: KEY,
            VANT_ERASE_SALT: ''
        }, extraEnv || {})
    });
    return { code: res.status, out: res.stdout || '', err: res.stderr || '' };
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

(async () => {
    const subject = require(path.join(ROOT, 'lib', 'subject.js'));

    await check('X1 an export names all four categories with a count each', () => {
        const world = buildTree();
        const out = path.join(world.root, 'alice.json');
        const r = sh(['export', '--id', ALICE, '--out', out], world);
        eq(r.code, 0, 'export refused: ' + r.err);
        const data = readJson(out);
        eq(data.kind, 'subject-access-export', 'kind');
        eq(JSON.stringify(data.categories), JSON.stringify(['brain', 'audit', 'travelers', 'messages']), 'categories');
        for (const name of data.categories) {
            assert(typeof data.counts[name] === 'number', name + ' has no count');
        }
        eq(data.counts.brain, 1, 'brain files named by alice');
        eq(data.counts.audit, 1, 'audit rows naming alice');
        eq(data.counts.travelers, 1, 'traveler rows naming alice');
        eq(data.counts.messages, 1, 'message rows naming alice');
    });

    await check('X2 the export carries the subject rows, and hashes the subject in the header', () => {
        const world = buildTree();
        const out = path.join(world.root, 'alice.json');
        sh(['export', '--id', ALICE, '--out', out], world);
        const data = readJson(out);
        assert(data.brain[0].path === 'alice.md', 'brain path: ' + JSON.stringify(data.brain));
        assert(/^sha256:[0-9a-f]{64}$/.test(data.subjectRef), 'subjectRef is not a one-way reference');
        assert(data.subjectRef.indexOf(ALICE) === -1, 'the subject string reached the header');
        assert(data.audit[0].data.by === ALICE, 'the audit row did not carry the subject');
    });

    await check('X3 a sibling subject is NOT in the export (the discriminating pin)', () => {
        const world = buildTree();
        const out = path.join(world.root, 'alice.json');
        sh(['export', '--id', ALICE, '--out', out], world);
        const raw = fs.readFileSync(out, 'utf8');
        assert(raw.indexOf(BOB) === -1, 'a sibling subject appears in the export: ' + raw.slice(0, 200));
        assert(raw.indexOf('bob.md') === -1, 'a sibling file appears in the export');
        assert(raw.indexOf('t-2') === -1 && raw.indexOf('m-2') === -1, 'a sibling row id appears in the export');
    });

    await check('X4 an absent store is an empty category WITH a note, never dropped', () => {
        const world = buildTree();
        fs.rmSync(path.join(world.brain, 'state', 'msg-conversations.json'));
        const out = path.join(world.root, 'alice.json');
        sh(['export', '--id', ALICE, '--out', out], world);
        const data = readJson(out);
        eq(data.counts.messages, 0, 'messages has no count');
        assert(/absent/.test(String(data.notes.messages)), 'no note says the store was missing: ' + JSON.stringify(data.notes));
    });

    await check('X5 delete without --apply deletes nothing and lists the targets', () => {
        const world = buildTree();
        const r = sh(['delete', '--id', ALICE], world);
        eq(r.code, 0, 'plan refused: ' + r.err);
        assert(/PLAN/.test(r.out), 'no plan line: ' + r.out);
        assert(/alice\.md/.test(r.out), 'the plan does not name the target');
        assert(fs.existsSync(path.join(world.brain, 'alice.md')), 'a plan deleted the file');
    });

    await check('X6 delete --apply erases the subject and leaves the sibling alone', () => {
        const world = buildTree();
        const receiptFile = path.join(world.root, 'receipt.json');
        const r = sh(['delete', '--id', ALICE, '--apply', '--receipt', receiptFile], world);
        eq(r.code, 0, 'delete refused: ' + r.err + r.out);
        assert(!fs.existsSync(path.join(world.brain, 'alice.md')), 'alice.md survived the delete');
        assert(fs.existsSync(path.join(world.brain, 'bob.md')), 'the delete took the sibling file');
        assert(fs.existsSync(receiptFile), 'no receipt copy was written');
    });

    await check('X7 the receipt verifies offline, and a flipped count fails', () => {
        const world = buildTree();
        const receiptFile = path.join(world.root, 'receipt.json');
        sh(['delete', '--id', ALICE, '--apply', '--receipt', receiptFile], world);
        const receipt = readJson(receiptFile);
        const ok = subject.verifyReceipt(receipt, KEY);
        eq(ok.valid, true, 'a fresh receipt did not verify: ' + JSON.stringify(ok));
        eq(receipt.kind, 'subject-erasure-receipt', 'kind');
        assert(receipt.subjectRef.indexOf(ALICE) === -1, 'the receipt carries the subject in clear');
        const tampered = JSON.parse(JSON.stringify(receipt));
        tampered.counts.brain = 99;
        const bad = subject.verifyReceipt(tampered, KEY);
        eq(bad.valid, false, 'a flipped count still verified');
        eq(bad.code, 'E_SUBJECT_RECEIPT_BAD_SIGNATURE', 'the refusal does not name the signature');
        const wrongKey = subject.verifyReceipt(receipt, 'another-key');
        eq(wrongKey.valid, false, 'a receipt verified under the wrong key');
    });

    await check('X8 an unsigned receipt is refused by name, and the CLI verifies too', () => {
        const world = buildTree();
        const receiptFile = path.join(world.root, 'receipt.json');
        sh(['delete', '--id', ALICE, '--apply', '--receipt', receiptFile], world);
        const receipt = readJson(receiptFile);
        delete receipt.signature;
        const verdict = subject.verifyReceipt(receipt, KEY);
        eq(verdict.code, 'E_SUBJECT_RECEIPT_UNSIGNED', 'unsigned receipt verdict');
        const unsigned = path.join(world.root, 'unsigned.json');
        fs.writeFileSync(unsigned, JSON.stringify(receipt));
        const r = sh(['verify', '--receipt', unsigned], world);
        eq(r.code, 1, 'the CLI passed an unsigned receipt');
        assert(/E_SUBJECT_RECEIPT_UNSIGNED/.test(r.out + r.err), 'the CLI did not name the refusal: ' + r.out + r.err);
    });

    await check('X9 a missing --id is CANNOT MEASURE (exit 2), not a refusal', () => {
        const world = buildTree();
        const r = sh(['export'], world);
        eq(r.code, 2, 'exit code for a missing id');
        assert(/E_SUBJECT_ID/.test(r.err), 'the error does not name the missing id');
    });

    await check('X10 the tombstone is appended, and the erasure receipt is named', () => {
        const world = buildTree();
        const receiptFile = path.join(world.root, 'receipt.json');
        sh(['delete', '--id', ALICE, '--apply', '--receipt', receiptFile], world);
        const receipt = readJson(receiptFile);
        assert(receipt.tombstone && receipt.tombstone.seq >= 1, 'no tombstone on the receipt: ' + JSON.stringify(receipt.tombstone));
        assert(typeof receipt.eraseReceipt === 'string' && /legal\/erasures\//.test(receipt.eraseReceipt),
            'the erasure receipt is not named: ' + receipt.eraseReceipt);
        // The live ledger is <brain>/.audit.json (lib/audit.js _getLedgerFile).
        const ledger = readJson(path.join(world.brain, '.audit.json'));
        const rows = Array.isArray(ledger) ? ledger : (ledger.entries || ledger.rows || []);
        assert(rows.some((r) => r.action === 'legal:erase'), 'no legal:erase row in the ledger');
    });

    console.log('\n--- RESULTS ---\n');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failed);
    if (failures.length) for (const f of failures) console.log('    ' + f);
    process.exit(failed > 0 ? 1 : 0);
})();
