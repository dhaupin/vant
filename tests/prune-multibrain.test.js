#!/usr/bin/env node
/**
 * Prune on the MULTI-BRAIN layout - the scan that used to read nothing.
 *
 * THE FINDING (labs/checkpoint-0.8.6.md, "still open"): `vant prune` resolved
 * ONE path, `<brain>/v<ver>/<category>/`, which only the pre-multi-brain layout
 * has. Since axolotl a brain keeps its markdown at the brain root
 * (`models/private/<brain>/identity.md`, `lessons.md`, ...), so the `v<ver>`
 * probe found nothing, the walk read ZERO files, and the operator was told the
 * tree was clean. The honest answer ("I walked these roots and found no
 * candidates") was not reachable from any surface.
 *
 * WHAT THIS SUITE GRADES, in the order the module promises it:
 *   1. the scan FINDS candidate files at a brain root (and under a legacy
 *      `v<ver>/` subdir), and the counts it reports are the files it read;
 *   2. a real prune deletes only a candidate, never a brain dir, and the LTC it
 *      mints lands at the active brain root (`_core.json`, lib/schema LTC_FILE);
 *   3. an empty tree is an HONEST ZERO: no artifact, and a note naming the
 *      roots it walked and why nothing was in scope;
 *   4. scope safety: another private brain is out of scope unless asked, and
 *      `models/public` is never touched even when it is;
 *   5. a symlink inside a category dir is never followed and never deleted;
 *   6. the CLI's list count IS the engine's count (one scan, not two).
 *
 * DISCRIMINATION: reverting `lib/prune.js` to the pre-fix walk flips tests 1,
 * 2, 4, 5 and 6 (zero files scanned on the brain-root layout); test 3's old
 * answer was a bare "clean" with no note. Measured with `git checkout --
 * lib/prune.js` and restored with a cp backup - never `git stash` (it is shared
 * across worktrees).
 *
 * Run: node tests/prune-multibrain.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PRUNE = path.join(ROOT, 'lib', 'prune.js');
const BIN = path.join(ROOT, 'bin', 'prune.js');

const results = { passed: 0, failed: 0 };
const _dirs = [];

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  \u2713 ${name}`);
        } else {
            results.failed++;
            console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}

// A lesson long enough that the fluff detector keeps it (the prune-cli fixture
// precedent), so "kept" means kept and "stale" is the only reason to remove.
const LESSON = 'A durable lesson about the flywheel: the engine arms on charge and fires exactly once on the tick that decays back through the threshold, then resets itself.\n';

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-multibrain-'));
    _dirs.push(dir);
    return dir;
}

function brainPath(dir, brain) {
    return path.join(dir, 'models', 'private', brain);
}

function writeCandidate(file, ageDays = 400) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, LESSON);
    const t = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
    fs.utimesSync(file, t, t);
    return file;
}

/**
 * Run prune() in a CHILD whose cwd is the fixture, so the brain roots resolve
 * to the throwaway tree while the module under test is the repo's own (the
 * verdict-surfaces / external-content precedent: absolute require, cwd-local
 * state). Returns the stats plus what landed on disk.
 */
