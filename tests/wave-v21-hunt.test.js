#!/usr/bin/env node
/**
 * Wave v21 hunt pins (T1244-VANT-M52GC).
 *
 * Four argument/error-truth bugs found in unowned CLI/release helpers:
 *
 *   H1  resolution: invalid --ttl was parsed as NaN and still wrote a
 *       resolution; unknown flags became missing filenames; invalid delta
 *       limits/statuses were silently accepted. Bad input must refuse with
 *       exit 2 before any ledger or brain-file write.
 *   H2  validate: only the first token was read, so `--schema --bogus` and
 *       `--check extra` ran the check and exited 0. Whole-argv validation must
 *       refuse unknown/extra/conflicting arguments with exit 2; help wins.
 *   H3  hybrid: extra positional arguments, conflicting actions and unknown
 *       flags were ignored when a known flag was present, so `--set repo
 *       public extra` wrote the privacy config and `--public --private`
 *       started a push. Invalid input must exit 2 before side effects.
 *   H4  release-notes: `--full-out` and `--changelog` with a missing/empty
 *       value were silently dropped, printing a release body instead of
 *       refusing. Both must exit 2 with no body output.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v21-hunt.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const RELEASE_NOTES = path.join(ROOT, 'scripts', 'release-notes.js');
const TMP_ROOT = path.join(ROOT, 'tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });

let passed = 0;
let failed = 0;
const failures = [];
const dirs = [];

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

function makeWorld(withIdentity) {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'wave-v21-hunt-'));
    dirs.push(dir);
    if (withIdentity) {
        fs.mkdirSync(path.join(dir, 'models', 'public', 'vant'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'models', 'state.json'), JSON.stringify({
            stack: ['vant'], currentBrain: 'vant', currentBrainType: 'private'
        }));
        fs.writeFileSync(path.join(dir, 'models', 'public', 'vant', 'identity.md'),
            '# identity\n\n- Test entry\n');
    }
    return dir;
}

function cleanEnv(dir) {
    return {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: dir,
        TMPDIR: dir,
        TMP: dir,
        TEMP: dir,
        VANT_BRAIN: 'vant',
        VANT_BRAIN_QUIET: '1',
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1',
        VANT_NODE_PARITY: 'off'
    };
}

function run(bin, args, cwd) {
    const r = spawnSync(process.execPath, [bin, ...args], {
        cwd,
        env: cleanEnv(cwd),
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

function runVant(args, cwd) {
    return run(VANT, args, cwd);
}

function assertRefusal(r, code, patterns, label) {
    assert.strictEqual(r.status, code, label + ' exited ' + r.status + ' (want ' + code + '): ' + r.out.slice(0, 300));
    for (const re of patterns) {
        assert.ok(re.test(r.out), label + ' missing ' + re + ': ' + r.out.slice(0, 320));
    }
    assert.ok(!/\n\s+at\s+/.test(r.out), label + ' leaked a stack trace: ' + r.out.slice(0, 300));
}

process.once('exit', () => {
    for (const dir of dirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
});

console.log('\nT1244-VANT-M52GC wave v21 hunt pins\n');

check('H1 resolution refuses bad TTL, limits, statuses and flags before writing', () => {
    const dir = makeWorld(true);
    const ledger = path.join(dir, 'models', 'public', 'vant', '.resolution.json');
    const identity = path.join(dir, 'models', 'public', 'vant', 'identity.md');
    const original = fs.readFileSync(identity, 'utf8');
    assertRefusal(runVant(['resolution', 'resolve', 'identity.md', 'Test entry', 'reason', '--ttl', 'notanumber'], dir),
        2, [/--ttl must be a positive whole number/], 'resolution bad ttl');
    assertRefusal(runVant(['resolution', 'resolve', 'identity.md', 'Test entry', 'reason', '--ttl'], dir),
        2, [/--ttl needs a positive whole number/], 'resolution missing ttl');
    assertRefusal(runVant(['resolution', 'resolve', 'identity.md', 'Test entry', 'reason', '--ttl', '0'], dir),
        2, [/--ttl must be a positive whole number/], 'resolution zero ttl');
    assertRefusal(runVant(['resolution', 'resolve', '--bogus', 'entry', 'reason'], dir),
        2, [/Unknown option: --bogus/], 'resolution flag as file');
    assertRefusal(runVant(['resolution', 'deltas', 'identity.md', 'abc'], dir),
        2, [/Invalid limit: abc/], 'resolution bad delta limit');
    assertRefusal(runVant(['resolution', 'list', 'bogus'], dir),
        2, [/Invalid status: bogus/], 'resolution bad status');
    assertRefusal(runVant(['resolution', 'status', 'extra'], dir),
        2, [/Unexpected argument: extra/], 'resolution status extra');
    assert.ok(!fs.existsSync(ledger), 'refused resolution commands wrote a ledger');
    assert.strictEqual(fs.readFileSync(identity, 'utf8'), original, 'refused resolution commands changed the brain file');

    const ok = runVant(['resolution', 'resolve', 'identity.md', 'Test entry', 'reason', '--ttl', '60000'], dir);
    assert.strictEqual(ok.status, 0, 'valid resolution control exited ' + ok.status + ': ' + ok.out.slice(0, 200));
    assert.ok(fs.existsSync(ledger), 'valid resolution control wrote no ledger');
    const parsed = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    assert.ok(parsed.resolutions && parsed.resolutions[0] && parsed.resolutions[0].expiresAt,
        'valid resolution control lost its TTL');
    const deltas = runVant(['resolution', 'deltas', 'identity.md', '5'], dir);
    assert.strictEqual(deltas.status, 0, 'valid deltas control exited ' + deltas.status + ': ' + deltas.out.slice(0, 200));
});

check('H2 validate rejects unknown, extra and conflicting arguments', () => {
    const dir = makeWorld(false);
    assertRefusal(runVant(['validate', '--schema', '--bogus'], dir),
        2, [/unknown argument "--bogus"/], 'validate unknown flag');
    assertRefusal(runVant(['validate', '--check', 'extra'], dir),
        2, [/argument "extra"/], 'validate extra positional');
    assertRefusal(runVant(['validate', '--schema', '--ledger'], dir),
        2, [/argument "--ledger"/], 'validate conflicting actions');
    const help = runVant(['validate', '--schema', '--help'], dir);
    assert.strictEqual(help.status, 0, 'validate help after flag exited ' + help.status + ': ' + help.out.slice(0, 200));
    assert.ok(/Usage: vant validate/.test(help.stdout), 'validate help printed no usage');
    const ok = runVant(['validate', '--schema'], dir);
    assert.strictEqual(ok.status, 0, 'validate --schema control exited ' + ok.status + ': ' + ok.out.slice(0, 200));
    assert.ok(/valid/i.test(ok.stdout), 'validate --schema control printed no verdict');
});

check('H3 hybrid rejects extra args, conflicting actions and unknown flags before work', () => {
    const dir = makeWorld(false);
    const privacy = path.join(dir, 'models', 'private', 'vant', '.privacy.json');
    assertRefusal(runVant(['hybrid', '--set', 'repo', 'public', 'extra'], dir),
        2, [/Unexpected argument: extra/], 'hybrid extra arg');
    assertRefusal(runVant(['hybrid', '--public', '--private'], dir),
        2, [/Choose one action/], 'hybrid conflicting actions');
    assertRefusal(runVant(['hybrid', '--set', 'repo'], dir),
        2, [/--set needs <repo> <public\|private>/], 'hybrid missing privacy');
    assertRefusal(runVant(['hybrid', '--set', 'repo', 'maybe'], dir),
        2, [/--set privacy must be public or private/], 'hybrid bad privacy');
    assertRefusal(runVant(['hybrid', '--public', '--bogus'], dir),
        2, [/Unknown option: --bogus/], 'hybrid unknown flag');
    assert.ok(!fs.existsSync(privacy), 'refused hybrid commands wrote the privacy config');
    const ok = runVant(['hybrid', '--set', 'repo', 'public'], dir);
    assert.strictEqual(ok.status, 0, 'valid hybrid --set control exited ' + ok.status + ': ' + ok.out.slice(0, 200));
    assert.ok(fs.existsSync(privacy), 'valid hybrid --set control wrote no privacy config');
    assert.ok(/public/.test(fs.readFileSync(privacy, 'utf8')), 'valid hybrid --set control did not record public');
});

check('H4 release-notes refuses missing/empty option values without printing a body', () => {
    const dir = makeWorld(false);
    const changelog = path.join(dir, 'CHANGELOG.md');
    fs.writeFileSync(changelog, '# Changelog\n\n## [9.9.9] - test\n\n### Round 1\n\n- item one\n');
    const missingOut = run(RELEASE_NOTES, ['9.9.9', '--changelog=' + changelog, '--full-out'], ROOT);
    assertRefusal(missingOut, 2, [/--full-out needs a file path/], 'release-notes missing --full-out value');
    assert.strictEqual(missingOut.stdout, '', 'missing --full-out value still printed a body');
    const emptyOut = run(RELEASE_NOTES, ['9.9.9', '--changelog=' + changelog, '--full-out='], ROOT);
    assertRefusal(emptyOut, 2, [/--full-out needs a file path/], 'release-notes empty --full-out');
    assert.strictEqual(emptyOut.stdout, '', 'empty --full-out value still printed a body');
    const missingChangelog = run(RELEASE_NOTES, ['0.8.6', '--changelog'], ROOT);
    assertRefusal(missingChangelog, 2, [/--changelog needs a file path/], 'release-notes missing --changelog value');
    assert.strictEqual(missingChangelog.stdout, '', 'missing --changelog value still printed a body');
    const emptyChangelog = run(RELEASE_NOTES, ['0.8.6', '--changelog='], ROOT);
    assertRefusal(emptyChangelog, 2, [/--changelog needs a file path/], 'release-notes empty --changelog');

    const outFile = path.join(dir, 'full.md');
    const ok = run(RELEASE_NOTES, ['9.9.9', '--changelog=' + changelog, '--full-out=' + outFile], ROOT);
    assert.strictEqual(ok.status, 0, 'valid release-notes control exited ' + ok.status + ': ' + ok.out.slice(0, 200));
    assert.ok(fs.existsSync(outFile) && /item one/.test(fs.readFileSync(outFile, 'utf8')),
        'valid release-notes control wrote no full file');
});

console.log('\n=== T1244-VANT-M52GC wave v21 hunt: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
