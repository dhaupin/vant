#!/usr/bin/env node
/**
 * Round 15 - the async call nobody awaited, in lib/.
 *
 * Round 14 fixed `bin/islands-boot.js`; the same shape lived one layer down and
 * in three more modules. Every case below reported SUCCESS (or a wrong value)
 * because a pending Promise is truthy and serializes to `{}`:
 *
 *   lib/boot.js   boot()  -> "toHydrate is not iterable" on EVERY call
 *                            (autoHydrate/hydrate are async)
 *   lib/branch.js push()  -> refused its own documented default
 *                            ("branch too short: min 1") and, past that, pushed
 *                            the literal ref "[object Promise]"
 *                            (currentBranch is async)
 *   lib/branch.js commit()-> logged "[Branch] Committed on [object Promise]"
 *   lib/update.js getStackUpdateStatus() -> every per-brain entry was a Promise
 *   lib/skills.js getStackSkills()       -> every per-brain entry was a Promise
 *
 * Run: node tests/async-called-sync.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
async function testAsync(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 30000 });

async function main() {
    console.log('\n⏳ THE ASYNC CALL NOBODY AWAITED (lib/)\n');

    // ---------- lib/boot.js ----------
    await testAsync('boot() resolves and reports what hydrated', async () => {
        const boot = require(path.join(ROOT, 'lib', 'boot'));
        const r = await boot.boot('github');
        if (!r || !Array.isArray(r.hydrated)) return bad('hydrated is not an array: ' + JSON.stringify(r && r.hydrated));
        if (r.mode !== 'islands') return bad('mode ' + r.mode);
        if (!Array.isArray(r.available)) return bad('available is not an array');
        return ok();
    });

    await testAsync('control: getManifest() awaited returns the manifest object', async () => {
        const boot = require(path.join(ROOT, 'lib', 'boot'));
        const m = await boot.getManifest();
        if (!m || typeof m !== 'object' || !m.islands) return bad('no islands map');
        return ok();
    });

    // ---------- lib/branch.js ----------
    await testAsync('branch.push() with no argument pushes the CURRENT branch', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r15-'));
        const bare = path.join(tmp, 'remote.git');
        const work = path.join(tmp, 'work');
        git(['init', '-q', '--bare', bare], tmp);
        git(['init', '-q', work], tmp);
        git(['config', 'user.email', 'p@example.com'], work);
        git(['config', 'user.name', 'p'], work);
        fs.writeFileSync(path.join(work, 'a.txt'), 'a');
        git(['add', '-A'], work);
        git(['commit', '-qm', 'init'], work);
        git(['remote', 'add', 'origin', bare], work);
        git(['checkout', '-qb', 'round15-probe'], work);

        const cwd = process.cwd();
        let outcome;
        process.chdir(work);
        try {
            const branch = require(path.join(ROOT, 'lib', 'branch'));
            outcome = { name: await branch.push() };
        } catch (e) {
            outcome = { error: e.message };
        } finally {
            process.chdir(cwd);
        }

        if (outcome.error) return bad('push() rejected: ' + outcome.error);
        if (outcome.name !== 'round15-probe') return bad('pushed ' + JSON.stringify(outcome.name));
        const refs = git(['for-each-ref', '--format=%(refname:short)'], bare).trim().split('\n').filter(Boolean);
        if (!refs.includes('round15-probe')) return bad('remote refs ' + JSON.stringify(refs));
        return ok();
    });

    // ---------- lib/update.js + lib/skills.js stack aggregates ----------
    await testAsync('getStackUpdateStatus() stores values, not Promises', async () => {
        const network = require(path.join(ROOT, 'lib', 'network'));
        const realFetchJson = network.fetchJson;
        network.fetchJson = async () => ({ tag_name: 'v0.0.0' });
        try {
            const update = require(path.join(ROOT, 'lib', 'update'));
            const r = await update.getStackUpdateStatus();
            const entries = Object.entries(r.byBrain || {});
            if (!entries.length) return bad('empty byBrain');
            for (const [brain, v] of entries) {
                if (v && typeof v.then === 'function') return bad('byBrain.' + brain + ' is a Promise');
                if (!v || typeof v !== 'object') return bad('byBrain.' + brain + ' is ' + typeof v);
            }
            return ok();
        } finally { network.fetchJson = realFetchJson; }
    });

    await testAsync('getStackSkills() stores values, not Promises', async () => {
        const skills = require(path.join(ROOT, 'lib', 'skills'));
        const r = await skills.getStackSkills();
        const entries = Object.entries(r.byBrain || {});
        if (!entries.length) return bad('empty byBrain');
        for (const [brain, v] of entries) {
            if (v && v.skills && typeof v.skills.then === 'function') return bad('byBrain.' + brain + '.skills is a Promise');
            if (!Array.isArray(v.skills)) return bad('byBrain.' + brain + '.skills is not an array');
        }
        return ok();
    });

    // ---------- the class scan ----------
    test('no lib/bin call site drops the await on a known-async reader', () => {
        // The readers that are async in their own module. A bare call must be
        // awaited; a `return <promise>` passthrough is propagation, not a drop.
        const targets = [
            /\bislands\.(autoHydrate|hydrate|getManifest)\s*\(/g,
            /(?<![\w$.])(currentBranch|checkForUpdate)\s*\(/g
        ];
        const files = [];
        const walk = (d) => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const p = path.join(d, e.name);
                if (e.isDirectory()) walk(p);
                else if (e.name.endsWith('.js')) files.push(p);
            }
        };
        walk(path.join(ROOT, 'lib'));
        walk(path.join(ROOT, 'bin'));
        const violations = [];
        for (const f of files) {
            const lines = fs.readFileSync(f, 'utf8').split('\n');
            lines.forEach((line, i) => {
                if (/^\s*(\*|\/\/)/.test(line)) return;
                if (/^\s*return\b/.test(line)) return;           // propagating a Promise
                if (/\bawait\b/.test(line)) return;              // awaited in this statement
                if (/^\s*(async\s+)?(function\s+)?[A-Za-z_$][\w$]*\s*\(/.test(line)) return; // definition
                for (const re of targets) {
                    re.lastIndex = 0;
                    if (re.test(line)) { violations.push(`${path.relative(ROOT, f)}:${i + 1}: ${line.trim().slice(0, 80)}`); break; }
                }
            });
        }
        if (violations.length) return bad(violations.length + ' unawaited: ' + violations.slice(0, 3).join(' | '));
        return ok();
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch(e => { console.error('harness error:', e); process.exit(1); });
