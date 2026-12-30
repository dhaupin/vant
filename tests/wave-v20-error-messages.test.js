#!/usr/bin/env node
/**
 * Wave v20 error messages and exit codes (T1239-VANT-ASRSW).
 *
 * Bad input must say what went wrong, name a next step, and exit with the
 * right code: 2 for usage/bad input, 1 for a refused operation, 0 for help or
 * success. No raw stack trace. Groups:
 *   E1 wrong flags and missing values (lock, secret, error, encrypt, memory)
 *   E2 bad task keys (task-ids gate + allocator)
 *   E3 no brain found (brain switch/load/push/pop/merge/delete/geo/compact/restore)
 *   E4 locked brain (lock contention, absent release, bad lock flags)
 *   E5 bad password / bad horcrux (brain-unlock, encrypt decrypt)
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v20-error-messages.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const TASK_IDS = path.join(ROOT, 'scripts', 'task-ids.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v20-error-'));
const MODELS = path.join(TMP, 'models');
fs.mkdirSync(path.join(MODELS, 'private', 'vant'), { recursive: true });
fs.mkdirSync(path.join(MODELS, 'private', 'empty'), { recursive: true });
fs.mkdirSync(path.join(MODELS, 'public', 'vant'), { recursive: true });
fs.writeFileSync(path.join(MODELS, 'state.json'), JSON.stringify({
    stack: ['vant'], currentBrain: 'vant', currentBrainType: 'private'
}));
process.once('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function cleanEnv(extra = {}) {
    const env = {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: TMP,
        TMPDIR: TMP,
        TMP: TMP,
        TEMP: TMP,
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1'
    };
    return Object.assign(env, extra);
}

function run(args, extra = {}) {
    const r = spawnSync(process.execPath, [VANT, ...args], {
        cwd: TMP,
        env: cleanEnv(extra),
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL'
    });
    return {
        status: r.status,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function runNode(script, args = [], extra = {}) {
    const r = spawnSync(process.execPath, [script, ...args], {
        cwd: TMP,
        env: cleanEnv(extra),
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL'
    });
    return {
        status: r.status,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function assertNoStack(r, label) {
    assert.ok(!/\n\s+at\s+/.test(r.out), label + ' leaked a stack trace: ' + r.out.slice(0, 300));
    assert.ok(!/\b(TypeError|ReferenceError|SyntaxError)\b/.test(r.out),
        label + ' leaked a raw error type: ' + r.out.slice(0, 300));
}

function assertRefusal(r, code, patterns, label) {
    assert.strictEqual(r.status, code, label + ' exited ' + r.status + ' (want ' + code + '): ' + r.out.slice(0, 300));
    for (const re of patterns) {
        assert.ok(re.test(r.out), label + ' missing ' + re + ': ' + r.out.slice(0, 320));
    }
    assertNoStack(r, label);
}

function assertControl(r, patterns, label) {
    assert.strictEqual(r.status, 0, label + ' exited ' + r.status + ': ' + r.out.slice(0, 300));
    for (const re of patterns) {
        assert.ok(re.test(r.out), label + ' missing ' + re + ': ' + r.out.slice(0, 320));
    }
    assertNoStack(r, label);
}

console.log('\nT1239-VANT-ASRSW wave v20 error messages and exit codes\n');

// ---- E1: wrong flags and missing values --------------------------------
check('E1a wrong flags name the option and a help path', () => {
    const cases = [
        [['lock', 'status', '--bogus'], /Unknown option: --bogus/, /vant lock --help/],
        [['lock', 'acquire', '--bogus'], /Unknown option: --bogus/, /vant lock --help/],
        [['secret', '--bogus'], /Unknown option: --bogus/, /vant secret --help/],
        [['secret', 'info', '--bogus'], /Unknown option: --bogus/, /vant secret --help/],
        [['secret', 'list', '--bogus'], /Unknown option: --bogus/, /vant secret --help/],
        [['error', '--bogus'], /Unknown option: --bogus/, /vant error --help/],
        [['error', 'list', '--bogus'], /Unknown option: --bogus/, /vant error --help/],
        [['encrypt', '--bogus'], /Unknown option: --bogus/, /vant encrypt --help/],
        [['encrypt', 'hash', '--bogus'], /Unknown option: --bogus/, /vant encrypt --help/],
        [['memory', 'query', '--bogus'], /Unknown option: --bogus/, /Usage: vant memory query <key>/],
        [['memory', 'recover', '--bogus'], /Unknown option: --bogus/, /Usage: vant memory recover/],
        [['brain', 'switch', '--bogus'], /Unknown option: --bogus/, /Usage: vant brain switch/],
        [['brain', 'compact', '--bogus'], /Unknown option: --bogus/, /Usage: vant brain compact/],
        [['brain', 'restore', '--bogus'], /Unknown option: --bogus/, /Usage: vant brain restore/],
        [['brain', 'set', 'mode', 'dual', '--bogus'], /Unknown option: --bogus/, /Usage: vant brain set/],
        [['brain', 'push', '--bogus'], /Unknown option: --bogus/, /Usage: vant brain push/],
        [['brain', 'geo', '--bogus'], /Unknown option: --bogus/, /Usage: vant brain geo/]
    ];
    for (const [argv, a, b] of cases) {
        assertRefusal(run(argv), 2, [a, b], 'vant ' + argv.join(' '));
    }
});

check('E1b missing values fail with usage and exit 2', () => {
    const cases = [
        [['lock', '--agent'], /Option --agent needs a value/, /vant lock --help/],
        [['secret', 'set'], /Missing secret type or value/, /Usage: vant secret set/],
        [['error', 'explain'], /Missing error code/, /Usage: vant error explain/],
        [['encrypt', 'encrypt'], /Missing data/, /Usage: vant encrypt encrypt/],
        [['encrypt', 'decrypt'], /Missing data/, /Usage: vant encrypt decrypt/],
        [['encrypt', 'verify'], /Missing hash or data/, /Usage: vant encrypt verify/],
        [['memory', 'recall'], /Missing argument: key/, /Usage: vant memory recall <key>/],
        [['memory', 'state', 'k'], /Missing key or value/, /Usage: vant memory state/],
        [['memory', 'learn', 'k'], /Missing key or content/, /Usage: vant memory learn/],
        [['memory', 'address'], /Missing data/, /Usage: vant memory address/],
        [['memory', 'distrust'], /Missing argument: source pattern/, /Usage: vant memory distrust/],
        [['memory', 'resolve', 'k', '--expect-rev'], /Option --expect-rev needs a value/, /Usage: vant memory resolve/],
        [['brain', 'push'], /Missing brain name/, /Usage: vant brain push/],
        [['brain', 'pop'], /Missing brain name/, /Usage: vant brain pop/],
        [['brain', 'load'], /Missing brain name or key/, /Usage: vant brain load/],
        [['brain', 'merge'], /Missing key/, /Usage: vant brain merge/],
        [['brain', 'delete'], /Missing brain name/, /Usage: vant brain delete/],
        [['brain', 'import'], /Missing source path or --name/, /Usage: vant brain import/],
        [['brain', 'adopt'], /Missing staged import name/, /Usage: vant brain adopt/],
        [['brain', 'geo', 'load'], /Missing barcode/, /Usage: vant brain geo load/],
        [['brain', 'geo', 'store', 'k'], /Missing key or JSON value/, /Usage: vant brain geo store/]
    ];
    for (const [argv, a, b] of cases) {
        assertRefusal(run(argv), 2, [a, b], 'vant ' + argv.join(' '));
    }
});

check('E1c invalid secret types and bad brain subcommands refuse cleanly', () => {
    assertRefusal(run(['secret', 'info', '../bad']), 2, [/Invalid secret type/, /vant secret list/], 'secret bad type');
    assertRefusal(run(['brain', 'geo', 'bogus']), 2, [/Unknown geo command: bogus/, /Usage: vant brain geo/], 'brain geo bogus');
    assertRefusal(run(['brain', 'geo', 'store', 'k', 'notjson']), 2, [/Invalid JSON value/, /Usage: vant brain geo store/], 'brain geo bad json');
    assertRefusal(run(['brain', 'import', 'x.json', '--name', 'x', '--bogus']), 2, [/Unknown option: --bogus/, /Usage: vant brain import/], 'brain import flag');
    assertRefusal(run(['brain', 'adopt', 'x', '--bogus']), 2, [/Unknown option: --bogus/, /Usage: vant brain adopt/], 'brain adopt flag');
    assertRefusal(run(['secret', 'bogus']), 2, [/Unknown command: bogus/, /vant secret --help/], 'secret bogus');
    assertRefusal(run(['error', 'bogus']), 2, [/Unknown error command: bogus/, /vant error --help/], 'error bogus');
    assertRefusal(run(['brain', 'bogus']), 2, [/Unknown brain command: bogus/, /vant brain --help/], 'brain bogus');
});

// ---- E2: bad task keys ------------------------------------------------
check('E2a task-ids refuses bad keys with the expected format and next step', () => {
    const badLedger = path.join(TMP, 'bad-tasks.md');
    fs.writeFileSync(badLedger, 'Task key: T1000-VANT-BAD!\n');
    const r = runNode(TASK_IDS, ['check', '--root', TMP, '--tasks', badLedger, '--offline']);
    assertRefusal(r, 1, [/malformed task key/, /expected T<number>-<LANE>-<nonce>/, /scripts\/task-ids\.js next/], 'task-ids malformed');
    const r2 = runNode(TASK_IDS, ['check', '--bogus']);
    assertRefusal(r2, 2, [/unknown argument --bogus/, /usage: node scripts\/task-ids\.js/], 'task-ids unknown flag');
    const r3 = runNode(TASK_IDS, ['next', '--lane']);
    assertRefusal(r3, 2, [/--lane needs a value/, /node scripts\/task-ids\.js next --lane/], 'task-ids missing value');
});

check('E2b task-ids clean ledger still passes', () => {
    const goodLedger = path.join(TMP, 'good-tasks.md');
    fs.writeFileSync(goodLedger, 'Task key: T1000-VANT-W4ERA\n');
    const r = runNode(TASK_IDS, ['check', '--root', TMP, '--tasks', goodLedger, '--offline']);
    assertControl(r, [/TASK IDS: PASS/], 'task-ids clean');
});

// ---- E3: no brain found ------------------------------------------------
check('E3a missing brain switch/push/load/merge/pop/delete refuse with next step', () => {
    assertRefusal(run(['brain', 'switch', 'nosuch']), 1,
        [/Brain not found: nosuch/, /vant brain list/], 'brain switch missing');
    assertRefusal(run(['brain', 'push', 'nosuch']), 1,
        [/Brain not found: nosuch/, /vant brain list/], 'brain push missing');
    const load = run(['brain', 'load', 'nosuch']);
    assertRefusal(load, 1, [/Brain load failed for "nosuch"/, /vant brain list/], 'brain load missing');
    assert.ok(!/\[BRAIN PIPELINE\]/.test(load.stderr), 'brain load missing still printed pipeline INFO: ' + load.stderr.slice(0, 200));
    assertRefusal(run(['brain', 'merge', 'nosuch']), 1,
        [/Not found in any brain: nosuch/, /vant brain list/], 'brain merge missing');
    assertRefusal(run(['brain', 'pop', 'nosuch']), 1,
        [/is not on the stack/, /vant brain stack/], 'brain pop missing');
    assertRefusal(run(['brain', 'delete', 'nosuch', '--yes']), 1,
        [/BRAIN_NOT_FOUND/, /vant brain list/], 'brain delete missing');
});

check('E3b brain --bogus and geo commands refuse usage with exit 2', () => {
    assertRefusal(run(['brain', '--bogus']), 2, [/Unknown brain command: --bogus/, /vant brain --help/], 'brain --bogus');
    assertRefusal(run(['brain', 'geo', 'load']), 2, [/Missing barcode/, /Usage: vant brain geo load/], 'brain geo load missing');
    assertRefusal(run(['brain', 'pop', 'nosuch', 'extra']), 2, [/Unexpected argument: extra/, /Usage: vant brain pop/], 'brain pop extra');
});

// ---- E4: locked brain --------------------------------------------------
check('E4a lock contention and absent release exit 1 with next steps', () => {
    const bad = run(['lock', 'acquire', '--bogus']);
    assertRefusal(bad, 2, [/Unknown option: --bogus/, /vant lock --help/], 'lock bad flag');
    const first = run(['lock', 'acquire'], { VANT_AGENT_ID: 'holder' });
    assertControl(first, [/Lock acquired/, /Token:/], 'lock first acquire');
    try {
        const second = run(['lock', 'acquire'], { VANT_AGENT_ID: 'other' });
        assertRefusal(second, 1, [/Could not acquire lock/, /Held by: holder|held/i, /Next:/, /vant lock status/], 'lock contention');
        assert.ok(!/\[INFO\] \[brain-lock\]/.test(second.out), 'lock contention still printed INFO noise: ' + second.out.slice(0, 200));
        const rel = run(['lock', 'release'], { VANT_AGENT_ID: 'holder' });
        assertControl(rel, [/Lock released/], 'lock release');
    } finally {
        run(['lock', 'force'], { VANT_AGENT_ID: 'holder' });
    }
    const nothing = run(['lock', 'release'], { VANT_BRAIN: 'empty', VANT_AGENT_ID: 'empty-agent' });
    assertRefusal(nothing, 1, [/No lock to release/, /Next:/, /vant lock status/], 'lock absent release');
    assertRefusal(run(['lock', 'release', 'tok', 'extra']), 2, [/Unexpected argument: extra/, /Usage: vant lock release/], 'lock release extra');
    assertRefusal(run(['lock', 'install', 'extra']), 2, [/Unexpected argument: extra/, /Usage: vant lock install/], 'lock install extra');
});

// ---- E5: bad password and bad horcrux ----------------------------------
check('E5a encrypt decrypt bad key/ciphertext names the failure and next step', () => {
    const errors = require('../lib/error');
    const Encrypt = require('../lib/encrypt');
    const cipher = Encrypt.encrypt('secret value', 'key-one');
    const wrongKey = run(['encrypt', 'decrypt', cipher], { VANT_AUTH_KEY: 'key-two' });
    assertRefusal(wrongKey, 1, [/Decryption failed: wrong key or corrupted data/, /Check the key from VANT_AUTH_KEY/], 'encrypt wrong key');
    assert.ok(!/Decryption failed.*Decryption failed/i.test(wrongKey.out), 'encrypt duplicated the failure prefix: ' + wrongKey.out);
    const badFormat = run(['encrypt', 'decrypt', 'not-a-cipher'], { VANT_AUTH_KEY: 'key-one' });
    assertRefusal(badFormat, 1, [/Decryption failed: Invalid cipher format/, /retry/], 'encrypt bad cipher');
    const noKey = run(['encrypt', 'decrypt', 'not-a-cipher']);
    assertRefusal(noKey, 1, [/No auth key resolvable/, /Set one of these and retry/], 'encrypt missing key');
    assert.ok(errors && Encrypt);
});

check('E5b brain-unlock bad password/bad stone/missing file refuse cleanly', () => {
    const stego = require('../lib/stego');
    const carrier = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
    const stone = path.join(TMP, 'stone-p_right.svg');
    const bogus = path.join(TMP, 'bogus.svg');
    fs.writeFileSync(stone, stego.encodeSvg(JSON.stringify({ teams: [{ id: 'one' }], orgs: [], depts: [] }), carrier, 'right'));
    fs.writeFileSync(bogus, '<svg><rect/></svg>');
    const info = run(['brain-unlock', '--info', stone]);
    assertControl(info, [/Encrypted: yes/, /Password required: yes/], 'brain-unlock --info valid');
    const missing = run(['brain-unlock', '--info', path.join(TMP, 'missing.svg')]);
    assertRefusal(missing, 1, [/File not found: .*missing\.svg/, /Check the path/], 'brain-unlock --info missing');
    assert.ok(!/File not found/.test(missing.stdout), 'missing file was printed to stdout');
    const notStone = run(['brain-unlock', '--info', bogus]);
    assertRefusal(notStone, 1, [/Not a valid horcrux file/, /Check that it is a Vant/], 'brain-unlock --info bogus');
    assertRefusal(run(['brain-unlock', '--bogus']), 2, [/Unknown option "--bogus"/, /vant brain-unlock --help/], 'brain-unlock flag');
    assertRefusal(run(['brain-unlock', stone, '--bogus']), 2, [/Unknown option "--bogus"/, /vant brain-unlock --help/], 'brain-unlock trailing flag');
    assertRefusal(run(['brain-unlock', '--status', '--clear']), 2, [/Choose one action/, /vant brain-unlock --help/], 'brain-unlock conflicting');
    const noPw = run(['brain-unlock', stone]);
    assertRefusal(noPw, 1, [/Password required/, /Set the env var or run interactively/], 'brain-unlock no password');
    const wrongPw = run(['brain-unlock', stone], { VANT_BRAIN_PASSWORD: 'wrong' });
    assertRefusal(wrongPw, 1, [/Decryption failed: wrong key or corrupted data/, /Check the password/, /VANT_BRAIN_PASSWORD/], 'brain-unlock wrong password');
    assert.ok(!/Decryption failed.*Decryption failed/i.test(wrongPw.out), 'brain-unlock duplicated the failure prefix: ' + wrongPw.out);
    const badStone = run(['brain-unlock', bogus], { VANT_BRAIN_PASSWORD: 'right' });
    assertRefusal(badStone, 1, [/Not a valid horcrux file/, /Check that it is a Vant/], 'brain-unlock bogus stone');
    const ok = run(['brain-unlock', stone], { VANT_BRAIN_PASSWORD: 'right' });
    assertControl(ok, [/Brain unlocked successfully/, /Teams: 1/], 'brain-unlock valid control');
});

// ---- E6: memory/secret controls and exit codes -------------------------
check('E6 bad input does not leave memory/secret/error controls broken', () => {
    assertRefusal(run(['memory', 'resolve', 'nosuch-key']), 1,
        [/MEMORY_INPUT_INVALID: no live row/, /Next:/], 'memory resolve absent row');
    const resolved = run(['memory', 'resolve', 'nosuch-key']);
    assert.ok(!/\[BRAIN PIPELINE\]/.test(resolved.stderr), 'memory error printed pipeline INFO noise');
    const state = run(['memory', 'state', 'err-control', 'value-1']);
    assertControl(state, [/Stored: err-control/], 'memory state control');
    const recall = run(['memory', 'recall', 'err-control']);
    assertControl(recall, [/value-1/], 'memory recall control');
    assert.ok(!/\[BRAIN PIPELINE\]/.test(recall.stderr), 'memory control printed pipeline INFO noise');
    assertRefusal(run(['error', 'code', 'BOGUS']), 2, [/Unknown error code: BOGUS/, /vant error list/], 'error code bogus');
    assertControl(run(['error', 'code', 'NOT_FOUND']), [/Error info: NOT_FOUND/], 'error code real');
    assertControl(run(['error', 'code', 'toString']), [/Unknown code/], 'error code prototype control');
    assertControl(run(['secret', 'info', 'github']), [/Env key: GITHUB_TOKEN/], 'secret info control');
    assertControl(run(['secret', 'get', 'github'], { GITHUB_TOKEN: 'ghp_wave20_control' }), [/github:/], 'secret get control');
    assertRefusal(run(['secret', 'get', 'github']), 1, [/No secret available/, /Set the env var or run interactively/], 'secret get missing env');
    assertControl(run(['encrypt', 'generate-id']), [/^[0-9a-f-]{36}$/m], 'encrypt generate-id control');
});

// ---- E7: top-level and onboard input guards ---------------------------
check('E7 top-level unknown flags and onboard missing/flag input refuse usage with exit 2', () => {
    const top = run(['--bogus']);
    assertRefusal(top, 2, [/Unknown option: --bogus/, /vant help/], 'top-level --bogus');
    assert.ok(!/\[brain\]|\[config\]/.test(top.out), 'top-level flag refusal printed hydration noise: ' + top.out.slice(0, 200));
    const unk = run(['nope']);
    assertRefusal(unk, 1, [/Unknown command: nope/, /vant help/], 'top-level unknown command');
    assert.ok(!/\[brain\]|\[config\]/.test(unk.out), 'unknown command printed hydration noise: ' + unk.out.slice(0, 200));
    assertRefusal(run(['onboard', 'read']), 2, [/Missing filename/, /Usage: vant onboard read/], 'onboard read missing');
    assertRefusal(run(['onboard', 'read', '--bogus']), 2, [/Unknown option: --bogus/, /Usage: vant onboard/], 'onboard read flag');
    assertRefusal(run(['onboard', 'search']), 2, [/Missing search term/, /Usage: vant onboard search/], 'onboard search missing');
});

console.log('\n=== T1239-VANT-ASRSW error-message pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
