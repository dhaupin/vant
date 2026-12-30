#!/usr/bin/env node
/**
 * T1223-VANT-HT4T4 pins: read-only CLI paths refuse unknown flags and invalid
 * values before any action.
 *
 * Covered commands:
 *   - `vant brain size/archives` plus read-only brain subcommands
 *     (mode, modes, pipeline, current, list, stack, get, imports)
 *   - `vant summary`, `vant changelog`, `vant resume`
 *   - `vant mirror --status/--verify/--resync` validation
 *   - `vant wal --status/--drill/--reset` validation
 *
 * Every refusal is exit 2 on stderr with no stdout/action; valid controls
 * still run. Side-effect checks prove `mirror --resync --bogus` writes no
 * mirror file and `wal --reset --yes --bogus` keeps the journal.
 *
 * Run: node tests/wave-v16-readonly-flags.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'vant.js');
const roots = [];
let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra) {
    if (cond) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failed++;
        const detail = extra ? ' :: ' + String(extra).slice(0, 400) : '';
        failures.push(name);
        console.log('  \u2717 ' + name + detail);
    }
}

function makeDir(tag) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v16-' + tag + '-'));
    roots.push(dir);
    return dir;
}

function cleanEnv() {
    const env = Object.assign({}, process.env, { VANT_GATE_QUIET: '1' });
    for (const key of [
        'VANT_BRAIN', 'VANT_BRAIN_SOURCE', 'VANT_BRAIN_STRICT', 'VANT_STORAGE_MIRROR',
        'VANT_GATE_STRICT', 'VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_KEY', 'VANT_TOKEN_SECRET',
        'VANT_AUDIT_HEAD_SECRET', 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED', 'VANT_MEMORY_REQUIRE_EXPECT_REV'
    ]) {
        delete env[key];
    }
    return env;
}

function spawnResult(command, argv, cwd) {
    const r = cp.spawnSync(command, argv, {
        cwd,
        env: cleanEnv(),
        encoding: 'utf8',
        timeout: 30000
    });
    return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), error: r.error };
}

function run(args, opts = {}) {
    return spawnResult(process.execPath, [CLI].concat(args), opts.cwd || ROOT);
}

function runBin(bin, args, opts = {}) {
    return spawnResult(process.execPath, [path.join(ROOT, 'bin', bin)].concat(args), opts.cwd || ROOT);
}

function makeBrainRoot() {
    const root = makeDir('brain');
    fs.mkdirSync(path.join(root, 'models', 'private', 'vant'), { recursive: true });
    fs.mkdirSync(path.join(root, 'models', 'public', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'state.json'),
        JSON.stringify({ currentBrain: 'vant', stack: ['vant'], mode: 'dual' }));
    return root;
}

function assertRefusal(label, r, re) {
    const ok = r.status === 2 && r.stdout.trim() === '' && re.test(r.stderr) && /Usage:/i.test(r.stderr);
    check(label, ok, 'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 120) + ' stderr=' + r.stderr.slice(0, 240));
}

console.log('\n\ud83d\udd12 T1223 READ-ONLY CLI FLAG AND VALUE GUARDS\n');

const brainRoot = makeBrainRoot();
const mirrorRoot = makeDir('mirror');
const primary = path.join(mirrorRoot, 'primary');
const mirror = path.join(mirrorRoot, 'mirror');
fs.mkdirSync(primary);
fs.mkdirSync(mirror);
fs.writeFileSync(path.join(primary, 'a.txt'), 'hello\n');

const walBase = makeDir('wal');
fs.mkdirSync(path.join(walBase, '.wal'), { recursive: true });
const journal = path.join(walBase, '.wal', 'wal.log');
fs.writeFileSync(journal, JSON.stringify({ ts: Date.now(), op: 'write', file: 'a.txt' }) + '\n');

try {
    // ---- brain size / archives -------------------------------------------
    assertRefusal('brain size --bogus exits 2 before measuring',
        run(['brain', 'size', '--bogus'], { cwd: brainRoot }), /Unknown option: --bogus/);
    assertRefusal('brain archives --bogus exits 2 before listing',
        run(['brain', 'archives', '--bogus'], { cwd: brainRoot }), /Unknown option: --bogus/);
    for (const args of [
        ['--top', 'abc'], ['--top', '0'], ['--top'], ['--top=1.5'], ['--top', '--json'], ['extra']
    ]) {
        assertRefusal('brain size ' + args.join(' ') + ' exits 2',
            run(['brain', 'size'].concat(args), { cwd: brainRoot }), /Invalid --top|--top needs|Unexpected argument/);
    }
    const sizeHelp = run(['brain', 'size', '--help'], { cwd: brainRoot });
    check('brain size --help exits 0 with usage', sizeHelp.status === 0 && /vant brain size/.test(sizeHelp.stdout), sizeHelp.stderr);
    const archivesHelp = run(['brain', 'archives', '--help'], { cwd: brainRoot });
    check('brain archives --help exits 0 with usage', archivesHelp.status === 0 && /vant brain archives/.test(archivesHelp.stdout), archivesHelp.stderr);

    let r = run(['brain', 'size', '--json', '--top', '1'], { cwd: brainRoot });
    let sizeJson = null;
    try { sizeJson = JSON.parse(r.stdout); } catch (e) { sizeJson = null; }
    check('brain size --json --top 1 is a valid control',
        r.status === 0 && !!sizeJson && typeof sizeJson.bytes === 'number'
            && Array.isArray(sizeJson.byFile) && sizeJson.byFile.length <= 1,
        'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 160) + ' stderr=' + r.stderr.slice(0, 160));

    r = run(['brain', 'size', '--lines'], { cwd: brainRoot });
    check('brain size --lines is a valid control',
        r.status === 0 && /Brain size/.test(r.stdout) && /lines:/.test(r.stdout), r.stdout.slice(0, 160));

    r = run(['brain', 'archives', '--json'], { cwd: brainRoot });
    let archivesJson = null;
    try { archivesJson = JSON.parse(r.stdout); } catch (e) { archivesJson = null; }
    check('brain archives --json is a valid control',
        r.status === 0 && !!archivesJson && Array.isArray(archivesJson.batches),
        'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 160) + ' stderr=' + r.stderr.slice(0, 160));

    r = run(['brain', 'archives'], { cwd: brainRoot });
    check('brain archives text output is a valid control',
        r.status === 0 && /Brain archives/.test(r.stdout), r.stdout.slice(0, 160));

    // ---- brain read-only subcommands -------------------------------------
    const brainRefusals = [
        [['brain', 'mode', '--bogus'], /Unknown option: --bogus/],
        [['brain', 'mode', 'dual', 'extra'], /Unexpected argument: extra/],
        [['brain', 'modes', '--bogus'], /Unknown option: --bogus/],
        [['brain', 'pipeline', '--bogus'], /Unknown option: --bogus/],
        [['brain', 'pipeline', 'bogus'], /Invalid mode/],
        [['brain', 'pipeline', 'dual', 'extra'], /Unexpected argument: extra/],
        [['brain', 'current', '--bogus'], /Unknown option: --bogus/],
        [['brain', 'current', 'extra'], /Unexpected argument: extra/],
        [['brain', 'list', '--bogus'], /Unknown option: --bogus/],
        [['brain', 'stack', '--bogus'], /Unknown option: --bogus/],
        [['brain', 'get', 'mode', '--bogus'], /Unknown option: --bogus/],
        [['brain', 'get', 'bogus'], /no read path/],
        [['brain', 'imports', '--bogus'], /Unknown option: --bogus/]
    ];
    for (const [args, re] of brainRefusals) {
        assertRefusal(args.join(' ') + ' exits 2', run(args, { cwd: brainRoot }), re);
    }

    r = run(['brain', 'mode'], { cwd: brainRoot });
    check('brain mode is a valid control', r.status === 0 && /Current mode: dual/.test(r.stdout), r.stdout);
    r = run(['brain', 'modes'], { cwd: brainRoot });
    check('brain modes is a valid control', r.status === 0 && /Available modes:/.test(r.stdout), r.stdout);
    r = run(['brain', 'pipeline', 'dual'], { cwd: brainRoot });
    check('brain pipeline dual is a valid control', r.status === 0 && /Mode: dual/.test(r.stdout), r.stdout);
    r = run(['brain', 'current', '--json'], { cwd: brainRoot });
    let currentJson = null;
    try { currentJson = JSON.parse(r.stdout); } catch (e) { currentJson = null; }
    check('brain current --json is a valid control',
        r.status === 0 && !!currentJson && currentJson.name === 'vant' && currentJson.exists === true,
        r.stdout.slice(0, 160));
    r = run(['brain', 'get', 'mode'], { cwd: brainRoot });
    check('brain get mode is a valid control', r.status === 0 && r.stdout.trim() === 'dual', r.stdout);
    r = run(['brain', 'list'], { cwd: brainRoot });
    check('brain list is a valid control', r.status === 0 && /Brains:/.test(r.stdout), r.stdout);
    r = run(['brain', 'stack'], { cwd: brainRoot });
    check('brain stack is a valid control', r.status === 0 && /Current stack:/.test(r.stdout), r.stdout);
    r = run(['brain', 'imports', '--json'], { cwd: brainRoot });
    let importsJson = null;
    try { importsJson = JSON.parse(r.stdout); } catch (e) { importsJson = null; }
    check('brain imports --json is a valid control',
        r.status === 0 && !!importsJson && Array.isArray(importsJson.imports), r.stdout.slice(0, 160));

    // ---- summary ----------------------------------------------------------
    assertRefusal('summary --bogus exits 2', run(['summary', '--bogus'], { cwd: brainRoot }), /Unknown option: --bogus/);
    assertRefusal('summary --json --bogus exits 2', run(['summary', '--json', '--bogus'], { cwd: brainRoot }), /Unknown option: --bogus/);
    r = run(['summary', '--json'], { cwd: brainRoot });
    let sumJson = null;
    try { sumJson = JSON.parse(r.stdout); } catch (e) { sumJson = null; }
    check('summary --json is a valid control', r.status === 0 && !!sumJson && sumJson.brain === 'vant', r.stdout.slice(0, 160));
    r = run(['summary', '-j'], { cwd: brainRoot });
    let sumJson2 = null;
    try { sumJson2 = JSON.parse(r.stdout); } catch (e) { sumJson2 = null; }
    check('summary -j is a valid control', r.status === 0 && !!sumJson2 && sumJson2.brain === 'vant', r.stdout.slice(0, 160));
    r = run(['summary', '--help'], { cwd: brainRoot });
    check('summary --help exits 0', r.status === 0 && /Usage: vant summary/.test(r.stdout), r.stderr);
    r = run(['summary', 'frobnicate-xyz'], { cwd: brainRoot });
    check('summary refuses extra positionals with exit 2 and usage',
        r.status === 2 && /Unexpected argument: frobnicate-xyz/.test(r.stderr) && /Usage: vant summary/.test(r.stderr),
        'exit=' + r.status + ' ' + r.stderr.slice(0, 160));

    // ---- changelog --------------------------------------------------------
    assertRefusal('changelog --bogus exits 2 before git',
        run(['changelog', '--bogus']), /Unknown option: --bogus/);
    for (const args of [
        ['--limit', 'abc'], ['--limit', '0'], ['--limit', '101'], ['--limit', '1.5'],
        ['--limit'], ['--limit', '-1'], ['--format', 'xml'], ['--format'],
        ['--since'], ['--since', 'bad ref'], ['--since=']
    ]) {
        assertRefusal('changelog ' + args.join(' ') + ' exits 2',
            run(['changelog'].concat(args)), /Invalid --|needs a value/);
    }
    r = run(['changelog', '--limit', '2', '--format', 'short'], { cwd: ROOT });
    const rows = r.stdout.trim().split('\n').filter((line) => /^[0-9a-f]{40} /.test(line));
    check('changelog --limit 2 --format short is a valid control',
        r.status === 0 && rows.length >= 1 && rows.length <= 2, 'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 160));
    r = run(['changelog', '--limit=2', '--format=markdown'], { cwd: ROOT });
    check('changelog --limit=2 --format=markdown is a valid control',
        r.status === 0 && /# Vant Changelog/.test(r.stdout), 'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 160));
    r = run(['changelog', 'frobnicate-xyz', '--limit', '1'], { cwd: ROOT });
    check('changelog refuses extra plain words with exit 2 and usage',
        r.status === 2 && /Unexpected argument: frobnicate-xyz/.test(r.stderr) && /Usage: vant changelog/.test(r.stderr),
        'exit=' + r.status + ' ' + r.stderr.slice(0, 160));

    // ---- resume -----------------------------------------------------------
    assertRefusal('resume --bogus exits 2 before reading the contract',
        runBin('resume.js', ['--bogus'], { cwd: brainRoot }), /Unknown option: --bogus/);
    assertRefusal('resume --brain missing value exits 2',
        runBin('resume.js', ['--brain'], { cwd: brainRoot }), /needs a brain name/);
    assertRefusal('resume --brain --json does not consume --json as a brain',
        runBin('resume.js', ['--brain', '--json'], { cwd: brainRoot }), /needs a brain name/);
    assertRefusal('resume --brain= empty refuses',
        runBin('resume.js', ['--brain='], { cwd: brainRoot }), /needs a brain name/);
    assertRefusal('resume --brain ../.. refuses invalid brain name with exit 2',
        runBin('resume.js', ['--json', '--brain', '../..'], { cwd: brainRoot }), /invalid brain name/);
    assertRefusal('vant resume --bogus exits 2 through the dispatcher',
        run(['resume', '--bogus'], { cwd: brainRoot }), /Unknown option: --bogus/);

    r = runBin('resume.js', ['--json', '--brain', 'vant'], { cwd: brainRoot });
    let resumeJson = null;
    try { resumeJson = JSON.parse(r.stdout); } catch (e) { resumeJson = null; }
    check('resume --json --brain vant is a valid control',
        r.status === 0 && !!resumeJson && resumeJson.brain === 'vant', 'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 160));
    r = runBin('resume.js', ['--json'], { cwd: brainRoot });
    let resumeJson2 = null;
    try { resumeJson2 = JSON.parse(r.stdout); } catch (e) { resumeJson2 = null; }
    check('resume --json uses the active brain as a valid control',
        r.status === 0 && !!resumeJson2 && resumeJson2.brain === 'vant', 'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 160));
    r = runBin('resume.js', ['--help'], { cwd: brainRoot });
    check('resume --help exits 0', r.status === 0 && /vant resume/.test(r.stdout), r.stderr);

    // ---- mirror -----------------------------------------------------------
    r = run(['mirror', '--resync', '--base', primary, '--mirror', mirror, '--bogus']);
    check('mirror --resync --bogus exits 2 and writes no mirror file',
        r.status === 2 && r.stdout.trim() === '' && /Unknown option: --bogus/.test(r.stderr)
            && fs.readdirSync(mirror).length === 0,
        'exit=' + r.status + ' mirror=' + JSON.stringify(fs.readdirSync(mirror)) + ' stderr=' + r.stderr.slice(0, 160));
    assertRefusal('mirror --status --bogus exits 2',
        run(['mirror', '--status', '--bogus']), /Unknown option: --bogus/);
    assertRefusal('mirror --status --base missing value exits 2',
        run(['mirror', '--status', '--base']), /--base needs a path/);
    assertRefusal('mirror --status --mirror missing value exits 2',
        run(['mirror', '--status', '--mirror']), /--mirror needs a path/);
    assertRefusal('mirror --status --base then flag does not take --mirror as path',
        run(['mirror', '--status', '--base', '--mirror', mirror]), /--base needs a path/);
    assertRefusal('mirror --verify missing target exits 2',
        run(['mirror', '--verify']), /--verify needs a path/);
    assertRefusal('mirror --verify --bogus exits 2',
        run(['mirror', '--verify', '--bogus']), /--verify needs a path/);
    assertRefusal('mirror conflicting modes exit 2',
        run(['mirror', '--status', '--base', primary, '--mirror', mirror, '--resync']), /Conflicting options/);
    assertRefusal('mirror unexpected extra argument exits 2',
        run(['mirror', '--status', '--base', primary, 'extra']), /Unexpected argument: extra/);

    r = run(['mirror', '--status', '--base', primary, '--mirror', mirror]);
    check('mirror --status with base and mirror is a valid control',
        r.status === 0 && /Primary store:/.test(r.stdout) && /replication: ENABLED/.test(r.stdout) && r.stdout.includes(mirror),
        'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 200));
    r = run(['mirror', '--status', '--base', primary]);
    check('mirror --status without mirrors is a valid control',
        r.status === 0 && /disabled/.test(r.stdout), r.stdout.slice(0, 160));
    r = run(['mirror', '--resync', '--base', primary, '--mirror', mirror]);
    check('mirror --resync is a valid control and writes the mirror',
        r.status === 0 && fs.existsSync(path.join(mirror, 'a.txt'))
            && fs.readFileSync(path.join(mirror, 'a.txt'), 'utf8') === 'hello\n',
        'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 160));
    r = run(['mirror', '--verify', mirror, '--base', primary]);
    check('mirror --verify is a valid control',
        r.status === 0 && /mirrors in sync/.test(r.stdout), 'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 160));

    // ---- wal --------------------------------------------------------------
    assertRefusal('wal --status --bogus exits 2',
        run(['wal', '--status', '--bogus']), /Unknown option: --bogus/);
    assertRefusal('wal --status without basePath exits 2',
        run(['wal', '--status']), /needs a basePath/);
    assertRefusal('wal --status with extra path exits 2',
        run(['wal', '--status', walBase, 'extra']), /Unexpected argument: extra/);
    assertRefusal('wal conflicting modes exit 2',
        run(['wal', '--status', walBase, '--drill', walBase]), /Conflicting options/);
    assertRefusal('wal --status with --yes exits 2',
        run(['wal', '--status', walBase, '--yes']), /--yes is valid only with --reset/);
    const journalBefore = fs.readFileSync(journal, 'utf8');
    r = run(['wal', '--reset', walBase, '--yes', '--bogus']);
    check('wal --reset --yes --bogus exits 2 and keeps the journal',
        r.status === 2 && r.stdout.trim() === '' && /Unknown option: --bogus/.test(r.stderr)
            && fs.existsSync(journal) && fs.readFileSync(journal, 'utf8') === journalBefore,
        'exit=' + r.status + ' exists=' + fs.existsSync(journal) + ' stderr=' + r.stderr.slice(0, 160));
    r = run(['wal', '--drill', walBase, '--bogus']);
    check('wal --drill --bogus exits 2 and leaves the journal unchanged',
        r.status === 2 && /Unknown option: --bogus/.test(r.stderr)
            && fs.existsSync(journal) && fs.readFileSync(journal, 'utf8') === journalBefore,
        'exit=' + r.status + ' stderr=' + r.stderr.slice(0, 160));

    r = run(['wal', '--status', walBase]);
    check('wal --status is a valid control',
        r.status === 0 && /records: 1/.test(r.stdout) && /pending intents: 1/.test(r.stdout),
        'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 200));
    r = run(['wal', '--reset', walBase]);
    check('wal --reset without --yes still refuses and keeps the journal',
        r.status === 1 && fs.existsSync(journal), 'exit=' + r.status);
    r = run(['wal', '--reset', walBase, '--yes']);
    check('wal --reset --yes is a valid control and drops the journal',
        r.status === 0 && !fs.existsSync(journal), 'exit=' + r.status + ' stdout=' + r.stdout.slice(0, 160));
    r = run(['wal', '--help']);
    check('wal --help exits 0', r.status === 0 && /Vant WAL/.test(r.stdout), r.stderr);
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + passed);
console.log('  Failed:  ' + failed);
if (failures.length) console.log('  Failures: ' + failures.join(' | '));
process.exit(failed === 0 ? 0 : 1);
