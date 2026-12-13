#!/usr/bin/env node
/**
 * Nonconformity register pins (vant#569, scripts/nonconformity.js).
 *
 * The register is the durable row ISO 8.7 / 10.2 asks for: what failed, who
 * owns it, what the corrective action is, and what evidence closed it. A
 * register only means something if it REFUSES the shortcuts an operator takes
 * under pressure: close it with no action, verify it with no evidence, close
 * the same row twice, skip a state.
 *
 * Which pins discriminate. N6 is the headline: it closes a row that never named
 * a corrective action and asserts the refusal, which is the one behaviour the
 * issue exists for. N9..N11 grade the illegal transitions. N13..N15 grade the
 * CLI's exit codes, because a register nobody can script is a text file.
 * N17 is the second acceptance line: a close that cites only a page is refused
 * (E_NC_TEST_REQUIRED), and a re-verify with a test lets the close through.
 * N1, N2 and N16 hold on any tree that ships the module (they grade the write
 * path, not a change), and N12 grades the file mode.
 *
 * Every pin uses a throwaway store, so the committed register is never written.
 * Run: node tests/nonconformity.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'nonconformity.js');
const nc = require(SCRIPT);

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

/** A fresh store path in its own temp dir. */
function store() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-pin-'));
    return path.join(dir, 'register.json');
}

function refusal(fn) {
    try {
        fn();
    } catch (e) {
        return e;
    }
    throw new Error('expected a refusal, the call returned');
}

/** Run the CLI, returning { code, stdout, stderr }. */
function cli(args, env = {}) {
    try {
        const stdout = execFileSync(process.execPath, [SCRIPT].concat(args), {
            cwd: ROOT,
            env: Object.assign({}, process.env, env),
            encoding: 'utf8',
            timeout: 30000
        });
        return { code: 0, stdout, stderr: '' };
    } catch (e) {
        return { code: e.status === null ? -1 : e.status, stdout: e.stdout || '', stderr: e.stderr || '' };
    }
}

const base = { summary: 'clause registry gate exited 2 on a missing file', owner: 'ops', source: 'scripts/clause-registry.js', severity: 'major' };

console.log('\n\ud83d\udcdd Nonconformity register pins\n');

pin('N1 open writes a row in the open state with no corrective action', () => {
    const s = store();
    const row = nc.open(base, { store: s });
    assert.match(row.id, /^NC-\d{4}$/);
    assert.strictEqual(row.status, 'open');
    assert.strictEqual(row.corrective, null);
    assert.deepStrictEqual(row.evidence, []);
    assert.strictEqual(row.closedAt, null);
    assert.ok(row.opened && !Number.isNaN(Date.parse(row.opened)), 'opened must be a timestamp');
    const onDisk = nc.loadStore({ store: s });
    assert.strictEqual(onDisk.records.length, 1);
    assert.strictEqual(onDisk.records[0].id, row.id);
});

pin('N2 ids increment in order and are never reused after a close', () => {
    const s = store();
    const a = nc.open(base, { store: s });
    const b = nc.open(base, { store: s });
    assert.strictEqual(a.id, 'NC-0001');
    assert.strictEqual(b.id, 'NC-0002');
    nc.corrective(b.id, { action: 'add the missing file check' }, { store: s });
    nc.verify(b.id, { evidence: 'tests/clause-registry.test.js' }, { store: s });
    nc.close(b.id, { store: s });
    const c = nc.open(base, { store: s });
    assert.strictEqual(c.id, 'NC-0003', 'a closed row must not free its id');
});

pin('N3 an unknown severity refuses E_NC_INPUT', () => {
    const s = store();
    const e = refusal(() => nc.open(Object.assign({}, base, { severity: 'spicy' }), { store: s }));
    assert.strictEqual(e.code, nc.CODES.INPUT);
});

pin('N4 a missing summary or owner refuses E_NC_INPUT', () => {
    const s = store();
    assert.strictEqual(refusal(() => nc.open({ owner: 'ops' }, { store: s })).code, nc.CODES.INPUT);
    assert.strictEqual(refusal(() => nc.open({ summary: 'x' }, { store: s })).code, nc.CODES.INPUT);
    assert.strictEqual(refusal(() => nc.open({ summary: '   ', owner: 'ops' }, { store: s })).code, nc.CODES.INPUT);
});

