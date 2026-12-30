#!/usr/bin/env node
/**
 * Wave v17 storage/ops CLI argument truth (T1226-VANT-16BAD).
 *
 * The next-round docs candidates were already fixed and pinned; this file
 * covers the fresh guards found in the storage/ops group:
 *   C1-C5  clean: early cron/list doors refuse unknown flags, conflicting cron
 *          modes, operational flags and extra targets, and --help wins before
 *          scheduling anything.
 *   P1-P3  prune: bare --stale-days/--interval refuse, stray positionals refuse.
 *   B1-B5  backup: invalid create type/extra args refuse before creating,
 *          list/schedule refuse stray flags, restore <file> --dry-run refuses
 *          before restoring, and validate refuses extra args.
 *   M1-M2  migrate: stray positionals refuse before status or --apply writes.
 *   S1-S5  storage: help anywhere, unknown flags/extra args refuse before any
 *          snapshot/restore action, and failed snapshot creates no snapshot.
 *   E1-E4  encrypt: no-arg verbs refuse extras, unknown flags refuse, -- escape
 *          and hash --help keep working.
 *   K1-K4  key: invalid numeric/conflicting split flags exit 2 before files.
 *   V1-V4  keys: unknown flags and extra principals refuse before side effects.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const tmps = [];
function tmpdir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wave17-storage-'));
    tmps.push(dir);
    return dir;
}
function run(bin, args, cwd) {
    const env = { ...process.env, VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1', VANT_BRAIN: 'probe' };
    delete env.VANT_STORAGE_ENCRYPT;
    delete env.VANT_STORAGE_KEY;
    delete env.VANT_BRAIN_PASSWORD;
    const r = spawnSync(process.execPath, [path.join(BIN, bin), ...args], {
        cwd, env, encoding: 'utf8', timeout: 30000
    });
    return {
        status: r.status === null ? -1 : r.status,
        stdout: r.stdout || '',
        stderr: r.stderr || '',
        out: (r.stdout || '') + (r.stderr || '')
    };
}

let passed = 0;
let failed = 0;
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ' — ' + String((e && e.message) || e).split('\n')[0]);
    }
}

console.log('\nT1226-VANT-16BAD: wave v17 storage/ops CLI pins\n');

// ------------------------------------------------------------------ clean
check('C1 clean cron doors refuse unknown flags before scheduling', () => {
    const dir = tmpdir();
    for (const argv of [['--setup-cron', '--bogus'], ['--list-cron', '--bogus'], ['--remove-cron', '--bogus']]) {
        const r = run('clean.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 200));
        assert(/unknown flag: --bogus/.test(r.out), 'unknown flag not named: ' + r.out.slice(0, 120));
        assert(!/\[ADD\]|\[REMOVE\]/.test(r.out), 'refused cron call changed jobs: ' + r.out.slice(0, 160));
    }
});

check('C2 conflicting clean cron modes and dry-run combinations exit 2 before action', () => {
    const dir = tmpdir();
    for (const argv of [['--setup-cron', '--remove-cron'], ['--setup-cron', '--dry-run'], ['logs', '--remove-cron']]) {
        const r = run('clean.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status);
        assert(!/\[ADD\]|\[REMOVE\]/.test(r.out), 'refused clean changed cron jobs: ' + r.out.slice(0, 160));
    }
});

check('C3 extra clean targets refuse instead of using only the first', () => {
    const r = run('clean.js', ['logs', 'tmp', '--dry-run'], tmpdir());
    assert.strictEqual(r.status, 2, 'exit ' + r.status + ': ' + r.out.slice(0, 160));
    assert(/choose one target: logs tmp/.test(r.out), 'targets not named: ' + r.out.slice(0, 160));
});

check('C4 clean --setup-cron --help prints help and schedules nothing', () => {
    const r = run('clean.js', ['--setup-cron', '--help'], tmpdir());
    assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + r.out.slice(0, 160));
    assert(/Vant Clean CLI - Unified cleanup/.test(r.out), 'help missing: ' + r.out.slice(0, 120));
    assert(!/\[ADD\]/.test(r.out), 'help scheduled cron jobs: ' + r.out.slice(0, 160));
});

check('C5 control: clean --setup-cron still schedules the four jobs', () => {
    const r = run('clean.js', ['--setup-cron'], tmpdir());
    assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + r.out.slice(0, 160));
    assert(/\[ADD\] daily-prune/.test(r.out), 'control setup lost its jobs: ' + r.out.slice(0, 160));
});

// ------------------------------------------------------------------ prune
check('P1 bare prune value flags refuse with usage exit 2', () => {
    const dir = tmpdir();
    for (const argv of [['--stale-days'], ['--interval'], ['--list', '--stale-days']]) {
        const r = run('prune.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
        assert(/needs a value/.test(r.out), 'missing-value refusal absent: ' + r.out.slice(0, 160));
        assert(!/DRY RUN|Prunable files/.test(r.out), 'prune action ran after bare flag: ' + r.out.slice(0, 160));
    }
});

check('P2 prune refuses stray positional tokens before scanning', () => {
    for (const argv of [['--dry-run', 'stray'], ['--list', 'stray'], ['help', 'stray']]) {
        const r = run('prune.js', argv, tmpdir());
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
        assert(!/Prunable files|DRY RUN/.test(r.out), 'refused prune still scanned: ' + r.out.slice(0, 160));
    }
});

check('P3 control: prune --list --stale-days=0 still works', () => {
    const r = run('prune.js', ['--list', '--stale-days=0'], tmpdir());
    assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + r.out.slice(0, 160));
    assert(/Prunable files|No prunable files/.test(r.out), 'control list output missing: ' + r.out.slice(0, 160));
});

// ------------------------------------------------------------------ backup
check('B1 backup create refuses unknown types, stray flags and extra args before creating', () => {
    const dir = tmpdir();
    for (const argv of [['create', 'bogus'], ['create', '--bogus'], ['create', 'json', 'extra']]) {
        const r = run('backup.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
        assert(/backup create/.test(r.out), 'create refusal not named: ' + r.out.slice(0, 160));
    }
    assert(!fs.existsSync(path.join(dir, 'models', 'backup')), 'refused create wrote a backup directory');
});

check('B2 backup list/schedule refuse unknown flags and extra actions', () => {
    const dir = tmpdir();
    for (const argv of [['list', '--bogus'], ['schedule', 'status', '--bogus'], ['schedule', 'start', 'extra'], ['schedule', 'bogus']]) {
        const r = run('backup.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
        assert(!/Backup scheduler started|Available backups/.test(r.out), 'refused backup action ran: ' + r.out.slice(0, 160));
    }
});

check('B3 backup restore <file> --dry-run refuses before restoring', () => {
    const dir = tmpdir();
    const brainDir = path.join(dir, 'models', 'private', 'probe');
    fs.mkdirSync(brainDir, { recursive: true });
    const identity = path.join(brainDir, 'identity.md');
    fs.writeFileSync(identity, 'before-backup\n');
    const created = run('backup.js', ['create', 'json'], dir);
    assert.strictEqual(created.status, 0, 'control create failed: ' + created.out.slice(-240));
    const m = created.stdout.match(/models\/backup\/backup-json-\d+\.json/);
    assert(m, 'create did not name the artifact: ' + created.stdout.slice(-200));
    const artifact = m[0];
    fs.writeFileSync(identity, 'after-backup\n');
    const refused = run('backup.js', ['restore', artifact, '--dry-run'], dir);
    assert.strictEqual(refused.status, 2, 'restore --dry-run exit ' + refused.status + ': ' + refused.out.slice(0, 200));
    assert(/--dry-run is only supported with --at/.test(refused.out), 'dry-run refusal not named');
    assert.strictEqual(fs.readFileSync(identity, 'utf8'), 'after-backup\n', 'ignored --dry-run restored the backup');
});

check('B4 backup restore refuses ambiguous --at + file and missing --at value', () => {
    const dir = tmpdir();
    for (const argv of [['restore', 'file.json', '--at', '2020-01-01T00:00:00Z'], ['restore', '--at'], ['restore', 'file.json', '--bogus']]) {
        const r = run('backup.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
    }
});

check('B5 backup validate/info refuse extra arguments before reading', () => {
    const dir = tmpdir();
    for (const binArgs of [['validate', 'a.json', 'extra'], ['info', '--bogus', 'a.json']]) {
        const r = run('backup.js', binArgs, dir);
        assert.strictEqual(r.status, 2, binArgs.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
    }
});

// ----------------------------------------------------------------- migrate
check('M1 migrate refuses stray positionals before status/preview', () => {
    const dir = tmpdir();
    for (const argv of [['--status', 'stray'], ['--rollback', 'id', 'stray'], ['stray']]) {
        const r = run('migrate.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 200));
        assert(/Unexpected argument/.test(r.out) || /--rollback takes at most one/.test(r.out), 'refusal not named: ' + r.out.slice(0, 200));
    }
});

check('M2 migrate --apply with a stray token refuses before writing', () => {
    const dir = tmpdir();
    const r = run('migrate.js', ['--apply', 'stray'], dir);
    assert.strictEqual(r.status, 2, 'exit ' + r.status + ': ' + r.out.slice(0, 160));
    assert(!fs.existsSync(path.join(dir, 'models')), 'refused migrate created a models tree');
    const control = run('migrate.js', ['--status'], dir);
    assert.strictEqual(control.status, 0, 'control --status exit ' + control.status + ': ' + control.out.slice(0, 160));
});

// ----------------------------------------------------------------- storage
check('S1 storage read-only commands refuse unknown flags and extra args', () => {
    const dir = tmpdir();
    for (const argv of [['status', '--bogus'], ['snapshots', '--bogus'], ['list', 'extra']]) {
        const r = run('storage.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
        assert(/unknown option|takes no arguments/.test(r.out), 'storage refusal not named: ' + r.out.slice(0, 160));
    }
});

check('S2 storage snapshot --bogus refuses and creates no snapshot', () => {
    const dir = tmpdir();
    const r = run('storage.js', ['snapshot', '--bogus'], dir);
    assert.strictEqual(r.status, 2, 'exit ' + r.status + ': ' + r.out.slice(0, 160));
    assert(/unknown option --bogus/.test(r.out), 'option not named: ' + r.out.slice(0, 160));
    assert(!fs.existsSync(path.join(dir, 'models', '.snapshots')), 'refused snapshot created a snapshot dir');
});

check('S3 storage snapshot --help prints help and creates no snapshot', () => {
    const dir = tmpdir();
    const r = run('storage.js', ['snapshot', '--help'], dir);
    assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + r.out.slice(0, 160));
    assert(/Vant Storage CLI/.test(r.out), 'help missing');
    assert(!fs.existsSync(path.join(dir, 'models', '.snapshots')), 'help created a snapshot dir');
});

check('S4 storage restore/unsnapshot refuse extra args before acting', () => {
    const dir = tmpdir();
    for (const argv of [['restore', 'id', 'extra'], ['unsnapshot', 'id', 'extra'], ['snapshot', 'label', 'extra']]) {
        const r = run('storage.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
    }
});

check('S5 control: storage snapshot <label> still captures the models tree', () => {
    const dir = tmpdir();
    const brainDir = path.join(dir, 'models', 'private', 'probe');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.writeFileSync(path.join(brainDir, 'identity.md'), '# probe\n');
    const r = run('storage.js', ['snapshot', 'wave17'], dir);
    assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + r.out.slice(0, 200));
    assert(/Snapshot/.test(r.out) && fs.existsSync(path.join(dir, 'models', '.snapshots')), 'control snapshot did not land');
});

// ----------------------------------------------------------------- encrypt
check('E1 encrypt no-arg verbs refuse unknown flags and extra tokens', () => {
    const dir = tmpdir();
    for (const argv of [['generate-id', '--bogus'], ['key', 'extra'], ['generate-id', 'extra']]) {
        const r = run('encrypt.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
    }
});

check('E2 encrypt data verbs refuse unknown flags before hashing', () => {
    const r = run('encrypt.js', ['hash', '--bogus'], tmpdir());
    assert.strictEqual(r.status, 2, 'exit ' + r.status + ': ' + r.out.slice(0, 160));
    assert(/Unknown option: --bogus/.test(r.out), 'unknown flag not named');
});

check('E3 encrypt -- escape still hashes leading-dash data; help anywhere wins', () => {
    const dir = tmpdir();
    const escaped = run('encrypt.js', ['hash', '--', '-dash'], dir);
    assert.strictEqual(escaped.status, 0, 'escaped hash exit ' + escaped.status + ': ' + escaped.out.slice(0, 160));
    assert(/^[0-9a-f]+:/m.test(escaped.stdout), 'escaped hash output missing: ' + escaped.stdout.slice(0, 80));
    const help = run('encrypt.js', ['hash', '--help'], dir);
    assert.strictEqual(help.status, 0, 'hash --help exit ' + help.status);
    assert(/Vant Encrypt CLI/.test(help.out), 'hash --help did not print help');
});

check('E4 controls: encrypt generate-id and hash still work', () => {
    const dir = tmpdir();
    const id = run('encrypt.js', ['generate-id'], dir);
    assert.strictEqual(id.status, 0, 'generate-id exit ' + id.status);
    assert(/^[0-9a-f-]{36}$/i.test(id.stdout.trim()), 'generate-id output not a UUID: ' + id.stdout.slice(0, 80));
    const hash = run('encrypt.js', ['hash', 'wave17'], dir);
    assert.strictEqual(hash.status, 0, 'hash exit ' + hash.status);
    assert(hash.stdout.trim().length > 0, 'hash printed nothing');
});

// --------------------------------------------------------------------- key
check('K1 key split refuses invalid --shares/--threshold values before files', () => {
    const dir = tmpdir();
    for (const argv of [
        ['split', '--out', path.join(dir, 'a'), '--shares', 'abc', '--generate'],
        ['split', '--out', path.join(dir, 'b'), '--shares', '2', '--threshold', '1', '--generate'],
        ['split', '--out', path.join(dir, 'c'), '--shares', '2', '--threshold', '3', '--generate']
    ]) {
        const r = run('key.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
    }
    for (const name of ['a', 'b', 'c']) assert(!fs.existsSync(path.join(dir, name)), 'refused split created ' + name);
});

check('K2 key split refuses extra positionals and mixed key sources', () => {
    const dir = tmpdir();
    const keyFile = path.join(dir, 'key.txt');
    fs.writeFileSync(keyFile, '00'.repeat(32) + '\n');
    for (const argv of [
        ['split', '--out', path.join(dir, 'x'), '--generate', 'extra'],
        ['split', '--out', path.join(dir, 'y'), '--generate', '--key-file', keyFile],
        ['split', '--out', path.join(dir, 'z'), '--share', keyFile]
    ]) {
        const r = run('key.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
    }
    for (const name of ['x', 'y', 'z']) assert(!fs.existsSync(path.join(dir, name)), 'refused split created ' + name);
});

check('K3 control: valid key split still writes shares', () => {
    const dir = tmpdir();
    const out = path.join(dir, 'shares');
    const r = run('key.js', ['split', '--out', out, '--shares', '3', '--threshold', '2', '--generate'], dir);
    assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + r.out.slice(0, 200));
    assert.strictEqual(fs.readdirSync(out).filter((f) => /^share-\d+\.key$/.test(f)).length, 3, 'three shares expected');
});

// -------------------------------------------------------------------- keys
check('V1 keys list refuses unknown flags and extra arguments', () => {
    const dir = tmpdir();
    for (const argv of [['list', '--bogus'], ['list', 'extra']]) {
        const r = run('keys.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
    }
});

check('V2 keys show/rotate refuse extra principals before key work', () => {
    const dir = tmpdir();
    for (const argv of [['show', 'principal', 'extra'], ['rotate', 'principal', 'extra'], ['rotate', 'principal', '--bogus']]) {
        const r = run('keys.js', argv, dir);
        assert.strictEqual(r.status, 2, argv.join(' ') + ' exit ' + r.status + ': ' + r.out.slice(0, 160));
        assert(/takes one principal|Unknown option/.test(r.out), 'refusal not named: ' + r.out.slice(0, 160));
    }
    assert(!fs.existsSync(path.join(dir, 'models', 'private', 'probe', 'state', 'agent-keys.json')),
        'refused keys command wrote agent-keys.json');
});

// ------------------------------------------------------------------ finish
for (const dir of tmps) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}
console.log(`\n=== T1226-VANT-16BAD storage/ops CLI: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
