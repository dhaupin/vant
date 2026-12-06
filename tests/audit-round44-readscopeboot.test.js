#!/usr/bin/env node
/**
 * Audit round 44 pins - a read-scoped boot must not start a restore it cannot
 * land.
 *
 * Measured red (nobody's lane) in tests/sync-network-gate N2: a child calling
 * `boot.init({ scopes: ['read'] })` on a fresh tree still attempted the
 * horcrux restore. transform refused every file ("Write permission required"),
 * boot answered `verdict:partial` over hundreds of refused files, queued write
 * chains rejected AFTER init() returned (an unhandled `VantError: Write
 * permission required`), and the attempt cost minutes.
 *
 * The posture is decidable before the first byte: lib/gate.js already answers
 * canWrite for the same sandbox transform's writes meet. Boot asks it once and
 * skips the restore by name (`horcruxSkipped: 'read-only'`), telling the
 * operator how to restore deliberately. An allow-by-default install (gate's
 * documented advisory posture) still restores - pinned both directions here.
 *
 *   R44-1  read scopes + a REAL stone → no attempt, no write, no unhandled
 *          rejection, `horcruxSkipped: 'read-only'`, no PARTIAL claim
 *   R44-2  the read-scoped boot finishes bounded and leaves the tree untouched
 *   R44-3  write scopes + the same stone → the restore LANDS (marker present,
 *          verdict complete, nothing skipped) — the control that proves the
 *          skip is posture-based, not "never restore"
 *   R44-4  reset() clears the skip: it describes ONE boot
 *
 * Isolated: throwaway repo + work trees under os.tmpdir(); the checkout's brain
 * is never read or written.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runNode } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const CHILD_TIMEOUT_MS = 90000;
const PASSWORD = 'r44pw';
const MARKER = 'R44-RESTORE-MARKER';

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

function childEnv(repoRoot) {
    return Object.assign({}, process.env, {
        VANT_BRAIN: '',
        VANT_REPO_ROOT: repoRoot,
        VANT_GATE_QUIET: '1'
    });
}

/**
 * Boot in `work` and report the observable answer: the restore verdict/skip,
 * whether the marker landed, every file under models/private/vant, whether the
 * process leaked an unhandled rejection, and the wall time until init resolved.
 */
function bootScript(work, taskId, scopes) {
    return `
        process.chdir(${JSON.stringify(work)});
        const fs = require('fs');
        const path = require('path');
        let unhandled = [];
        process.on('unhandledRejection', (e) => {
            unhandled.push(String((e && e.message) || e));
        });
        const boot = require(${JSON.stringify(path.join(ROOT, 'lib', 'boot'))});
        (async () => {
            const t0 = Date.now();
            const res = await boot.init({
                skipHorcrux: false,
                taskId: ${JSON.stringify(taskId)},
                scopes: ${JSON.stringify(scopes)}
            });
            const ms = Date.now() - t0;
            // Give a queued fire-and-forget rejection one turn to surface.
            await new Promise((r) => setTimeout(r, 50));
            const st = boot.getBootState();
            const p = 'models/private/vant';
            let marker = false;
            let files = 0;
            const walk = (d) => {
                let es = [];
                try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
                for (const e of es) {
                    const q = path.join(d, e.name);
                    if (e.isDirectory()) { if (e.name !== '.locks') walk(q); }
                    else {
                        files++;
                        try {
                            if (fs.readFileSync(q, 'utf8').includes(${JSON.stringify(MARKER)})) marker = true;
                        } catch (err) { /* binary */ }
                    }
                }
            };
            if (fs.existsSync(p)) walk(p);
            console.log('R44RESULT ' + JSON.stringify({
                success: res.success !== false,
                skipped: st.horcruxSkipped || null,
                verdict: st.horcruxVerdict || null,
                restored: st.horcruxRestored === true,
                attempts: (st.horcruxAttempts || []).length,
                marker,
                files,
                unhandled,
                ms
            }));
            process.exit(0);
        })().catch((e) => {
            console.log('R44RESULT ' + JSON.stringify({ error: String((e && e.message) || e) }));
            process.exit(0);
        });
    `;
}

function parse(out, prefix) {
    const line = String(out || '').split('\n').filter((l) => l.startsWith(prefix)).pop();
    if (!line) throw new Error('no ' + prefix + ' line in child output: ' + String(out || '').slice(0, 500));
    return JSON.parse(line.slice(prefix.length).trim());
}

