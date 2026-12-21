#!/usr/bin/env node
/**
 * Fresh-install state (T1048) — the "state.json missing" advisory and the file
 * it promises.
 *
 * Before this round, on a fresh install:
 *   - the advisory printed TWICE per command (the dispatcher loads the brain,
 *     then spawns a child that loads it again), and
 *   - nothing on the boot path ever created `models/state.json`, so the
 *     advisory never stopped: every command, forever, said "will be created on
 *     first save" while no save happened.
 *
 * N1/N2/N3 are BEHAVIOURAL (they spawn the real bins in a symlinked fixture
 * with `--preserve-symlinks`, so `__dirname` stays under the fixture and the
 * data root is the fixture's cwd). N4 is the control: a boot under a
 * `VANT_BRAIN` pin must record nothing, because a pin is the machine channel,
 * not a fact about the install.
 *
 * child-bounds: bounded — every spawn carries a numeric timeout.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message); }
}

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-fresh-state-'));
    for (const link of ['bin', 'lib', 'index.js', 'package.json', 'config.example.ini', 'NOTICE.md']) {
        const src = path.join(ROOT, link);
        if (fs.existsSync(src)) fs.symlinkSync(src, path.join(dir, link));
    }
    return dir;
}

function run(dir, argv, env) {
    return spawnSync(process.execPath,
        ['--preserve-symlinks', '--preserve-symlinks-main', path.join(dir, 'bin', 'vant.js'), ...argv],
        {
            encoding: 'utf8', timeout: 180000, cwd: dir,
            env: { ...process.env, VANT_BRAIN: '', VANT_FRESH_STATE_QUIET: '', ...env },
        });
}

const notices = (out) => (String(out).match(/state\.json missing \(fresh install\)/g) || []).length;

pin('N1 one fresh-install advisory per command, not two', () => {
    const dir = fixture();
    try {
        const r = run(dir, ['search', 'vant']);
        assert.strictEqual(notices(r.stderr + r.stdout), 1,
            'a fresh install printed the advisory ' + notices(r.stderr + r.stdout) + ' time(s) for one command');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('N2 vant start records models/state.json, and the advisory stops', () => {
    const dir = fixture();
    try {
        assert.strictEqual(fs.existsSync(path.join(dir, 'models', 'state.json')), false,
            'the fixture was not fresh');
        const start = run(dir, ['start']);
        const statePath = path.join(dir, 'models', 'state.json');
        assert.strictEqual(fs.existsSync(statePath), true,
            'vant start did not record models/state.json (exit ' + start.status + '): '
            + (start.stdout + start.stderr).slice(-300));
        const recorded = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        assert.ok(Array.isArray(recorded.stack) && recorded.stack.length,
            'the recorded state carries no stack: ' + JSON.stringify(recorded).slice(0, 200));

        const after = run(dir, ['search', 'vant']);
        assert.strictEqual(notices(after.stderr + after.stdout), 0,
            'the fresh-install advisory still prints after a boot recorded the state');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('N3 a pinned boot records nothing (a pin is not a fact about the install)', () => {
    const dir = fixture();
    try {
        run(dir, ['start'], { VANT_BRAIN: 'pinned-brain', VANT_ALLOW_SCRATCH_BRAIN: '' });
        assert.strictEqual(fs.existsSync(path.join(dir, 'models', 'state.json')), false,
            'a VANT_BRAIN-pinned boot persisted the pin into models/state.json');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('N4 the latch is per process: the notice is emitted from one site', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'brain.js'), 'utf8');
    const sites = (src.match(/state\.json missing \(fresh install\)/g) || []).length;
    assert.strictEqual(sites, 1, 'the advisory is emitted from ' + sites + ' sites');
    assert.ok(/VANT_FRESH_STATE_QUIET/.test(src),
        'the cross-process marker is not consulted: the dispatcher prints it, then the child prints it again');
});

console.log('\n=== fresh-install state pins: ' + passed + ' passed, ' + failed + ' failed ===');
process.exitCode = failed ? 1 : 0;
