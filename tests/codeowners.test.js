#!/usr/bin/env node
/**
 * `.github/CODEOWNERS` pins (vant#611, #614).
 *
 * The rule is only a control if the file cannot rot. GitHub enforces CODEOWNERS
 * on a protected branch, and it says nothing when a pattern stops matching. So
 * this suite grades three things the YAML/GitHub side cannot:
 *
 *   1. every rule names an owner (a pattern with no owner protects nothing);
 *   2. a LITERAL path in the file exists in the tree - `/lib/guards.js` sat
 *      there for months naming a module that never existed, which reads as
 *      coverage and is not;
 *   3. the security surface DERIVED FROM THE TREE is covered: the vendored files
 *      `VENDOR.json` declares, every workflow/hook/scan script, the docs build's
 *      Gemfile, every lib module that signs/MACs/encrypts or compares in
 *      constant time, and the modules that DEFINE the capability gate.
 *
 * The covered set is parsed from the real file, never copied: a rule deleted
 * from CODEOWNERS fails here, in the same commit that deletes it.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OWNERS_FILE = path.join(ROOT, '.github', 'CODEOWNERS');

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]); }
}

// ---------- parse ----------

/** Git CODEOWNERS: `pattern owner [owner...]`, `#` comments, later rules win. */
function parse(text) {
    const rules = [];
    const problems = [];
    text.split(/\r?\n/).forEach((raw, i) => {
        const line = raw.replace(/\s+#.*$/, '').trim();
        if (!line || line.startsWith('#')) return;
        const parts = line.split(/\s+/);
        const pattern = parts.shift();
        const owners = parts;
        if (!pattern) return;
        if (!owners.length) {
            problems.push({ line: i + 1, why: `no owner: ${line}` });
            return;
        }
        for (const owner of owners) {
            if (!/^@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9-]+)?$/.test(owner) && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(owner)) {
                problems.push({ line: i + 1, why: `not an owner handle: ${owner}` });
            }
        }
        let regex;
        try { regex = toRegex(pattern); } catch (e) { problems.push({ line: i + 1, why: `bad pattern ${pattern}` }); return; }
        rules.push({ pattern, owners, line: i + 1, regex, literal: !/[*?[\]]/.test(pattern) });
    });
    return { rules, problems };
}

/** gitignore-shaped glob -> RegExp over repo-relative paths. */
function toRegex(pattern) {
    const anchored = pattern.startsWith('/') || pattern.slice(1).includes('/');
    let p = pattern.replace(/^\//, '');
    if (p.endsWith('/')) p += '**';
    let re = '';
    for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '*') {
            if (p[i + 1] === '*') {
                if (p[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
            } else re += '[^/]*';
        } else if (c === '?') re += '[^/]';
        else if ('\\^$+.|(){}[]'.includes(c)) re += '\\' + c;
        else re += c;
    }
    return new RegExp(anchored ? '^' + re + '$' : '(^|.*/)' + re + '$');
}

/** Owners of the LAST matching rule (Git semantics), or null. */
function ownersOf(rules, rel) {
    let owners = null;
    for (const rule of rules) if (rule.regex.test(rel)) owners = rule.owners;
    return owners;
}

// ---------- the tree ----------

function walk(dir, out = []) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return out; }
    for (const e of entries) {
        if (e.name === 'node_modules' || e.name === '.git') continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) walk(abs, out);
        else out.push(path.relative(ROOT, abs).split(path.sep).join('/'));
    }
    return out;
}

const ALL = walk(ROOT);
const exists = new Set(ALL);

