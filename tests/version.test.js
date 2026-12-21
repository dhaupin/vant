#!/usr/bin/env node
/**
 * Version Module Unit Tests
 */

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0, skipped: 0, tests: [] };

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${result.error || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

console.log('\n🏷️  VERSION MODULE TESTS\n');

test('version module loads', () => {
    const version = require(path.join(ROOT, 'lib', 'version'));
    return { success: !!version };
});

test('version is string like', () => {
    const version = require(path.join(ROOT, 'lib', 'version'));
    return { success: typeof version === 'string' || typeof version === 'number' };
});

test('version has length or is string', () => {
    const version = require(path.join(ROOT, 'lib', 'version'));
    return { success: typeof version === 'string' && version.length > 0 };
});

// (wave 15, #270) VERSION-TRUTH RULING: package.json is THE single
// version truth. Living surfaces may DERIVE it but may never hand-copy
// a stale copy of it: the Docker ARG VERSION, the compose VANT_VERSION,
// and any root "Status:"/badge pin. Dated era rows (CHANGELOG, wave
// ledgers, pass journals), range pins, and self-contained web components
// (vant-home etc. carry their OWN versions) are lawful, not scanned.
// Built fixture-first (docs-truthfulness pin lesson): the same checker
// must FAIL a throwaway tree with a drifted claim and PASS a clean one.
function readCurrent(base) {
    return JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8')).version;
}

// The files a hand copy can hide in. Markdown is prose and .js is a writer or a
// test, so neither is scanned: the law covers the value a container or a setup
// reads, not the sentences around it. labs/ and docs/ are dated history.
const CONFIG_FILE = /(?:^Dockerfile|\.(?:ini|ya?ml|toml|env))$/;
const GATED_CONFIG_COPIES = new Set(['config.example.ini', 'docker-compose.yml']);
const NOT_CONFIG = new Set(['node_modules', '.git', 'labs', 'docs']);

// Tracked files only. `config.ini` is the copy a setup writes for one machine,
// gitignored, and it carries the version it was created at - it cannot drift
// for anyone else, so it is not a claim the census should grade. A committed
// config.ini is another matter, and `git ls-files` sees it.
function configFilesCarryingVersion(base) {
    const walk = (dir, hits) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (NOT_CONFIG.has(e.name)) continue;
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { walk(p, hits); continue; }
            hits.push(path.relative(base, p).split(path.sep).join('/'));
        }
        return hits;
    };
    let files;
    try {
        // A tree nested inside another repo must not borrow that repo's index.
        const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: base, encoding: 'utf8', timeout: 30000 }).trim();
        if (fs.realpathSync(top) !== fs.realpathSync(base)) throw new Error('not this tree');
        files = execFileSync('git', ['ls-files', '-z'], { cwd: base, encoding: 'utf8', timeout: 30000 }).split('\0').filter(Boolean);
    } catch (e) {
        files = walk(base, []); // a throwaway tree is not a repo
    }
    return files.filter((rel) => {
        if (!CONFIG_FILE.test(path.basename(rel))) return false;
        if (rel.split('/').some((seg) => NOT_CONFIG.has(seg))) return false;
        return /VANT_VERSION=v?\d+\.\d+\.\d+/.test(fs.readFileSync(path.join(base, rel), 'utf8'));
    });
}

