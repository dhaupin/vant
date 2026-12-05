#!/usr/bin/env node
/**
 * Audit round 37 pins — a torn grants ledger must DENY, never resurrect.
 *
 * `_readAll()` used to swallow an unparseable line and replay the records
 * before it. That is fail-open in the one direction that matters: a crash or
 * short write during a REVOKE append left the revoke missing and the
 * capability still granted (measured pre-fix: grant -> revoke -> truncate the
 * revoke line -> allows() answered {allowed:true}).
 *
 *   R37-1  a truncated REVOKE line does not resurrect the capability
 *   R37-2  a truncated GRANT line does not grant (fail closed both ways)
 *   R37-3  the torn bytes are preserved as evidence and the refusal names the
 *          line, so corruption is distinguishable from absence
 *   R37-4  an append after a tear REFUSES instead of burying it
 *   R37-5  CONTROL: clean grant/revoke/re-grant and round 4's wildcard-scope
 *          rules are unchanged
 *   R37-6  a new ledger is created 0600 (authorization state)
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { PersistentGrants } = require(path.join(ROOT, 'lib', 'persistent-grants'));

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

const dirs = [];
function ledgerFor(label) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r37gr-' + label + '-'));
    dirs.push(dir);
    return path.join(dir, 'grants.jsonl');
}

/** Answer a verdict OR a typed refusal in one shape. */
function verdict(fn) {
    try {
        return { threw: false, result: fn() };
    } catch (e) {
        return { threw: true, code: e && e.code, message: e && e.message };
    }
}

function assertDenied(v, what) {
    if (v.threw) {
        assert.strictEqual(v.code, 'E_GRANTS_DENIED',
            what + ' refused with ' + v.code + ' (' + v.message + '), expected E_GRANTS_DENIED');
        return;
    }
    assert.ok(v.result && v.result.allowed !== true,
        what + ' still answered allowed:true -> ' + JSON.stringify(v.result));
}

check('R37-1 a truncated REVOKE line does not resurrect the capability', () => {
    const p = ledgerFor('revoke');
    const g = new PersistentGrants({ ledgerPath: p });
    g.persist({ capability: 'canExec', grantor: 'admin' });
    g.revoke({ capability: 'canExec', actor: 'admin' });
    assert.strictEqual(g.allows('canExec').allowed, false, 'setup: the revoke did not apply');
    // Crash-shaped: the revoke line is cut mid-object.
    const lines = fs.readFileSync(p, 'utf8').split('\n');
    const revoke = lines.findIndex((l) => l.includes('"op":"revoke"'));
    assert.ok(revoke >= 0, 'setup: no revoke line found');
    lines[revoke] = lines[revoke].slice(0, Math.max(8, lines[revoke].length - 6));
    fs.writeFileSync(p, lines.join('\n'));
    assertDenied(verdict(() => g.allows('canExec')),
        'a torn revoke line');
});

check('R37-2 a truncated GRANT line does not grant', () => {
    const p = ledgerFor('grant');
    const g = new PersistentGrants({ ledgerPath: p });
    g.persist({ capability: 'canWrite', grantor: 'admin' });
    fs.appendFileSync(p, '{"op":"persist","capability":"canWrite","grantor":"adm');
    assertDenied(verdict(() => g.allows('canWrite')), 'a torn grant line');
});

check('R37-3 the torn bytes are preserved and the refusal names the line', () => {
    const p = ledgerFor('evidence');
    const g = new PersistentGrants({ ledgerPath: p });
    g.persist({ capability: 'canExec', grantor: 'admin' });
    fs.appendFileSync(p, 'not-json-at-all\n');
    const original = fs.readFileSync(p, 'utf8');
    const v = verdict(() => g.allows('canExec'));
    assert.ok(v.threw, 'a corrupt ledger did not refuse');
    assert.ok(/line 2/.test(v.message || ''),
        'the refusal does not name the line: ' + v.message);
    const evidence = fs.readdirSync(path.dirname(p)).filter((f) => f.startsWith(path.basename(p) + '.corrupt-'));
    assert.strictEqual(evidence.length, 1,
        'expected one evidence copy, found ' + JSON.stringify(evidence));
    const bytes = fs.readFileSync(path.join(path.dirname(p), evidence[0]), 'utf8');
    assert.strictEqual(bytes, original, 'the evidence copy is not the torn bytes');
    // A second read must not spray more copies, and must still deny.
    assertDenied(verdict(() => g.allows('canExec')), 'a second read of the torn ledger');
    assert.strictEqual(
        fs.readdirSync(path.dirname(p)).filter((f) => f.startsWith(path.basename(p) + '.corrupt-')).length,
        1, 'repeated reads sprayed evidence copies');
    // A fresh instance (a new process, effectively) still denies.
    assertDenied(verdict(() => new PersistentGrants({ ledgerPath: p }).allows('canExec')),
        'a fresh instance');
});

