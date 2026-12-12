#!/usr/bin/env node
/**
 * round 59 — `vant migrate` CLI: exit truth for a corrupt layout marker, the
 * `--force` passthrough, and a closed flag surface.
 *
 * The library (round 58) names a marker it cannot read: `status()` answers
 * markerState corrupt|unreadable with E_LAYOUT_MARKER_CORRUPT, and `migrate()`
 * refuses over it unless `{ force: true }`. The CLI was still the old shape:
 * `--status` printed the marker as "(none)" and exited 0 (a corrupt layout read
 * as current), no flag reached the library's force path, and any unknown
 * dash-argument was silently ignored.
 *
 * Pins:
 *  M1  --status over a corrupt marker exits 1, names the state and the evidence
 *      file, and never claims "up to date".
 *  M2  --status over an ABSENT marker still exits 0 (absence is not corruption).
 *  M3  --force reaches the library: the run completes (exit 0) and the corrupt
 *      marker's bytes survive as .corrupt-<ts> evidence beside it.
 *  M4  without --force the same tree refuses with exit 1 and says how to fix it.
 *  M5  an unknown flag is usage 2, and --brain-name without a value is usage 2.
 *  M6  --help stays exit 0.
 *  M7  --dry-run --force is usage 2 and writes nothing (the preserve is a write).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MARKER = path.join('models', 'private', '.layout-version.json');

// The migration library resolves its marker and stores from ITS OWN repo root
// (`path.resolve(__dirname, '..')`), not from the process cwd — so a fixture is
// a throwaway COPY of the repo's lib/ + bin/migrate.js (the same shape the
// crashtest migrations probes build), never a bare temp dir.
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r59-migbase-'));
fs.cpSync(path.join(ROOT, 'lib'), path.join(BASE, 'lib'), { recursive: true });
fs.mkdirSync(path.join(BASE, 'bin'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'bin', 'migrate.js'), path.join(BASE, 'bin', 'migrate.js'));
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(BASE, 'package.json'));

let passed = 0;
let failed = 0;

function ok(name) { passed++; console.log('  ✓ ' + name); }
function fail(name, detail) { failed++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }

function fixture(markerBody) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r59-migrate-'));
    fs.cpSync(BASE, dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'private'), { recursive: true });
    if (markerBody !== null) fs.writeFileSync(path.join(dir, MARKER), markerBody);
    return dir;
}

function run(dir, argv = []) {
    const env = Object.assign({}, process.env);
    delete env.VANT_BRAIN;
    delete env.DEBUG;
    const bin = path.join(dir, 'bin', 'migrate.js');
    const r = spawnSync(process.execPath, [bin, ...argv], { cwd: dir, encoding: 'utf8', timeout: 120000, env });
    return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function corruptEvidence(dir) {
    const privateDir = path.join(dir, 'models', 'private');
    if (!fs.existsSync(privateDir)) return [];
    return fs.readdirSync(privateDir).filter(n => n.startsWith('.layout-version.json.corrupt-'));
}

function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* leave */ }
}

// M1 — a corrupt marker is a failure state, not a quiet "no marker"
{
    const dir = fixture('{ this is not json');
    const r = run(dir, ['--status']);
    if (r.status !== 1) fail('M1 corrupt marker --status exits 1', 'exited ' + r.status + ' :: ' + r.out.slice(0, 200));
    else if (!/corrupt/.test(r.out)) fail('M1 --status names the corrupt state', r.out.slice(0, 200));
    else if (!/\.layout-version\.json/.test(r.out)) fail('M1 --status prints the marker evidence path', r.out.slice(0, 200));
    else if (/up to date/.test(r.out)) fail('M1 --status never claims up to date over a corrupt marker', r.out.slice(0, 200));
    else ok('M1 corrupt marker: --status exits 1 naming the state, evidence and no "up to date"');
    cleanup(dir);
}

// M2 — absence stays a quiet 0 (the tripwire must not fire on a fresh tree)
{
    const dir = fixture(null);
    fs.mkdirSync(path.join(dir, 'models', 'public'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'public', 'identity.md'), 'legacy user\n');
    const r = run(dir, ['--status']);
    if (r.status !== 0) fail('M2 absent marker --status exits 0', 'exited ' + r.status + ' :: ' + r.out.slice(0, 200));
    else if (/corrupt/.test(r.out)) fail('M2 absent marker is not called corrupt', r.out.slice(0, 200));
    else ok('M2 absent marker: --status exits 0 and is never called corrupt');
    cleanup(dir);
}

