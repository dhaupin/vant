#!/usr/bin/env node
/**
 * Package integrity pins — what `npm install vant-os` actually gets.
 *
 * A release is only as honest as its artifact: the tarball must contain the
 * runtime (bin/lib/index), must NOT contain operator data, build caches or
 * dev lockfiles, and the version must come from one place. These pins read the
 * REAL `npm pack --dry-run` file list rather than trusting the `files` array,
 * because npm's allowlist + negation semantics are what ships.
 *
 * Run: node tests/package-integrity.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG = require(path.join(ROOT, 'package.json'));

let pass = 0, fail = 0;
async function test(name, fn) {
    try { await fn(); console.log('  \u2713 ' + name); pass++; }
    catch (e) { console.log('  \u2717 ' + name + ': ' + e.message); fail++; }
}

let packed = null;
function tarballFiles() {
    if (packed) return packed;
    const out = execFileSync('npm', ['pack', '--dry-run', '--json'], {
        cwd: ROOT, timeout: 180000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
    }).toString();
    const pkg = Object.values(JSON.parse(out))[0];
    packed = pkg.files.map((f) => f.path);
    return packed;
}

async function main() {
    console.log('\n\ud83d\udce6  PACKAGE INTEGRITY\n');

    await test('version is single-sourced (package.json === lib/version.js)', async () => {
        assert.strictEqual(require(path.join(ROOT, 'lib', 'version.js')), PKG.version,
            'lib/version.js and package.json disagree');
        assert(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(PKG.version), 'version is not semver: ' + PKG.version);
    });

    await test('the changelog top release heading matches package.json', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-chlog-top-'));
        try {
            fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
            fs.mkdirSync(path.join(root, 'web', 'home', 'scripts'), { recursive: true });
            fs.mkdirSync(path.join(root, 'web', 'home', 'src', 'generated'), { recursive: true });
            fs.copyFileSync(path.join(ROOT, 'scripts', 'check-changelog-parity.js'), path.join(root, 'scripts', 'check-changelog-parity.js'));
            fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.8.6' }));
            fs.writeFileSync(path.join(root, 'web', 'home', 'scripts', 'parse-changelog.mjs'), [
                "import fs from 'node:fs'",
                "fs.mkdirSync('web/home/src/generated', { recursive: true })",
                "fs.writeFileSync('web/home/src/generated/changelog.json', '{\"ok\":true}\\n')",
                '',
            ].join('\n'));
            fs.writeFileSync(path.join(root, 'web', 'home', 'src', 'generated', 'changelog.json'), '{"ok":true}\n');
            const head = [
                '# Changelog', '',
                'Based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/).', '',
            ];
            const run = () => spawnSync(process.execPath, [path.join(root, 'scripts', 'check-changelog-parity.js')], {
                cwd: root, encoding: 'utf8', timeout: 30000,
            });
            fs.writeFileSync(path.join(root, 'CHANGELOG.md'), [...head,
                '## [0.8.5] - old', '', '- old bullet', '',
                '## [0.8.6] - current', '', '- current bullet', '',
            ].join('\n'));
            const fail = run();
            assert.strictEqual(fail.status, 1, 'mismatched top heading must exit 1: ' + (fail.stderr || fail.stdout));
            assert.ok(/CHANGELOG PARITY: FAIL/.test(fail.stderr), 'missing failure banner: ' + fail.stderr);
            assert.ok(/top release heading is ## \[0\.8\.5\], expected ## \[0\.8\.6\]/.test(fail.stderr),
                'mismatch was not named: ' + fail.stderr);
            fs.writeFileSync(path.join(root, 'CHANGELOG.md'), [...head,
                '## [0.8.6] - current', '', '- current bullet', '',
                '## [0.8.5] - old', '', '- old bullet', '',
            ].join('\n'));
            const pass = run();
            assert.strictEqual(pass.status, 0, 'matching top heading should pass: ' + (pass.stderr || pass.stdout));
            assert.ok(/CHANGELOG PARITY: PASS/.test(pass.stdout), 'missing pass banner: ' + pass.stdout);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    await test('every bin entry exists, is a file, and has a shebang', async () => {
        const entries = Object.entries(PKG.bin || {});
        assert(entries.length >= 2, 'expected the vant + mcp bins');
        for (const [name, rel] of entries) {
            const abs = path.join(ROOT, rel);
            assert(fs.existsSync(abs), `bin "${name}" points at a missing file: ${rel}`);
            const head = fs.readFileSync(abs, 'utf8').slice(0, 40);
            assert(head.startsWith('#!/usr/bin/env node'), `bin "${name}" (${rel}) has no node shebang`);
        }
    });

    await test('engines.node is parseable and the running node satisfies it', async () => {
        const range = (PKG.engines || {}).node;
        assert(range, 'engines.node missing');
        const m = String(range).match(/(\d+)(?:\.(\d+))?/);
        assert(m, 'engines.node is not a parseable range: ' + range);
        const floor = [Number(m[1]), Number(m[2] || 0)];
        const cur = process.versions.node.split('.').map(Number);
        const ok = cur[0] > floor[0] || (cur[0] === floor[0] && cur[1] >= floor[1]);
        assert(ok, `node ${process.versions.node} is below the declared floor ${range}`);
    });

    await test('the container image runs a node line the engines floor accepts', async () => {
        const docker = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
        const m = docker.match(/^FROM node:(\d+)/m);
        assert(m, 'Dockerfile has no node:<major> base image');
        const imageMajor = Number(m[1]);
        const floor = Number(String(PKG.engines.node).match(/(\d+)/)[1]);
        assert(imageMajor >= floor, `image node:${imageMajor} is older than the engines floor ${PKG.engines.node}`);
    });

    await test('the container image rides an LTS (even-numbered) node line', async () => {
        // Node's release law: even majors are LTS, odd majors are the
        // short-lived Current line. An image is a released artifact, so it
        // must sit on a line that gets security backports (node:25 was
        // proposed by dependabot on 2026-12-02 and declined for this reason).
        const docker = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
        const m = docker.match(/^FROM node:(\d+)/m);
        assert(m, 'Dockerfile has no node:<major> base image');
        const major = Number(m[1]);
        assert(major % 2 === 0, `image node:${major} is an odd-numbered (non-LTS) line`);
    });

    await test('the Dockerfile never mkdirs a file path (state.json stays a file)', async () => {
        // Strip comments first: the pin's own explanation names the bad shape.
        const docker = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8')
            .split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
        const mkdirs = docker.match(/mkdir\s+-p[^&|;\n]*/g) || [];
        for (const line of mkdirs) {
            assert(!/\.json\b/.test(line), `mkdir -p creates a file path as a directory: ${line.trim()}`);
        }
    });

    await test('every Dockerfile base image is digest-pinned', async () => {
        const docker = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
        const froms = docker.split('\n').filter((l) => /^FROM\s/.test(l));
        assert(froms.length > 0, 'Dockerfile has no FROM line');
        for (const line of froms) {
            assert(/@sha256:[0-9a-f]{64}\b/.test(line), `unpinned base image: ${line.trim()}`);
        }
    });

    await test('the Dockerfile brings its VERSION arg into the stage', async () => {
        const docker = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
        if (!/\$\{VERSION\}/.test(docker)) return;
        const stage = docker.slice(docker.search(/^FROM /m));
        assert(/^ARG VERSION\b/m.test(stage),
            'Dockerfile expands ${VERSION} after FROM but never re-declares "ARG VERSION" in the stage');
    });

    await test('publish metadata is complete and points at real places', async () => {
        assert.strictEqual(PKG.name, 'vant-os');
        assert(PKG.description && PKG.description.length > 30, 'description too thin');
        assert.strictEqual(PKG.license, 'MIT');
        assert(/^https:\/\//.test(PKG.homepage || ''), 'homepage must be https');
        assert(/^https:\/\//.test((PKG.bugs || {}).url || ''), 'bugs.url must be https');
        assert(/github\.com/.test((PKG.repository || {}).url || ''), 'repository.url missing');
    });

    await test('the tarball ships the runtime', async () => {
        const files = tarballFiles();
        for (const must of [
            'package.json', 'index.js', 'bin/vant.js', 'bin/mcp.js', 'lib/vant.js', 'lib/brain.js', 'LICENSE', 'README.md', 'CHANGELOG.md',
            'web/dashboard/package.json', 'web/dashboard/package-lock.json', 'web/dashboard/src/main.tsx', 'web/dashboard/README.md',
            'web/relay/package.json', 'web/relay/package-lock.json', 'web/relay/functions/lib/relay-contract.cjs',
            'web/kit/contracts/relay-contract.js',
            'packs/public/vant-brain/pack.json', 'packs/public/vant-relay/index.mjs',
            'models/public/vant/identity.md', 'models/public/vant/agents/templates.json',
            'config.example.ini', 'settings.example.ini', 'mood.example.ini', '.env.example',
            // (rehearsal) every shipped app's build script runs this guard; without
            // it `npm run build` in an installed web/dashboard dies on MODULE_NOT_FOUND.
            'scripts/require-app-deps.js'
        ]) {
            assert(files.includes(must), 'tarball is missing ' + must);
        }
        assert(files.some((f) => f.startsWith('lib/')), 'no lib/ in the tarball');
        // (T1047) `vant doctor` grades this page, and an installed pod has no
        // repo to read it from: without it every npm install answered `unknown`
        // here and exited 2 on a healthy tree.
        assert(files.includes('docs/security/known-gaps.md'),
            'the tarball is missing docs/security/known-gaps.md (vant doctor grades it)');
        assert(files.length > 300, 'suspiciously small tarball: ' + files.length + ' files');
    });

    await test('the tarball carries no operator data, caches, or stray lockfiles', async () => {
        const files = tarballFiles();
        const junk = files.filter((f) =>
            /(^|\/)node_modules\//.test(f)
            || /^models\/(?!public\/)/.test(f)
            || /^web\/[^/]+\/(test|tests|dist|node_modules)\//.test(f)
            || /(^|\/)\.env(?!\.example$)(\.|$)/.test(f)
            || /(^|\/)\.npmrc$/.test(f)
            || /(^|\/)\.git(\/|$)/.test(f)
            || /\.log$/.test(f)
            || /\.tsbuildinfo$/.test(f)
            || (/(^|\/)package-lock\.json$/.test(f) && !/^web\/(dashboard|relay)\/package-lock\.json$/.test(f))
            || /(^|\/)config\.ini$/.test(f)
            || /(^|\/)\.DS_Store$/.test(f)
            || /\.tgz$/.test(f));
        assert.deepStrictEqual(junk, [], 'junk in the tarball: ' + junk.join(', '));
    });

    console.log(`\n=== package integrity: ${pass} passed, ${fail} failed ===\n`);
    process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
