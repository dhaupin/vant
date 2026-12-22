#!/usr/bin/env node
/**
 * `vant clean` : a closed target set, and the scratch residue nothing reaped (T1056).
 *
 * Two defects, one surface.
 *
 * 1. The target was `targets[0] || 'all'` and every branch tested `target ===
 *    'x'`, so a mistyped verb (`vant clean lgos`) printed the banner, cleaned
 *    nothing and exited 0 - the verdict-surface class (a refusal must not answer
 *    0) that `vant config` and `vant prune` were already fixed for.
 * 2. The harness mints a brain per suite and reaps it on exit; a SIGKILLed suite
 *    leaves the directory behind forever and nothing in the product removed one
 *    (31 brain directories measured in a working tree). The reaper keys on the
 *    `.vant-scratch` MARKER the harness writes - never a name pattern (the
 *    brain-pin-safety law: `pin-*` could be a real brain) - and refuses the
 *    active brain and any brain the stack names (the dangling-pointer law).
 *
 * Every pin runs the REAL CLI in a throwaway repo-shaped tree (bin + lib copied,
 * node_modules symlinked, its own models/), so the host's brains are never in
 * reach.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-clean-brains-'));

let passed = 0, failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  ✓ ' + name); }
    else { failed++; console.log('  ✗ ' + name + (detail ? ': ' + detail : '')); }
}

function makeTree(label) {
    const tree = path.join(TMP, label);
    fs.mkdirSync(path.join(tree, 'models', 'private'), { recursive: true });
    fs.mkdirSync(path.join(tree, 'models', 'public'), { recursive: true });
    for (const dir of ['bin', 'lib']) {
        fs.cpSync(path.join(ROOT, dir), path.join(tree, dir), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(tree, 'package.json'));
    try { fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(tree, 'node_modules'), 'dir'); } catch (e) { /* best effort */ }
    return tree;
}

function brainDir(tree, side, name, marked) {
    const dir = path.join(tree, 'models', side, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'identity.md'), '# identity\n' + name + '\n');
    if (marked) fs.writeFileSync(path.join(dir, '.vant-scratch'), 'scratch brain minted by tests/scratch-brain.js\n');
    return dir;
}

async function run(tree, argv, env) {
    try {
        const out = await spawnCollect(process.execPath, [path.join(tree, 'bin', 'vant.js'), 'clean'].concat(argv), {
            cwd: tree,
            env: Object.assign({}, process.env, { VANT_GATE_QUIET: '1', VANT_BRAIN: '' }, env || {}),
            timeoutMs: 60000,
            label: 'clean ' + argv.join(' ')
        });
        return { code: 0, stdout: out.stdout || '', stderr: out.stderr || '' };
    } catch (e) {
        return { code: e.code, stdout: (e.stdout || ''), stderr: (e.stderr || '') };
    }
}

async function main() {
    // ---------------------------------------------------------------- C1 ---
    // A mistyped verb is a usage error, not a silent no-op.
    const t1 = makeTree('unknown');
    brainDir(t1, 'private', 'vant', false);
    const unknown = await run(t1, ['frobnicate']);
    ok('C1 an unknown target refuses with exit 2 and names the valid set',
        unknown.code === 2 && /unknown target: frobnicate/.test(unknown.stderr) && /brains/.test(unknown.stderr),
        'exit ' + unknown.code + ' :: ' + String(unknown.stderr || '').slice(0, 160));

    // ---------------------------------------------------------------- C2 ---
    // A marked scratch brain is reaped; the operator's unmarked brain is not.
    const t2 = makeTree('reap');
    brainDir(t2, 'private', 'vant', false);
    const marked = brainDir(t2, 'private', 'sw1234-1', true);
    const markedPublic = brainDir(t2, 'public', 'sw1234-2', true);
    const run2 = await run(t2, ['brains']);
    ok('C2 a marked scratch brain is reaped (both sides)', !fs.existsSync(marked) && !fs.existsSync(markedPublic),
        'exit ' + run2.code + ' :: ' + String(run2.stdout || '').slice(-200));
    ok('C2b the operator\'s unmarked brain survives', fs.existsSync(path.join(t2, 'models', 'private', 'vant', 'identity.md')));

    // ---------------------------------------------------------------- C3 ---
    // The MARK is the signal, never the name: a scratch-looking unmarked brain
    // is an operator's brain until the harness says otherwise.
    const t3 = makeTree('unmarked');
    brainDir(t3, 'private', 'vant', false);
    const lookalike = brainDir(t3, 'private', 'sw9999-9', false);
    const run3 = await run(t3, ['brains']);
    ok('C3 a scratch-looking name with no marker survives', fs.existsSync(lookalike),
        'exit ' + run3.code + ' :: ' + String(run3.stdout || '').slice(-200));

    // ---------------------------------------------------------------- C4 ---
    // The active brain is never reaped, even when it is marked.
    const t4 = makeTree('active');
    brainDir(t4, 'private', 'vant', false);
    const active = brainDir(t4, 'private', 'sw-active', true);
    const run4 = await run(t4, ['brains'], { VANT_BRAIN: 'sw-active' });
    ok('C4 the active brain is kept and the reason is printed',
        fs.existsSync(active) && /sw-active: the active brain/.test(run4.stdout),
        'exit ' + run4.code + ' :: ' + String(run4.stdout || '').slice(-220));

    // ---------------------------------------------------------------- C5 ---
    // A brain the STACK names is kept: reaping it would leave models/state.json
    // pointing at a directory that no longer exists (#112's law).
    const t5 = makeTree('stack');
    brainDir(t5, 'private', 'vant', false);
    const stacked = brainDir(t5, 'private', 'sw-stacked', true);
    fs.writeFileSync(path.join(t5, 'models', 'state.json'), JSON.stringify({ stack: ['sw-stacked', 'vant'], currentBrain: 'vant' }));
    const run5 = await run(t5, ['brains']);
    ok('C5 a marked brain the stack names is kept (no dangling pointer)',
        fs.existsSync(stacked) && /sw-stacked: the stack names it/.test(run5.stdout),
        'exit ' + run5.code + ' :: ' + String(run5.stdout || '').slice(-220));

    // ---------------------------------------------------------------- C6 ---
    // A preview deletes nothing and still reports the plan.
    const t6 = makeTree('dry');
    brainDir(t6, 'private', 'vant', false);
    const dry = brainDir(t6, 'private', 'sw-dry', true);
    const run6 = await run(t6, ['brains', '--dry-run']);
    ok('C6 --dry-run reaps nothing and prints the plan',
        fs.existsSync(dry) && /Would remove|DRY-RUN/.test(run6.stdout),
        'exit ' + run6.code + ' :: ' + String(run6.stdout || '').slice(-220));

    // ---------------------------------------------------------------- C7 ---
    // `all` includes the reaper, so a plain run is not a special case.
    const t7 = makeTree('all');
    brainDir(t7, 'private', 'vant', false);
    const allMarked = brainDir(t7, 'private', 'sw-all', true);
    await run(t7, ['all']);
    ok('C7 `clean all` includes the scratch reap', !fs.existsSync(allMarked));

    console.log('\n=== clean brains pins: ' + passed + ' passed, ' + failed + ' failed ===');
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e2) { /* best effort */ }
    process.exit(1);
});
