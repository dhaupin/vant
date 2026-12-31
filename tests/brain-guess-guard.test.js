#!/usr/bin/env node
/**
 * (vant#765) The guessed-brain policy, shared by every artifact surface.
 *
 * `vant horcrux create` grew the refusal first (vant#776). It is not the only
 * place that names a brain it never resolved: `vant snapshot`'s default sink
 * is `models/public/<active brain>/boot/`, and when `models/state.json` is
 * absent that brain is a guess too. Both now read ONE decision table
 * (`lib/brain-path-cli.js`, the one resolver).
 *
 * Pins:
 *   G1  lib/horcrux-safe.js re-exports the one table (no second copy)
 *   G2  the table's core verdicts (named / pinned / forced / resolved /
 *       single / fresh / ambiguous)
 *   G3  activeBrainContext reads the runtime through the resolver
 *   G4  a pin or --force opens the verdict, and an unpinned fresh tree closes it
 *   G6  the real CLI: `vant snapshot` in an ambiguous tree refuses, mints nothing
 *   G7  the control: naming the brain mints, into that brain's boot dir
 *   G8  the control: an explicit --output needs no guess
 *
 * Run: node tests/brain-guess-guard.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-brain-guard-'));

const guard = require(path.join(ROOT, 'lib', 'brain-path-cli'));
const safe = require(path.join(ROOT, 'lib', 'horcrux-safe'));

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
    if (cond) {
        pass++;
        console.log('  \u2713 ' + name);
    } else {
        fail++;
        console.log('  \u2717 ' + name + (detail ? ' :: ' + detail : ''));
    }
}

function spawnCollect(cmd, args, opts) {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, {
            cwd: opts.cwd,
            env: opts.env,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(Object.assign(new Error('timeout: ' + opts.label), { code: -1, stdout, stderr }));
        }, opts.timeoutMs || 60000);
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve({ code, stdout, stderr });
            else reject(Object.assign(new Error(opts.label + ' exited ' + code), { code, stdout, stderr }));
        });
    });
}

(async () => {
    console.log('\n=== brain-guess guard (vant#765) ===\n');

    // ------------------------------------------------------------------ G1 ---
    ok('G1 horcrux-safe re-exports the one decision table',
        safe.brainAmbiguityVerdict === guard.brainAmbiguityVerdict);

    // ------------------------------------------------------------------ G2 ---
    const two = ['alpha', 'beta'];
    const t = (o) => guard.brainAmbiguityVerdict(o);
    ok('G2a an ambiguous guess is refused with the code', t({ candidates: two }).allowed === false
        && t({ candidates: two }).code === 'HORCRUX_BRAIN_AMBIGUOUS');
    ok('G2b --brain opens it', t({ candidates: two, brainFlag: 'alpha' }).allowed === true);
    ok('G2c an env pin opens it', t({ candidates: two, pinned: true }).allowed === true);
    ok('G2d --force opens it deliberately', t({ candidates: two, force: true }).allowed === true);
    ok('G2e a present stack is a resolution', t({ candidates: two, stackPresent: true }).allowed === true);
    ok('G2f one brain cannot be confused', t({ candidates: ['alpha'] }).allowed === true);
    ok('G2g a genuinely fresh install mints', t({ candidates: [] }).allowed === true);
    ok('G2h the message names the surface', /horcrux create/.test(t({ candidates: two, op: 'horcrux create' }).message));

    // ------------------------------------------------------------------ G3 ---
    // The runtime reader: every input comes from the resolver or the loader's
    // own probes, so the guard and the value it guards cannot disagree.
    const live = guard.activeBrainContext();
    // The property is that the context AGREES with the tree it read, not that this
    // checkout happens to carry a state file: on a cold tree (CI before a first
    // boot) `stackPresent` is false and the resolver must say it guessed rather
    // than wear the stack's label (T1276-VANT-J8RSD, the round-186l defect).
    // The law is that the context says "guessed" exactly when it has no stack to
    // resolve from - never that this checkout carries a state file. A cold tree
    // (CI before a first boot) and a drifted one ({stack: [], currentBrain: x})
    // both resolve nothing, and the round-186l defect was a guess wearing the
    // stack's label (T1276-VANT-J8RSD).
    // A PIN is not a guess either: the test runner exports VANT_BRAIN, so on CI
    // stackPresent is false and pinned is true.
    ok('G3a a live tree with models/state.json is a resolution, not a guess',
        live.guessed === !(live.stackPresent || live.pinned),
        'stackPresent=' + live.stackPresent + ' pinned=' + live.pinned + ' guessed=' + live.guessed);
    ok('G3b the candidate list is brain-shaped and dot-free',
        Array.isArray(live.candidates) && live.candidates.every((n) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(n)),
        JSON.stringify(live.candidates.slice(0, 4)));
    ok('G3c the resolved brain is the resolver\'s answer',
        live.brain === guard.resolveBrainName());

    // ------------------------------------------------------------------ G4 ---
    const composed = guard.activeBrainVerdict({ op: 'probe' });
    // #765: a resolution is allowed, a guess is refused unless the caller names
    // the brain or passes --force. The verdict must follow the context it carries.
    ok('G4a the composed verdict resolves a live tree',
        composed.allowed === !composed.context.guessed,
        JSON.stringify({ allowed: composed.allowed, guessed: composed.context.guessed }));
    const savedPin = process.env.VANT_BRAIN;
    for (const k of guard.LEGACY_PATH_ENVS) delete process.env[k];
    process.env.VANT_BRAIN = 'axolotl';
    const pinned = guard.activeBrainVerdict({ op: 'probe' });
    ok('G4b an env pin reports itself as a pin', pinned.allowed === true && pinned.pinned === true);
    if (savedPin === undefined) delete process.env.VANT_BRAIN;
    else process.env.VANT_BRAIN = savedPin;

    // ------------------------------------------------------------------ G6 ---
    // The real CLI in a repo-shaped tree (bin + lib copied, node_modules shared).
    const CLI = path.join(TMP, 'cli-tree');
    fs.mkdirSync(path.join(CLI, 'models', 'private', 'alpha'), { recursive: true });
    fs.mkdirSync(path.join(CLI, 'models', 'private', 'beta'), { recursive: true });
    for (const dir of ['bin', 'lib']) {
        fs.cpSync(path.join(ROOT, dir), path.join(CLI, dir), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(CLI, 'package.json'));
    try { fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(CLI, 'node_modules'), 'dir'); } catch (e) { /* best effort */ }

    const cleanEnv = Object.assign({}, process.env, { VANT_GATE_QUIET: '1', VANT_BRAIN: '', VANT_BRAIN_PASSWORD: 'probe-pw' });
    let refused = null;
    try {
        await spawnCollect(process.execPath, [path.join(CLI, 'bin', 'vant.js'), 'snapshot', '--password', 'pw1'], {
            cwd: CLI, env: cleanEnv, timeoutMs: 90000, label: 'snapshot (ambiguous brain)'
        });
    } catch (e) { refused = e; }
    ok('G6a snapshot refuses a guessed brain (exit 1, code named)',
        !!refused && refused.code === 1 && /HORCRUX_BRAIN_AMBIGUOUS/.test(refused.stderr || ''),
        refused ? 'exit ' + refused.code + ' :: ' + String(refused.stderr || '').slice(0, 200) : 'exit 0 (minted)');
    const guessedStone = path.join(CLI, 'models', 'public', 'vant', 'boot', 'vant-p_pw1.svg');
    ok('G6b the refusal mints nothing in the guessed brain', !fs.existsSync(guessedStone));

    // ------------------------------------------------------------------ G7 ---
    let minted = null;
    try {
        minted = await spawnCollect(process.execPath, [path.join(CLI, 'bin', 'vant.js'), 'snapshot', '--brain=alpha', '--password', 'pw1'], {
            cwd: CLI, env: cleanEnv, timeoutMs: 120000, label: 'snapshot (named brain)'
        });
    } catch (e) { minted = e; }
    const alphaBoot = path.join(CLI, 'models', 'public', 'alpha', 'boot');
    const alphaStones = fs.existsSync(alphaBoot)
        ? fs.readdirSync(alphaBoot).filter((f) => /-p_pw1\.svg$/.test(f)) : [];
    ok('G7 naming the brain mints into THAT brain\'s boot dir',
        !!minted && minted.code === 0 && alphaStones.length === 1,
        minted ? 'exit ' + minted.code + ' :: stones ' + JSON.stringify(alphaStones) : 'no stone');
    // Pre-fix `_currentBrainName()` answered the module-load pointer, so a
    // pinned run landed the stone in the DEFAULT brain's boot dir.
    const defaultBoot = path.join(CLI, 'models', 'public', 'vant', 'boot');
    const defaultStones = fs.existsSync(defaultBoot)
        ? fs.readdirSync(defaultBoot).filter((f) => /-p_pw1\.svg$/.test(f)) : [];
    ok('G7b the pinned run leaves the default brain\'s boot dir alone',
        defaultStones.length === 0, JSON.stringify(defaultStones));

    // ------------------------------------------------------------------ G8 ---
    let explicit = null;
    try {
        explicit = await spawnCollect(process.execPath, [path.join(CLI, 'bin', 'vant.js'), 'snapshot', '--output', 'models/public/stone.svg', '--password', 'pw1'], {
            cwd: CLI, env: cleanEnv, timeoutMs: 120000, label: 'snapshot (explicit sink)'
        });
    } catch (e) { explicit = e; }
    ok('G8 an explicit --output needs no brain guess',
        !!explicit && explicit.code === 0 && fs.existsSync(path.join(CLI, 'models', 'public', 'stone.svg')),
        explicit ? 'exit ' + explicit.code + ' :: ' + String(explicit.stderr || '').slice(0, 200) : 'no stone');

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    console.log('');

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    process.exit(fail ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed: ' + ((e && e.message) || e));
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e2) { /* best effort */ }
    process.exit(1);
});
