#!/usr/bin/env node
// Hermetic: this suite owns its fixture trees; the operator's brain is never touched.
require('./scratch-brain').scratchBrain('rb-upgrade-from-release');

/**
 * Upgrade from a published release (measured on 0.8.4 -> 0.8.6, 2026-12-31)
 *
 * A 0.8.4 install keeps its brain INSIDE the package, in the pre-multibrain
 * shape:
 *
 *   node_modules/vant/models/v0.5.0/identity.yaml
 *   node_modules/vant/models/v0.5.0/{learnings,memories,decisions,todos}/...
 *
 * The v3 layout import only knows the FLAT shape (models/public/*.md), so a
 * user who copies `node_modules/vant/models` to `./models` before upgrading
 * gets the flat corpus imported and the category tree left on disk, invisible
 * to the brain — while the banner said "Nothing was lost".
 *
 * Pins:
 *   U1  `migrate --status` names the legacy version dir it cannot read
 *   U2  `migrate --apply` imports the flat content and DELETES NOTHING from
 *       models/v<version>/ (byte-identical after)
 *   U3  the settled tree still names the leftover (up to date + the warning)
 *   U4  control: no legacy version dir -> no such block
 *   U5  the start banner keeps printing (nested JSON result) and says NOT
 *       everything was imported, naming the directory
 *   U6  the plaintext at-rest refusal names a command an operator can run
 *   U7  `migrations.status().leftBehind` is the data behind both surfaces
 *
 * U5 discriminates against the banner parse: the step result gained a nested
 * object, and the old `[^}]*` regex silently dropped the whole banner.
 * U1/U2/U3 discriminate against the pre-fix tree, where nothing named the
 * directory at all. U4/U6b/U7b are controls.
 *
 * Run: node tests/upgrade-from-release.test.js
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };
const suite = [];
function define(name, fn) { suite.push({ name, fn }); }

async function runSuite() {
    for (const { name, fn } of suite) {
        try {
            const r = await fn();
            if (r === true) { results.passed++; console.log(`  ✓ ${name}`); }
            else { results.failed++; console.log(`  ✗ ${name}: ${r}`); }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }
    console.log(`\n  Passed:  ${results.passed}\n  Failed:  ${results.failed}\n  Total:   ${results.passed + results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
}

const FIXTURES = [];
process.on('exit', () => {
    for (const dir of FIXTURES) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
});

/** A repo-shaped fixture whose models/ mirrors a 0.8.4 install's package tree. */
function makeFixture(name, { legacyVersionDir = true } = {}) {
    const dir = path.join(ROOT, '.upgrade-' + name);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    for (const b of ['migrate.js', 'start.js', 'health.js', 'onboard.js']) {
        fs.copyFileSync(path.join(ROOT, 'bin', b), path.join(dir, 'bin', b));
    }

    // 0.8.4 shipped the public corpus FLAT, plus a version dir for the user brain
    const pub = path.join(dir, 'models', 'public');
    fs.mkdirSync(pub, { recursive: true });
    fs.writeFileSync(path.join(pub, 'identity.md'), '# identity\n\nNAME: release user\n');
    fs.writeFileSync(path.join(pub, 'lessons.md'), '# lessons\n\n- upgraded once\n');
    fs.writeFileSync(path.join(pub, 'goals.md'), '# goals\n\n- ship 0.8.6\n');
    fs.writeFileSync(path.join(dir, 'models', 'state.json'), JSON.stringify({ neurons: { attention: { identity: 0.2 } } }));

    if (legacyVersionDir) {
        const v = path.join(dir, 'models', 'v0.5.0');
        fs.mkdirSync(path.join(v, 'learnings'), { recursive: true });
        fs.mkdirSync(path.join(v, 'memories'), { recursive: true });
        fs.writeFileSync(path.join(v, 'identity.yaml'), 'name: release user\n');
        fs.writeFileSync(path.join(v, 'learnings', 'notes.md'), '# notes\n\n- a 0.8.4 note\n');
        fs.writeFileSync(path.join(v, 'memories', 'keys.md'), '# keys\n\n- memkey-84\n');
    }
    FIXTURES.push(dir);
    return dir;
}

function childEnv() {
    const env = { ...process.env };
    delete env.VANT_BRAIN; // the fixture resolves its own tree
    delete env.VANT_GATE_STRICT;
    env.NODE_PATH = [path.join(ROOT, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
    return env;
}

function runCli(dir, bin, args, timeout = 90000) {
    const r = spawnSync(process.execPath, [path.join(dir, 'bin', bin), ...args], {
        cwd: dir, encoding: 'utf8', timeout, env: childEnv()
    });
    if (r.error) throw new Error(`${bin} ${args.join(' ')}: ${r.error.message}`);
    return { out: (r.stdout || '') + (r.stderr || ''), code: r.status };
}

function sha(dir) {
    const out = {};
    const walk = (rel) => {
        const abs = path.join(dir, rel);
        for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
            const r = path.join(rel, e.name);
            if (e.isDirectory()) walk(r);
            else out[r] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, r))).digest('hex');
        }
    };
    walk('');
    return out;
}

