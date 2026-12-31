#!/usr/bin/env node
'use strict';
/**
 * The app-dependency preflight (round 431, DX).
 *
 * Every app under web/ owns its toolchain in its OWN node_modules, while the
 * repo root carries `typescript`. So a check on a fresh checkout resolves `tsc`
 * from the root, RUNS, and reports
 *
 *     src/frame/AccountMenu.tsx(1,45): error TS2307: Cannot find module 'react'
 *
 * which a developer reads as broken code. `web/kit/scripts/require-app-deps.js` refuses
 * first and names the one fix. These pins grade the refusal, the clean path, and
 * the wiring (a future edit cannot drop the guard from an app's scripts).
 *
 * Discrimination: A1/A3/A4/A5 fail against a tree without the script (the
 * require would be the only failure); A6/A7/A8 are the shape pins that keep the
 * guard in front of every frontend check, and they fail if a script line is
 * reverted.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'web', 'kit', 'scripts', 'require-app-deps.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-appdeps-'));

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

/** A throwaway app: a manifest and, optionally, some installed deps. */
function fixtureApp(name, deps, installed) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'fixture-' + name,
        version: '0.0.0',
        dependencies: deps,
    }, null, 2));
    for (const dep of installed || []) {
        const target = path.join(dir, 'node_modules', dep);
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, 'package.json'), '{"name":"' + dep + '"}');
    }
    return dir;
}

function run(args, opts) {
    return spawnSync(process.execPath, [SCRIPT].concat(args), {
        cwd: (opts && opts.cwd) || ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, VANT_GATE_QUIET: '1' },
    });
}

console.log('\n=== app-deps-preflight ===');

pin('A1 a fresh app refuses and names the exact install command', () => {
    const dir = fixtureApp('fresh', { react: '^19.0.0', vite: '^8.0.0' });
    const r = run([dir]);
    assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status);
    const msg = r.stdout + r.stderr;
    assert.ok(/cannot run its checks: 2 of 2 dependencies are not installed/.test(msg),
        'the refusal did not count the missing deps: ' + msg.split('\n')[0]);
    assert.ok(/npm ci --prefix .*fresh/.test(msg),
        'the refusal did not name the install command: ' + msg);
    assert.ok(/missing: react, vite/.test(msg), 'the refusal did not list the missing deps');
});

pin('A2 an installed app is silent and exits 0', () => {
    const dir = fixtureApp('installed', { react: '^19.0.0', vite: '^8.0.0' }, ['react', 'vite']);
    const r = run([dir]);
    assert.strictEqual(r.status, 0, 'expected exit 0, got ' + r.status + ': ' + r.stderr);
    assert.strictEqual(r.stdout, '', 'the clean path wrote to stdout: ' + r.stdout);
    assert.strictEqual(r.stderr, '', 'the clean path wrote to stderr: ' + r.stderr);
});

pin('A3 a partial install names only what is absent', () => {
    const dir = fixtureApp('partial', { react: '^19.0.0', vitest: '^5.0.0' }, ['react']);
    const r = run([dir]);
    assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status);
    assert.ok(/missing: vitest$/.test(r.stderr.split('\n').find((l) => l.includes('missing:')) || ''),
        'the missing list was wrong: ' + r.stderr);
});

pin('A4 --quiet is one line and still names the command', () => {
    const dir = fixtureApp('quiet', { react: '^19.0.0' });
    const r = run(['--quiet', dir]);
    assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status);
    const lines = r.stderr.trim().split('\n');
    assert.strictEqual(lines.length, 1, '--quiet was not one line: ' + r.stderr);
    assert.ok(/npm ci --prefix /.test(lines[0]), 'the quiet line dropped the command: ' + lines[0]);
});

pin('A5 a directory with no manifest is a usage error, not a pass', () => {
    const dir = path.join(TMP, 'nomanifest');
    fs.mkdirSync(dir, { recursive: true });
    const r = run([dir]);
    assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status);
    assert.ok(/no package.json/.test(r.stderr), 'the usage refusal did not say why');
});

pin('A6 every frontend check script starts with the guard', () => {
    const apps = ['web/dashboard', 'web/relay', 'web/home'];
    const checked = ['typecheck', 'test', 'test:run', 'build'];
    let guarded = 0;
    for (const app of apps) {
        const man = JSON.parse(fs.readFileSync(path.join(ROOT, app, 'package.json'), 'utf8'));
        for (const key of checked) {
            const cmd = man.scripts[key];
            if (!cmd) continue;
            assert.ok(cmd.startsWith('node ../kit/scripts/require-app-deps.js && '),
                app + ' "' + key + '" does not start with the preflight: ' + cmd);
            guarded++;
        }
    }
    assert.ok(guarded >= 8, 'only ' + guarded + ' frontend checks were guarded; the census lost apps');
});

pin('A7 the root build:home chain guards prestruct', () => {
    const man = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const cmd = man.scripts['build:home'];
    assert.ok(cmd.includes('node ../kit/scripts/require-app-deps.js && npx prestruct build'),
        'build:home runs prestruct without the preflight: ' + cmd);
});

pin('A8 the guard reads the manifest, not a hardcoded list', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    assert.ok(/manifest\.dependencies/.test(src) && /manifest\.devDependencies/.test(src),
        'the guard no longer derives its list from the manifest');
    assert.ok(/const missing = declared\.filter/.test(src),
        'the missing set is no longer computed from the declared names');
});

pin('A9 the refusal is on stderr, so a pipe sees an empty stream', () => {
    const dir = fixtureApp('streams', { react: '^19.0.0' });
    const r = run([dir]);
    assert.strictEqual(r.status, 1);
    assert.strictEqual(r.stdout, '', 'the refusal wrote to stdout: ' + r.stdout);
    assert.ok(r.stderr.includes('[require-app-deps]'), 'the refusal is not on stderr');
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n=== app-deps-preflight: ${passed} passed, ${failed} failed ===`);
process.exit(failed === 0 ? 0 : 1);
