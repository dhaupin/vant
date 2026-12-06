#!/usr/bin/env node
/**
 * The CLI usability pins (2026-12-04 pass).
 *
 * Every pin here is a verb that LIED - it printed a confirmation for a change
 * nothing made, advertised something the dispatcher did not route, or swallowed
 * a flag typo - turned into a verdict a script can trust. The point is not the
 * exact wording; it is that the DOOR answers: 0 when it did the thing (or was
 * asked for help), 2 when the request was malformed, 1 when a real refusal
 * stopped it, and never "Unknown command" for a verb the docs advertise.
 *
 *   V1 routed-but-unlisted bins    - `vant audit-ledger` / `vant events` are
 *                                    documented and real; the dispatcher had no
 *                                    row, so both answered "Unknown command".
 *   V2 the help page is complete   - `vant help` names EVERY routed verb,
 *                                    either in its curated banner or in the
 *                                    computed "Also routed" tail. A new verb
 *                                    cannot fall out of both lists.
 *   V3 a bad port is a usage error - `vant mcp|headless|server --port banana`
 *                                    bound the DEFAULT port with no error.
 *   V4 no fake sudo                - `vant sudo enable` flipped nothing and
 *                                    said "Enabling sudo..."; `run` printed
 *                                    "Running with sudo: <cmd>" and spawned
 *                                    nothing.
 *   V5 no fake shell               - `vant shell script|interactive` started
 *                                    things that do not exist.
 *   V6 bare carrier is usage       - it printed usage and exited 1 (a RUNTIME
 *                                    code) for a missing required verb.
 *   V7 routed verbs answer help (CONTROL) - `vant help <verb>` must never say
 *                                    "No help entry" for a routed verb. It
 *                                    held before this pass too; it is here so
 *                                    the next routing change keeps it true.
 *   V8 no shadowed help rows        - the table mixes 'quoted', "double" and
 *                                    bare keys, so the same verb can be added
 *                                    twice and silently shadowed (this pass
 *                                    nearly did exactly that). A duplicate key
 *                                    is a defect whether or not it changes
 *                                    output.
 *
 * Run: node tests/cli-usability.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vant.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

function run(argv, cwd) {
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    delete env.VANT_BRAIN;
    delete env.VANT_BRAIN_SOURCE;
    return spawnSync(process.execPath, [BIN, ...argv], {
        cwd: cwd || fs.mkdtempSync(path.join(os.tmpdir(), 'vant-ux-')),
        env,
        encoding: 'utf8',
        timeout: 30000
    });
}

// (lint) Built from a char code: an \x1b escape inside a regex LITERAL is a
// `no-control-regex` error, and `npm run lint` over tests/ gates the ci job.
const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
const strip = (s) => String(s || '').replace(ANSI, '');
const both = (r) => strip(r.stdout) + strip(r.stderr);

// The router table, read the way the surface gate reads it: top-level keys of
// the COMMANDS literal, minus the null (inline-handler) entries.
function routedVerbs() {
    const src = fs.readFileSync(BIN, 'utf8');
    const start = src.indexOf('const COMMANDS = {');
    assert.ok(start !== -1, 'bin/vant.js must keep its COMMANDS table');
    const body = src.slice(start);
    const end = body.indexOf('\n};');
    const table = body.slice(0, end);
    const out = [];
    for (const m of table.matchAll(/^ {4}(?:'([a-z0-9-]+)'|([a-z0-9-]+)):\s*(.+)$/gm)) {
        const key = m[1] || m[2];
        const value = (m[3] || '').trim();
        if (/^null/.test(value) || value.startsWith('//')) continue;
        out.push(key);
    }
    return out;
}

// ── V1 routed-but-unlisted bins ──────────────────────────────────────────
test('V1 `vant audit-ledger` is routed (documented + real since pass 118)', () => {
    const r = run(['audit-ledger']);
    assert.strictEqual(r.status, 0, 'a read-only inspector on an empty tree is a clean run: ' + both(r).slice(0, 200));
    assert.ok(!/Unknown command/.test(both(r)), 'routed, not unknown');
    assert.ok(/audit/i.test(both(r)), 'it says what it found (or that there is nothing)');
});

test('V1 `vant events stats` is routed (the event-bus observability door)', () => {
    const r = run(['events', 'stats']);
    assert.strictEqual(r.status, 0, 'sink stats must answer on a fresh tree: ' + both(r).slice(0, 200));
    assert.ok(!/Unknown command/.test(both(r)), 'routed, not unknown');
    assert.ok(/sink/i.test(both(r)), 'it reports sink state');
});

// ── V2 the help page is complete ─────────────────────────────────────────
test('V2 `vant help` names every routed verb (banner + computed tail)', () => {
    const r = run(['help']);
    assert.strictEqual(r.status, 0, 'help is a successful request');
    const text = strip(r.stdout);
    const verbs = routedVerbs();
    assert.ok(verbs.length > 100, 'sanity: the router table parsed (' + verbs.length + ')');
    // The curated banner names a verb as `vant <verb>`; the computed tail names
    // the rest as bare tokens. A verb is covered when EITHER list has it.
    const tail = (text.split('Also routed')[1] || '').split('Every command:')[0];
    const tailTokens = new Set(tail.split(/[\s,]+/).filter(Boolean));
    const missing = verbs.filter((k) => !tailTokens.has(k)
        && !new RegExp('(^|\\s)vant ' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=\\s|$)', 'm').test(text));
    assert.deepStrictEqual(missing, [], 'unlisted routed verbs: ' + missing.join(', '));
    assert.ok(/vant help <verb>/.test(text), 'and it points at the per-verb door');
});

// ── V3 a bad port is a usage error ───────────────────────────────────────
for (const [label, argv] of [
    ['mcp', ['mcp', '--port', 'banana']],
    ['headless', ['headless', '--port', 'banana']],
    ['server', ['server', '--port', 'banana']]
]) {
    test('V3 `vant ' + label + ' --port banana` exits 2 and names the flag', () => {
        const r = run(argv);
        assert.strictEqual(r.status, 2, label + ' must refuse a non-port as usage, not bind the default (got ' + r.status + ')');
        assert.ok(/port/i.test(both(r)) && /1-65535|banana/.test(both(r)), 'the refusal names the value');
    });
}

test('V3 CONTROL a real port passes the rail (bind then killed by the harness)', () => {
    // `vant mcp --port 3457 --help` never binds: it is the help path, and it
    // proves the validator does not refuse a legitimate number.
    const r = run(['mcp', '--port', '3457', '--help']);
    assert.strictEqual(r.status, 0, 'a valid port + --help stays a help request: ' + both(r).slice(0, 200));
});

// ── V4 no fake sudo ──────────────────────────────────────────────────────
test('V4 `vant sudo enable` refuses instead of announcing a switch it cannot flip', () => {
    const r = run(['sudo', 'enable']);
    assert.strictEqual(r.status, 2, 'usage refusal (there is no global switch), got ' + r.status);
    const out = both(r);
    assert.ok(!/Enabling sudo\.\.\./.test(out), 'no false confirmation');
    assert.ok(/per-task scope/i.test(out), 'it says what privilege actually is');
    assert.ok(/vant sudo template/.test(out), 'and names the door that grants one');
});

test('V4 `vant sudo run <cmd>` never claims to have run anything it did not', () => {
    const r = run(['sudo', 'run', 'echo', 'hi']);
    const out = both(r);
    assert.ok(!/Running with sudo/.test(out), 'the old lie is gone');
    // Either it really ran (exit 0, "hi") or it refused with a reason (exit 1).
    if (r.status === 0) assert.ok(/hi/.test(out), 'if it exits 0 it really ran the command');
    else assert.strictEqual(r.status, 1, 'a gate refusal is a runtime exit, got ' + r.status);
});

test('V4 `vant sudo run` with no command is a usage error', () => {
    assert.strictEqual(run(['sudo', 'run']).status, 2);
});

// ── V5 no fake shell ─────────────────────────────────────────────────────
test('V5 `vant shell script|interactive` refuse (nothing backs them)', () => {
    const s = run(['shell', 'script', '/tmp/x.sh']);
    assert.strictEqual(s.status, 2, 'script is unsupported, got ' + s.status);
    assert.ok(!/Running script:/.test(both(s)), 'no false confirmation');
    const i = run(['shell', 'interactive']);
    assert.strictEqual(i.status, 2, 'no PTY door, got ' + i.status);
    assert.ok(!/Starting interactive shell/.test(both(i)), 'no false confirmation');
});

test('V5 bare `vant shell` is a help request, an unknown verb is not', () => {
    // (ci parity, 2026-12-04) The smoke pass calls every bin with NO ARGS and
    // judges exit semantics: a usage screen on STDOUT passes, a one-line
    // complaint on STDERR is a failure. `vant shell` with no args exited 2 with
    // empty stdout, so smoke:shell went red and took `ci` and `ceiling` with
    // it. The help text is the usage screen; an unknown verb still refuses.
    const bare = run(['shell']);
    assert.strictEqual(bare.status, 0, 'no args prints help and exits 0, got ' + bare.status);
    assert.ok(/Vant Shell CLI/.test(bare.stdout), 'the help goes to stdout, got: ' + both(bare).slice(0, 120));
    assert.strictEqual(run(['shell', 'nonsense']).status, 2, 'an unknown verb is still a usage error');
});

test('V5 `vant shell exec <cmd>` reports the gate, never a fake run', () => {
    const r = run(['shell', 'exec', 'echo', 'hi']);
    const out = both(r);
    assert.ok(!/^Executing:/m.test(out), 'the old "Executing:" line is gone');
    if (r.status === 0) assert.ok(/hi/.test(out), 'if it exits 0 it really ran');
    else {
        assert.strictEqual(r.status, 1, 'refusal is a runtime exit, got ' + r.status);
        assert.ok(/exec/.test(out), 'the refusal names the scope');
    }
});

// ── V6 bare carrier is a usage error ─────────────────────────────────────
test('V6 bare `vant carrier` is a usage error, `--help` is a request', () => {
    assert.strictEqual(run(['carrier']).status, 2, 'missing required verb = usage (was 1)');
    assert.strictEqual(run(['carrier', '--help']).status, 0, 'help stays 0');
});

// ── V7 routed verbs answer help (CONTROL) ────────────────────────────────
test('V7 every routed verb has a help page (no "No help entry")', () => {
    const missing = [];
    for (const k of routedVerbs()) {
        const r = run(['help', k]);
        if (/No help entry/.test(both(r))) missing.push(k);
    }
    assert.deepStrictEqual(missing, [], 'routed verbs with no help row: ' + missing.join(', '));
});

// ── V8 no shadowed help rows ─────────────────────────────────────────────
test('V8 bin/help.js has no duplicate rows (a shadowed row hides a fix)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin', 'help.js'), 'utf8');
    const start = src.indexOf('const COMMANDS = {');
    const table = src.slice(start, src.indexOf('\n};', start));
    // Every quoting style must be included: the pre-pass parse missed the
    // DOUBLE-quoted rows and reported seven verbs as missing that were there,
    // which is how a duplicate nearly landed.
    const seen = new Map();
    for (const m of table.matchAll(/^ {4}(?:'([a-z0-9-]+)'|"([a-z0-9-]+)"|([a-z0-9-]+)):\s*\{/gm)) {
        const k = m[1] || m[2] || m[3];
        seen.set(k, (seen.get(k) || 0) + 1);
    }
    const dups = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
    assert.deepStrictEqual(dups, [], 'duplicate help rows: ' + dups.join(', '));
});

// ── V9 the no-arg usage invocation (round 59b) ──────────────────────────
// Two bins answered the bare invocation wrongly, and the CI smoke batch grades
// exit semantics + a non-empty STDOUT, so both were RED on the base:
//   * `vant embed` defaulted its verb to the literal string 'help', which no
//     branch handled -> "Unknown embed verb: help" for a verb nobody typed.
//   * `vant bot` loaded the Telegram client first, so with no token it exited
//     1 with an EMPTY stdout and a "[ERROR] Bot failed" line instead of usage.
// V9a/V9c are discriminating; V9b is the CONTROL (an explicit bogus verb is
// still a usage refusal, rc 2).
function runBin(name, argv, env) {
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', name + '.js'), ...argv], {
        cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'vant-ux-')),
        env: { ...process.env, VANT_GATE_QUIET: '1', ...(env || {}) },
        encoding: 'utf8',
        timeout: 30000
    });
}

test('V9a bare `vant embed` presents usage on stdout (rc 1), never a phantom verb', () => {
    const r = runBin('embed', []);
    assert.strictEqual(r.status, 1, 'a bare bin is a usage invocation: rc ' + r.status);
    assert.ok(strip(r.stdout).trim().length > 0, 'usage must reach STDOUT, not stderr only');
    assert.ok(/embed/i.test(strip(r.stdout)), 'the usage screen names the tool');
    assert.ok(!/Unknown embed verb/i.test(both(r)), 'it must not name a verb the operator never typed');
});

test('V9b CONTROL an explicit bogus embed verb is still a usage refusal (rc 2)', () => {
    const r = runBin('embed', ['definitely-not-a-verb']);
    assert.strictEqual(r.status, 2, 'unknown verb is a usage error: rc ' + r.status);
    assert.ok(/unknown embed verb/i.test(both(r)), 'the refusal names the verb');
});

test('V9c bare `vant bot` presents usage on stdout instead of a failed start', () => {
    const env = { ...process.env };
    delete env.TELEGRAM_BOT_TOKEN;
    const r = runBin('bot', [], env);
    assert.strictEqual(r.status, 1, 'no token is a usage invocation: rc ' + r.status);
    assert.ok(/TELEGRAM_BOT_TOKEN/.test(strip(r.stdout)), 'usage names the env the bot needs, on STDOUT');
    assert.ok(!/Bot failed/i.test(both(r)), 'no stack-shaped failure for a missing token');
});

console.log('\n=== cli-usability: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed === 0 ? 0 : 1);
