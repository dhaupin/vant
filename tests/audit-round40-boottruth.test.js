#!/usr/bin/env node
/**
 * Audit round 40 pins - boot: the restore decision and the layer status.
 *
 * `_checkPrivateBrain()` counted directory ENTRIES, and the restore check runs
 * AFTER the boot steps that create models/private/<brain>/ — so boot's own side
 * effect satisfied its own "a brain already exists" test and a fresh install
 * with a booby-trapped stone never attempted the restore. The decision now uses
 * CONTENT, snapshotted before the first boot write.
 *
 * `getLayerStatus()` also used to answer every layer `enabled:true` in a process
 * that never booted (audit even reported a live entry count) — a status surface
 * that could not tell "healthy" from "never ran".
 *
 *   R40-B1  an EMPTY private tree + a valid stone → the restore RUNS and lands
 *           the content (pre-fix: skipped, because boot had just created the
 *           brain directory)
 *   R40-B2  a real brain (content at entry) + the same stone → no restore, no
 *           attempts, and the existing content is left untouched (the safety
 *           property, both directions)
 *   R40-B3  a fresh process's getLayerStatus is explicitly not-started, with no
 *           live counters (pre-fix: enabled:true everywhere)
 *   R40-B4  the ROOT SPLIT is deliberate and pinned: brain content is
 *           cwd-anchored (lib/anchor.js says so), while horcrux stones ship
 *           with the install tree — a stone that exists only under the cwd's
 *           models/ is NOT discovered.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runNode } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const CHILD_TIMEOUT_MS = 90000;
const PASSWORD = 'r40pw';
const MARKER = 'R40-RESTORE-MARKER';

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function writeState(work) {
    fs.mkdirSync(path.join(work, 'models'), { recursive: true });
    fs.writeFileSync(path.join(work, 'models', 'state.json'), JSON.stringify({
        stack: ['vant'],
        currentBrain: 'vant'
    }));
}

function bootScript(work, taskId) {
    return `
        process.chdir(${JSON.stringify(work)});
        const fs = require('fs');
        const path = require('path');
        const boot = require(${JSON.stringify(path.join(ROOT, 'lib', 'boot'))});
        (async () => {
            const res = await boot.init({
                skipHorcrux: false,
                taskId: ${JSON.stringify(taskId)},
                scopes: ['read', 'write']
            });
            const st = boot.getBootState();
            const p = 'models/private/vant';
            let marker = false;
            const files = [];
            const walk = (d) => {
                let es = [];
                try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
                for (const e of es) {
                    const q = path.join(d, e.name);
                    if (e.isDirectory()) { if (e.name !== '.locks') walk(q); }
                    else {
                        files.push(path.relative(p, q));
                        try { if (fs.readFileSync(q, 'utf8').includes(${JSON.stringify(MARKER)})) marker = true; } catch (err) { /* binary */ }
                    }
                }
            };
            if (fs.existsSync(p)) walk(p);
            console.log('R40RESULT ' + JSON.stringify({
                success: res.success !== false,
                restored: st.horcruxRestored === true,
                attempts: (st.horcruxAttempts || []).length,
                marker,
                files
            }));
            process.exit(0);
        })().catch((e) => {
            console.log('R40RESULT ' + JSON.stringify({ error: String(e && e.message) }));
            process.exit(0);
        });
    `;
}

const statusScript = `
    const boot = require(${JSON.stringify(path.join(ROOT, 'lib', 'boot'))});
    const st = boot.getLayerStatus();
    const rows = Object.entries(st).map(([k, v]) => ({
        key: k,
        enabled: v && v.enabled,
        status: v && v.status,
        state: v && Object.prototype.hasOwnProperty.call(v, 'state') ? v.state : 'absent'
    }));
    console.log('R40STATUS ' + JSON.stringify({ initialized: boot.isInitialized(), rows }));