function checkVersionTruth(base) {
    const drifts = [];
    const current = readCurrent(base);
    const claimFile = (rel) => {
        const p = path.join(base, rel);
        return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    };
    // 1) docker ARG VERSION
    const docker = claimFile('Dockerfile');
    if (docker) {
        const m = docker.match(/^ARG\s+VERSION=(\S+)/m);
        if (m && m[1] !== current) drifts.push(`Dockerfile ARG VERSION=${m[1]} (package.json says ${current}) - set it to ${current} or delete the hand-copy`);
    }
    // 2) compose VANT_VERSION
    const compose = claimFile('docker-compose.yml');
    if (compose) {
        const m = compose.match(/VANT_VERSION=(\S+)/);
        if (m && m[1] !== current) drifts.push(`docker-compose.yml VANT_VERSION=${m[1]} - set it to ${current} or delete the hand-copy`);
    }
    // 3) openapi info.version (only refusal if the field exists)
    const openapi = claimFile('openapi.yaml');
    if (openapi) {
        const m = openapi.match(/^\s*version:\s*['"]?([\w.\-]+)/m);
        if (m && m[1] !== current) drifts.push(`openapi.yaml info.version=${m[1]} - set it to ${current}`);
    }
    // 4) the release workflow's manual-first constant. It is not decoration:
    //    the publish gate compares the tag against it to decide whether to
    //    skip the npm push, so a stale copy silently exempts the wrong cut.
    const release = claimFile(path.join('.github', 'workflows', 'release.yml'));
    if (release) {
        const m = release.match(/MANUAL_FIRST_VERSION:\s*['"]([^'"]+)['"]/);
        if (m && m[1] !== current) drifts.push(`.github/workflows/release.yml MANUAL_FIRST_VERSION=${m[1]} (package.json says ${current}) - the publish gate would exempt the wrong cut`);
    }
    // 5) the one hand-edited version string in web/home (everything else there
    //    is generated from package.json by gen-stats.mjs).
    const terms = claimFile(path.join('web', 'home', 'src', 'pages', 'Terms.jsx'));
    if (terms) {
        const m = terms.match(/Last meaningful update:\s*v?(\d+\.\d+\.\d+)/);
        if (m && m[1] !== current) drifts.push(`web/home/src/pages/Terms.jsx says v${m[1]} (package.json says ${current})`);
    }
    // 6) the shipped OS template metadata. models/public/vant/meta.json rides
    //    in the tarball, so a stale copy tells every fresh install it is
    //    running an older vant. (_succession.json is NOT gated: its version is
    //    the succession-ledger FORMAT contract, not package truth.)
    const meta = claimFile(path.join('models', 'public', 'vant', 'meta.json'));
    if (meta) {
        try {
            const j = JSON.parse(meta);
            if (j && typeof j.version === 'string' && j.version !== current) {
                drifts.push(`models/public/vant/meta.json says ${j.version} (package.json says ${current})`);
            }
        } catch (e) {
            drifts.push('models/public/vant/meta.json is not valid JSON - it ships in the tarball');
        }
    }
    // 7) root living surfaces: a hard "Status:" claim or a shield badge pin
    for (const rel of ['README.md', 'AGENTS.md', 'CLAUDE.md']) {
        const txt = claimFile(rel);
        if (!txt) continue;
        const m = txt.match(/^.*(?:Status:|shields\.io\/badge\/(?:version|npm)-)[^0-9]*v?(\d+\.\d+\.\d+).*$/m);
        if (m && m[1] !== current) drifts.push(`${rel} pins v${m[1]} on a living surface - drop the number or pin ${current}`);
    }
    // 8) the example config. bin/setup.js and bin/init.js both write
    //    VANT_VERSION from package.json, so the example is the only hand-kept
    //    copy of that value - and it sat at v0.8.4 for two releases before a
    //    hand pass found it (labs/TASKS-ARCHIVE.md). Its own spelling carries a
    //    `v`, so compare the number and leave the prefix alone.
    const example = claimFile('config.example.ini');
    if (example) {
        const m = example.match(/^\s*VANT_VERSION=v?(\d+\.\d+\.\d+)/m);
        if (m && m[1] !== current) drifts.push(`config.example.ini VANT_VERSION=v${m[1]} (package.json says ${current}) - the example is the only hand-kept copy of it`);
    }
    // 9) the readers above are a hand-kept list, which is how the example config
    //    was missed. Any config file carrying a literal VANT_VERSION must be one
    //    of them, so a new hand copy is named the day it lands, correct or not.
    for (const rel of configFilesCarryingVersion(base)) {
        if (!GATED_CONFIG_COPIES.has(rel)) {
            drifts.push(`${rel} carries a hand copy of VANT_VERSION that no reader checks - add it to checkVersionTruth or derive it`);
        }
    }
    return { ok: drifts.length === 0, drifts, current };
}

console.log('\nVERSION-TRUTH LEG (#270)\n');

test('single truth: package.json and lib/version agree', () => {
    const pkg = readCurrent(ROOT);
    const lib = String(require(path.join(ROOT, 'lib', 'version')));
    return { success: pkg === lib, pkg, lib };
});

test('living version claims derive from package.json (Dockerfile ARG, compose env, example config, release workflow constant, Terms line, shipped template meta, openapi, root status/badge pins)', () => {
    const r = checkVersionTruth(ROOT);
    if (r.ok) return { success: true, current: r.current };
    return { success: false, error: r.drifts.join('; ') };
});

test('negative control: a drifted claim FAILS the leg (throwaway tree)', () => {
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-version-truth-'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '9.9.9' }));
    fs.writeFileSync(path.join(dir, 'Dockerfile'), 'ARG VERSION=9.9.8\n');
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  vant:\n    environment:\n      - VANT_VERSION=9.9.7\n');
    fs.writeFileSync(path.join(dir, 'config.example.ini'), '[core]\nVANT_VERSION=v9.9.2\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# x\n\nStatus: **9.9.6, locked**\n');
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.github', 'workflows', 'release.yml'), "      MANUAL_FIRST_VERSION: '9.9.5'\n");
    fs.mkdirSync(path.join(dir, 'web', 'home', 'src', 'pages'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'web', 'home', 'src', 'pages', 'Terms.jsx'), 'Last meaningful update: v9.9.4.\n');
    fs.mkdirSync(path.join(dir, 'models', 'public', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'public', 'vant', 'meta.json'), JSON.stringify({ version: '9.9.3' }));
    const r = checkVersionTruth(dir);
    const caught = !r.ok && r.drifts.length === 7;
    fs.rmSync(dir, { recursive: true, force: true });
    return { success: caught, drifts: r.drifts };
});

test('negative control: an ungated config copy FAILS the leg even when its value is right', () => {
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-version-truth-'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '9.9.9' }));
    fs.writeFileSync(path.join(dir, 'deploy.ini'), 'VANT_VERSION=v9.9.9\n');
    const r = checkVersionTruth(dir);
    const caught = !r.ok && r.drifts.length === 1 && /deploy\.ini/.test(r.drifts[0]);
    fs.rmSync(dir, { recursive: true, force: true });
    return { success: caught, drifts: r.drifts };
});

test('negative control: a clean throwaway tree PASSES the leg', () => {
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-version-truth-'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '9.9.9' }));
    fs.writeFileSync(path.join(dir, 'Dockerfile'), 'ARG VERSION=9.9.9\n');
    fs.writeFileSync(path.join(dir, 'README.md'), 'era rows mention 9.9.8 and ^1.x stays lawful');
    const r = checkVersionTruth(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    return { success: r.ok, drifts: r.drifts };
});

console.log('\n--- RESULTS ---\n');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);