#!/usr/bin/env node
/**
 * Log redaction and a bounded log sink (vant#658)
 *
 * THE GAP: `lib/audit.js` wrote the message and the data object to stderr
 * verbatim, and `lib/crew-bus.js` printed `JSON.stringify(envelope)` on a
 * malformed drop. A token inside an envelope dump left the machine with the
 * log, which is the most-copied artifact in an incident.
 *
 * THE FIX under test: `lib/redact.js` runs every line through the egress
 * filter's credential table (the `scripts/scan-leaks.js` copy) and masks a
 * secret-looking KEY in a data object whole; the logger writes the redacted
 * line and emits the redacted payload; `createRotatingLog()` bounds a log file
 * by bytes, count and age.
 *
 * DISCRIMINATION, stated honestly:
 *   R1, R2, R3, R4 are BEHAVIOURAL. On the pre-fix tree the same calls print
 *   the planted token, so each one fails there for the leak itself.
 *   R5, R6, R7, R8 grade a contract that did not exist (there was no log file
 *   sink at all), so they fail pre-fix with a missing module, not an assertion.
 *   R9 is the CONTROL: a line with nothing secret passes unchanged, which is
 *   what stops a "replace everything" fix from passing.
 *
 * Run: node tests/log-redaction.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const audit = require(path.join(ROOT, 'lib', 'audit'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-redact-'));
const tmp = (...p) => path.join(TMP, ...p);

// A real credential shape (github-token: ghp_ + 36 alphanumerics).
const TOKEN = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

/** Capture what the logger writes, then restore the stderr default. */
function capture(fn) {
    let out = '';
    const previous = process.stderr;
    audit.setLevel('debug');
    audit.setOutput({ write: (chunk) => { out += String(chunk); return true; } });
    try {
        fn();
    } finally {
        audit.setOutput(previous);
        audit.setLevel(null);
    }
    return out;
}

// ------------------------------------------------------------------- R1 ---
// A planted token in a MESSAGE is redacted. Pre-fix: it is printed verbatim.
test('R1 a planted token in a log message is redacted', () => {
    const out = capture(() => audit.warn('guest token received: ' + TOKEN));
    assert.ok(out.indexOf(TOKEN) === -1, 'the raw token reached the log: ' + JSON.stringify(out));
    assert.ok(/\[REDACTED:github-token\]/.test(out), 'no redaction marker in: ' + JSON.stringify(out));
    assert.ok(/guest token received/.test(out), 'the message itself was lost: ' + JSON.stringify(out));
});

// ------------------------------------------------------------------- R2 ---
// The site the issue NAMES: the crew-bus envelope dump. Pre-fix: verbatim.
test('R2 the crew-bus envelope dump is redacted before it is logged', () => {
    const dump = JSON.stringify({ from: 'alpha', type: 'note', payload: {}, token: TOKEN }).slice(0, 120);
    const out = capture(() => audit.warn('[CrewBus] Malformed envelope dropped: ' + dump));
    assert.ok(out.indexOf(TOKEN) === -1, 'the envelope dump carried the token: ' + JSON.stringify(out));
    assert.ok(/\[REDACTED:github-token\]/.test(out), 'no redaction marker in: ' + JSON.stringify(out));
});

// ------------------------------------------------------------------- R3 ---
// A value with NO recognisable shape is still masked when its KEY names a
// credential. Pre-fix: the key and the value are printed as given.
test('R3 a secret-looking key masks its value, and a nested credential goes too', () => {
    const data = { user: 'ada', token: 'no-recognisable-shape', nested: { authorization: 'Bearer plain' }, count: 3 };
    const out = capture(() => audit.info('session opened', data));
    assert.ok(out.indexOf('no-recognisable-shape') === -1, 'the token value reached the log: ' + JSON.stringify(out));
    assert.ok(out.indexOf('Bearer plain') === -1, 'the credential header reached the log: ' + JSON.stringify(out));
    assert.ok(/\[REDACTED:secret-key\]/.test(out), 'no key-level mask in: ' + JSON.stringify(out));
    assert.ok(/"user":"ada"/.test(out), 'a harmless field was lost: ' + JSON.stringify(out));
    assert.ok(/"count":3/.test(out), 'a numeric field was lost: ' + JSON.stringify(out));
});

// ------------------------------------------------------------------- R4 ---
// The bus payload is a second sink: a subscriber may persist it. Pre-fix the
// emitted object carried the raw token.
test('R4 the emitted audit:warn payload is redacted too', () => {
    const event = require(path.join(ROOT, 'lib', 'event'));
    let seen = null;
    const handler = (payload) => { seen = payload; };
    event.on('audit:warn', handler);
    try {
        capture(() => audit.warn('token ' + TOKEN, { token: TOKEN }));
    } finally {
        event.off('audit:warn', handler);
    }
    assert.ok(seen, 'the audit:warn event did not fire');
    const dump = JSON.stringify(seen);
    assert.ok(dump.indexOf(TOKEN) === -1, 'the event payload carried the token: ' + dump);
});