function probe(dir, opts, brain = 'vant') {
    const script = `
const fs = require('fs');
const path = require('path');
const prune = require(${JSON.stringify(PRUNE)});
(async () => {
    let stats = null, error = null;
    try {
        stats = await prune.prune(Object.assign({ userCtx: { role: 'admin', id: 'pin' } }, JSON.parse(process.argv[1])));
    } catch (e) { error = (e && (e.code || e.message)) || String(e); }
    const brainDir = path.join(process.cwd(), 'models', 'private', process.env.VANT_BRAIN || 'vant');
    const legacy = [];
    try {
        for (const n of fs.readdirSync(brainDir)) {
            if (!/^v\\d/.test(n)) continue;
            if (fs.existsSync(path.join(brainDir, n, '_core.json'))) legacy.push(n + '/_core.json');
        }
    } catch (e) { /* no brain dir */ }
    console.log(JSON.stringify({
        error,
        stats,
        coreExists: fs.existsSync(path.join(brainDir, '_core.json')),
        legacyCores: legacy,
    }));
})();`;
    const r = spawnSync(process.execPath, ['-e', script, JSON.stringify(opts)], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60000,
        env: Object.assign({}, process.env, {
            VANT_BRAIN: brain,
            VANT_GATE_QUIET: '1',
            VANT_PUBLIC_PIN: '',
            VANT_NODE_PARITY: 'off',
        }),
    });
    if (r.status !== 0) {
        throw new Error('probe child failed (' + r.status + '): ' + String(r.stderr || '').trim().slice(0, 300));
    }
    const line = String(r.stdout || '').trim().split('\n').pop();
    try {
        return JSON.parse(line);
    } catch (e) {
        throw new Error('probe child printed no JSON: ' + String(r.stdout || '').trim().slice(0, 200));
    }
}

