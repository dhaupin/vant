#!/usr/bin/env node
'use strict';

/**
 * Horcrux restore drill (vant#792 requirement 1: minting is not continuity).
 *
 * A stone that has never been restored is a hope. `vant horcrux drill` runs the
 * rehearsal: mint (or take) a stone, verify both claims, compare the payload to
 * the brain, restore into a throwaway brain, compare what landed. These pins
 * grade the verdicts AND the safety of the rehearsal:
 *
 *   D1  a clean drill passes and the receipt names brain, brains, files,
 *       restored and both digests
 *   D2  the drill does NOT move the install's currentBrain (measured pre-fix:
 *       a scratch restore switched the live pointer to the payload's brain)
 *   D3  the drill does not rewrite the brain it describes (content preserved)
 *   D4  a tampered stone fails at `verify`, and the step is named
 *   D5  a brain that does not exist refuses with HORCRUX_DRILL_NO_BRAIN
 *   D6  a credential in the brain refuses the mint, and --allow-secrets mints
 *   D7  the CLI exits 0 on pass, 1 on fail, and --json prints the receipt
 *   D8  the drill leaves no residue (scratch dir and scratch brain reaped)
 */

const SCRATCH = require('./scratch-brain').scratchBrain('rb-horcrux-drill');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const drill = require('../lib/horcrux-drill');
const transform = require('../lib/transform');

const results = [];
async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
    } catch (e) {
        results.push({ name, ok: false, error: (e && e.message) || String(e) });
    }
}

function brainDir(name) {
    return path.join(ROOT, 'models', 'private', name);
}

function pointer() {
    const file = path.join(ROOT, 'models', 'state.json');
    if (!fs.existsSync(file)) return null;
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8')).currentBrain || null;
    } catch (e) {
        return null;
    }
}

function cliDrill(argv) {
    return spawnCollect(process.execPath, [path.join(ROOT, 'bin', 'horcrux.js'), 'drill', ...argv], {
        cwd: ROOT,
        env: Object.assign({}, process.env, { VANT_BRAIN: SCRATCH, VANT_BRAIN_PASSWORD: '' }),
        timeoutMs: 180000,
        label: 'horcrux drill'
    });
}