pin('N5 corrective names the action and moves the row to corrective', () => {
    const s = store();
    const row = nc.open(base, { store: s });
    const moved = nc.corrective(row.id, { action: 'teach the gate to read the registry path' }, { store: s });
    assert.strictEqual(moved.status, 'corrective');
    assert.strictEqual(moved.corrective.action, 'teach the gate to read the registry path');
    assert.ok(moved.corrective.movedAt);
    assert.strictEqual(refusal(() => nc.corrective(row.id, { action: 'again' }, { store: s })).code, nc.CODES.STATE);
    assert.strictEqual(nc.loadStore({ store: s }).records[0].status, 'corrective', 'the move must persist');
});

pin('N6 closing a row that never named a corrective action refuses E_NC_NO_CORRECTIVE', () => {
    const s = store();
    const row = nc.open(base, { store: s });
    // The row is still 'open' and has no corrective action. A close must refuse
    // on the missing ACTION even though a reviewer could name evidence.
    const e = refusal(() => nc.close(row.id, { store: s }));
    assert.strictEqual(e.code, nc.CODES.NO_CORRECTIVE, 'got ' + e.code + ': ' + e.message);
    assert.strictEqual(nc.loadStore({ store: s }).records[0].status, 'open', 'a refused close must not move the row');
});

pin('N7 verify before a corrective action refuses E_NC_STATE', () => {
    const s = store();
    const row = nc.open(base, { store: s });
    const e = refusal(() => nc.verify(row.id, { evidence: 'tests/x.test.js' }, { store: s }));
    assert.strictEqual(e.code, nc.CODES.STATE);
});

pin('N8 verify with no evidence refuses E_NC_EVIDENCE', () => {
    const s = store();
    const row = nc.open(base, { store: s });
    nc.corrective(row.id, { action: 'fix it' }, { store: s });
    assert.strictEqual(refusal(() => nc.verify(row.id, { evidence: [] }, { store: s })).code, nc.CODES.EVIDENCE);
    assert.strictEqual(refusal(() => nc.verify(row.id, { evidence: '  ' }, { store: s })).code, nc.CODES.EVIDENCE);
});

pin('N9 close sets closedAt once, and a second close refuses E_NC_CLOSED', () => {
    const s = store();
    const row = nc.open(base, { store: s });
    nc.corrective(row.id, { action: 'fix it' }, { store: s });
    nc.verify(row.id, { evidence: 'tests/nonconformity.test.js' }, { store: s });
    const closed = nc.close(row.id, { store: s });
    assert.strictEqual(closed.status, 'closed');
    assert.ok(closed.closedAt);
    const first = closed.closedAt;
    const e = refusal(() => nc.close(row.id, { store: s }));
    assert.strictEqual(e.code, nc.CODES.CLOSED, 'got ' + e.code);
    assert.strictEqual(nc.loadStore({ store: s }).records[0].closedAt, first, 'the first close must stand');
});

pin('N10 an unknown id refuses E_NC_ID', () => {
    const s = store();
    nc.open(base, { store: s });
    assert.strictEqual(refusal(() => nc.corrective('NC-9999', { action: 'x' }, { store: s })).code, nc.CODES.ID);
    assert.strictEqual(refusal(() => nc.find(nc.loadStore({ store: s }).records, '')).code, nc.CODES.ID);
});

pin('N11 a corrupt register refuses E_NC_STORE rather than reading as empty', () => {
    const s = store();
    fs.writeFileSync(s, '{ not json');
    const e = refusal(() => nc.loadStore({ store: s }));
    assert.strictEqual(e.code, nc.CODES.STORE);
    const e2 = refusal(() => nc.open(base, { store: s }));
    assert.strictEqual(e2.code, nc.CODES.STORE, 'open must not overwrite a corrupt register');
});

pin('N12 the register is written 0600 (a row can name a path or a person)', () => {
    const s = store();
    nc.open(base, { store: s });
    const mode = fs.statSync(s).mode & 0o777;
    assert.strictEqual(mode, 0o600, 'mode ' + mode.toString(8));
});

