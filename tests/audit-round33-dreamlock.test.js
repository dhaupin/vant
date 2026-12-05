#!/usr/bin/env node
/**
 * Audit round 33 pins - dream consolidation: the right file, under a lock, and
 * a count that follows the verdict.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round33-dreamlock.test.js
 *
 * The suite drives the REAL library from a throwaway tree (cwd = a temp dir
 * with its own models/state.json), because `currentBrain()` resolves from the
 * state file: `VANT_BRAIN` alone changes the read path but not the write
 * target, and a pin must never consolidate into the operator's brain.
 *
 *   R33-D1  the consolidation lands in the ROOT file the dream read. Pre-fix
 *           `write(filename, filename, body)` composed `<filename>/<filename>.md`
 *           (a NEW nested file), so reflection.md never changed and the corpus
 *           listed both `reflection` and `reflection/reflection`.
 *   R33-D2  two dreams that START TOGETHER both keep their section. Pre-fix the
 *           body was `${corpusSnapshot}${section}` - a whole-file rewrite from a
 *           read taken at dream start - with no lock, so the last writer won.
 *   R33-D2b the same across two PROCESSES.
 *   R33-D3  a REFUSED consolidation write is not counted as consolidated, and
 *           the file is named in `failed`.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const TIMEOUT_MS = 120000;
const STAMP = Date.now().toString(36);
const TREE_BRAIN = 'r33brain' + STAMP;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r33dream-'));
const BRAIN_DIR = path.join(TMP, 'models', 'private', TREE_BRAIN);
const ROOT_REFLECTION = path.join(BRAIN_DIR, 'reflection.md');
const BASE = 'BASE-REFLECTION-MARK ' + STAMP;
const SECTION = /## Dream Consolidation/g;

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

function seedTree() {
    fs.mkdirSync(BRAIN_DIR, { recursive: true });
    fs.mkdirSync(path.join(TMP, 'models', 'public'), { recursive: true });
    // The ACTIVE brain (and the dream's write target) comes from here.
    fs.writeFileSync(path.join(TMP, 'models', 'state.json'),
        JSON.stringify({ stack: [TREE_BRAIN], currentBrain: TREE_BRAIN }, null, 2));
    fs.writeFileSync(ROOT_REFLECTION, BASE);
    fs.writeFileSync(path.join(BRAIN_DIR, 'errors.md'), 'BASE-ERRORS-MARK ' + STAMP);
    fs.writeFileSync(path.join(BRAIN_DIR, 'patterns.md'), 'BASE-PATTERNS-MARK ' + STAMP);
}

function sections(body) {
    return (String(body).match(SECTION) || []).length;
}

/**
 * One or more dreams in a child. `mode`:
 *   'single' - one dream, report the verdict + the root body
 *   'pair'   - TWO dreams started together in this process (both read the same
 *              corpus snapshot before either writes: the pre-fix window)
 *   'deny'   - one dream under an explicit canWrite:false
 */
function dreamChild(mode, insight) {
    const script = `
        const fs = require('fs');
        const path = require('path');
        const ROOT = ${JSON.stringify(ROOT)};
        const DIR = path.join(${JSON.stringify(TMP)}, 'models', 'private', ${JSON.stringify(TREE_BRAIN)});
        const rootFile = path.join(DIR, 'reflection.md');
        // The pin grades CONSOLIDATION, not habitat policy: the shared habitat
        // denies the anonymous 'dream' actor on a tree it has never heard of, so
        // inject a permissive RLS habitat (the documented injected-instance seam).
        const rls = require(ROOT + '/lib/rls');
        rls.init({ check: async () => {}, getShared: () => null });
        // sandbox.rls's getter re-claims the shared habitat when the slot is
        // empty, so pin the permissive instance onto the default sandbox.
        require(ROOT + '/lib/sandbox').defaultSandbox.rls = rls;
        const brain = require(ROOT + '/lib/brain');
        brain.recordInsight(${JSON.stringify(insight)});
        (async () => {
            await brain.endEvolutionSession();
            const mode = ${JSON.stringify(mode)};
            if (mode === 'deny') {
                require(ROOT + '/lib/sandbox').defaultSandbox.setCapabilities({ canWrite: false });
                const out = await brain.dream(true, 3, true);
                const body = fs.readFileSync(rootFile, 'utf8');
                console.log('DREAM_VERDICT=' + JSON.stringify({ result: (out && out.result) || null, body }));
                process.exit(0);
            }
            let result;
            if (mode === 'pair') {
                const [a, b] = await Promise.all([
                    brain.dream(true, 3, true),
                    brain.dream(true, 3, true)
                ]);
                result = [a && a.result, b && b.result];
            } else {
                const out = await brain.dream(true, 3, true);
                result = (out && out.result) || null;
            }
            const body = fs.readFileSync(rootFile, 'utf8');
            const nested = fs.existsSync(path.join(DIR, 'reflection', 'reflection.md'));
            console.log('DREAM_VERDICT=' + JSON.stringify({ result, body, nested }));
            // The shutdown hook runs dream() again and prints pipeline lines;
            // exit after the verdict so the capture stays parseable.
            process.exit(0);
        })().catch((e) => {
            console.log('DREAM_VERDICT=' + JSON.stringify({ crash: (e && e.code) || (e && e.message) || 'unknown' }));
            process.exit(0);
        });
    `;
    return spawnCollect(process.execPath, ['-e', script], {
        cwd: TMP,
        env: Object.assign({}, process.env, { VANT_BRAIN: '', VANT_ALLOW_SCRATCH_BRAIN: '1' }),
        timeoutMs: TIMEOUT_MS,
        label: 'dream-child-' + mode
    }).then((r) => {
        const line = String(r.stdout || '').split('\n').filter((l) => l.startsWith('DREAM_VERDICT=')).pop() || '';
        try { return JSON.parse(line.slice('DREAM_VERDICT='.length)); } catch (e) {
            throw new Error('child printed no verdict: ' + String(r.stdout).slice(-400));
        }
    });
}