(async () => {
    const brain = brainDir(SCRATCH);
    fs.mkdirSync(path.join(brain, 'state'), { recursive: true });
    fs.writeFileSync(path.join(brain, 'identity.md'), '# drill fixture\n\nA brain to rehearse.\n');
    fs.writeFileSync(path.join(brain, 'goals.md'), '- prove a stone restores\n');
    fs.writeFileSync(path.join(brain, 'state', 'notes.json'), JSON.stringify({ ok: true }) + '\n');

    await test('D1 a clean drill passes and the receipt names the counts and digests', async () => {
        const receipt = await drill.drill({ brain: SCRATCH });
        assert.strictEqual(receipt.drill, 'pass', 'drill did not pass: ' + JSON.stringify(receipt.failures));
        assert.strictEqual(receipt.brain, SCRATCH);
        assert.ok(receipt.files > 0, 'receipt named no files');
        const restoreStep = receipt.steps.find((s) => s.step === 'restore');
        assert.ok(receipt.restored > 0, 'the restore landed nothing');
        assert.strictEqual(receipt.restored, restoreStep.detail.landed,
            'the receipt and the restore step disagree on what landed');
        assert.match(String(receipt.carrier), /^[0-9a-f]{64}$/, 'carrier digest is not sha256');
        assert.match(String(receipt.digest), /^[0-9a-f]{64}$/, 'plaintext digest is not sha256');
        const steps = receipt.steps.map((s) => s.step);
        assert.deepStrictEqual(steps, ['source', 'mint', 'verify', 'compare', 'restore', 'landed'],
            'the drill did not run every step: ' + steps.join(','));
    });

    await test('D2 a rehearsal lands the brain and nothing install-wide', async () => {
        // The lane's contract, pinned where it is cheap: `restore({rehearsal})`
        // claims brainStorage and NO mode/stack/state/currentBrain. Measured
        // pre-fix: the same call answered
        // ["mode","stack","state","currentBrain","brainStorage"] - a rehearsal
        // that adopted a stack and moved the live pointer.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drill-lane-'));
        const stone = path.join(dir, 'lane.svg');
        const before = pointer();
        try {
            await transform.toHorcrux(stone, {
                password: 'pw-lane-1', brains: [SCRATCH], trustedOutputPath: true, allowSecrets: true
            });
            const data = await transform.fromHorcrux(stone, { password: 'pw-lane-1' });
            const r = await transform.restore(data, { rehearsal: true, targetBrain: SCRATCH + '-lane' });
            assert.deepStrictEqual(r.restored, ['brainStorage'],
                'the rehearsal claimed more than the brain: ' + JSON.stringify(r.restored));
            assert.deepStrictEqual(r.rehearsal, { brain: SCRATCH + '-lane' });
            assert.strictEqual(r.complete, true, 'the rehearsal did not complete: ' + JSON.stringify(r.errors));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
            fs.rmSync(brainDir(SCRATCH + '-lane'), { recursive: true, force: true });
        }
        const receipt = await drill.drill({ brain: SCRATCH });
        assert.strictEqual(receipt.drill, 'pass', 'drill did not pass');
        assert.strictEqual(pointer(), before,
            'the rehearsal moved currentBrain from ' + before + ' to ' + pointer());
    });

    await test('D3 the drill does not rewrite the brain it describes', async () => {
        const file = path.join(brain, 'identity.md');
        const before = fs.readFileSync(file, 'utf8');
        const stamp = fs.statSync(file).mtimeMs;
        const receipt = await drill.drill({ brain: SCRATCH });
        assert.strictEqual(receipt.drill, 'pass', 'drill did not pass');
        assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'identity.md content changed');
        assert.strictEqual(fs.statSync(file).mtimeMs, stamp, 'identity.md was rewritten');
    });

    await test('D4 a tampered stone fails at verify and names the step', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drill-tamper-'));
        const stone = path.join(dir, 'stone.svg');
        try {
            await transform.toHorcrux(stone, {
                password: 'pw-drill-1', brains: [SCRATCH], trustedOutputPath: true, allowSecrets: true
            });
            // A truncated carrier is the cheapest honest tamper: the bytes on
            // disk are no longer the bytes that were sealed.
            const body = fs.readFileSync(stone);
            fs.writeFileSync(stone, body.slice(0, Math.floor(body.length * 0.9)));
            const receipt = await drill.drill({ stone, password: 'pw-drill-1' });
            assert.strictEqual(receipt.drill, 'fail', 'a tampered stone drilled clean');
            const failed = receipt.steps.filter((s) => !s.ok).map((s) => s.step);
            assert.ok(failed.length > 0, 'no step was marked failed');
            assert.ok(receipt.failures.length > 0, 'the receipt named no failure');
            assert.ok(receipt.failures.some((f) => /HORCRUX/.test(String(f.code))),
                'the failure is not typed: ' + JSON.stringify(receipt.failures));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await test('D5 a missing brain refuses with HORCRUX_DRILL_NO_BRAIN', async () => {
        const receipt = await drill.drill({ brain: 'drill-nope-' + Date.now().toString(36) });
        assert.strictEqual(receipt.drill, 'fail');
        assert.strictEqual(receipt.code, 'HORCRUX_DRILL_NO_BRAIN');
        assert.strictEqual(receipt.steps[0].step, 'source');
        assert.strictEqual(receipt.steps[0].ok, false);
    });

    await test('D6 a credential in the brain refuses the mint unless allowSecrets', async () => {
        const secretBrain = SCRATCH + '-cred';
        const dir = brainDir(secretBrain);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'identity.md'), '# fixture\n');
        fs.writeFileSync(path.join(dir, 'notes.md'),
            'token: ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8\n');
        try {
            const refused = await drill.drill({ brain: secretBrain });
            assert.strictEqual(refused.drill, 'fail', 'a brain carrying a token drilled clean');
            assert.strictEqual(refused.code, 'HORCRUX_SECRET_DETECTED',
                'the refusal is not the credential scan: ' + refused.code);
            assert.strictEqual(refused.steps.find((s) => s.step === 'mint').ok, false);

            const allowed = await drill.drill({ brain: secretBrain, allowSecrets: true });
            assert.strictEqual(allowed.drill, 'pass',
                '--allow-secrets did not mint: ' + JSON.stringify(allowed.failures));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await test('D7 the CLI exits 0 on pass, 1 on fail, and --json prints the receipt', async () => {
        const pass = await cliDrill(['--brain', SCRATCH, '--json']);
        const receipt = JSON.parse(pass.stdout.slice(pass.stdout.indexOf('{')));
        assert.strictEqual(receipt.drill, 'pass', 'the CLI drill did not pass');

        const fail = await cliDrill(['--brain', 'drill-nope-' + Date.now().toString(36), '--json']).catch((e) => e);
        assert.strictEqual(fail.code, 1, 'a failing drill exited ' + fail.code);
        const failReceipt = JSON.parse(fail.stdout.slice(fail.stdout.indexOf('{')));
        assert.strictEqual(failReceipt.drill, 'fail');
        assert.strictEqual(failReceipt.code, 'HORCRUX_DRILL_NO_BRAIN');
    });

    await test('D8 the drill leaves no residue', async () => {
        const before = fs.readdirSync(path.join(ROOT, 'models', 'private')).filter((n) => n.startsWith('drill'));
        const dirsBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('vant-horcrux-drill-'));
        const receipt = await drill.drill({ brain: SCRATCH });
        assert.strictEqual(receipt.drill, 'pass');
        const after = fs.readdirSync(path.join(ROOT, 'models', 'private')).filter((n) => n.startsWith('drill'));
        const dirsAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('vant-horcrux-drill-'));
        assert.deepStrictEqual(after, before, 'the drill left a scratch brain behind: ' + after.join(','));
        assert.deepStrictEqual(dirsAfter, dirsBefore, 'the drill left a scratch dir behind: ' + dirsAfter.join(','));
    });

    // ---- report -----------------------------------------------------------
    let passed = 0;
    for (const r of results) {
        if (r.ok) {
            passed++;
            console.log('  \u2713 ' + r.name);
        } else {
            console.log('  \u2717 ' + r.name);
            console.log('      ' + r.error);
        }
    }
    console.log('\n  ' + passed + ' passed, ' + (results.length - passed) + ' failed');
    process.exit(passed === results.length ? 0 : 1);
})();