function cli(dir, argv, brain = 'vant') {
    const r = spawnSync(process.execPath, [BIN, ...argv], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60000,
        env: Object.assign({}, process.env, {
            VANT_BRAIN: brain,
            VANT_GATE_QUIET: '1',
            VANT_NODE_PARITY: 'off',
        }),
    });
    return { status: r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

console.log('\n\u2702\ufe0f  PRUNE ON THE MULTI-BRAIN LAYOUT\n');

// ---- 1. the scan sees a brain root ---------------------------------------
test('P1 a brain-root category dir is scanned (dry run reports what it read)', () => {
    const dir = fixture();
    writeCandidate(path.join(brainPath(dir, 'vant'), 'learnings', 'old.md'), 400);
    writeCandidate(path.join(brainPath(dir, 'vant'), 'decisions', 'recent.md'), 0);
    const out = probe(dir, { dryRun: true, staleDays: 30 });
    if (out.error) return { success: false, error: 'prune threw: ' + out.error };
    const s = out.stats;
    if (s.filesScanned !== 2) return { success: false, error: 'scanned ' + s.filesScanned + ', expected 2 (the layout the walk used to miss)' };
    // (round 20) A preview reports the CANDIDATES, never a removal: round 13
    // made `*Removed` mean "bytes actually gone" and moved the preview count
    // to `wouldRemove` - but left this pin asserting the old `staleRemoved: 1`,
    // so it was red for every later round. Grade the honest shape instead:
    // one candidate NAMED, nothing deleted.
    if (s.staleRemoved !== 0) return { success: false, error: 'a dry run reported staleRemoved ' + s.staleRemoved + ' (nothing was deleted)' };
    if (s.wouldRemove !== 1) return { success: false, error: 'wouldRemove ' + s.wouldRemove + ', expected 1' };
    if (!Array.isArray(s.wouldRemoveIds) || s.wouldRemoveIds[0] !== 'learnings/old.md') {
        return { success: false, error: 'the preview did not name the candidate: ' + JSON.stringify(s.wouldRemoveIds) };
    }
    if (s.kept !== 1) return { success: false, error: 'kept ' + s.kept + ', expected 1' };
    if (!Array.isArray(s.brainsScanned) || s.brainsScanned[0] !== 'vant') return { success: false, error: 'brainsScanned: ' + JSON.stringify(s.brainsScanned) };
    if (!Array.isArray(s.rootsWalked) || !s.rootsWalked.length) return { success: false, error: 'no rootsWalked evidence' };
    if (Array.isArray(s.removed) && s.removed.length) return { success: false, error: 'a dry run reported removals: ' + JSON.stringify(s.removed) };
    if (out.coreExists) return { success: false, error: 'a dry run minted an LTC' };
    return true;
});

// ---- 2. a real prune: one candidate, no brain dir, root-level LTC --------
test('P2 a real prune deletes only the candidate and keeps the brain', () => {
    const dir = fixture();
    const stale = writeCandidate(path.join(brainPath(dir, 'vant'), 'learnings', 'old.md'), 400);
    const fresh = writeCandidate(path.join(brainPath(dir, 'vant'), 'learnings', 'fresh.md'), 0);
    const identity = path.join(brainPath(dir, 'vant'), 'identity.md');
    fs.writeFileSync(identity, '# identity\n\nI am the brain. This file is markdown at the brain root and is NEVER a prune candidate.\n');
    const out = probe(dir, { dryRun: false, staleDays: 30 });
    if (out.error) return { success: false, error: 'prune threw: ' + out.error };
    if (fs.existsSync(stale)) return { success: false, error: 'the stale candidate survived a real prune' };
    if (!fs.existsSync(fresh)) return { success: false, error: 'a fresh candidate was deleted' };
    if (!fs.existsSync(identity)) return { success: false, error: 'prune deleted brain markdown at the root' };
    if (!fs.existsSync(brainPath(dir, 'vant'))) return { success: false, error: 'prune deleted the brain directory' };
    if (!out.coreExists) return { success: false, error: 'no _core.json at the active brain root (the LTC location lib/schema names)' };
    if (out.legacyCores.length) return { success: false, error: 'the LTC landed in a legacy path: ' + out.legacyCores.join(',') };
    const s = out.stats;
    if (!Array.isArray(s.removed) || s.removed.length !== 1) return { success: false, error: 'removed should name the one id actually deleted: ' + JSON.stringify(s.removed) };
    return true;
});

// ---- 3. an empty tree is an honest zero ----------------------------------
test('P3 an empty scan mints nothing and names why it was empty', () => {
    const dir = fixture();
    const b = brainPath(dir, 'vant');
    fs.mkdirSync(b, { recursive: true });
    fs.writeFileSync(path.join(b, 'identity.md'), '# identity\n\nmarkdown at the brain root, never a prune candidate.\n');
    const out = probe(dir, { dryRun: false, staleDays: 1 });
    if (out.error) return { success: false, error: 'prune threw: ' + out.error };
    const s = out.stats;
    if (s.filesScanned !== 0) return { success: false, error: 'scanned ' + s.filesScanned + ' in an empty tree' };
    if (out.coreExists) return { success: false, error: 'minted an LTC from a zero-file scan' };
    if (out.legacyCores.length) return { success: false, error: 'minted a legacy LTC: ' + out.legacyCores.join(',') };
    if (typeof s.note !== 'string' || !/walked 1 brain root/.test(s.note)) {
        return { success: false, error: 'no honest note; got ' + JSON.stringify(s.note) };
    }
    if (!/found 0 of the prune category dirs/.test(s.note)) return { success: false, error: 'the note does not say what was missing: ' + s.note };
    if (!/models\/public is never in scope/.test(s.note)) return { success: false, error: 'the note does not name the excluded template: ' + s.note };
    return true;
});

// ---- 4. scope: other brains opt-in, public never -------------------------
test('P4 another private brain is out of scope, models/public never in scope', () => {
    const dir = fixture();
    fs.mkdirSync(brainPath(dir, 'vant'), { recursive: true });
    fs.writeFileSync(path.join(brainPath(dir, 'vant'), 'identity.md'), '# identity\n\nroot markdown, not a candidate.\n');
    const otherFile = writeCandidate(path.join(brainPath(dir, 'other'), 'learnings', 'old.md'), 400);
    const publicFile = writeCandidate(path.join(dir, 'models', 'public', 'vant', 'learnings', 'old.md'), 400);

    const first = probe(dir, { dryRun: false, staleDays: 30 });
    if (first.error) return { success: false, error: 'prune threw: ' + first.error };
    if (!fs.existsSync(otherFile)) return { success: false, error: 'pruned another brain without being asked' };
    if (!fs.existsSync(publicFile)) return { success: false, error: 'pruned the shipped public template' };
    if (!Array.isArray(first.stats.brainsSkipped) || !first.stats.brainsSkipped.includes('other')) {
        return { success: false, error: 'the skipped brain is not reported: ' + JSON.stringify(first.stats.brainsSkipped) };
    }

    const second = probe(dir, { dryRun: false, staleDays: 30, allBrains: true });
    if (second.error) return { success: false, error: 'prune threw with allBrains: ' + second.error };
    if (fs.existsSync(otherFile)) return { success: false, error: 'allBrains did not reach the other brain' };
    if (!fs.existsSync(publicFile)) return { success: false, error: 'allBrains pruned the public template too' };
    if (!second.stats.brainsScanned.includes('other')) return { success: false, error: 'allBrains did not report the brain it scanned' };
    return true;
});

// ---- 5. a symlink is never followed or deleted ---------------------------
test('P5 a symlink in a category dir is neither followed nor deleted', () => {
    const dir = fixture();
    const outside = path.join(dir, 'outside.md');
    fs.writeFileSync(outside, LESSON);
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
    fs.utimesSync(outside, old, old);
    const catDir = path.join(brainPath(dir, 'vant'), 'learnings');
    fs.mkdirSync(catDir, { recursive: true });
    fs.symlinkSync(outside, path.join(catDir, 'link.md'));

    const out = probe(dir, { dryRun: false, staleDays: 30 });
    if (out.error) return { success: false, error: 'prune threw: ' + out.error };
    if (!fs.existsSync(outside)) return { success: false, error: 'deleted the symlink TARGET outside the brain' };
    if (!fs.existsSync(path.join(catDir, 'link.md'))) return { success: false, error: 'deleted the symlink itself (unexpected but not fatal?) - it must be left alone' };
    if (out.stats.filesScanned !== 0) return { success: false, error: 'counted a symlink as a candidate (' + out.stats.filesScanned + ')' };
    return true;
});

// ---- 6. legacy layout still scanned (the old pins stay honest) -----------
test('P6 the legacy v<ver>/<category>/ layout is still scanned', () => {
    const dir = fixture();
    const stale = writeCandidate(path.join(brainPath(dir, 'vant'), 'v0.5.0', 'learnings', 'old.md'), 400);
    const out = probe(dir, { dryRun: false, staleDays: 30 });
    if (out.error) return { success: false, error: 'prune threw: ' + out.error };
    if (out.stats.filesScanned !== 1) return { success: false, error: 'scanned ' + out.stats.filesScanned + ' of the legacy file' };
    if (fs.existsSync(stale)) return { success: false, error: 'the legacy stale file survived' };
    return true;
});

// ---- 7. the CLI prints the engine's count --------------------------------
test('P7 `prune --list` count is the engine count, and an empty tree says why', () => {
    const dir = fixture();
    writeCandidate(path.join(brainPath(dir, 'vant'), 'learnings', 'one.md'), 400);
    writeCandidate(path.join(brainPath(dir, 'vant'), 'todos', 'two.md'), 400);
    const listed = cli(dir, ['--list', '--stale-days=30']);
    if (!/Prunable files \(2\)/.test(listed.out)) return { success: false, error: 'list count disagrees with the engine: ' + listed.out.trim().slice(0, 200) };
    if (!/one\.md/.test(listed.out) || !/two\.md/.test(listed.out)) return { success: false, error: 'list lost an id: ' + listed.out.trim().slice(0, 200) };

    const empty = fixture();
    fs.mkdirSync(brainPath(empty, 'vant'), { recursive: true });
    fs.writeFileSync(path.join(brainPath(empty, 'vant'), 'identity.md'), '# identity\n\nroot markdown.\n');
    const none = cli(empty, ['--list']);
    if (!/No prunable files found/.test(none.out)) return { success: false, error: 'empty list output: ' + none.out.trim().slice(0, 160) };
    if (!/why:/.test(none.out)) return { success: false, error: 'an empty list answered without a reason: ' + none.out.trim().slice(0, 200) };
    return true;
});

// ---- cleanup --------------------------------------------------------------
for (const dir of _dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* leave it */ }
}

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
