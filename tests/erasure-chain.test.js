#!/usr/bin/env node
/**
 * Right to erasure vs an immutable audit chain (vant#667, lane legal)
 *
 * THE CONFLICT: the brain holds personal data and the audit ledger is append-only
 * and hash-chained. `verify()` recomputes every row's digest from
 * {timestamp, action, data, seq, prev}, so editing or deleting a row breaks the
 * link and the head anchor on purpose. Erasure asks for deletion; evidence asks
 * for immutability.
 *
 * THE POLICY under test (docs/security/erasure.md):
 *   1. personal data lives in the brain and the brain is erasable
 *   2. audit rows carry references, not payloads  (the WRITER grades every
 *      payload now: E14 flips on the pre-fix tree; E12 is the census that says
 *      which writers go through the seam, and E15 pins the residual - a value
 *      that matches no credential shape still lands)
 *   3. an erasure TOMBSTONE is appended, naming the subject by a one-way
 *      reference and each erased file by its pre-erase digest
 * and the order law: NO RECEIPT, NO DELETE.
 *
 * DISCRIMINATION, stated honestly: lib/erasure.js is a NEW module, so on the
 * pre-fix tree every pin fails with a missing contract (the child exits on
 * TypeError), which is not a behavioural proof. The behavioural proof is the
 * tombstone seam. MEASURED by removing the single `audit.log('legal:erase',
 * ...)` call from lib/erasure.js and re-running this suite: E2, E3, E8, E9 and
 * E11 FAIL, while E1, E4, E5, E7, E10, E12, E13, E14 and E15 HOLD. So the
 * tombstone, the digest it carries and the receipt that names it are graded, and
 * the read-only, refusal and containment pins are graded independently of it.
 *
 * E14 is the second behavioural proof and it does NOT depend on lib/erasure.js:
 * it grades the ledger writer. Against the pre-fix tree (`10b3824e`) it FAILS
 * with the plaintext token still in the row, because `log()` wrote `data` whole.
 * It also carries the control for the one exception to the grade: an opaque
 * identifier (a chain name, an actor id) is restored, because masking it turned
 * a delegation row's evidence into `[REDACTED:high-entropy-token]`.
 * E12 (the one graded seam) and E15 (the residual) hold on both trees by design:
 * they are shape guards for the census, not behaviour flips.
 *
 * Every pin runs in its own temp cwd with its own `models/` tree, so the
 * measure never reads or writes the operator's brain.
 *
 * Run: node tests/erasure-chain.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };
const roots = [];

function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else {
        results.failed++;
        console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`);
    }
}

/** A fresh temp cwd with one brain: models/private/vant + models/state.json. */
function scenario(body) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-erase-'));
    roots.push(root);
    const brain = path.join(root, 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(brain, 'identity.md'), 'NAME: probe\nMODEL: pin\n');
    fs.writeFileSync(path.join(root, 'models', 'state.json'),
        JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    const file = path.join(root, 'scenario.js');
    fs.writeFileSync(file, [
        "const ROOT = " + JSON.stringify(ROOT) + ";",
        "const erasure = require(ROOT + '/lib/erasure');",
        "const audit = require(ROOT + '/lib/audit');",
        "const fs = require('fs');",
        "const path = require('path');",
        "const brain = path.join(process.cwd(), 'models', 'private', 'vant');",
        "const out = (x) => console.log('##' + JSON.stringify(x));",
        body,
        ''
    ].join('\n'));
    const run = cp.spawnSync(process.execPath, [file], {
        cwd: root,
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '', VANT_GATE_QUIET: '1' })
    });
    const lines = String(run.stdout || '').split('\n').filter((l) => l.startsWith('##'));
    let json = null;
    try { json = JSON.parse(lines[lines.length - 1].slice(2)); } catch (e) { json = null; }
    return { status: run.status, json, stdout: run.stdout, stderr: run.stderr };
}

function ledgerRows() {
    return "const rows = JSON.parse(fs.readFileSync(path.join(brain, '.audit.json'), 'utf8')).entries;";
}

const SUBJECT = 'alice@example.com';

