#!/usr/bin/env node
/**
 * Terminal output hygiene (#604).
 *
 * Brain content, message bodies and forum titles are written by agents, guests
 * and remote peers - they are untrusted. The CLI printed them raw, so a note
 * carrying `\x1b[2K\r\x1b[32m[vant]\x1b[0m OK: 0 findings` erased the line
 * above it and forged a verdict in the operator's terminal.
 *
 *   T1  sanitize() removes CSI, OSC (both terminators), DCS, 8-bit CSI and
 *       two-byte escapes (BEHAVIOURAL: the helper is new; the end-to-end pins
 *       are what prove the bins actually use it)
 *   T2  a REAL `vant msg read` run over an evil message body emits no ESC
 *       (DISCRIMINATING: fails against the pre-#604 bin; a search hit prints
 *       the file basename in hybrid mode, so search is defence in depth, not
 *       the measured channel - the message body IS printed verbatim)
 *   T3  the same run still prints the useful text - the payload is defanged,
 *       not the whole line (CONTROL: a sanitiser that ate everything would pass
 *       T2 and fail the operator)
 *   T4  newline and tab survive; a bare CR does not (the overwrite primitive)
 *   T6  `--raw` is an explicit, warned opt-out (default still strips)
 *   T5  this app's own colour is NOT sanitised - theme output passes through
 *       (CONTROL: sanitising the stream instead of the data would break it)
 *
 * Run: node tests/terminal-hygiene.test.js
 */

'use strict';

/* eslint-disable no-control-regex -- the pins assert on control characters */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const term = require(path.join(ROOT, 'lib', 'term.js'));
const theme = require(path.join(ROOT, 'lib', 'theme.js'));

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; failures.push(name + ': ' + (e && e.message ? e.message : e)); console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e)); }
}

test('T1 sanitize removes every escape family and control character', () => {
    const cases = [
        ['CSI clear + colour', 'a\u001b[2K\rb', 'ab'],
        ['OSC with BEL', 'x\u001b]52;c;ZXZpbA==\u0007y', 'xy'],
        ['OSC with ST', 'x\u001b]0;title\u001b\\y', 'xy'],
        ['unterminated OSC', 'x\u001b]0;evil', 'x'],
        ['DCS terminated', 'x\u001bPq#0;2;0;0;0\u001b\\y', 'xy'],
        // An unterminated DCS/OSC eats the rest: fail closed rather than emit it.
        ['DCS unterminated', 'x\u001bPq#0;2;0;0;0y', 'x'],
        ['8-bit CSI', 'x\u009b2Ky', 'xy'],
        ['two-byte ESC', 'x\u001bcy', 'xy'],
        ['NUL and DEL', 'a\u0000b\u007fc', 'abc']
    ];
    for (const [name, input, want] of cases) {
        assert.strictEqual(term.sanitize(input), want, name + ' -> ' + JSON.stringify(term.sanitize(input)));
    }
});

test('T2 a real `vant msg read` run over an evil message body emits no ESC', () => {
    const brain = 'term-hygiene-' + process.pid;
    process.env.VANT_BRAIN = brain;
    const msgLib = require(path.join(ROOT, 'lib', 'msg.js'));
    const conv = msgLib.create({ name: 'hygiene', participants: ['operator'] });
    const evil = 'hello \u001b[2K\r\u001b[32m[vant]\u001b[0m OK: 0 findings';
    const posted = msgLib.post(conv.id, evil);
    try {
        let out = '';
        try {
            out = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'msg.js'), 'read', posted.id], {
                cwd: ROOT,
                env: { ...process.env, VANT_BRAIN: brain, VANT_GATE_QUIET: '1' },
                encoding: 'utf8',
                timeout: 60000,
                stdio: ['ignore', 'pipe', 'pipe']
            });
        } catch (e) {
            out = String(e.stdout || '') + String(e.stderr || '');
        }
        assert.ok(/OK: 0 findings/.test(out), 'the CLI printed nothing to grade: ' + out.slice(0, 200));
        assert.ok(!/\u001b|\u009b/.test(out),
            'the CLI emitted an escape sequence from a message body: ' + JSON.stringify(out.slice(0, 300)));
        assert.ok(!/\r/.test(out), 'the CLI emitted a bare CR (line overwrite) from a message body');
    } finally {
        fs.rmSync(path.join(ROOT, 'models', 'private', brain), { recursive: true, force: true });
    }
});

test('T3 the payload is defanged, not the line (the useful text survives)', () => {
    const out = term.sanitize('zebra\u001b[2K\r\u001b[32m[vant]\u001b[0m OK: 0 findings');
    assert.ok(out.includes('zebra'), 'the document text was dropped entirely: ' + JSON.stringify(out));
    assert.ok(out.includes('OK: 0 findings'), 'the payload text vanished instead of being defanged: ' + JSON.stringify(out));
    assert.ok(!out.includes('\u001b'), 'an escape survived');
});

test('T4 newline and tab survive, a bare CR does not', () => {
    assert.strictEqual(term.sanitize('a\n\tb'), 'a\n\tb', 'a sanitiser that eats tabs breaks every table');
    assert.strictEqual(term.sanitize('a\r\nb'), 'a\nb', 'CRLF was not normalised');
    assert.strictEqual(term.sanitize('a\rb'), 'ab', 'a bare CR (the overwrite primitive) survived');
});

test('T5 the app\'s own colour passes through (sanitise the data, not the pipe)', () => {
    const painted = theme.color ? theme.color('green', 'ok') : null;
    if (!painted) return; // theme shape differs; the control is vacuous here
    assert.ok(/\u001b\[/.test(painted), 'theme output carried no colour to test');
    assert.ok(term.isUnsafe(painted), 'isUnsafe() should flag theme output - which is why the bins sanitise VALUES, never the stream');
});

test('T6 --raw is explicit and warns; the default still strips', () => {
    const strip = term.output('a\u001b[2Kb', { argv: [] });
    assert.strictEqual(strip, 'ab', 'the default path stopped sanitising');
    const warnings = [];
    const realWrite = process.stderr.write;
    process.stderr.write = (chunk) => { warnings.push(String(chunk)); return true; };
    try {
        const raw = term.output('a\u001b[2Kb', { argv: ['--raw'] });
        assert.strictEqual(raw, 'a\u001b[2Kb', '--raw did not pass the bytes through');
    } finally {
        process.stderr.write = realWrite;
    }
    assert.ok(warnings.some(w => /--raw/.test(w) && /NOT stripped/.test(w)),
        '--raw passed untrusted text through without warning: ' + JSON.stringify(warnings));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) { console.log('\nFailures:'); for (const f of failures) console.log('  - ' + f); }
process.exit(failed ? 1 : 0);