check('R37-4 an append after a tear refuses instead of burying it', () => {
    const p = ledgerFor('append');
    const g = new PersistentGrants({ ledgerPath: p });
    g.persist({ capability: 'canExec', grantor: 'admin' });
    fs.appendFileSync(p, '{"op":"revoke","capability":"canEx');
    const before = fs.readFileSync(p, 'utf8');
    const v = verdict(() => g.persist({ capability: 'canNetwork', grantor: 'admin' }));
    assert.ok(v.threw, 'persist() appended onto a torn ledger');
    assert.strictEqual(v.code, 'E_GRANTS_DENIED', 'append refused with ' + v.code);
    assert.strictEqual(fs.readFileSync(p, 'utf8'), before, 'the torn ledger was modified');
    // And the revoke is still not silently skipped.
    assertDenied(verdict(() => g.allows('canExec')), 'allows() after the refused append');
});

check('R37-5 CONTROL: clean ledger semantics and round 4 scope rules unchanged', () => {
    const p = ledgerFor('clean');
    let t = 1000;
    const g = new PersistentGrants({ ledgerPath: p, now: () => t });
    g.persist({ capability: 'canExec', grantor: 'admin' });
    assert.deepStrictEqual(g.allows('canExec'), { allowed: true, via: 'persistent-grant' });
    g.revoke({ capability: 'canExec', actor: 'admin' });
    // (A revoked grant is not "expired": the tombstoned record is filtered
    // before the active/expired split, so the module answers reason 'none'.)
    assert.strictEqual(g.allows('canExec').allowed, false, 'a revoke did not deny');
    g.persist({ capability: 'canExec', grantor: 'admin' });
    assert.strictEqual(g.allows('canExec').allowed, true, 'a re-grant did not lift the tombstone');

    // Round 4: a scoped revoke covers a wildcard grant, in both directions.
    const a = new PersistentGrants({ ledgerPath: ledgerFor('scope-a') });
    a.persist({ capability: 'canExec', grantor: 'admin' });          // scope '*'
    a.revoke({ capability: 'canExec', scope: 'exec', actor: 'admin' });
    assert.strictEqual(a.allows('canExec').allowed, false, 'scoped revoke left a wildcard grant live');

    const b = new PersistentGrants({ ledgerPath: ledgerFor('scope-b') });
    b.persist({ capability: 'canExec', scope: 'exec', grantor: 'admin' });
    b.revoke({ capability: 'canExec', actor: 'admin' });             // wildcard revoke
    assert.strictEqual(b.allows('canExec').allowed, false, 'wildcard revoke left a scoped grant live');

    // Expiry and the none-shape.
    const c = new PersistentGrants({ ledgerPath: ledgerFor('expiry'), now: () => t });
    c.persist({ capability: 'canWrite', grantor: 'admin', ttlMs: 10 });
    t = 5000;
    assert.deepStrictEqual(c.allows('canWrite'), { allowed: false, reason: 'expired' });
    assert.deepStrictEqual(c.allows('canNetwork'), { allowed: false, reason: 'none' });
});

check('R37-6 a new ledger is created 0600', () => {
    if (process.platform === 'win32') return; // no POSIX modes
    const p = ledgerFor('mode');
    const g = new PersistentGrants({ ledgerPath: p });
    g.persist({ capability: 'canExec', grantor: 'admin' });
    const mode = fs.statSync(p).mode & 0o777;
    assert.strictEqual(mode, 0o600, 'ledger mode is ' + mode.toString(8) + ', expected 600');
});

for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ } }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