define('U1 migrate --status names the legacy version dir it cannot read', () => {
    const dir = makeFixture('status');
    const r = runCli(dir, 'migrate.js', ['--status']);
    if (!/OLD BRAIN DIRECTORIES THE IMPORT CANNOT READ/.test(r.out)) return 'no warning block in:\n' + r.out;
    if (!/models\/v0\.5\.0 \(3 files\)/.test(r.out)) return 'the directory is not named with its file count:\n' + r.out;
    return true;
});

define('U2 migrate --apply imports the flat corpus and deletes nothing from the version dir', () => {
    const dir = makeFixture('apply');
    const before = sha(path.join(dir, 'models', 'v0.5.0'));
    const r = runCli(dir, 'migrate.js', ['--apply']);
    if (r.code !== 0) return `apply exited ${r.code}:\n${r.out}`;
    if (!/"imported":\s*[1-9]/.test(r.out)) return 'nothing imported:\n' + r.out;
    if (!/"leftBehind":\[\{"dir":"models\/v0\.5\.0"/.test(r.out)) return 'the step result does not carry leftBehind:\n' + r.out;
    const after = sha(path.join(dir, 'models', 'v0.5.0'));
    if (JSON.stringify(before) !== JSON.stringify(after)) return 'the version dir changed during the import';
    if (!fs.existsSync(path.join(dir, 'models', 'public', 'vant', 'identity.md'))) return 'the flat public corpus did not land in models/public/vant';
    return true;
});

define('U3 the settled tree still names the leftover', () => {
    const dir = makeFixture('settled');
    runCli(dir, 'migrate.js', ['--apply']);
    const r = runCli(dir, 'migrate.js', ['--status']);
    if (!/up to date/.test(r.out)) return 'the tree did not settle:\n' + r.out;
    if (!/models\/v0\.5\.0 \(3 files\)/.test(r.out)) return 'an up-to-date tree stopped naming the leftover:\n' + r.out;
    return true;
});

define('U4 control: a tree with no version dir prints no such block', () => {
    const dir = makeFixture('clean', { legacyVersionDir: false });
    const r = runCli(dir, 'migrate.js', ['--status']);
    if (/OLD BRAIN DIRECTORIES/.test(r.out)) return 'the warning fired on a tree that has no legacy version dir:\n' + r.out;
    return true;
});

define('U5 the start banner prints and says NOT everything was imported', () => {
    const dir = makeFixture('banner');
    const r = runCli(dir, 'start.js', []);
    if (!/BRAIN MIGRATED/.test(r.out)) return 'the migration banner is gone (nested step result dropped it):\n' + r.out;
    if (!/NOT everything was imported/.test(r.out)) return 'the banner still claims nothing was lost:\n' + r.out;
    if (!/models\/v0\.5\.0 \(3 files\)/.test(r.out)) return 'the banner does not name the directory:\n' + r.out;
    return true;
});

define('U6 the plaintext at-rest refusal names a command an operator can run', () => {
    const shared = require('../lib/storage/shared');
    const err = shared.brainPlaintextMigrationError('/tmp/x/state/traveler-current.json');
    if (!/vant init --encrypt-existing/.test(err.message)) return 'the refusal names no reachable verb: ' + err.message;
    if (err.details && err.details.remedyCli !== 'vant init --encrypt-existing') return 'details.remedyCli is not the CLI verb';
    return true;
});

define('U6b control: the internal API name is still named (existing pins read it)', () => {
    const shared = require('../lib/storage/shared');
    const err = shared.brainPlaintextMigrationError('/tmp/x');
    if (!/migrateAtRest/.test(err.message)) return 'the message dropped the API name existing docs cite';
    return true;
});

define('U7 status().leftBehind is the data behind both surfaces', () => {
    const dir = makeFixture('data');
    const migrations = require('../lib/migrations');
    const prev = process.cwd();
    process.chdir(dir);
    try {
        migrations.setProjectRoot(dir);
        const s = migrations.status();
        if (!Array.isArray(s.leftBehind)) return 'leftBehind is not an array';
        if (s.leftBehind.length !== 1 || s.leftBehind[0].dir !== 'models/v0.5.0' || s.leftBehind[0].files !== 3) {
            return 'unexpected leftBehind: ' + JSON.stringify(s.leftBehind);
        }
    } finally {
        migrations.setProjectRoot(ROOT);
        process.chdir(prev);
    }
    return true;
});

define('U7b control: a clean tree answers an empty array, not undefined', () => {
    const dir = makeFixture('data-clean', { legacyVersionDir: false });
    const migrations = require('../lib/migrations');
    const prev = process.cwd();
    process.chdir(dir);
    try {
        migrations.setProjectRoot(dir);
        const s = migrations.status();
        if (!Array.isArray(s.leftBehind) || s.leftBehind.length !== 0) return 'expected []: ' + JSON.stringify(s.leftBehind);
    } finally {
        migrations.setProjectRoot(ROOT);
        process.chdir(prev);
    }
    return true;
});

console.log('\n⬆️  UPGRADE FROM A PUBLISHED RELEASE\n');
runSuite();
