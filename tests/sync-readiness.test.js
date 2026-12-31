#!/usr/bin/env node
/**
 * Only advise a command that can run (T1051).
 *
 * `vant sync pull` needs BOTH halves - GITHUB_REPO (config.ini) and a token
 * (GITHUB_TOKEN / the VANT_GITHUB_TOKEN alias) - and answers a refusal when
 * either is absent. `vant start` printed `Run "vant sync pull" manually when
 * ready` on EVERY fresh install, so the first command a new user was told to run
 * was a guaranteed refusal.
 *
 * R1/R2 grade the resolver; R3/R4 grade the real `vant start` in a symlinked
 * fixture (one without sync config, one with it). R3 fails against the pre-fix
 * bin - it printed the advice with nothing configured.
 *
 * child-bounds: bounded - every spawn carries a numeric timeout.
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-syncready-'));
    for (const link of ['bin', 'lib', 'index.js', 'package.json', 'config.example.ini', 'NOTICE.md']) {
        const src = path.join(ROOT, link);
        if (fs.existsSync(src)) fs.symlinkSync(src, path.join(dir, link));
    }
    return dir;
}

function start(dir, env) {
    const r = spawnSync(process.execPath,
        ['--preserve-symlinks', '--preserve-symlinks-main', path.join(dir, 'bin', 'vant.js'), 'start'],
        { cwd: dir, timeout: 180000, encoding: 'utf8',
          env: { ...process.env, VANT_BRAIN: '', GITHUB_TOKEN: '', VANT_GITHUB_TOKEN: '', ...env } });
    return String(r.stdout || '') + String(r.stderr || '');
}

pin('R1 nothing configured names both halves', () => {
    const { syncConfigured } = require('../lib/sync-readiness');
    const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, VANT_GITHUB_TOKEN: process.env.VANT_GITHUB_TOKEN };
    delete process.env.GITHUB_TOKEN; delete process.env.VANT_GITHUB_TOKEN;
    try {
        const v = syncConfigured();
        assert.strictEqual(v.ready, false, 'an unconfigured install reported sync ready');
        const joined = v.missing.join(' | ');
        assert.ok(/GITHUB_REPO/.test(joined), 'the repo half is not named: ' + joined);
        assert.ok(/GITHUB_TOKEN/.test(joined), 'the token half is not named: ' + joined);
    } finally {
        if (saved.GITHUB_TOKEN !== undefined) process.env.GITHUB_TOKEN = saved.GITHUB_TOKEN;
        if (saved.VANT_GITHUB_TOKEN !== undefined) process.env.VANT_GITHUB_TOKEN = saved.VANT_GITHUB_TOKEN;
    }
});

pin('R2 the resolver reads the same file the door reads', () => {
    // The config layer never parses config.ini (it loads vant.config.js + the
    // VANT_* env), so a readiness check that asked IT would answer null for a
    // repo `vant sync pull` happily reads. Ask the ini, with the door's own
    // CONFIG_PATH override, and prove a commented line is not a value.
    const { syncConfigured, readIniConfig } = require('../lib/sync-readiness');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-syncini-'));
    const ini = path.join(dir, 'custom.ini');
    try {
        fs.writeFileSync(ini, '# GITHUB_REPO=commented/out\nGITHUB_REPO=owner/brain\n');
        assert.strictEqual(readIniConfig(ini).GITHUB_REPO, 'owner/brain', 'the ini parser missed a live key');
        const saved = process.env.GITHUB_TOKEN;
        process.env.GITHUB_TOKEN = 'tok';
        try {
            const v = syncConfigured({ configPath: ini });
            assert.strictEqual(v.ready, true, 'a fully configured ini read as not ready: ' + v.missing.join(' | '));
            assert.strictEqual(v.repo, 'owner/brain');
        } finally {
            if (saved === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = saved;
        }
        fs.writeFileSync(ini, '# GITHUB_REPO=commented/out\n');
        assert.strictEqual(readIniConfig(ini).GITHUB_REPO, undefined, 'a commented key became a value');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('R3 start does not advise sync on an install with nothing configured', () => {
    const dir = fixture();
    try {
        const out = start(dir);
        assert.ok(/Remote sync is not configured/.test(out),
            'start did not name the missing sync config: ' + out.slice(-300));
        assert.ok(!/Run "vant sync pull" manually/.test(out),
            'start advised a command that refuses without config');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('R4 start still advises sync once both halves exist', () => {
    const dir = fixture();
    try {
        // The shipped shape: GITHUB_REPO is a top-level key in config.ini
        // (config.example.ini line 58), not a [github] section.
        fs.writeFileSync(path.join(dir, 'config.ini'), 'GITHUB_REPO=someone/brain\n');
        const out = start(dir, { GITHUB_TOKEN: 'ghp_notarealtoken0000000000000000000000' });
        assert.ok(/Run "vant sync pull" manually/.test(out),
            'a configured install lost the sync advice: ' + out.slice(-300));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('R5 the token half names the file and the shell, never a command that cannot set a secret', () => {
    // The command table says it plainly: `setup` is an "Interactive config
    // wizard (config.ini; no secrets)" and "Secrets stay in environment
    // variables". The advice named it for the token half anyway, so a
    // first-runner was sent to a wizard that prints "Set GITHUB_TOKEN as env
    // var, NOT in config.ini" and exits 2 with no terminal.
    const table = fs.readFileSync(path.join(ROOT, 'bin', 'help.js'), 'utf8');
    assert.ok(table.includes('Interactive config wizard (config.ini; no secrets)'),
        'the command table no longer says setup takes no secrets - re-check this pin');
    assert.ok(table.includes('Secrets stay in environment variables.'),
        'the command table no longer says setup leaves secrets in the environment');
    const { syncAdvice } = require('../lib/sync-readiness');
    const advice = syncAdvice({ ready: false, missing: ['GITHUB_TOKEN'], repo: 'owner/brain', hasToken: false, configPath: 'x.ini' });
    assert.ok(/in \.env/.test(advice), 'the token fix does not name .env: ' + advice);
    assert.ok(/export it in the shell/.test(advice), 'the token fix does not name the shell export: ' + advice);
    assert.ok(!/vant setup/.test(advice), 'the token fix names `vant setup`, which cannot set a secret: ' + advice);
});

console.log('\n=== sync readiness pins: ' + passed + ' passed, ' + failed + ' failed ===');
process.exitCode = failed ? 1 : 0;
