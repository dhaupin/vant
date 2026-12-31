#!/usr/bin/env node
/**
 * Wave v21 package and Docker release-candidate pins (T1241-VANT-GVPX7).
 *
 * These pins keep the packaging audit and the Docker image payload from
 * drifting from what the RC smoke proved:
 *   P1 the release note under release/ records the package, clean-install and
 *      Docker (blocked) results, with owner commands;
 *   P2 package.json stays 0.8.6, ships every required runtime tree/file, and
 *      does not declare dev/operator trees;
 *   P3 every Dockerfile COPY source exists in the tree, the image copies the
 *      runtime payload, and it includes docs/security/known-gaps.md so
 *      `vant doctor` can measure the known-gaps check inside the image;
 *   P4 .dockerignore does not blanket-exclude docs; it keeps the parent path
 *      open and re-includes the known-gaps page.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v21-package-docker.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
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
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

console.log('\nT1241-VANT-GVPX7 wave v21 package/Docker pins\n');

check('P1 release note records the package, clean-install and Docker results', () => {
    const rel = 'release/v0.8.6-rc-package-docker.md';
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), 'missing ' + rel);
    const text = fs.readFileSync(abs, 'utf8');
    assert.ok(text.includes('T1241-VANT-GVPX7'), 'note does not carry the task key');
    assert.ok(text.includes('vant-os-0.8.6.tgz'), 'note does not name the tarball');
    assert.ok(/Entries:.*files/.test(text), 'note does not record the tarball entry count');
    assert.ok(/vant init/.test(text) && /vant start/.test(text), 'note does not record init/start results');
    // The status this grades is HONESTY, not a particular answer: the first
    // version of this sheet said the engine was unavailable, and the sheet now
    // carries real measurements. Either statement is honest; silence is not.
    assert.ok(/Docker/.test(text) && /(blocked|not run|command not found|Measured at head|build exit 0)/i.test(text), 'note does not record the Docker status honestly');
    assert.ok(/docker build --build-arg VERSION=0\.8\.6/.test(text), 'note does not give the owner Docker build command');
});

check('P2 package.json stays 0.8.6 and ships every required runtime tree', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.version, '0.8.6', 'version changed');
    const files = Array.isArray(pkg.files) ? pkg.files : [];
    for (const req of [
        'index.js', 'NOTICE.md', 'CHANGELOG.md', 'bin/', 'lib/',
        'docs/security/known-gaps.md', 'web/dashboard/', 'web/relay/', 'web/kit/',
        'packs/public/', 'models/public/', 'config.example.ini',
        'settings.example.ini', 'mood.example.ini', '.env.example'
    ]) {
        assert.ok(files.includes(req), 'package.json files is missing ' + req);
    }
    for (const bad of ['tests/', 'labs/', 'scripts/', 'web/home/', 'packs/control/', 'models/private/', 'artifacts/', 'release/']) {
        assert.ok(!files.includes(bad), 'package.json files must not ship ' + bad);
    }
    for (const f of [
        'index.js', 'README.md', 'LICENSE', 'bin/vant.js', 'bin/init.js', 'bin/start.js',
        'lib/version.js', 'models/public/vant/identity.md', 'docs/security/known-gaps.md'
    ]) {
        assert.ok(fs.existsSync(path.join(ROOT, f)), 'repo is missing ' + f);
    }
});

check('P3 Dockerfile COPY inputs exist and include the doctor known-gaps page', () => {
    const docker = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
    const srcs = [];
    for (const line of docker.split(/\r?\n/)) {
        if (!/^COPY\s+/.test(line)) continue;
        const parts = line.trim().split(/\s+/).slice(1).filter((p) => !p.startsWith('--'));
        if (parts.length < 2 || parts[0].startsWith('--from')) continue;
        for (const src of parts.slice(0, -1)) srcs.push(src);
    }
    assert.ok(srcs.includes('docs/security/known-gaps.md'),
        'Dockerfile does not COPY docs/security/known-gaps.md (doctor would answer unknown in the image)');
    for (const must of ['package.json', 'package-lock.json', 'bin/', 'lib/', 'models/public/', 'index.js', 'README.md']) {
        assert.ok(srcs.includes(must), 'Dockerfile does not COPY ' + must);
    }
    for (const src of srcs) {
        const rel = src.replace(/^\.\//, '');
        assert.ok(fs.existsSync(path.join(ROOT, rel)), 'Dockerfile COPY source missing in repo: ' + src);
    }
});

check('P4 .dockerignore keeps the known-gaps page out of the docs exclusion', () => {
    const rules = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')
        .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    assert.ok(!rules.includes('docs'), '.dockerignore still blanket-excludes docs');
    assert.ok(rules.includes('!docs/security'), '.dockerignore must keep docs/security unexcluded for the file exception');
    assert.ok(rules.includes('!docs/security/known-gaps.md'), '.dockerignore does not re-include docs/security/known-gaps.md');
    for (const must of ['models/private', 'node_modules', '.env']) {
        assert.ok(rules.includes(must), '.dockerignore is missing the core exclusion ' + must);
    }
});

console.log('\n=== T1241-VANT-GVPX7 package/Docker pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