// M3 — --force reaches the library and keeps the bytes as evidence
{
    const dir = fixture('{ this is not json');
    const r = run(dir, ['--apply', '--force', '--brain-name', 'vant']);
    const kept = corruptEvidence(dir);
    if (r.status !== 0) fail('M3 --force completes the migration', 'exited ' + r.status + ' :: ' + r.out.slice(0, 240));
    else if (kept.length === 0) fail('M3 --force keeps the corrupt bytes as .corrupt-<ts>', 'no evidence file beside ' + MARKER);
    else {
        const keptBody = fs.readFileSync(path.join(dir, 'models', 'private', kept[0]), 'utf8');
        if (keptBody !== '{ this is not json') fail('M3 the kept bytes are the original marker', JSON.stringify(keptBody));
        else ok('M3 --force migrates over a corrupt marker, keeping its exact bytes as .corrupt-<ts> evidence');
    }
    cleanup(dir);
}

// M4 — the same tree without --force refuses, exit 1, and says how to fix it
{
    const dir = fixture('{ this is not json');
    const r = run(dir, ['--brain-name', 'vant']);
    if (r.status !== 1) fail('M4 no --force refuses with exit 1', 'exited ' + r.status + ' :: ' + r.out.slice(0, 240));
    else if (!/corrupt|refusing to migrate over it/.test(r.out)) fail('M4 the refusal names the corrupt marker', r.out.slice(0, 240));
    else if (corruptEvidence(dir).length !== 0) fail('M4 the refusal writes nothing (bytes untouched, no evidence rename)', 'evidence written');
    else if (fs.readFileSync(path.join(dir, MARKER), 'utf8') !== '{ this is not json') fail('M4 the refusal leaves the marker byte-for-byte', 'marker changed');
    else ok('M4 no --force: exit 1, names the marker, leaves its bytes untouched');
    cleanup(dir);
}

// M5 — the flag surface is closed (usage 2)
{
    const dir = fixture(null);
    fs.mkdirSync(path.join(dir, 'models', 'public'), { recursive: true });
    const bad = run(dir, ['--status', '--wat']);
    if (bad.status !== 2) fail('M5 unknown flag is usage 2', 'exited ' + bad.status + ' :: ' + bad.out.slice(0, 200));
    else if (!/Unknown migrate option: --wat/.test(bad.out)) fail('M5 the usage refusal names the flag', bad.out.slice(0, 200));
    else ok('M5 unknown flag: usage 2 naming the option');
    const missing = run(dir, ['--brain-name']);
    if (missing.status !== 2) fail('M5 --brain-name without a value is usage 2', 'exited ' + missing.status + ' :: ' + missing.out.slice(0, 200));
    else ok('M5 --brain-name without a value: usage 2');
    cleanup(dir);
}

// M7 — --dry-run --force is refused: preserving the marker is a write
{
    const dir = fixture('{ this is not json');
    const r = run(dir, ['--dry-run', '--force']);
    if (r.status !== 2) fail('M7 --dry-run --force is usage 2', 'exited ' + r.status + ' :: ' + r.out.slice(0, 200));
    else if (corruptEvidence(dir).length !== 0) fail('M7 the refusal writes nothing', 'evidence written');
    else if (fs.readFileSync(path.join(dir, MARKER), 'utf8') !== '{ this is not json') fail('M7 the marker is untouched by the refusal', 'marker moved');
    else ok('M7 --dry-run --force: usage 2, nothing written, marker untouched');
    cleanup(dir);
}

// M6 — --help is still 0 and documents the flag + exit codes
{
    const dir = fixture(null);
    const r = run(dir, ['--help']);
    if (r.status !== 0) fail('M6 --help exits 0', 'exited ' + r.status);
    else if (!/--force/.test(r.out)) fail('M6 --help documents --force', r.out.slice(0, 240));
    else if (!/2 usage/.test(r.out)) fail('M6 --help states the exit codes', r.out.slice(0, 240));
    else ok('M6 --help: exit 0 with --force and the exit-code law documented');
    cleanup(dir);
}

try { fs.rmSync(BASE, { recursive: true, force: true }); } catch (e) { /* leave */ }

console.log('\n=== round 59 migrate CLI: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed === 0 ? 0 : 1);