`;

function parse(out, prefix) {
    const line = String(out || '').split('\n').filter((l) => l.startsWith(prefix)).pop();
    if (!line) throw new Error('no ' + prefix + ' line in child output: ' + String(out || '').slice(0, 400));
    return JSON.parse(line.slice(prefix.length).trim());
}

function childEnv(repoRoot) {
    return Object.assign({}, process.env, {
        VANT_BRAIN: '',
        VANT_REPO_ROOT: repoRoot,
        VANT_GATE_QUIET: '1'
    });
}

(async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'r40boot-'));
    const repo = path.join(base, 'repo');
    const bootDir = path.join(repo, 'models', 'public', 'vant', 'boot');
    fs.mkdirSync(bootDir, { recursive: true });

    try {
        // Build a REAL stone from a seed brain, so the restore has something to
        // land (a bogus svg only proves an attempt, not a restore).
        const seed = path.join(base, 'seed');
        writeState(seed);
        fs.mkdirSync(path.join(seed, 'models', 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(seed, 'models', 'private', 'vant', 'identity.md'), MARKER + '\n');
        const enc = await runNode(`
            process.chdir(${JSON.stringify(seed)});
            const t = require(${JSON.stringify(path.join(ROOT, 'lib', 'transform'))});
            t.toHorcrux('out/stone.svg', { password: ${JSON.stringify(PASSWORD)} })
                .then((r) => console.log('ENCODED ' + JSON.stringify(r)))
                .catch((e) => { console.log('ENCODEFAIL ' + e.message); process.exit(1); });
        `, { cwd: seed, env: childEnv(repo), timeoutMs: CHILD_TIMEOUT_MS });
        assert.ok(/ENCODED/.test(enc), 'the seed horcrux was not encoded: ' + String(enc).slice(0, 300));
        const stone = path.join(seed, 'out', 'stone.svg');
        assert.ok(fs.existsSync(stone), 'the seed stone was not written: ' + stone);
        fs.copyFileSync(stone, path.join(bootDir, 'agent-p_' + PASSWORD + '.svg'));

        await check('R40-B1 an EMPTY brain directory does not block the restore', async () => {
            const work = path.join(base, 'work-empty');
            writeState(work);
            // The measured shape: models/private holds a vant/ DIRECTORY but no
            // brain content (a crash before the first write, or a fresh install
            // that created the dir). The old check counted ENTRIES, so this one
            // empty dir satisfied "a private brain already exists" forever.
            fs.mkdirSync(path.join(work, 'models', 'private', 'vant'), { recursive: true });
            const out = await runNode(bootScript(work, 'r40-b1'), {
                cwd: work, env: childEnv(repo), timeoutMs: CHILD_TIMEOUT_MS
            });
            const r = parse(out, 'R40RESULT');
            assert.ok(!r.error, 'boot failed: ' + r.error);
            assert.strictEqual(r.success, true, 'boot did not succeed');
            assert.strictEqual(r.restored, true,
                'the restore was skipped on an empty private tree (pre-fix symptom): ' + JSON.stringify(r));
            assert.strictEqual(r.marker, true,
                'the restore claimed success without landing the content: ' + JSON.stringify(r.files));
        });

        await check('R40-B2 a REAL brain suppresses the restore and is left untouched', async () => {
            const work = path.join(base, 'work-real');
            writeState(work);
            fs.mkdirSync(path.join(work, 'models', 'private', 'vant'), { recursive: true });
            const identity = path.join(work, 'models', 'private', 'vant', 'identity.md');
            fs.writeFileSync(identity, MARKER + ' (existing, do not replace)\n');

            const out = await runNode(bootScript(work, 'r40-b2'), {
                cwd: work, env: childEnv(repo), timeoutMs: CHILD_TIMEOUT_MS
            });
            const r = parse(out, 'R40RESULT');
            assert.ok(!r.error, 'boot failed: ' + r.error);
            assert.strictEqual(r.restored, false,
                'a real brain was restored over anyway: ' + JSON.stringify(r));
            assert.strictEqual(r.attempts, 0,
                'a restore was attempted despite existing content: ' + JSON.stringify(r));
            assert.strictEqual(fs.readFileSync(identity, 'utf8'), MARKER + ' (existing, do not replace)\n',
                'the existing brain file was overwritten');
        });

        await check('R40-B3 a fresh process reports layers as not-started, without live counters', async () => {
            const out = await runNode(statusScript, {
                cwd: base, env: childEnv(repo), timeoutMs: CHILD_TIMEOUT_MS
            });
            const r = parse(out, 'R40STATUS');
            assert.strictEqual(r.initialized, false, 'the pin requires a process that never booted');
            assert.ok(r.rows.length >= 8, 'unexpectedly few layers: ' + JSON.stringify(r.rows));
            for (const row of r.rows) {
                assert.strictEqual(row.enabled, false,
                    'layer ' + row.key + ' claimed enabled:true before boot: ' + JSON.stringify(row));
                assert.strictEqual(row.status, 'not-started',
                    'layer ' + row.key + ' has no not-started status: ' + JSON.stringify(row));
                assert.ok(row.state === null || row.state === 'absent',
                    'layer ' + row.key + ' reported a live counter before boot: ' + JSON.stringify(row));
            }
        });

        await check('R40-B4 the root split is deliberate: a cwd-only stone is not discovered', async () => {
            const work = path.join(base, 'work-split');
            writeState(work);
            fs.mkdirSync(path.join(work, 'models', 'private'), { recursive: true });
            // A stone that exists ONLY in the cwd's models/public. Stones ship
            // with the INSTALL tree (getRepoRoot), so this one must not be seen:
            // the private decision is cwd-anchored while discovery is not.
            const cwdBoot = path.join(work, 'models', 'public', 'vant', 'boot');
            fs.mkdirSync(cwdBoot, { recursive: true });
            fs.copyFileSync(stone, path.join(cwdBoot, 'agent-p_' + PASSWORD + '.svg'));
            const out = await runNode(bootScript(work, 'r40-b4'), {
                cwd: work, env: childEnv(path.join(base, 'repo-none')), timeoutMs: CHILD_TIMEOUT_MS
            });
            const r = parse(out, 'R40RESULT');
            assert.ok(!r.error, 'boot failed: ' + r.error);
            assert.strictEqual(r.restored, false,
                'a cwd-only stone was discovered (the roots drifted): ' + JSON.stringify(r));
            assert.strictEqual(r.marker, false,
                'a cwd-only stone restored content: ' + JSON.stringify(r.files));
        });
    } finally {
        try { fs.rmSync(base, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