pin('N13 the CLI opens, lists and shows a row with exit 0', () => {
    const s = store();
    const opened = cli(['open', '--summary', 'a gate refused', '--owner', 'ops', '--severity', 'minor', '--store', s]);
    assert.strictEqual(opened.code, 0, opened.stderr);
    assert.match(opened.stdout, /NC-0001/);
    const list = cli(['list', '--json', '--store', s]);
    assert.strictEqual(list.code, 0, list.stderr);
    const parsed = JSON.parse(list.stdout);
    assert.strictEqual(parsed.counts.total, 1);
    assert.strictEqual(parsed.records[0].summary, 'a gate refused');
    const shown = cli(['show', 'NC-0001', '--store', s]);
    assert.strictEqual(shown.code, 0, shown.stderr);
    assert.strictEqual(JSON.parse(shown.stdout).id, 'NC-0001');
});

pin('N14 a refused CLI close exits 1 and names the code on stderr', () => {
    const s = store();
    cli(['open', '--summary', 'x failed', '--owner', 'ops', '--store', s]);
    const out = cli(['close', 'NC-0001', '--store', s]);
    assert.strictEqual(out.code, 1, 'exit ' + out.code);
    assert.match(out.stderr, /E_NC_NO_CORRECTIVE/);
    const ok = cli(['close', 'NC-0002', '--store', s]);
    assert.strictEqual(ok.code, 1);
    assert.match(ok.stderr, /E_NC_ID/);
});

pin('N15 an unreadable store makes the CLI exit 2 (cannot measure is not all clear)', () => {
    const s = store();
    fs.writeFileSync(s, 'nope');
    const out = cli(['list', '--store', s]);
    assert.strictEqual(out.code, 2, 'exit ' + out.code + ' stderr ' + out.stderr);
    assert.match(out.stderr, /E_NC_STORE/);
});

pin('N16 counts reports the state mix, and --open hides closed rows', () => {
    const s = store();
    const a = nc.open(base, { store: s });
    const b = nc.open(base, { store: s });
    nc.corrective(b.id, { action: 'fix' }, { store: s });
    nc.verify(b.id, { evidence: 'tests/x.test.js' }, { store: s });
    nc.close(b.id, { store: s });
    const c = nc.counts(nc.loadStore({ store: s }).records);
    assert.deepStrictEqual(c, { total: 2, open: 1, corrective: 0, verified: 0, closed: 1 });
    const out = cli(['list', '--open', '--json', '--store', s]);
    const parsed = JSON.parse(out.stdout);
    assert.strictEqual(parsed.records.length, 1);
    assert.strictEqual(parsed.records[0].id, a.id);
});

pin('N17 a close that cites no test refuses E_NC_TEST_REQUIRED, and a re-verify with a test closes', () => {
    const s = store();
    const row = nc.open(base, { store: s });
    nc.corrective(row.id, { action: 'fix the gate' }, { store: s });
    nc.verify(row.id, { evidence: 'docs/security/nonconformity.md' }, { store: s });
    const e = refusal(() => nc.close(row.id, { store: s }));
    assert.strictEqual(e.code, nc.CODES.TEST_REQUIRED, 'got ' + e.code + ': ' + e.message);
    assert.strictEqual(nc.loadStore({ store: s }).records[0].status, 'verified', 'a refused close must not move the row');

    // Re-verify is allowed from 'verified' and REPLACES the doc with the test.
    const again = nc.verify(row.id, { evidence: ['tests/nonconformity.test.js'] }, { store: s });
    assert.deepStrictEqual(again.evidence, ['tests/nonconformity.test.js']);
    const closed = nc.close(row.id, { store: s });
    assert.strictEqual(closed.status, 'closed');
});

pin('N18 open records an optional typed code from a seam that opens automatically', () => {
    const s = store();
    const row = nc.open(Object.assign({}, base, { code: 'E_EVIDENCE_BUNDLE_STRICT' }), { store: s });
    assert.strictEqual(row.code, 'E_EVIDENCE_BUNDLE_STRICT');
    assert.strictEqual(nc.loadStore({ store: s }).records[0].code, 'E_EVIDENCE_BUNDLE_STRICT');
    const plain = nc.open(base, { store: s });
    assert.strictEqual(plain.code, null, 'a manual row must not invent a code');
});

console.log('\nRESULTS: ' + passed + ' passed, ' + failed + ' failed\n');
process.exitCode = failed === 0 ? 0 : 1;
