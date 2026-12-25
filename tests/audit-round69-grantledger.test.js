#!/usr/bin/env node
/**
 * Round 69 - the durable grants ledger: a revoke that revoked nothing, and a
 * re-grant that resurrected the grant the revoke had killed.
 *
 * `lib/persistent-grants.js`:
 *   - `revoke({actor})` with no capability appended a record anyway.
 *     JSON.stringify drops `undefined`, so the row landed with no `capability`
 *     field, `covers()` compared undefined against every grant, and the revoke
 *     tombstoned NOTHING - while the caller got a record that looks like a
 *     successful revoke. Measured pre-fix: the capability stayed allowed.
 *   - The replay removed a covering tombstone from the list when a LATER
 *     persist matched it, so `persist(A) -> revoke(A,'*') -> persist(A)` brought
 *     the PRE-REVOKE grant back: the ledger listed two active grants where only
 *     the new one was ever re-granted.
 *
 * `bin/org.js`: `grant --scopes '' --capabilities '' --persist` printed
 * "persisted to durable grants ledger" (zero rows), then "write ops are now
 * permitted" - while setCapabilities({}) locked the sandbox to deny everything.
 * It now refuses before mutating anything, and reads the ledger back before
 * reporting a durable grant. `org grant --help` also reached the grant path
 * and persisted operator capabilities instead of printing help.
 *
 * Discriminating: T1, T2, T3, T6, T8 fail on the pre-fix tree.
 * Controls (both trees): T4 (a re-grant restores), T5 (both revoke directions),
 * T7 (a normal --persist still writes and reads back).
 *
 * Run: node tests/audit-round69-grantledger.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const { PersistentGrants } = require(path.join(ROOT, 'lib', 'persistent-grants'));

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try { fn(); results.passed++; console.log('  \u2713 ' + name); }
    catch (e) { results.failed++; console.log('  \u2717 ' + name + ': ' + e.message); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r69-grants-'));
let seq = 0;
function ledger(now) {
    const p = path.join(TMP, 'g' + (++seq) + '.jsonl');
    return { p, g: new PersistentGrants({ ledgerPath: p, now }) };
}

console.log('\n\u26a0\ufe0f THE DURABLE GRANT LEDGER\n');

test('T1 revoke with no capability refuses and appends nothing', () => {
    const { p, g } = ledger();
    g.persist({ capability: 'canWrite', grantor: 'admin' });
    assert.throws(() => g.revoke({ actor: 'admin' }), (e) => e.code === 'E_GRANTS_INPUT');
    const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 1, 'the refused revoke still appended a row');
    assert.strictEqual(g.allows('canWrite').allowed, true, 'a refused revoke changed the verdict');
});

test('T2 revoke with a blank capability refuses', () => {
    const { p, g } = ledger();
    g.persist({ capability: 'canExec', grantor: 'admin' });
    assert.throws(() => g.revoke({ capability: '', actor: 'admin' }), (e) => e.code === 'E_GRANTS_INPUT');
    assert.strictEqual(fs.readFileSync(p, 'utf8').trim().split('\n').length, 1);
});

test('T3 a re-grant does not resurrect the grant the revoke killed', () => {
    const { g } = ledger(() => 1000);
    g.persist({ capability: 'canExec', scope: 'exec', grantor: 'first' });
    g.revoke({ capability: 'canExec', scope: '*', actor: 'admin' });
    const fresh = g.persist({ capability: 'canExec', scope: 'exec', grantor: 'second' });
    const live = g.list({ capability: 'canExec' });
    assert.strictEqual(live.length, 1, 'pre-revoke grant came back: ' + JSON.stringify(live.map((r) => r.grantor)));
    assert.strictEqual(live[0].grantor, fresh.grantor);
    assert.strictEqual(g.allows('canExec').allowed, true, 'the fresh re-grant must still be live');
});

test('T4 CONTROL: a persist after a revoke restores the capability', () => {
    const { g } = ledger();
    g.persist({ capability: 'canExec', grantor: 'admin' });
    g.revoke({ capability: 'canExec', actor: 'admin' });
    assert.strictEqual(g.allows('canExec').allowed, false);
    g.persist({ capability: 'canExec', grantor: 'admin' });
    assert.strictEqual(g.allows('canExec').allowed, true);
});

test('T5 CONTROL: both revoke directions still cover', () => {
    const a = ledger().g;
    a.persist({ capability: 'canExec', grantor: 'admin' });                 // scope '*'
    a.revoke({ capability: 'canExec', scope: 'exec', actor: 'admin' });
    assert.strictEqual(a.allows('canExec').allowed, false, 'scoped revoke left a wildcard grant live');
    const b = ledger().g;
    b.persist({ capability: 'canExec', scope: 'exec', grantor: 'admin' });
    b.revoke({ capability: 'canExec', actor: 'admin' });
    assert.strictEqual(b.allows('canExec').allowed, false, 'wildcard revoke left a scoped grant live');
});

function runOrg(args) {
    const dir = fs.mkdtempSync(path.join(TMP, 'org-'));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'org.js'), 'grant', ...args], {
        cwd: dir, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, VANT_BRAIN: '', VANT_TMP_ROOT: path.join(dir, 'tmp'), VANT_GATE_QUIET: '1' }
    });
    return { r, dir, out: (r.stdout || '') + (r.stderr || '') };
}

test('T6 an empty grant refuses and claims nothing', () => {
    const { r, dir, out } = runOrg(['--persist', '--session-only', '--scopes', '', '--capabilities', '']);
    assert.notStrictEqual(r.status, 0, 'an empty grant exited 0: ' + out.slice(0, 300));
    assert.ok(!/persisted to durable grants ledger/.test(out), 'claimed a ledger write: ' + out.slice(0, 300));
    assert.ok(!/write ops are now permitted/.test(out), 'claimed it permitted writes: ' + out.slice(0, 300));
    const ledgerPath = path.join(dir, 'models', 'private', 'vant', 'grants.jsonl');
    assert.ok(!fs.existsSync(ledgerPath), 'wrote a ledger for an empty grant');
});

test('T7 CONTROL: a normal --persist writes rows that read back', () => {
    const { r, dir, out } = runOrg(['--capabilities', 'canWrite', '--scopes', 'write', '--persist', '--session-only']);
    assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + out.slice(0, 300));
    assert.ok(/persisted to durable grants ledger/.test(out), 'no ledger receipt: ' + out.slice(0, 300));
    const ledgerPath = path.join(dir, 'models', 'private', 'vant', 'grants.jsonl');
    assert.ok(fs.existsSync(ledgerPath), 'no ledger written');
    const g = new PersistentGrants({ ledgerPath });
    assert.strictEqual(g.allows('canWrite').allowed, true, 'the persisted row does not read back');
});

test('T8 org grant --help prints help and persists nothing', () => {
    for (const args of [['--help'], ['help'], ['--persist', '--help']]) {
        const { r, dir, out } = runOrg(args);
        assert.strictEqual(r.status, 0, 'args ' + JSON.stringify(args) + ' exited ' + r.status + ': ' + out.slice(0, 300));
        assert.ok(/Vant Org CLI/.test(r.stdout) && /Usage:/.test(r.stdout), 'help output missing usage: ' + out.slice(0, 300));
        assert.ok(!/Org operator granted/.test(out), 'help granted capabilities');
        assert.ok(!/persisted to brain config/.test(out), 'help claimed a config write');
        assert.ok(!/persisted to durable grants ledger/.test(out), 'help claimed a ledger write');
        assert.ok(!fs.existsSync(path.join(dir, 'models', 'private', 'vant', 'config.json')), 'help wrote brain config');
        assert.ok(!fs.existsSync(path.join(dir, 'models', 'private', 'vant', 'grants.jsonl')), 'help wrote grants ledger');
    }
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
process.exit(results.failed ? 1 : 0);
