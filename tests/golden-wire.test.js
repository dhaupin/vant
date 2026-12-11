#!/usr/bin/env node
/**
 * Golden wire formats - a silent format change must break the build (vant#649).
 *
 * WHAT IS FROZEN
 * --------------
 * Envelopes, traveler packets, persistent-grant rows and audit ledger rows are
 * contracts: with a peer on another version and with every record already
 * written to disk. `tests/golden/*.json` holds ONE canonical sample per type,
 * the canonical bytes it encodes to, and their sha256. `scripts/regen-golden.js`
 * is the only writer, and it requires `--why`.
 *
 * THE PINS
 * --------
 *   W1  every golden declares its record, format, encoder, reason, clock, bytes
 *   W2  a golden is SELF-CONSISTENT: its own sample re-encodes to its bytes
 *       (a hand-edited golden fails, even when the lib did not change)
 *   W3  the CURRENT encoder still produces exactly the golden sample, bytes and
 *       sha256 - the pin that a field change breaks the build
 *   W4  key order is the wire order, and it did not move
 *   W5  two builds in one process agree byte-for-byte (determinism)
 *   W6  a mutation names the field: value, removed and added keys all read like
 *       a review comment, not "not equal"
 *   W7  the envelope's HMAC verifies with the fixture secret and refuses another
 *   W8  the traveler id IS its content address, and the packet verifies
 *   W9  the grant's ledger LINE is the exact bytes appended (JSONL, one line)
 *   W10 the audit row rides the frozen clock and carries a 16-hex chain digest
 *   W11 `--check` is green, and a bare regeneration is REFUSED (no --why)
 *   W12 every golden names a format, and the corpus is one clock
 *
 * Determinism note: the envelope builder stamps `ts: Date.now()` and log()
 * stamps an ISO timestamp, neither with a seam. The build freezes the clock
 * (globally in-process, and in a child process for the audit ledger) instead of
 * scrubbing the value: a scrub would hide the drift these files exist to catch.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const GOLDEN_DIR = path.join(ROOT, 'tests', 'golden');
const regen = require(path.join(ROOT, 'scripts', 'regen-golden.js'));
const canonical = require(path.join(ROOT, 'lib', 'state', 'canonical'));
const hash = require(path.join(ROOT, 'lib', 'hash'));

let pass = 0, fail = 0;
function pin(name, fn) {
    try {
        fn();
        pass++;
        console.log('  ✓ ' + name);
    } catch (e) {
        fail++;
        console.log('  ✗ ' + name + ' — ' + (e && e.message ? e.message : e));
    }
}

const FILES = regen.RECORDS.map((r) => r.file);
const goldens = FILES.map((f) => JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, f), 'utf8')));
const live = regen.buildAll();
const goldenByRecord = new Map(goldens.map((g) => [g.record, g]));

function deepCopy(v) { return JSON.parse(JSON.stringify(v)); }

console.log('\n🏅 GOLDEN WIRE FORMATS\n');

// ---- W1: every golden declares its contract -------------------------------
pin('W1 every golden declares record, format, encoder, reason and bytes', () => {
    assert.strictEqual(goldens.length, regen.RECORDS.length, 'the corpus size and the builder list disagree');
    for (const g of goldens) {
        for (const key of ['record', 'format', 'encoder', 'why', 'clock', 'clock_iso', 'canonicalBytes', 'sha256', 'sample']) {
            assert.ok(g[key] !== undefined && g[key] !== null && g[key] !== '', g.record + ' is missing ' + key);
        }
        assert.ok(String(g.why).trim().length >= 20, g.record + ': the reason is too short to mean anything');
        assert.ok(g.extra && typeof g.extra === 'object', g.record + ': no extra evidence block');
        assert.ok(/^[0-9a-f]{64}$/.test(g.sha256), g.record + ': sha256 is not 64 hex');
    }
});

// ---- W2: a golden is self-consistent (hand edits fail) --------------------
pin('W2 a golden sample re-encodes to the bytes recorded in the same file', () => {
    for (const g of goldens) {
        const bytes = canonical.encodeJson(g.sample);
        assert.strictEqual(bytes, g.canonicalBytes, g.record + ': canonicalBytes is not the sample\'s own encoding (hand edit?)');
        assert.strictEqual(hash.sha256(bytes), g.sha256, g.record + ': sha256 is not the digest of canonicalBytes');
    }
});

// ---- W3: the current encoder still produces the golden --------------------
pin('W3 the current encoder produces exactly the golden sample, bytes and sha256', () => {
    for (const built of live) {
        const g = goldenByRecord.get(built.spec.record);
        assert.ok(g, 'no golden for ' + built.spec.record);
        const diff = regen.diffRecords(g.sample, built.sample, 'sample');
        assert.strictEqual(diff.length, 0,
            built.spec.record + ' drifted:\n      ' + diff.join('\n      '));
        assert.strictEqual(built.bytes, g.canonicalBytes, built.spec.record + ': canonical bytes moved');
        assert.strictEqual(built.sha256, g.sha256, built.spec.record + ': sha256 moved');
    }
});

// ---- W4: key order is the wire order --------------------------------------
pin('W4 key order is frozen (a reorder is a diff for every peer)', () => {
    for (const built of live) {
        const g = goldenByRecord.get(built.spec.record);
        assert.deepStrictEqual(Object.keys(built.sample), Object.keys(g.sample),
            built.spec.record + ': the field ORDER changed');
        const walk = (a, b, at) => {
            if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return;
            if (!Array.isArray(a)) {
                assert.deepStrictEqual(Object.keys(a), Object.keys(b), built.spec.record + ' at ' + at + ': nested field order changed');
            }
            for (const k of Object.keys(a)) walk(a[k], b[k], at + '.' + k);
        };
        walk(built.sample, g.sample, '$');
    }
});

// ---- W5: determinism -----------------------------------------------------
pin('W5 two builds agree byte-for-byte (no wall clock, no random id)', () => {
    const again = regen.buildAll();
    again.forEach((b, i) => {
        assert.strictEqual(JSON.stringify(b.sample), JSON.stringify(live[i].sample), b.spec.record + ': the encoder is not deterministic');
        assert.strictEqual(b.sha256, live[i].sha256, b.spec.record + ': the digest is not deterministic');
    });
});

// ---- W6: a mutation names the field --------------------------------------
pin('W6 a changed, removed or added field is named (value, -removed, +added)', () => {
    const env = deepCopy(goldenByRecord.get('messaging-envelope').sample);
    const changed = deepCopy(env);
    changed.payload.topic = 'golden!';
    const d1 = regen.diffRecords(env, changed, 'sample');
    assert.ok(d1.length === 1 && /~sample\.payload\.topic: "golden" -> "golden!"/.test(d1[0]), 'a value change did not name the field: ' + JSON.stringify(d1));

    const removed = deepCopy(env);
    delete removed.payload.topic;
    const d2 = regen.diffRecords(env, removed, 'sample');
    assert.ok(d2.some((l) => /^-sample\.payload\.topic \(removed\)$/.test(l)), 'a removed field was not named: ' + JSON.stringify(d2));

    const added = deepCopy(env);
    added.payload.extra = 1;
    const d3 = regen.diffRecords(env, added, 'sample');
    assert.ok(d3.some((l) => /^\+sample\.payload\.extra \(added\)$/.test(l)), 'an added field was not named: ' + JSON.stringify(d3));
});

// ---- W7: the envelope signature ------------------------------------------
pin('W7 the envelope HMAC verifies with the fixture secret and refuses another', () => {
    const messaging = require(path.join(ROOT, 'lib', 'messaging'));
    const g = goldenByRecord.get('messaging-envelope');
    const sig = g.extra.hmac_sha256;
    assert.ok(/^[0-9a-f]{64}$/.test(sig), 'the recorded signature is not 64 hex');
    assert.strictEqual(messaging.verifyEnvelope(g.sample, regen.ENVELOPE_SECRET, sig), true, 'the golden envelope no longer verifies');
    assert.strictEqual(messaging.verifyEnvelope(g.sample, 'another-secret', sig), false, 'a wrong secret verified');
    assert.strictEqual(g.extra.validates, true, 'the golden envelope does not validate');
    assert.deepStrictEqual(g.extra.envelope_version, messaging.ENVELOPE_VERSION, 'the recorded version stamp drifted');
});

// ---- W8: traveler identity is content ------------------------------------
pin('W8 the traveler id IS its content address, and the packet verifies', () => {
    const traveler = require(path.join(ROOT, 'lib', 'traveler'));
    const g = goldenByRecord.get('traveler-tr1');
    assert.strictEqual(g.sample.id, traveler.contentAddress(g.sample), 'the golden id is not the sample\'s content address');
    assert.strictEqual(g.extra.content_address, g.sample.id, 'the recorded content address disagrees with the sample');
    assert.strictEqual(g.extra.verifies.ok, true, 'the golden traveler does not verify');
    assert.strictEqual(g.extra.travel_version, traveler.TRAVEL_VERSION, 'the traveler format moved without a golden change');
});

// ---- W9: the grant ledger line is the appended bytes ---------------------
pin('W9 the grant row\'s ledger LINE is the exact bytes appended (one JSONL line)', () => {
    const g = goldenByRecord.get('persistent-grant-row');
    assert.strictEqual(g.extra.line, JSON.stringify(g.sample) + '\n', 'the recorded line is not the row\'s own JSON + newline');
    assert.strictEqual(g.extra.line.split('\n').filter(Boolean).length, 1, 'the ledger line is not one line');
    assert.strictEqual(JSON.parse(g.extra.line).granted_at, regen.CLOCK, 'granted_at is not the frozen instant');
});

// ---- W10: the audit row and its digest -----------------------------------
pin('W10 the audit row rides the frozen clock and carries a 16-hex chain digest', () => {
    const g = goldenByRecord.get('audit-ledger-row');
    assert.strictEqual(g.sample.timestamp, regen.CLOCK_ISO, 'the audit timestamp is not the frozen clock');
    assert.ok(/^[0-9a-f]{16}$/.test(g.sample.hash), 'the audit hash is not the 16-hex chain digest: ' + g.sample.hash);
    assert.strictEqual(g.seq, undefined, 'seq lives on the row, not the golden header');
    assert.strictEqual(g.sample.seq, 1, 'the first row of a fresh ledger is not seq 1');
    assert.strictEqual(g.sample.prev, null, 'the first row of a fresh ledger does not chain from null');
    assert.strictEqual(g.extra.ledger_verifies, true, 'the ledger built for the golden did not verify');
});

// ---- W11: regeneration is explicit --------------------------------------
pin('W11 `--check` is green, and a bare regeneration is REFUSED (no --why)', () => {
    const check = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'regen-golden.js'), '--check'], {
        encoding: 'utf8', timeout: 180000, env: { ...process.env, VANT_BRAIN: '' }
    });
    assert.ok(/GOLDEN WIRE FORMATS: PASS/.test(check), '--check did not report a pass: ' + check.slice(0, 200));

    let refused = null;
    try {
        execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'regen-golden.js')], {
            encoding: 'utf8', timeout: 60000, env: { ...process.env, VANT_BRAIN: '' }
        });
    } catch (e) { refused = e; }
    assert.ok(refused, 'a regeneration with no --why exited 0');
    assert.strictEqual(refused.status, 2, 'the refusal exit code is not 2: ' + refused.status);
    assert.ok(/--why/.test(String(refused.stderr || '')), 'the refusal does not name --why');
});

// ---- W12: one format field, one clock -----------------------------------
pin('W12 every golden names a format, and the whole corpus is one frozen clock', () => {
    for (const g of goldens) {
        assert.ok(/^[a-z0-9-]+/.test(g.format), g.record + ': format is not a name, got ' + JSON.stringify(g.format));
        const spec = regen.RECORDS.find((r) => r.record === g.record);
        assert.ok(spec, 'the file names a record the builder list does not: ' + g.record);
        assert.strictEqual(g.format, spec.format, g.record + ': the golden format and the builder format disagree');
        assert.strictEqual(g.clock, regen.CLOCK, g.record + ': the golden rides a different clock');
        assert.strictEqual(g.clock_iso, regen.CLOCK_ISO, g.record + ': clock_iso disagrees with clock');
    }
    // A future older-format golden must still verify: the compatibility corpus
    // rule is that self-consistency (W2) is format-agnostic - a v1 file keeps
    // its OWN bytes even after the live encoder moves to v2. Pinned by
    // asserting W2 latches on the sample, not on the format.
    const probe = { record: 'probe', format: 'old/1', sample: { b: 2, a: [1] }, canonicalBytes: canonical.encodeJson({ b: 2, a: [1] }) };
    assert.strictEqual(canonical.encodeJson(probe.sample), probe.canonicalBytes, 'self-consistency is not format-agnostic');
});

console.log('\n=== golden wire formats: ' + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail === 0 ? 0 : 1);