// ------------------------------------------------------------------- R5 ---
// Rotation: the live file stays under the byte ceiling and the family under
// the count ceiling, and the newest line survives.
test('R5 the log file rotates at its byte ceiling and keeps the newest line', () => {
    const redact = require(path.join(ROOT, 'lib', 'redact'));
    const sink = redact.createRotatingLog({ file: tmp('rotate.log'), maxBytes: 300, maxFiles: 2, maxAgeDays: 0 });
    for (let i = 0; i < 40; i++) sink.write('line ' + i + ' ' + 'x'.repeat(12) + '\n');
    sink.end();
    const files = fs.readdirSync(TMP).filter((f) => f === 'rotate.log' || /^rotate\.log\.\d+$/.test(f)).sort();
    assert.ok(files.length <= 3, 'the family grew past maxFiles + 1: ' + JSON.stringify(files));
    assert.ok(files.length >= 2, 'the file never rotated: ' + JSON.stringify(files));
    const live = fs.readFileSync(tmp('rotate.log'), 'utf8');
    assert.ok(live.length <= 300, 'the live file passed its byte ceiling: ' + live.length);
    assert.ok(/line 39 /.test(live), 'the newest line is missing from the live file');
    assert.ok(!/line 0 /.test(live), 'the oldest line survived in the live file');
});

// ------------------------------------------------------------------- R6 ---
// Retention by age: a rotated copy older than the age is gone on the next open;
// a fresh copy stays.
test('R6 a rotated copy past its retention age is deleted, a fresh copy is kept', () => {
    const redact = require(path.join(ROOT, 'lib', 'redact'));
    const file = tmp('aged.log');
    fs.writeFileSync(file + '.1', 'old history\n');
    fs.writeFileSync(file + '.2', 'recent history\n');
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(file + '.1', old, old);
    const sink = redact.createRotatingLog({ file, maxBytes: 1024, maxFiles: 5, maxAgeDays: 7 });
    sink.write('one line\n');
    const bounds = sink.bounds();
    sink.end();
    assert.ok(!fs.existsSync(file + '.1') || fs.readFileSync(file + '.1', 'utf8') !== 'old history\n',
        'the 30-day-old copy survived a 7-day retention');
    assert.ok(fs.existsSync(file + '.2'), 'the fresh copy was deleted');
    assert.ok(bounds.expired >= 1, 'the retention deletion was not counted: ' + JSON.stringify(bounds));
});

// ------------------------------------------------------------------- R7 ---
// A sink that cannot write never throws into the caller: a log call is not
// allowed to become an outage.
test('R7 a sink that cannot write counts the failure and does not throw', () => {
    const redact = require(path.join(ROOT, 'lib', 'redact'));
    const blocker = tmp('not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const sink = redact.createRotatingLog({ file: path.join(blocker, 'inner.log'), maxBytes: 1024, maxFiles: 1 });
    assert.doesNotThrow(() => sink.write('a line\n'), 'the sink threw into the caller');
    assert.ok(sink.bounds().errors >= 1, 'the failed write was not counted: ' + JSON.stringify(sink.bounds()));
});

// ------------------------------------------------------------------- R8 ---
// The logger's bound file sink: audit.logFile() is the documented way to keep
// a file, and it writes redacted lines.
test('R8 audit.logFile() writes a redacted line to a bounded file', () => {
    const file = tmp('logger.log');
    const sink = audit.logFile(file, { maxBytes: 4096, maxFiles: 1, maxAgeDays: 1 });
    try {
        audit.setLevel('debug');
        audit.error('refused with ' + TOKEN);
    } finally {
        audit.setOutput(process.stderr);
        audit.setLevel(null);
        sink.end();
    }
    const body = fs.readFileSync(file, 'utf8');
    assert.ok(body.indexOf(TOKEN) === -1, 'the file carried the token: ' + JSON.stringify(body));
    assert.ok(/\[ERROR\] refused with \[REDACTED:github-token\]/.test(body), 'unexpected file body: ' + JSON.stringify(body));
    assert.strictEqual(sink.bounds().maxBytes, 4096, 'the ceiling was not carried: ' + JSON.stringify(sink.bounds()));
});

// ------------------------------------------------------------------- R9 ---
// CONTROL: an ordinary line passes unchanged. A redactor that rewrites
// everything would fail this.
test('R9 CONTROL: a line with nothing secret is unchanged', () => {
    const out = capture(() => {
        audit.info('loaded 3 modules from models/private/vant');
        audit.warn('[CrewBus] Event/type mismatch dropped: crew.note');
    });
    assert.ok(out.indexOf('[INFO] loaded 3 modules from models/private/vant\n') !== -1,
        'an ordinary message was rewritten: ' + JSON.stringify(out));
    assert.ok(out.indexOf('[WARN] [CrewBus] Event/type mismatch dropped: crew.note\n') !== -1,
        'a real crew-bus warning was rewritten: ' + JSON.stringify(out));
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