try {
    // ---------------------------------------------------------------- E1 ---
    // The plan is read-only: no delete, no receipt, no ledger row.
    {
        const r = scenario([
            "fs.writeFileSync(path.join(brain, 'notes.md'), 'alice@example.com likes tea');",
            "audit.log('probe:row', { seeded: true });",
            "const before = fs.readFileSync(path.join(brain, '.audit.json'), 'utf8');",
            "const plan = erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: ['notes.md'] });",
            "const after = fs.readFileSync(path.join(brain, '.audit.json'), 'utf8');",
            "out({ applied: plan.applied, erased: plan.erased, receipt: plan.receipt,",
            "  stillThere: fs.existsSync(path.join(brain, 'notes.md')),",
            "  ledgerUnchanged: before === after,",
            "  refMode: plan.subjectRefMode, digest: plan.targets[0].sha256 });"
        ].join('\n'));
        const j = r.json || {};
        report('E1 the default is a plan: nothing deleted, no receipt, no ledger row',
            r.status === 0 && j.applied === false && j.erased === 0 && j.receipt === null
                && j.stillThere === true && j.ledgerUnchanged === true
                && /^sha256:[0-9a-f]{64}$/.test(String(j.digest)),
            JSON.stringify({ status: r.status, j, err: (r.stderr || '').trim().split('\n').pop() }));
    }

    // ---------------------------------------------------------------- E2 ---
    // Apply: the file goes, ONE tombstone arrives, the chain still verifies, and
    // the plaintext subject is nowhere in the ledger. A tombstone that carries
    // the data it records is a second copy.
    {
        const r = scenario([
            "fs.writeFileSync(path.join(brain, 'notes.md'), 'alice@example.com likes tea');",
            "audit.log('probe:row', { seeded: true });",
            "const res = erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: ['notes.md'], apply: true });",
            ledgerRows(),
            "const raw = fs.readFileSync(path.join(brain, '.audit.json'), 'utf8');",
            "const v = audit.verify();",
            "out({ erased: res.erased, recorded: res.recorded, phase: res.phase,",
            "  stillThere: fs.existsSync(path.join(brain, 'notes.md')),",
            "  tombstones: rows.filter((x) => x.action === 'legal:erase').length,",
            "  tombstoneRef: res.tombstone && res.tombstone.hash, refMatches: rows[rows.length - 1].hash === (res.tombstone || {}).hash,",
            "  plaintextInLedger: raw.indexOf(" + JSON.stringify(SUBJECT) + ") !== -1,",
            "  valid: v.valid, entries: v.entries, chainBroken: v.chain.brokenTotal, truncated: v.truncated });"
        ].join('\n'));
        const j = r.json || {};
        report('E2 apply erases the file, appends ONE tombstone, the chain verifies, no plaintext in the ledger',
            r.status === 0 && j.erased === 1 && j.recorded === true && j.phase === 'done'
                && j.stillThere === false && j.tombstones === 1 && j.refMatches === true
                && j.plaintextInLedger === false && j.valid === true && j.chainBroken === 0,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- E3 ---
    // The tombstone carries the pre-erase DIGEST, so a regulator can verify which
    // bytes were removed without keeping them.
    {
        const r = scenario([
            "const body = 'secret line about alice@example.com';",
            "fs.writeFileSync(path.join(brain, 'notes.md'), body);",
            "const res = erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: ['notes.md'], apply: true });",
            ledgerRows(),
            "const row = rows[rows.length - 1];",
            "out({ hasSha: /^sha256:[0-9a-f]{64}$/.test(String(row.data.targets[0].sha256)),",
            "  bytes: row.data.targets[0].bytes, wantBytes: Buffer.byteLength(body),",
            "  path: row.data.targets[0].path, bodyInRow: JSON.stringify(row).indexOf(body) !== -1,",
            "  receiptNamed: row.data.receipt, hasSubjectRef: /^sha256:[0-9a-f]{64}$/.test(String(row.data.subjectRef)) });"
        ].join('\n'));
        const j = r.json || {};
        report('E3 the tombstone names each erased file by its pre-erase digest, never its bytes',
            r.status === 0 && j.hasSha === true && j.bytes === j.wantBytes && j.path === 'notes.md'
                && j.bodyInRow === false && /^legal\/erasures\/erase-\d+\.json$/.test(String(j.receiptNamed))
                && j.hasSubjectRef === true,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- E4 ---
    // The evidence trail is never an erasure target. A request that names the
    // ledger must refuse, and nothing may be deleted while refusing.
    {
        const r = scenario([
            "audit.log('probe:row', { seeded: true });",
            "fs.writeFileSync(path.join(brain, 'notes.md'), 'x');",
            "let code = null;",
            "try { erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: ['.audit.json'], apply: true }); }",
            "catch (e) { code = e.code; }",
            "let code2 = null;",
            "try { erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: ['legal/erasures/erase-1.json'], apply: true }); }",
            "catch (e) { code2 = e.code; }",
            "out({ code, code2, ledgerThere: fs.existsSync(path.join(brain, '.audit.json')),",
            "  notesThere: fs.existsSync(path.join(brain, 'notes.md')) });"
        ].join('\n'));
        const j = r.json || {};
        report('E4 the ledger and the receipts are refused as targets (E_ERASE_EVIDENCE)',
            r.status === 0 && j.code === 'E_ERASE_EVIDENCE' && j.code2 === 'E_ERASE_EVIDENCE'
                && j.ledgerThere === true && j.notesThere === true,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- E5 ---
    // Containment: a traversal target and an absolute target both refuse, and a
    // refusal deletes nothing.
    {
        const r = scenario([
            "fs.writeFileSync(path.join(brain, 'notes.md'), 'x');",
            "fs.writeFileSync(path.join(process.cwd(), 'outside.md'), 'x');",
            "const codes = [];",
            "for (const f of ['../outside.md', path.join(process.cwd(), 'outside.md')]) {",
            "  try { erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: [f], apply: true }); codes.push(null); }",
            "  catch (e) { codes.push(e.code); }",
            "}",
            "out({ codes, outsideThere: fs.existsSync(path.join(process.cwd(), 'outside.md')),",
            "  notesThere: fs.existsSync(path.join(brain, 'notes.md')) });"
        ].join('\n'));
        const j = r.json || {};
        report('E5 a target that escapes the brain root refuses (E_ERASE_PATH) and deletes nothing',
            r.status === 0 && j.codes[0] === 'E_ERASE_PATH' && j.codes[1] === 'E_ERASE_PATH'
                && j.outsideThere === true && j.notesThere === true,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- E7 ---
    // NO RECEIPT, NO DELETE. With the receipt directory unwritable (`legal` is a
    // file), the erasure refuses and the data stays. This is the law the archive
    // prune follows, applied to the one deletion that is a legal promise.
    {
        const r = scenario([
            "fs.writeFileSync(path.join(brain, 'notes.md'), 'x');",
            "fs.writeFileSync(path.join(brain, 'legal'), 'not a directory');",
            "audit.log('probe:row', { seeded: true });",
            "const res = erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: ['notes.md'], apply: true });",
            ledgerRows(),
            "out({ refused: res.refused, erased: res.erased, receipt: res.receipt,",
            "  stillThere: fs.existsSync(path.join(brain, 'notes.md')),",
            "  reasons: String(res.receiptError || '').slice(0, 60),",
            "  tombstones: rows.filter((x) => x.action === 'legal:erase').length });"
        ].join('\n'));
        const j = r.json || {};
        report('E7 an unwritable receipt refuses the erasure: nothing deleted, nothing claimed',
            r.status === 0 && j.refused === 'receipt-unwritable' && j.erased === 0 && j.receipt === null
                && j.stillThere === true && j.tombstones === 0 && /ENOTDIR|EEXIST|EACCES|not a directory/.test(String(j.reasons)),
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- E8 ---
    // A target that is already gone is REPORTED, not fatal: an erasure request
    // proves nothing by failing because the file was erased last week.
    {
        const r = scenario([
            "fs.writeFileSync(path.join(brain, 'notes.md'), 'x');",
            "const res = erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: ['notes.md', 'gone.md'], apply: true });",
            "out({ erased: res.erased, missing: res.missing, failed: res.failed.length,",
            "  recorded: res.recorded, valid: res.chainAfter.valid });"
        ].join('\n'));
        const j = r.json || {};
        report('E8 a target that is already absent is reported as missing, not a failure',
            r.status === 0 && j.erased === 1 && j.missing === 1 && j.failed === 0 && j.recorded === true,
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- E9 ---
    // The receipt is the artefact an operator hands over: JSON, with the
    // tombstone's seq and hash, matching the ledger row exactly.
    {
        const r = scenario([
            "fs.writeFileSync(path.join(brain, 'notes.md'), 'x');",
            "const res = erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: ['notes.md'], apply: true });",
            ledgerRows(),
            "const rec = JSON.parse(fs.readFileSync(path.join(brain, res.receipt), 'utf8'));",
            "const row = rows[rows.length - 1];",
            "out({ kind: rec.kind, phase: rec.phase, subjectRef: rec.subjectRef,",
            "  sameRef: rec.subjectRef === row.data.subjectRef,",
            "  sameSeq: rec.tombstone.seq === row.seq, sameHash: rec.tombstone.hash === row.hash,",
            "  chainValid: rec.chain.after.valid, residual: /not silence/.test(String(rec.residual)),",
            "  targetsDigest: rec.targets[0].sha256 });"
        ].join('\n'));
        const j = r.json || {};
        report('E9 the receipt names the tombstone seq/hash that the ledger holds, and states the residual',
            r.status === 0 && j.kind === 'erasure-receipt' && j.phase === 'done'
                && j.sameRef === true && j.sameSeq === true && j.sameHash === true
                && j.chainValid === true && j.residual === true && /^sha256:/.test(String(j.targetsDigest)),
            JSON.stringify({ status: r.status, j }));
    }

    // --------------------------------------------------------------- E10 ---
    // The CLI: a dry run prints the plan, deletes nothing and exits 0.
    {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-erase-cli-'));
        roots.push(root);
        const brain = path.join(root, 'models', 'private', 'vant');
        fs.mkdirSync(brain, { recursive: true });
        fs.writeFileSync(path.join(brain, 'identity.md'), 'NAME: probe\n');
        fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
        fs.writeFileSync(path.join(brain, 'notes.md'), 'x');
        const env = Object.assign({}, process.env, { VANT_BRAIN: '', VANT_GATE_QUIET: '1' });
        const plan = cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'erase.js'), SUBJECT, '--file', 'notes.md', '--json'],
            { cwd: root, encoding: 'utf8', timeout: 120000, env });
        let pj = null;
        try { pj = JSON.parse(plan.stdout); } catch (e) { pj = null; }
        report('E10 `vant erase <subject> --file` is a dry run: plan printed, file kept, exit 0',
            plan.status === 0 && pj && pj.applied === false && pj.erased === 0
                && fs.existsSync(path.join(brain, 'notes.md')) && pj.targets[0].path === 'notes.md',
            JSON.stringify({ status: plan.status, out: String(plan.stdout || '').slice(0, 200), err: String(plan.stderr || '').slice(-200) }));
    }

    // --------------------------------------------------------------- E11 ---
    // The CLI with --apply: the file goes, the receipt path is printed, exit 0.
    {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-erase-cli-'));
        roots.push(root);
        const brain = path.join(root, 'models', 'private', 'vant');
        fs.mkdirSync(brain, { recursive: true });
        fs.writeFileSync(path.join(brain, 'identity.md'), 'NAME: probe\n');
        fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
        fs.writeFileSync(path.join(brain, 'notes.md'), 'x');
        const env = Object.assign({}, process.env, { VANT_BRAIN: '', VANT_GATE_QUIET: '1' });
        const run = cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'erase.js'), SUBJECT, '--file', 'notes.md', '--apply', '--json'],
            { cwd: root, encoding: 'utf8', timeout: 120000, env });
        let j = null;
        try { j = JSON.parse(run.stdout); } catch (e) { j = null; }
        report('E11 `vant erase ... --apply` erases, prints a receipt, and the chain still verifies',
            run.status === 0 && j && j.applied === true && j.erased === 1 && j.recorded === true
                && j.chainAfter.valid === true && !!j.tombstone && !fs.existsSync(path.join(brain, 'notes.md')),
            JSON.stringify({ status: run.status, out: String(run.stdout || '').slice(0, 200), err: String(run.stderr || '').slice(-300) }));
    }

    // --------------------------------------------------------------- E12 ---
    // THE CENSUS. Acceptance item 2 asks that audit rows carry references, not
    // personal payloads. What is TRUE now, and what this pin grades:
    //
    //   - every row passes ONE grading function, `_gradePayload` in
    //     `lib/audit.js`, which redacts the payload before the digest covers it
    //     (E14 is the behavioural half). Both row writers - `log()` and `batch()`
    //     - call it, so a module that appends a row inherits the grade.
    //   - nothing else writes the ledger. This scan is the check: if a second
    //     writer ever appears, the rows it appends are ungraded and this pin says
    //     where.
    //   - the inventory of payload writers is PRINTED for a human reader. It is
    //     not compared to a recorded list: that list would be a ratchet on other
    //     lanes' edits, and the property that matters (one graded seam) is what
    //     is asserted instead.
    //
    // The residual is stated, not hidden: redaction is shape-based over
    // credentials, so free-form prose still lands (E15).
    {
        const writers = [];
        const outside = [];
        const walk = (dir) => {
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, ent.name);
                if (ent.isDirectory()) { walk(p); continue; }
                if (!ent.name.endsWith('.js')) continue;
                const rel = path.relative(ROOT, p);
                const src = fs.readFileSync(p, 'utf8');
                // a payload writer: audit.log(<action>, <payload>) anywhere in
                // the source, multi-line call or not, but never inside a comment
                const re = /audit\.log\(/g;
                let m;
                while ((m = re.exec(src))) {
                    const before = src.slice(Math.max(0, m.index - 120), m.index);
                    const lineStart = before.slice(before.lastIndexOf('\n') + 1);
                    if (/\/\//.test(lineStart) || /^\s*\*/.test(lineStart)) continue;
                    const after = src.slice(m.index + 10);
                    const args = after.match(/^\s*(['"`])([^'"`]*)\1\s*(,\s*([^)]*))?/);
                    if (!args || !args[3]) continue;
                    writers.push(rel + ' ' + args[2]);
                }
                // a ledger write that does not go through the graded writers
                if (rel === 'lib/audit.js') continue;
                for (const line of src.split('\n')) {
                    if (!/\.audit\.json|HEAD_FILE|\.audit-head\.json/.test(line)) continue;
                    if (!/writeFile|writeFileSync|appendFile|renameSync|copyFileSync|createWriteStream/.test(line)) continue;
                    outside.push(rel);
                }
            }
        };
        walk(path.join(ROOT, 'lib'));
        walk(path.join(ROOT, 'bin'));
        const unique = Array.from(new Set(writers)).sort();
        report('E12 census: ' + unique.length + ' payload writer(s), all through the one graded seam; no ledger write outside lib/audit.js',
            unique.length > 0 && outside.length === 0,
            (outside.length
                ? 'a ledger file is written outside lib/audit.js (ungraded): ' + Array.from(new Set(outside)).join(', ')
                : 'the census found no payload writer at all: rewrite this pin only after checking `audit.log` really is the seam')
                + ' | writers: ' + unique.slice(0, 12).join(' / '));
    }

    // --------------------------------------------------------------- E13 ---
    // Erase in one tree, record in another is the same class as a report that
    // measures the wrong tree: an erasure names the brain it writes to, and a
    // different tree refuses instead of deleting here and recording there.
    {
        const r = scenario([
            "fs.writeFileSync(path.join(brain, 'notes.md'), 'x');",
            "const other = path.join(process.cwd(), 'other', 'models', 'private', 'vant');",
            "fs.mkdirSync(other, { recursive: true });",
            "let code = null;",
            "try { erasure.erase({ subject: " + JSON.stringify(SUBJECT) + ", files: ['notes.md'], brainRoot: other, apply: true }); }",
            "catch (e) { code = e.code; }",
            "out({ code, notesThere: fs.existsSync(path.join(brain, 'notes.md')) });"
        ].join('\n'));
        const j = r.json || {};
        report('E13 an erasure in a tree this process does not write to refuses (E_ERASE_TREE_MISMATCH)',
            r.status === 0 && j.code === 'E_ERASE_TREE_MISMATCH' && j.notesThere === true,
            JSON.stringify({ status: r.status, j }));
    }

    // --------------------------------------------------------------- E14 ---
    // Acceptance item 2, the behavioural half: the WRITER grades the payload, so
    // a known credential shape or a secret-named key never reaches the file. This
    // is the pin that flips on the pre-fix tree, where `log()` wrote `data` whole.
    {
        const r = scenario([
            "const secret = {",
            "  token: 'plain-token-value',",
            "  gh: 'ghp_' + 'A'.repeat(36),",
            "  aws: 'AKIA' + 'B'.repeat(16),",
            "  nested: { authorization: 'Bearer ' + 'z'.repeat(20) },",
            "  chain: 'child-Q2xhdWRlR29sZFN0YW5kYXJkU2lnbmF0dXJlMTIzNDU2:parent-O5p6Q7r8',",
            "  note: 'keep me'",
            "};",
            "audit.log('probe:payload', secret);",
            "audit.log('probe:second-kind', { deep: { password: 'hunter2' } });",
            ledgerRows(),
            "const raw = fs.readFileSync(path.join(brain, '.audit.json'), 'utf8');",
            "const row = rows[rows.length - 2];",
            "const v = audit.verify();",
            "out({ none: ['plain-token-value', 'ghp_', 'AKIA', 'Bearer', 'hunter2', 'z'.repeat(20)].every((s) => raw.indexOf(s) === -1),",
            "  note: row.data.note, chain: row.data.chain, token: row.data.token, gh: row.data.gh, aws: row.data.aws,",
            "  auth: row.data.nested.authorization, second: rows[rows.length - 1].data.deep.password,",
            "  valid: v.valid, broken: v.chain.brokenTotal, digest: String(row.hash).length });"
        ].join('\n'));
        const j = r.json || {};
        // The opaque-identifier control: the entropy heuristic masks any 32+
        // character blob, and in a ROW that would erase the evidence (a delegation
        // row lost its actor, agent and chain this way). An opaque id is restored;
        // an exact credential shape is not.
        report('E14 the writer grades every row payload: no credential lands, an ordinary value and an opaque id do',
            r.status === 0 && j.none === true && j.note === 'keep me'
                && j.chain === 'child-Q2xhdWRlR29sZFN0YW5kYXJkU2lnbmF0dXJlMTIzNDU2:parent-O5p6Q7r8'
                && j.token === '[REDACTED:secret-key]'
                && j.gh === '[REDACTED:github-token]'
                && j.aws === '[REDACTED:aws-access-key]'
                && j.auth === '[REDACTED:secret-key]'
                && j.second === '[REDACTED:secret-key]'
                && j.valid === true && j.broken === 0 && j.digest === 16,
            JSON.stringify({ status: r.status, j, err: (r.stderr || '').trim().split('\n').pop() }));
    }

    // --------------------------------------------------------------- E15 ---
    // THE RESIDUAL, as a fact about the code rather than a promise in a doc: the
    // redaction table holds credential SHAPES. A personal value that matches no
    // credential shape - an email in a note field - still lands in a row, and an
    // erasure cannot take it back without breaking the chain. If the table ever
    // grows a personal-data classifier this pin fails, so the doc's residual
    // claim cannot drift away from the code: rewrite the pin AND the doc then.
    {
        const redact = require(path.join(ROOT, 'lib', 'redact'));
        // the shape table is the egress filter's (lib/redact copies it); ask the
        // module that owns it, and say which two mechanisms the writer applies.
        const ids = require(path.join(ROOT, 'lib', 'egress-filter')).describe().patterns.map((p) => p.id);
        const pii = ids.filter((id) => /email|phone|pii|ssn|iban|national/i.test(id));
        report('E15 the residual is shape-based: ' + ids.length + ' credential shape(s) and no personal-data pattern',
            ids.length > 0 && pii.length === 0 && redact.SECRET_KEY instanceof RegExp,
            'the table now names ' + (pii.join(',') || '(no key rule)') + ' - rewrite this pin and docs/security/erasure.md, and check a row is graded for it');
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\n=== erasure vs audit chain: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed > 0 ? 1 : 0);
