#!/usr/bin/env node
/**
 * Audit round 35 pins - `vant notices` exit codes.
 *
 * The bin used the USAGE code for every refusal (post failures, bridge
 * refusals) and exited 0 after a pull where every peer failed, so
 * `vant notices pull && sync-something` proceeded on a board that was never
 * updated. The house contract (bin/events, bin/embed) is refusal 1, usage 2,
 * --help 0; usage means "you typed it wrong", refusal means "it was understood
 * and denied".
 *
 * A CLI cannot tell a typo'd --ttl-ms from 0 either: `parseInt(x) || 0` made
 * `--ttl-ms nonsense` silently STICKY, so a malformed flag is usage now.
 *
 *   N1  --help exits 0
 *   N2  an empty board lists fine (exit 0, "(board empty)")
 *   N3  a missing title is USAGE (2) with the usage line
 *   N4  a malformed --ttl-ms is USAGE (2) and writes nothing (pre-fix: exit 0
 *       and a sticky note)
 *   N5  CONTROL: a successful post exits 0 and list --json round-trips
 *   N6  a refused bridge exits 1 (pre-fix 2)
 *   N7  a pull where every peer failed exits non-zero (pre-fix 0)
 *   N8  a broadcast nobody accepted exits non-zero (pre-fix 0)
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round35-noticescli.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'notices.js');
const CHILD_TIMEOUT_MS = 60000;

const SCRATCH = require('./scratch-brain').scratchBrain(
    'r35ncli' + Date.now().toString(36)
);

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

let portSeed = 5000 + (process.pid % 400);
function run(argv, extraEnv) {
    portSeed++;
    const r = spawnSync(process.execPath, [BIN].concat(argv), {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, {
            VANT_BRAIN: SCRATCH,
            VANT_NODE_NAME: 'r35-cli',
            VANT_NODE_PORT: String(portSeed),
            VANT_MESH_TIMEOUT: '600',
            VANT_GATE_QUIET: '1'
        }, extraEnv || {})
    });
    return {
        code: r.status,
        signal: r.signal,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || '')
    };
}

function describe(r) {
    return 'exit=' + r.code + ' signal=' + r.signal +
        ' stdout=' + JSON.stringify(r.stdout.slice(0, 200)) +
        ' stderr=' + JSON.stringify(r.stderr.slice(0, 200));
}

// ---- fixtures -------------------------------------------------------------

// A vetted peer that cannot answer: a loopback port nobody listens on.
let ghostRegistered = false;
try {
    const registry = require('../lib/node-registry');
    registry.register({ name: 'r35-ghost', host: '127.0.0.1', port: 9, role: 'peer' });
    ghostRegistered = registry.list().some((n) => n && n.name === 'r35-ghost');
} catch (e) {
    ghostRegistered = false;
}
assert.ok(ghostRegistered,
    'fixture: the ghost peer was not registered (registry rows: ' +
    JSON.stringify((() => { try { return require('../lib/node-registry').list().map(n => n && n.name); } catch (e) { return String(e && e.message); } })()) + ')');

// ---- pins -----------------------------------------------------------------

check('N1 --help exits 0', () => {
    const r = run(['--help']);
    assert.strictEqual(r.code, 0, describe(r));
    assert.ok(/USAGE:/i.test(r.stdout), 'no usage block: ' + describe(r));
});

check('N2 an empty board lists fine', () => {
    const r = run(['list']);
    assert.strictEqual(r.code, 0, describe(r));
    assert.ok(/board empty|\[/.test(r.stdout), 'unexpected list output: ' + describe(r));
});

check('N3 a missing title is USAGE (2)', () => {
    const r = run(['post']);
    assert.strictEqual(r.code, 2, 'usage must be 2, got ' + describe(r));
    assert.ok(/Usage:/i.test(r.stderr), 'no usage line: ' + describe(r));
});

check('N4 a malformed --ttl-ms is USAGE (2) and writes nothing', () => {
    const bad = run(['post', 'r35-bad-ttl', '--ttl-ms', 'nonsense']);
    assert.strictEqual(bad.code, 2,
        'a malformed ttl must be usage 2, got ' + describe(bad));
    const board = run(['list', '--json']);
    assert.strictEqual(board.code, 0, describe(board));
    let rows = null;
    try { rows = JSON.parse(board.stdout); } catch (e) { rows = String(board.stdout).trim(); }
    const titles = Array.isArray(rows) ? rows.map((n) => n.title) : [];
    assert.ok(!titles.includes('r35-bad-ttl'),
        'the refused post landed on the board anyway: ' + JSON.stringify(titles));
});

check('N5 CONTROL: a successful post exits 0 and list --json round-trips', () => {
    const post = run(['post', 'r35-good', '--body', 'hello', '--ttl-ms', '60000']);
    assert.strictEqual(post.code, 0, describe(post));
    assert.ok(/posted note-/.test(post.stdout), 'no post receipt: ' + describe(post));
    const list = run(['list', '--json']);
    assert.strictEqual(list.code, 0, describe(list));
    let rows = null;
    try { rows = JSON.parse(list.stdout); } catch (e) { rows = null; }
    assert.ok(Array.isArray(rows), 'list --json did not parse: ' + describe(list));
    assert.ok(rows.some((n) => n && n.title === 'r35-good'),
        'the posted note is missing: ' + JSON.stringify(rows.map((n) => n && n.title)));
});

check('N6 a refused bridge exits 1', () => {
    const r = run(['bridge', 'r35-topic-that-does-not-exist']);
    assert.strictEqual(r.code, 1,
        'a refusal must be 1 (usage is 2), got ' + describe(r));
    assert.ok(/bridge refused/.test(r.stderr), 'no refusal message: ' + describe(r));
});

check('N7 a pull where every peer failed exits non-zero', () => {
    const r = run(['pull', '--all']);
    assert.notStrictEqual(r.code, 0,
        'a total pull failure still exited 0: ' + describe(r));
    assert.ok(/Board not updated/.test(r.stderr) || /Board not updated/.test(r.stdout),
        'the failure was not named: ' + describe(r));
});

check('N8 a broadcast nobody accepted exits non-zero', () => {
    const r = run(['broadcast']);
    assert.notStrictEqual(r.code, 0,
        'a broadcast that reached no peer still exited 0: ' + describe(r));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