(async () => {
    seedTree();

    await check('R33-D1 CONTROL: a single dream appends to the ROOT reflection.md, not a nested file', async () => {
        const insight = 'single-dream-' + STAMP + ' learned approach pattern';
        const out = await dreamChild('single', insight);
        assert.ok(!out.crash, 'the child crashed: ' + out.crash);
        assert.ok(out.body.includes('BASE-REFLECTION-MARK'), 'the consolidation lost the existing body');
        assert.strictEqual(sections(out.body), 1,
            'expected exactly one Dream Consolidation section, got ' + sections(out.body) +
            ' (result=' + JSON.stringify(out.result) + ', body tail: ' + out.body.slice(-200) + ')');
        assert.ok(out.body.includes(insight), 'the insight text is missing from the root file');
        assert.ok(!out.nested, 'the dream still created the nested reflection/reflection.md');
        assert.strictEqual(out.result && out.result.insights, 1,
            'the dream reported ' + JSON.stringify(out.result && out.result.insights) + ' insight(s)');
    });

    await check('R33-D2 two dreams started together both keep their section', async () => {
        const before = sections(fs.readFileSync(ROOT_REFLECTION, 'utf8'));
        const out = await dreamChild('pair', 'pair-dream-' + STAMP + ' learned pattern');
        assert.ok(!out.crash, 'the child crashed: ' + out.crash);
        assert.ok(out.body.includes('BASE-REFLECTION-MARK'), 'the pre-existing body was lost');
        assert.strictEqual(sections(out.body) - before, 2,
            'two concurrent dreams produced ' + (sections(out.body) - before) + ' section(s), expected 2 ' +
            '(the lost update: both wrote a body from the same start-of-dream read)');
        assert.ok(Array.isArray(out.result) && out.result.every((r) => r && r.insights >= 1),
            'a dream did not report its consolidation: ' + JSON.stringify(out.result));
    });

    await check('R33-D2b two PROCESSES running a dream lose no section', async () => {
        const before = sections(fs.readFileSync(ROOT_REFLECTION, 'utf8'));
        const [a, b] = await Promise.all([
            dreamChild('single', 'proc-alpha-' + STAMP + ' learned pattern'),
            dreamChild('single', 'proc-beta-' + STAMP + ' learned strategy')
        ]);
        assert.ok(!a.crash, 'process A crashed: ' + a.crash);
        assert.ok(!b.crash, 'process B crashed: ' + b.crash);
        const body = fs.readFileSync(ROOT_REFLECTION, 'utf8');
        assert.ok(body.includes('BASE-REFLECTION-MARK'), 'the pre-existing body was lost');
        assert.ok(sections(body) - before >= 2,
            'two processes produced ' + (sections(body) - before) + ' section(s), expected 2 ' +
            '(A=' + JSON.stringify(a.result) + ' B=' + JSON.stringify(b.result) + ')');
    });

    await check('R33-D3 a refused consolidation write is not counted, and is named', async () => {
        const out = await dreamChild('deny', 'denied-dream-' + STAMP + ' error bug pattern');
        assert.ok(!out.crash, 'the child crashed under an explicit deny: ' + out.crash);
        const result = out.result || {};
        assert.strictEqual(result.insights, 0,
            'a refused reflection write was counted as consolidated: ' + JSON.stringify(result));
        assert.ok(Array.isArray(result.failed) && result.failed.includes('reflection'),
            'the refused file was not named in failed: ' + JSON.stringify(result));
        assert.ok(!String(out.body).includes('denied-dream-' + STAMP),
            'a refused write landed bytes anyway: ' + String(out.body).slice(-200));
    });

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
