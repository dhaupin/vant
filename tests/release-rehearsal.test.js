#!/usr/bin/env node
/**
 * The release rehearsal must fail when a sheet number is wrong on purpose.
 *
 * `scripts/release-rehearsal.sh` runs the documented release path against the
 * tarball the tree packs (page: docs/operations/release-rehearsal.md). The half
 * that can silently rot is the sheet comparison: a rehearsal that "passes"
 * against a stale sheet is worse than no rehearsal, because the owner reads a
 * green line and publishes numbers nobody measured.
 *
 * These pins drive the REAL script as a child, with a fixture tarball and
 * fixture sheets (`--tarball` is the seam: it skips `npm pack` and measures the
 * artifact it is given), so what runs is the shipped logic, not a copy:
 *
 *   R1  a sheet that agrees with the tarball passes
 *   R2  one wrong entry count fails and names both numbers        (the ask)
 *   R3  a wrong sha256 fails and names both values
 *   R4  a sheet naming a different version fails and names both
 *   R5  the two sheets disagreeing with each other fails and names both
 *   R6  --help exits 0 and names every step
 *   R7  a work dir inside a checkout is refused (containment, not a name rule)
 *   R8  the page names every step the script prints (doc drift guard)
 *   R9  the fresh-install step still drives every command a newcomer runs
 *   R10 the fresh-install step still carries each of its laws
 *   R11 --only fresh-install still packs the tree it is about to install
 *
 * Run: node tests/release-rehearsal.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { sanitize } = require('../lib/term');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'release-rehearsal.sh');
const PAGE = path.join(ROOT, 'docs', 'operations', 'release-rehearsal.md');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + '\n      ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

// ---------------------------------------------------------------- the fixture
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-pin-'));

function makeFixture({ version = '0.8.6' } = {}) {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'tree-'));
    fs.mkdirSync(path.join(dir, 'release'), { recursive: true });
    // `--tree` is the tree under rehearsal: its package.json carries the version
    // the sheets and the tarball are graded against.
    fs.writeFileSync(path.join(dir, 'package.json'),
        JSON.stringify({ name: 'vant-os', version, engines: { node: '>=20.19.0' } }, null, 2) + '\n');
    // A minimal package: `--tarball` measures this file, so its entries, bytes,
    // unpacked size and sha256 are what the sheets must state.
    const pkg = path.join(dir, 'package');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'vant-os', version }, null, 2) + '\n');
    fs.writeFileSync(path.join(pkg, 'index.js'), "'use strict';\nmodule.exports = {};\n");
    fs.writeFileSync(path.join(pkg, 'bin.js'), '#!/usr/bin/env node\n');
    const tgz = path.join(dir, 'vant-os-' + version + '.tgz');
    const tar = spawnSync('tar', ['-czf', tgz, '-C', dir, 'package'], { encoding: 'utf8' });
    assert.strictEqual(tar.status, 0, 'fixture tar failed: ' + tar.stderr);

    const measured = measure(tgz);
    return { dir, tgz, measured };
}

function measure(tgz) {
    const entries = spawnSync('sh', ['-c', 'tar -tzf "$1" | wc -l', '-', tgz], { encoding: 'utf8' }).stdout.trim();
    const unpacked = spawnSync('sh', ['-c', 'tar -tzvf "$1" | awk \'{s+=$3} END {print s+0}\'', '-', tgz], { encoding: 'utf8' }).stdout.trim();
    const sha = spawnSync('sha256sum', [tgz], { encoding: 'utf8' }).stdout.split(' ')[0];
    return { entries: Number(entries), packed: fs.statSync(tgz).size, unpacked: Number(unpacked), sha };
}

function thousands(n) { return Number(n).toLocaleString('en-US'); }

// The owner sheet shape: one bold prose row plus a tgz name and a head.
function ownerSheet({ entries, packed, unpacked, sha, version, head }) {
    return [
        '# Owner steps',
        '',
        '- `npm pack --pack-destination <tmp> --json` at `' + head + '`: `vant-os-' + version + '.tgz`, ' +
            '**' + thousands(entries) + ' entries**, **' + thousands(packed) + ' bytes packed**, ' +
            '**' + thousands(unpacked) + ' bytes unpacked**, SHA-256 `' + sha + '`.',
        ''
    ].join('\n');
}

// The rc sheet shape: a per-head table, graded on its LAST row.
function rcSheet({ entries, packed, unpacked, sha, head }) {
    return [
        '# RC package',
        '',
        '| Head | Entries | Packed | Unpacked | SHA-256 |',
        '| --- | ---: | ---: | ---: | --- |',
        '| `0000aaaa` | 1 | 1 | 1 | `' + '0'.repeat(64) + '` |',
        '| `' + head + '` | ' + thousands(entries) + ' | ' + thousands(packed) + ' | ' + thousands(unpacked) + ' | `' + sha + '` |',
        ''
    ].join('\n');
}

function writeSheets(dir, { owner, rc }) {
    fs.writeFileSync(path.join(dir, 'release', 'v0.8.6-owner-steps.md'), owner);
    fs.writeFileSync(path.join(dir, 'release', 'v0.8.6-rc-package-docker.md'), rc);
}

function rehearsal(args, { cwd = ROOT, env = {} } = {}) {
    const r = spawnSync('bash', [SCRIPT, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env, ...env }
    });
    // Grade the sentence, not the colour: the script prints PASS/FAIL in ANSI,
    // and the tree already owns one sanitiser for that.
    const out = sanitize((r.stdout || '') + (r.stderr || ''));
    return { status: r.status, out };
}

// `--only sheets` runs from the fixture cwd, so the script reads the fixture
// sheets; `--tarball` means nothing is packed and nothing is installed.
function sheetsRun(dir, tgz, extra = []) {
    // The work dir lives beside the fixture tree, never inside it: a rehearsal
    // that installs inside the tree it rehearses grades the tree.
    return rehearsal(['--tree', dir, '--head', 'abcdef12', '--only', 'sheets', '--tarball', tgz,
        '--work-dir', fs.mkdtempSync(path.join(TMP_ROOT, 'work-')), ...extra]);
}

// --------------------------------------------------------------------- pins
(async () => {
    console.log('\n=== release rehearsal ===\n');

    const good = makeFixture();
    const head = 'abcdef12';
    const honest = {
        entries: good.measured.entries,
        packed: good.measured.packed,
        unpacked: good.measured.unpacked,
        sha: good.measured.sha,
        version: '0.8.6',
        head
    };
    writeSheets(good.dir, { owner: ownerSheet(honest), rc: rcSheet(honest) });

    await test('R1 a sheet that agrees with the tarball passes', () => {
        const r = sheetsRun(good.dir, good.tgz);
        assert.strictEqual(r.status, 0, 'expected exit 0, got ' + r.status + '\n' + r.out);
        assert.match(r.out, /PASS\s+sheets/, 'the sheets step did not report PASS: ' + r.out);
        assert.match(r.out, /REHEARSAL: PASS/, 'no final verdict line');
    });

    await test('R2 one wrong entry count fails and names both numbers', () => {
        const bad = { ...honest, entries: honest.entries + 1 };
        const dir = good.dir;
        writeSheets(dir, { owner: ownerSheet(bad), rc: rcSheet(bad) });
        try {
            const r = sheetsRun(dir, good.tgz);
            assert.strictEqual(r.status, 1, 'a wrong entry count must exit 1, got ' + r.status + '\n' + r.out);
            assert.match(r.out, /owner entries: tarball (\d+), sheet (\d+)/,
                'the failure must name both numbers: ' + r.out);
            assert.match(r.out, new RegExp('tarball ' + honest.entries + ', sheet ' + bad.entries));
            assert.match(r.out, /FAIL\s+sheets/);
            // and it prints the row to paste, so the fix is one copy
            assert.match(r.out, /\| `abcdef12` \| /, 'no paste-ready table row: ' + r.out);
        } finally {
            writeSheets(dir, { owner: ownerSheet(honest), rc: rcSheet(honest) });
        }
    });

    await test('R3 a wrong sha256 fails and names both values', () => {
        const wrongSha = 'f'.repeat(64);
        const bad = { ...honest, sha: wrongSha };
        writeSheets(good.dir, { owner: ownerSheet(bad), rc: rcSheet(bad) });
        try {
            const r = sheetsRun(good.dir, good.tgz);
            assert.strictEqual(r.status, 1, 'a wrong sha must exit 1, got ' + r.status + '\n' + r.out);
            assert.match(r.out, /sha256: tarball ([0-9a-f]{64}), sheet ([0-9a-f]{64})/,
                'the failure must name both digests: ' + r.out);
            assert.ok(r.out.includes(honest.sha) && r.out.includes(wrongSha), 'both digests must appear');
        } finally {
            writeSheets(good.dir, { owner: ownerSheet(honest), rc: rcSheet(honest) });
        }
    });

    await test('R4 a sheet naming a different version fails and names both', () => {
        const bad = { ...honest, version: '0.8.5' };
        writeSheets(good.dir, { owner: ownerSheet(bad), rc: rcSheet(honest) });
        try {
            const r = sheetsRun(good.dir, good.tgz);
            assert.strictEqual(r.status, 1, 'a wrong version must exit 1, got ' + r.status + '\n' + r.out);
            assert.match(r.out, /version: tarball 0\.8\.6, sheet 0\.8\.5/, 'must name both versions: ' + r.out);
        } finally {
            writeSheets(good.dir, { owner: ownerSheet(honest), rc: rcSheet(honest) });
        }
    });

    await test('R5 the two sheets disagreeing with each other fails and names both', () => {
        const rcBad = { ...honest, entries: honest.entries + 2 };
        writeSheets(good.dir, { owner: ownerSheet(honest), rc: rcSheet(rcBad) });
        try {
            const r = sheetsRun(good.dir, good.tgz);
            assert.strictEqual(r.status, 1, 'disagreeing sheets must exit 1, got ' + r.status + '\n' + r.out);
            assert.match(r.out, /the two sheets disagree/, 'must name the disagreement: ' + r.out);
            assert.match(r.out, new RegExp('owner says ' + honest.entries), 'must name the owner count');
            assert.match(r.out, new RegExp('rc table says ' + rcBad.entries), 'must name the rc count');
        } finally {
            writeSheets(good.dir, { owner: ownerSheet(honest), rc: rcSheet(honest) });
        }
    });

    await test('R6 --help exits 0 and names every step', () => {
        const r = rehearsal(['--help']);
        assert.strictEqual(r.status, 0, '--help must exit 0, got ' + r.status);
        for (const step of ['preflight', 'pack', 'sheets', 'install', 'doctor-before-init', 'init',
            'doctor-after-init', 'health', 'qc', 'test-all', 'dashboard', 'fresh-install',
            'fresh-install-restore']) {
            assert.ok(r.out.includes(step), '--help does not name the ' + step + ' step');
        }
    });

    await test('R7 a work dir inside a checkout is refused', () => {
        const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'checkout-'));
        const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
        assert.strictEqual(init.status, 0, 'git init failed: ' + init.stderr);
        const r = rehearsal(['--tree', dir, '--only', 'preflight', '--work-dir', path.join(dir, 'work')]);
        assert.strictEqual(r.status, 2, 'a work dir inside a checkout must be refused with exit 2, got '
            + r.status + '\n' + r.out);
        assert.match(r.out, /REFUSED: work dir is inside the checkout/, 'the refusal must say why: ' + r.out);
    });

    await test('R8 the page names every step the script prints', () => {
        const page = fs.readFileSync(PAGE, 'utf8');
        const help = rehearsal(['--help']).out;
        const steps = (help.match(/^ {2}([a-z][a-z-]+)\s{2,}\S/gm) || [])
            .map((line) => line.trim().split(/\s{2,}/)[0])
            .filter((name) => name !== 'steps,' && name !== 'Exit:');
        assert.ok(steps.length >= 11, 'the help block names only ' + steps.length + ' steps');
        for (const step of steps) {
            assert.ok(page.includes('`' + step + '`'), 'docs/operations/release-rehearsal.md does not name the '
                + step + ' step');
        }
    });

    // ------------------------------------------------- the fresh-install gate
    // R9-R11 are shape guards, and they say so: the gate's own PASS line names
    // every measurement it made, and the deliberate-break receipt in the PR
    // proves it fails. What can rot silently is the list of commands and laws,
    // so those are graded here.
    const SCRIPT_TEXT = () => fs.readFileSync(SCRIPT, 'utf8');
    const stepOf = (name) => {
        const text = SCRIPT_TEXT();
        const at = text.indexOf('step_' + name.replace(/-/g, '_') + '()');
        assert.ok(at > 0, 'step_' + name + ' is gone from the script');
        return text.slice(at, at + 6000);
    };

    await test('R9 the fresh-install step drives every command a newcomer runs', () => {
        const step = stepOf('fresh-install');
        for (const call of ['frun 01-boot boot', 'frun 02-layers tmp list', 'frun 03-brains brain list',
            'frun 05-onboard-files onboard files', 'frun 06-onboard-read onboard read identity.md']) {
            assert.ok(step.includes(call), 'the fresh-install step no longer runs `vant ' + call.split(' ').slice(2).join(' ') + '`');
        }
        assert.ok(step.includes('[ ! -e "$FI_STONE" ]'), 'the fresh-install step no longer checks that no boot stone ships');
        assert.match(step, /fi_health 04-health/, 'the fresh install no longer probes GET /health');
    });

    await test('R10 the fresh-install step carries each of its laws', () => {
        const step = stepOf('fresh-install');
        assert.ok(step.includes('AMNESIA MODE'), 'boot is no longer required to name amnesia mode');
        assert.ok(step.includes('Horcrux restore skipped:') && step.includes('EXPECT_FRESH_INSTALL_SKIPS'),
            'the no-stone boot is no longer required to record zero restore skips');
        assert.ok(step.includes('vant horcrux restore'),
            'the amnesia path is no longer required to name the deliberate restore');
        assert.ok(step.includes("! grep -q '\\[transform\\] Restored'"), 'an unasked restore is no longer refused');
        assert.ok(step.includes('fi_code_brains'),
            'the brain counts are no longer graded');
        assert.ok(step.includes('EXPECT_FRESH_INSTALL_MODEL_FILES_MAX'), 'the models/ file bound is no longer graded');
        assert.ok(step.includes("'File not found'"), 'the empty-brain refusal is no longer graded');
        assert.ok(step.includes('(none yet'), 'the empty-brain listing is no longer graded');
    });

    await test('R11 --only fresh-install still packs the tree it installs', () => {
        const text = SCRIPT_TEXT();
        const at = text.indexOf('`sheets` needs the pack measurement');
        assert.ok(at > 0, 'the pack-prerequisite comment is gone');
        const wiring = text.slice(at, at + 600);
        assert.match(wiring, /fresh-install/, 'the pack prerequisite no longer covers fresh-install');
    });

    await test('R12 the deliberate restore is its own step with its own timing', () => {
        const step = stepOf('fresh-install-restore');
        assert.ok(step.includes('timeout 900'), 'the slow restore has no bound of its own');
        assert.ok(step.includes('secs=$(( $(date +%s) - started ))'), 'the restore step no longer reports its own timing');
        assert.ok(step.includes('EXPECT_RESTORE_BRAINS'), 'the restore is no longer required to adopt the user stone');
        assert.ok(step.includes('horcrux create') && step.includes('horcrux restore'),
            'the deliberate restore no longer mints and restores a user stone');
    });

    // ------------------------------------------------------------------ done
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    console.log('\n  ' + passed + ' passed, ' + failed + ' failed\n');
    process.exit(failed > 0 ? 1 : 0);
})();
