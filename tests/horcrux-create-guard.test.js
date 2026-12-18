#!/usr/bin/env node
/**
 * horcrux create overwrite guard (vant#716).
 *
 * THE DEFECT, measured on the tree before this change:
 *
 *   `vant horcrux create /tmp/hx-probe/stone.svg` in a tree with a stone (and
 *   no live brain) replaced a 32-byte existing file with a 4,399,818-byte SVG
 *   and exited 0. `refresh` is the safe verb; `create` is the minting verb, and
 *   the wrong one was not distinguishable by its effect on an existing stone.
 *
 * THE FIX: `create` asks lib/horcrux-safe.createOverwriteVerdict() BEFORE it
 * prompts for a password. An EXISTING target is refused (it may be the only
 * copy of a brain) and the refusal names `refresh`; `--force`/`--overwrite` is
 * the deliberate override. A new target is always allowed, with or without a
 * live brain and with or without another stone on disk: nothing is replaced,
 * and a fresh install has no brain yet (G3 is that control - an over-broad
 * guard here blocked the documented first mint).
 *
 * DISCRIMINATION, stated honestly: G6 is the behavioural pin (pre-fix: exit 0
 * and the file was replaced; post-fix: exit 1, bytes unchanged). G1-G5 grade
 * the decision table and fail pre-fix by ABSENCE (the function did not exist).
 *
 * Run: node tests/horcrux-create-guard.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { createOverwriteVerdict } = require(path.join(ROOT, 'lib', 'horcrux-safe'));
const { spawnCollect } = require('./_child');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-horcrux-guard-'));
process.once('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ } });

const BIN = path.join(ROOT, 'bin', 'vant.js');
const STONE = path.join(TMP, 'stone.svg');
const FRESH = path.join(TMP, 'fresh.svg');
const ORIGINAL = 'ORIGINAL-STONE-BYTES\nthe only copy of a real brain\n';
fs.writeFileSync(STONE, ORIGINAL);

(async () => {
    console.log('\n\ud83d\udee1  HORCRUX CREATE OVERWRITE GUARD (#716)\n');

    // ---------------------------------------------------------------- G1 ---
    const existing = createOverwriteVerdict({ targetPath: STONE, hasBrain: true });
    ok('G1 an existing stone is refused, even in a live brain', existing.allowed === false, JSON.stringify(existing));
    ok('G1b the refusal is named HORCRUX_CREATE_OVERWRITE', existing.code === 'HORCRUX_CREATE_OVERWRITE', existing.code);
    ok('G1c the refusal names `refresh` and the --force override', /refresh/.test(existing.message) && /--force/.test(existing.message), existing.message);

    // ---------------------------------------------------------------- G2 ---
    const forced = createOverwriteVerdict({ targetPath: STONE, hasBrain: true, force: true });
    ok('G2 --force allows the deliberate re-mint and says so', forced.allowed === true && forced.code === null && /forced/.test(forced.message), JSON.stringify(forced));

    // ---------------------------------------------------------------- G3 ---
    // Control: a stone on disk, no live brain, a DIFFERENT target. That is the
    // fresh-install mint; it writes a NEW file, so it must be allowed. The
    // guard was over-broad here and blocked create in a brain-less tree
    // (measured: horcrux-orgchart #100 and habitat-rls-qc #113 went red).
    const stoneOnly = createOverwriteVerdict({
        targetPath: FRESH,
        discoveredStone: path.join(TMP, 'models', 'public', 'railyard', 'boot', 'flint-p_sparkstone-2026.svg'),
        hasBrain: false,
        brainPath: path.join(TMP, 'models', 'private', 'railyard')
    });
    ok('G3 control: a new target with no live brain is allowed (nothing is replaced)', stoneOnly.allowed === true && stoneOnly.code === null, JSON.stringify(stoneOnly));
    ok('G3b that verdict reports the discovered stone for diagnostics, not as a refusal',
        /flint-p_sparkstone-2026\.svg$/.test(stoneOnly.discoveredStone || '') && /untouched/.test(stoneOnly.message), stoneOnly.message);

    // ---------------------------------------------------------------- G4 ---
    // Control: the documented first mint - a live brain, a new path, is ALLOWED.
    const firstMint = createOverwriteVerdict({
        targetPath: FRESH,
        discoveredStone: null,
        hasBrain: true,
        brainPath: path.join(TMP, 'models', 'private', 'live')
    });
    ok('G4 control: a live brain with a new stone path is allowed', firstMint.allowed === true && firstMint.code === null, JSON.stringify(firstMint));
    const secondStone = createOverwriteVerdict({
        targetPath: path.join(TMP, 'second.svg'),
        discoveredStone: STONE,
        hasBrain: true
    });
    ok('G4b control: a second stone path in a live brain is allowed', secondStone.allowed === true, JSON.stringify(secondStone));

    // ---------------------------------------------------------------- G5 ---
    // Control: a genuinely fresh tree (no stone, no brain) is allowed.
    const freshTree = createOverwriteVerdict({ targetPath: path.join(TMP, 'brand-new.svg') });
    ok('G5 control: a fresh tree with no stone and no brain is allowed', freshTree.allowed === true && freshTree.code === null, JSON.stringify(freshTree));

    // ---------------------------------------------------------------- G6 ---
    // The real CLI: pre-fix it exited 0 and replaced the file; now it refuses
    // and leaves the bytes untouched.
    let cliErr = null;
    try {
        await spawnCollect(process.execPath, [BIN, 'horcrux', 'create', STONE], {
            cwd: ROOT,
            env: Object.assign({}, process.env, { VANT_BRAIN_PASSWORD: 'probe-pw', VANT_GATE_QUIET: '1' }),
            timeoutMs: 30000,
            label: 'horcrux create (guard)'
        });
    } catch (e) { cliErr = e; }
    const after = fs.readFileSync(STONE, 'utf8');
    ok('G6 the CLI refuses an existing stone (non-zero, bytes unchanged)',
        !!cliErr && cliErr.code === 1 && after === ORIGINAL,
        cliErr ? 'exit ' + cliErr.code + ' :: ' + String(cliErr.stderr || '').slice(0, 200) : 'exit 0 (overwrote)');
    ok('G6b the CLI refusal names `refresh` and `--force`',
        !!cliErr && /refresh/.test(cliErr.stderr || '') && /--force/.test(cliErr.stderr || ''),
        cliErr && String(cliErr.stderr || '').slice(0, 300));

    // ---------------------------------------------------------------- G7 ---
    // The guard runs before the password prompt: no password, non-TTY, and the
    // answer is still the overwrite refusal (not "Password required", exit 2).
    const envNoPw = Object.assign({}, process.env, { VANT_GATE_QUIET: '1' });
    delete envNoPw.VANT_BRAIN_PASSWORD;
    let noPwErr = null;
    try {
        await spawnCollect(process.execPath, [BIN, 'horcrux', 'create', STONE], {
            cwd: ROOT,
            env: envNoPw,
            timeoutMs: 30000,
            label: 'horcrux create (guard, no password)'
        });
    } catch (e) { noPwErr = e; }
    ok('G7 the refusal wins before the password prompt (exit 1, not 2)',
        !!noPwErr && noPwErr.code === 1 && /HORCRUX_CREATE_OVERWRITE/.test(noPwErr.stderr || ''),
        noPwErr ? 'exit ' + noPwErr.code + ' :: ' + String(noPwErr.stderr || '').slice(0, 200) : 'exit 0');

    // ---------------------------------------------------------------- G8 ---
    // (vant#765) A subcommand-level `--help` prints usage and exits 0. Pre-fix
    // `--help` was taken as the OUTPUT PATH: the operator asked how to use the
    // verb and got a stone minted into a file literally named `--help`.
    const HELP_LEAK = path.join(ROOT, '--help');
    let helpRun = null;
    let helpErr = null;
    try {
        helpRun = await spawnCollect(process.execPath, [BIN, 'horcrux', 'create', '--help'], {
            cwd: ROOT,
            env: Object.assign({}, process.env, { VANT_GATE_QUIET: '1' }),
            timeoutMs: 30000,
            label: 'horcrux create --help'
        });
    } catch (e) { helpErr = e; }
    ok('G8 `create --help` exits 0 and prints the usage block',
        !helpErr && /vant horcrux create \[path\] \[password\]/.test((helpRun && helpRun.stdout) || ''),
        helpErr ? 'exit ' + helpErr.code : String((helpRun && helpRun.stdout) || '').slice(0, 160));
    ok('G8b `--help` is never used as an output path (no file named --help)',
        !fs.existsSync(HELP_LEAK));

    // ---------------------------------------------------------------- G9 ---
    // A non-TTY run with no password says WHY it cannot prompt; the operator
    // reading CI output should not be left guessing where the prompt went.
    const freshPath = path.join(TMP, 'g9-new.svg');
    let noPw = null;
    let noPwCaught = null;
    try {
        noPw = await spawnCollect(process.execPath, [BIN, 'horcrux', 'create', freshPath], {
            cwd: ROOT,
            env: envNoPw,
            timeoutMs: 30000,
            label: 'horcrux create (fresh path, no password)'
        });
    } catch (e) { noPwCaught = e; }
    ok('G9 a non-TTY create with no password exits 2 and names the missing terminal',
        !!noPwCaught && noPwCaught.code === 2 && /not a terminal/.test(noPwCaught.stderr || ''),
        noPwCaught ? 'exit ' + noPwCaught.code + ' :: ' + String(noPwCaught.stderr || '').slice(0, 200) : 'exit 0');
    ok('G9b the refusal mints nothing', !fs.existsSync(freshPath));

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + (fail + 1));
    process.exit(1);
});