/** Files that SIGN, MAC, encrypt, derive a key, or compare in constant time. */
const CRYPTO = /createHmac\s*\(|createSign\s*\(|createVerify\s*\(|createCipheriv\s*\(|createPublicKey\s*\(|createPrivateKey\s*\(|timingSafeEqual\s*\(|scryptSync\s*\(|pbkdf2Sync\s*\(/;
/** Files that DEFINE the capability decision (the gate and the sandbox). */
const GATE = /function\s+checkCapability\s*\(|class\s+Sandbox\b/;

function cryptoFiles() {
    return ALL.filter((rel) => rel.startsWith('lib/') && rel.endsWith('.js') && CRYPTO.test(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
}
function gateFiles() {
    return ALL.filter((rel) => rel.startsWith('lib/') && rel.endsWith('.js') && GATE.test(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
}
function vendoredFiles() {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib/vendor/mycelium/VENDOR.json'), 'utf8'));
    return (manifest.files || []).map((row) =>
        path.relative(ROOT, path.resolve(ROOT, 'lib/vendor/mycelium', row.local)).split(path.sep).join('/'));
}
function pipelineFiles() {
    return ALL.filter((rel) =>
        /^\.github\/workflows\/[^/]+$/.test(rel)
        || /^\.githooks\/[^/]+$/.test(rel)
        || /^scripts\/(?:scan|audit)-[^/]+\.js$/.test(rel)
        || rel === 'docs/Gemfile');
}

function sensitiveSurface() {
    const families = {
        'vendored (VENDOR.json)': vendoredFiles(),
        'pipeline (workflows, hooks, scans, docs build)': pipelineFiles(),
        'crypto (signs/MACs/encrypts/constant-time)': cryptoFiles(),
        'capability gate (defines the decision)': gateFiles(),
    };
    const seen = new Map();      // rel -> Set(family)
    for (const [family, list] of Object.entries(families)) {
        for (const rel of list) {
            if (!seen.has(rel)) seen.set(rel, new Set());
            seen.get(rel).add(family);
        }
    }
    return { families, surface: seen };
}

/** Paths on the derived surface that no rule covers. Returns [{rel, family}]. */
function uncovered(rules) {
    const misses = [];
    const { surface } = sensitiveSurface();
    for (const [rel, families] of surface) {
        if (!exists.has(rel)) continue;                       // derivation named a ghost (vendored row)
        if (ownersOf(rules, rel)) continue;
        misses.push({ rel, family: [...families].join(' + ') });
    }
    return misses;
}

// ---------- pins ----------

const text = fs.readFileSync(OWNERS_FILE, 'utf8');
const { rules, problems } = parse(text);

console.log('\n=== codeowners pins ===\n');

test('the file parses and every rule names a real owner handle', () => {
    assert.deepStrictEqual(problems, [], 'parse problems: ' + JSON.stringify(problems));
    assert.ok(rules.length >= 10, 'only ' + rules.length + ' rules parsed - the file is not being read');
});

test('a literal path in CODEOWNERS exists in the tree (the /lib/guards.js drift)', () => {
    // A rule ending in `/` owns a DIRECTORY (it must exist, its files need not be
    // listed); every other literal rule names one file.
    const stale = rules.filter((r) => {
        if (!r.literal) return false;
        const rel = r.pattern.replace(/^\//, '').replace(/\/$/, '');
        const abs = path.join(ROOT, rel);
        return fs.existsSync(abs) === false;
    });
    assert.deepStrictEqual(stale.map((r) => r.pattern + ' (line ' + r.line + ')'), [],
        'literal paths that name nothing: ' + stale.map((r) => r.pattern).join(', '));
});

test('the derived security surface is covered by a rule with an owner', () => {
    const misses = uncovered(rules);
    assert.deepStrictEqual(misses.map((m) => `${m.rel} <- ${m.family}`), [],
        'uncovered: ' + misses.map((m) => m.rel).join(', '));
});

test('every family derives at least one file (a broken matcher must not grade nothing)', () => {
    const { families } = sensitiveSurface();
    for (const [family, list] of Object.entries(families)) {
        assert.ok(list.length > 0, 'family derived no files: ' + family);
    }
    assert.ok(families['crypto (signs/MACs/encrypts/constant-time)'].includes('lib/hash.js'),
        'the crypto family missed lib/hash.js - the marker regex is wrong');
    assert.ok(families['capability gate (defines the decision)'].includes('lib/gate.js'),
        'the gate family missed lib/gate.js - the marker regex is wrong');
});

test('a deleted rule is a failure (the pin discriminates, proved on a copy)', () => {
    const without = text.split('\n').filter((l) => !/^\/lib\/gate\.js\s+@/.test(l.trim())).join('\n');
    const copy = parse(without);
    const misses = uncovered(copy.rules).map((m) => m.rel);
    assert.ok(misses.includes('lib/gate.js'),
        'deleting the /lib/gate.js rule was not reported (the pin cannot discriminate)');
    // and the real file must NOT report it - the two directions are graded
    assert.ok(!uncovered(rules).some((m) => m.rel === 'lib/gate.js'), 'lib/gate.js is uncovered in the real file');
});

test('a directory rule covers files beneath it (gitignore shape, not a string prefix)', () => {
    const vendor = rules.find((r) => r.pattern === '/lib/vendor/');
    assert.ok(vendor, 'no /lib/vendor/ rule');
    const deep = vendoredFiles()[0];
    assert.ok(vendor.regex.test(deep), '/lib/vendor/ does not match ' + deep);
    // and it must not swallow a sibling that only shares a prefix
    assert.ok(!vendor.regex.test('lib/vendorish.js'), '/lib/vendor/ matched lib/vendorish.js');
    // a glob rule covers a file that does not exist yet (a new scan)
    const scans = rules.find((r) => r.pattern === '/scripts/scan-*.js');
    assert.ok(scans && scans.regex.test('scripts/scan-anything-new.js'), '/scripts/scan-*.js does not cover a new scan');
    for (const rel of ['scripts/scan-config-readers.js', 'scripts/scan-zero-defaults.js', 'scripts/scan-leaks.js']) {
        assert.ok(ownersOf(rules, rel), rel + ' is not covered');
    }
});

test('the two modules that DEFINE the gate and every key-holding module are owned', () => {
    for (const rel of ['lib/gate.js', 'lib/sandbox.js', 'lib/error.js', 'lib/primitives.js',
        'lib/hash.js', 'lib/encrypt.js', 'lib/agent-keys.js', 'lib/auth.js', 'lib/connectors/s3.js',
        'lib/brain-lock.js', 'lib/audit.js', 'lib/escrow.js', 'lib/traveler.js']) {
        assert.ok(ownersOf(rules, rel), rel + ' is unowned');
    }
});

console.log('\n=== codeowners: ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) process.exit(1);