(async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'r44boot-'));
    const repo = path.join(base, 'repo');
    const bootDir = path.join(repo, 'models', 'public', 'vant', 'boot');
    fs.mkdirSync(bootDir, { recursive: true });

    try {
        // A REAL stone (a restore must have something to land) built from a
        // seed brain, exactly as a shipped boot stone is.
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

        let readOnly = null;

        await check('R44-1 read scopes + a real stone: no attempt, no write, skipped by name', async () => {
            const work = path.join(base, 'work-read');
            writeState(work);
            fs.mkdirSync(path.join(work, 'models', 'private', 'vant'), { recursive: true });

            const out = await runNode(bootScript(work, 'r44-read', ['read']), {
                cwd: work, env: childEnv(repo), timeoutMs: CHILD_TIMEOUT_MS
            });
            readOnly = parse(out, 'R44RESULT');
            assert.ok(!readOnly.error, 'boot failed: ' + readOnly.error);
            assert.strictEqual(readOnly.success, true, 'boot did not succeed');
            assert.strictEqual(readOnly.skipped, 'read-only',
                'a read-scoped boot did not name the skip: ' + JSON.stringify(readOnly));
            assert.strictEqual(readOnly.attempts, 0,
                'the restore was attempted without a write capability: ' + JSON.stringify(readOnly));
            assert.strictEqual(readOnly.verdict, null,
                'a skipped restore must not carry a verdict: ' + JSON.stringify(readOnly));
            assert.strictEqual(readOnly.restored, false, 'a skipped restore claimed success');
            assert.strictEqual(readOnly.marker, false, 'a read-only boot landed brain content');
            assert.ok(!readOnly.unhandled || readOnly.unhandled.length === 0,
                'a read-only boot leaked a rejection: ' + JSON.stringify(readOnly.unhandled));
            assert.doesNotMatch(String(out), /Horcrux restore was PARTIAL/,
                'a read-only boot still reported a PARTIAL restore');
        });

        await check('R44-2 the read-scoped boot is bounded and leaves the tree untouched', async () => {
            assert.ok(readOnly, 'R44-1 did not run');
            assert.ok(readOnly.ms < 30000,
                'a read-scoped boot took ' + readOnly.ms + ' ms (bound 30000)');
            assert.strictEqual(readOnly.files, 0,
                'a read-only boot wrote something: ' + readOnly.files + ' file(s)');
        });

        await check('R44-3 write scopes + the same stone: the restore LANDS (control)', async () => {
            const work = path.join(base, 'work-write');
            writeState(work);
            fs.mkdirSync(path.join(work, 'models', 'private', 'vant'), { recursive: true });

            const out = await runNode(bootScript(work, 'r44-write', ['read', 'write']), {
                cwd: work, env: childEnv(repo), timeoutMs: CHILD_TIMEOUT_MS
            });
            const r = parse(out, 'R44RESULT');
            assert.ok(!r.error, 'boot failed: ' + r.error);
            assert.strictEqual(r.skipped, null, 'a writable boot skipped the restore: ' + JSON.stringify(r));
            assert.strictEqual(r.marker, true,
                'a writable boot did not land the stone: ' + JSON.stringify(r));
            assert.strictEqual(r.verdict, 'complete',
                'a writable boot did not report a complete restore: ' + JSON.stringify(r));
            assert.strictEqual(r.restored, true, 'a writable boot did not record the restore');
        });

        await check('R44-4 reset() clears the skip (it describes ONE boot)', async () => {
            const out = await runNode(`
                process.chdir(${JSON.stringify(path.join(base, 'work-read'))});
                const boot = require(${JSON.stringify(path.join(ROOT, 'lib', 'boot'))});
                (async () => {
                    await boot.init({ skipHorcrux: false, taskId: 'r44-reset', scopes: ['read'] });
                    const before = boot.getBootState().horcruxSkipped || null;
                    await boot.reset();
                    const after = boot.getBootState().horcruxSkipped || null;
                    console.log('R44RESET ' + JSON.stringify({ before, after }));
                    process.exit(0);
                })().catch((e) => { console.log('R44RESET ' + JSON.stringify({ error: e.message })); process.exit(0); });
            `, { cwd: path.join(base, 'work-read'), env: childEnv(repo), timeoutMs: CHILD_TIMEOUT_MS });
            const r = parse(out, 'R44RESET');
            assert.ok(!r.error, 'child failed: ' + r.error);
            assert.strictEqual(r.before, 'read-only', 'the fixture did not produce a skip: ' + JSON.stringify(r));
            assert.strictEqual(r.after, null, 'reset() left a stale skip on the boot state: ' + JSON.stringify(r));
        });
    } finally {
        try { fs.rmSync(base, { recursive: true, force: true }); } catch (e) { /* tmp cleanup */ }
    }

    console.log(`\n  ${passed} passed, ${failed} failed`);
    if (failures.length) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
