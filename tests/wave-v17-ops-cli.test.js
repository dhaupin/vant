#!/usr/bin/env node
/**
 * T1227-VANT-XTEW6: ops CLI whole-argv and side-effect pins.
 *
 * Covers the ops bin group: repos, tmp, trace, auth, watch, run, setup,
 * runop and cron. Every refusal must exit 2 before an action or write; --help
 * must win over destructive subcommands; invalid values must not start work.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wave17-ops-'));
process.once('exit', () => {
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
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

function fixture(tag) {
    const dir = path.join(SCRATCH, tag);
    fs.mkdirSync(path.join(dir, 'models', 'private', 'wave17ops'), { recursive: true });
    return dir;
}

const BASE_ENV = {
    VANT_BRAIN: 'wave17ops',
    VANT_GATE_STRICT: '0',
    VANT_GATE_QUIET: '1',
    VANT_NODE_PARITY: 'off',
    VANT_MCP_PORT: '0'
};

function runBin(bin, args, cwd, extraEnv) {
    const r = spawnSync(process.execPath, [path.join(BIN, bin), ...args], {
        cwd: cwd || SCRATCH,
        encoding: 'utf8',
        timeout: 20000,
        killSignal: 'SIGKILL',
        input: '',
        env: Object.assign({}, process.env, BASE_ENV, extraEnv || {})
    });
    return {
        code: r.status,
        signal: r.signal,
        timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'),
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function runNode(code, cwd) {
    return spawnSync(process.execPath, ['-e', code], {
        cwd,
        encoding: 'utf8',
        timeout: 20000,
        env: Object.assign({}, process.env, BASE_ENV)
    });
}

console.log('\nT1227-VANT-XTEW6 wave v17 ops CLI pins\n');

check('R1 repos refuses extra, conflicting and valueless flags before writing', () => {
    const dir = fixture('repos');
    const cfg = path.join(dir, 'models', 'private', 'wave17ops', 'repos', 'config.json');
    for (const args of [
        ['--register', 'alpha', 'https://example.invalid/a.git', '--list'],
        ['--register', 'alpha', '--bogus'],
        ['--list', 'extra'],
        ['--mount', 'alpha', '--unmount', 'alpha']
    ]) {
        const r = runBin('repos.js', args, dir);
        assert.strictEqual(r.code, 2, 'repos ' + args.join(' ') + ' exited ' + r.code + ': ' + r.out.slice(-160));
    }
    assert.ok(!fs.existsSync(cfg), 'a refused repos command wrote the registry');
    const help = runBin('repos.js', ['--mount', 'alpha', '--help'], dir);
    assert.strictEqual(help.code, 0, 'repos --mount alpha --help exited ' + help.code);
    assert.ok(/Usage: vant repos/.test(help.stdout), 'repos --mount --help did not show usage: ' + help.out.slice(0, 200));
    assert.ok(!/Mounted/.test(help.out), 'repos --mount --help still mounted: ' + help.out.slice(0, 200));
    const reg = runBin('repos.js', ['--register', 'alpha', 'https://example.invalid/a.git'], dir);
    assert.strictEqual(reg.code, 0, 'control repos register exited ' + reg.code + ': ' + reg.out.slice(-160));
    const list = runBin('repos.js', ['--list'], dir);
    assert.strictEqual(list.code, 0, 'control repos list exited ' + list.code);
    assert.ok(/alpha/.test(list.stdout), 'control list missed the registered repo');
});

check('T1 tmp refuses flags/extra args and missing content before boot, and clean --help keeps files', () => {
    const dir = fixture('tmp');
    for (const args of [['clean', '--bogus'], ['list', '--bogus'], ['clean', 'extra'], ['create'], ['create', '--bogus']]) {
        const r = runBin('tmp.js', args, dir);
        assert.strictEqual(r.code, 2, 'tmp ' + args.join(' ') + ' exited ' + r.code + ': ' + r.out.slice(-160));
    }
    const help = runBin('tmp.js', ['clean', '--help'], dir);
    assert.strictEqual(help.code, 0, 'tmp clean --help exited ' + help.code);
    assert.ok(/Vant Tmp CLI/.test(help.stdout), 'tmp clean --help printed no help: ' + help.out.slice(0, 200));
    const made = runBin('tmp.js', ['create', 'keep-me'], dir);
    assert.strictEqual(made.code, 0, 'control tmp create exited ' + made.code + ': ' + made.out.slice(-160));
    const afterHelp = runBin('tmp.js', ['list'], dir);
    assert.strictEqual(afterHelp.code, 0, 'control tmp list exited ' + afterHelp.code);
    assert.ok(/Temp files \(workspace\): 1\b/.test(afterHelp.stdout), 'tmp clean --help removed the temp file: ' + afterHelp.stdout.slice(0, 200));
    const cleaned = runBin('tmp.js', ['clean'], dir);
    assert.strictEqual(cleaned.code, 0, 'control tmp clean exited ' + cleaned.code + ': ' + cleaned.out.slice(-160));
});

check('T2 trace clear refuses extras and help keeps the span ledger', () => {
    const dir = fixture('trace');
    const seed = runNode(
        "const t=require(" + JSON.stringify(path.join(ROOT, 'lib', 'trace')) + ");" +
        "const s=t.begin('pin','op');t.endSpan(s,{ok:true});",
        dir
    );
    assert.strictEqual(seed.status, 0, 'trace seed failed: ' + String(seed.stderr || '').slice(0, 200));
    const count = () => {
        const r = runBin('trace.js', ['--json'], dir);
        assert.strictEqual(r.code, 0, 'trace --json exited ' + r.code + ': ' + r.out.slice(-160));
        return JSON.parse(r.stdout).count;
    };
    assert.strictEqual(count(), 1, 'seeded span was not visible');
    const help = runBin('trace.js', ['clear', '--help'], dir);
    assert.strictEqual(help.code, 0, 'trace clear --help exited ' + help.code);
    assert.ok(/Vant Trace/.test(help.stdout), 'trace clear --help printed no help');
    assert.strictEqual(count(), 1, 'trace clear --help dropped the span ledger');
    const extra = runBin('trace.js', ['clear', 'extra'], dir);
    assert.strictEqual(extra.code, 2, 'trace clear extra exited ' + extra.code);
    assert.strictEqual(count(), 1, 'trace clear extra dropped the span ledger');
    const flag = runBin('trace.js', ['--bogus'], dir);
    assert.strictEqual(flag.code, 2, 'trace --bogus exited ' + flag.code);
    const helpLater = runBin('trace.js', ['--json', '--help'], dir);
    assert.strictEqual(helpLater.code, 0, 'trace --json --help exited ' + helpLater.code);
    assert.ok(/Vant Trace/.test(helpLater.stdout), 'trace --json --help did not show help');
    const cleared = runBin('trace.js', ['clear'], dir);
    assert.strictEqual(cleared.code, 0, 'control trace clear exited ' + cleared.code + ': ' + cleared.out.slice(-160));
    assert.strictEqual(count(), 0, 'control trace clear did not clear spans');
});

check('A1 auth help wins after subcommands and missing/extra/flag args refuse', () => {
    const help = runBin('auth.js', ['session', '--help']);
    assert.strictEqual(help.code, 0, 'auth session --help exited ' + help.code);
    assert.ok(/Vant Auth CLI/.test(help.stdout), 'auth session --help printed session instead of help: ' + help.out.slice(0, 200));
    for (const args of [['token'], ['logout', '--bogus'], ['login', 'alice', 'extra'], ['verify'], ['refresh', 'extra']]) {
        const r = runBin('auth.js', args);
        assert.strictEqual(r.code, 2, 'auth ' + args.join(' ') + ' exited ' + r.code + ': ' + r.out.slice(-160));
    }
    const ok = runBin('auth.js', ['login', 'alice']);
    assert.strictEqual(ok.code, 0, 'control auth login exited ' + ok.code);
    assert.ok(/Logging in: alice/.test(ok.stdout), 'control auth login output changed: ' + ok.stdout.slice(0, 160));
});

check('W1 watch rejects invalid intervals before starting the poll loop', () => {
    for (const value of ['0', '-5', '10x', '1.5', '86401']) {
        const r = runBin('watch.js', ['--interval', value]);
        assert.ok(!r.timedOut, 'watch --interval ' + value + ' started watching instead of refusing');
        assert.strictEqual(r.code, 2, 'watch --interval ' + value + ' exited ' + r.code + ': ' + r.out.slice(-160));
        assert.ok(/interval/.test(r.stderr), 'watch --interval ' + value + ' did not name the interval: ' + r.stderr.slice(0, 160));
    }
    const help = runBin('watch.js', ['--help']);
    assert.strictEqual(help.code, 0, 'watch --help exited ' + help.code);
});

check('N1 run refuses unknown flags and extra positionals before booting', () => {
    const bad = runBin('run.js', ['--bogus']);
    assert.strictEqual(bad.code, 2, 'run --bogus exited ' + bad.code + ': ' + bad.out.slice(-160));
    const help = runBin('run.js', ['--bogus', '--help']);
    assert.strictEqual(help.code, 0, 'run --bogus --help exited ' + help.code);
    assert.ok(/Usage: vant run/.test(help.stdout), 'run --bogus --help printed no help');
    const word = runBin('run.js', ['frobnicate-xyz']);
    assert.strictEqual(word.code, 2, 'run extra positional exited ' + word.code + ': ' + word.out.slice(-160));
    assert.ok(/Unexpected argument: frobnicate-xyz/.test(word.out), 'run extra positional was not named');
    assert.ok(/Usage: vant run/.test(word.out), 'run extra positional printed no usage next step');
});

check('S1 setup refuses unknown flags before opening the wizard', () => {
    const dir = fixture('setup');
    for (const args of [['--bogus'], ['-x']]) {
        const r = runBin('setup.js', args, dir);
        assert.strictEqual(r.code, 2, 'setup ' + args.join(' ') + ' exited ' + r.code + ': ' + r.out.slice(-160));
    }
    assert.ok(!fs.existsSync(path.join(dir, 'config.ini')), 'refused setup wrote config.ini');
    const help = runBin('setup.js', ['--help'], dir);
    assert.strictEqual(help.code, 0, 'setup --help exited ' + help.code);
});

check('O1 runop help wins over stop/start and extra args refuse before the pipeline', () => {
    const help = runBin('runop.js', ['stop', '--help']);
    assert.strictEqual(help.code, 0, 'runop stop --help exited ' + help.code);
    assert.ok(/Vant Runop CLI/.test(help.stdout), 'runop stop --help printed no help: ' + help.out.slice(0, 200));
    assert.ok(!/Runtime stopped/.test(help.out), 'runop stop --help still stopped the runtime: ' + help.out.slice(0, 200));
    for (const args of [['status', '--bogus'], ['stop', '--bogus'], ['start', 'extra'], ['status', 'extra']]) {
        const r = runBin('runop.js', args);
        assert.strictEqual(r.code, 2, 'runop ' + args.join(' ') + ' exited ' + r.code + ': ' + r.out.slice(-160));
    }
    const h = runBin('runop.js', ['help']);
    assert.strictEqual(h.code, 0, 'runop help exited ' + h.code);
});

check('C1 cron help wins on subcommands and extra/missing option values refuse', () => {
    for (const args of [['list', 'junk'], ['status', 'extra'], ['remove', '--bogus'], ['run', '--bogus'], ['grant', 'missing', '--for'], ['grant', 'missing', '--by'], ['grant', 'missing', '--capability']]) {
        const r = runBin('cron.js', args);
        assert.strictEqual(r.code, 2, 'cron ' + args.join(' ') + ' exited ' + r.code + ': ' + r.out.slice(-160));
    }
    for (const args of [['run', 'missing', '--help'], ['remove', 'missing', '--help'], ['list', '--help'], ['add', '--help']]) {
        const r = runBin('cron.js', args);
        assert.strictEqual(r.code, 0, 'cron ' + args.join(' ') + ' exited ' + r.code + ': ' + r.out.slice(-160));
        assert.ok(/Vant Cron CLI/.test(r.stdout), 'cron ' + args.join(' ') + ' did not show help');
        assert.ok(!/Run failed|No scheduled job|Removed job/.test(r.out), 'cron ' + args.join(' ') + ' acted instead of showing help');
    }
    const list = runBin('cron.js', ['list']);
    assert.strictEqual(list.code, 0, 'control cron list exited ' + list.code);
});

console.log('\n' + (failed ? '\u2717 ' : '') + 'T1227-VANT-XTEW6: ' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
