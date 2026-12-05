#!/usr/bin/env node
/**
 * Audit round 39 pins - dream consolidation has a SET verdict.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round39-dreamset.test.js
 *
 * Round 33 made each append correct in isolation (root file, locked, counted
 * only on success). The three files are still locked PER FILE, so a dream
 * interrupted between them leaves every file individually consistent while the
 * SET is half-written - and `dream:complete` could still describe that as a
 * clean consolidation. The verdict now names the set:
 * `complete` (every attempted file landed), `partial` (some did, some did not),
 * `verdict` ('complete' | 'partial' | 'failed' | 'empty'), plus attempted/landed.
 *
 * The suite drives the REAL library from a throwaway tree (cwd = a temp dir
 * with its own models/state.json), because currentBrain() resolves from the
 * state file: a pin must never consolidate into the operator's brain. The ONE
 * seam stubbed is `lock.withLock` for `brain-dream__errors`, to hold that
 * file's lock while the other two land - which is exactly the interrupted-set
 * shape under test.
 *
 *   R39-S1  one file refused -> partial:true, complete:false, failed names it,
 *           the refused counter stays 0 while the landed ones are counted
 *   R39-S2  the `dream:complete` payload carries the same verdict (a caller
 *           cannot read a partial run as clean)
 *   R39-S3  CONTROL: all three landing -> complete:true, verdict 'complete'
 *   R39-S4  CONTROL: round 33's concurrency law still holds (two dreams started
 *           together both land, no section lost)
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
const TREE_BRAIN = 'r39brain' + STAMP;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r39dream-'));
const BRAIN_DIR = path.join(TMP, 'models', 'private', TREE_BRAIN);
const ROOT_REFLECTION = path.join(BRAIN_DIR, 'reflection.md');
const ROOT_ERRORS = path.join(BRAIN_DIR, 'errors.md');
const ROOT_PATTERNS = path.join(BRAIN_DIR, 'patterns.md');
const BASE = 'BASE-REFLECTION-MARK ' + STAMP;
const BASE_ERRORS = 'BASE-ERRORS-MARK ' + STAMP;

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
    fs.writeFileSync(path.join(TMP, 'models', 'state.json'),
        JSON.stringify({ stack: [TREE_BRAIN], currentBrain: TREE_BRAIN }, null, 2));
    fs.writeFileSync(ROOT_REFLECTION, BASE);
    fs.writeFileSync(ROOT_ERRORS, BASE_ERRORS);
    fs.writeFileSync(path.join(BRAIN_DIR, 'patterns.md'), 'BASE-PATTERNS-MARK ' + STAMP);
}

function sectionCount(body, heading) {
    const re = new RegExp('## ' + heading, 'g');
    return (String(body).match(re) || []).length;
}

/**
 * One or more dreams in a child. `mode`:
 *   'partial' - hold the errors lock so reflection + patterns land, errors does not
 *   'all'     - let every file land
 *   'pair'    - two dreams started together in this process
 */
function dreamChild(mode, insight) {
    const script = `
        const fs = require('fs');
        const path = require('path');
        const ROOT = ${JSON.stringify(ROOT)};
        const DIR = path.join(${JSON.stringify(TMP)}, 'models', 'private', ${JSON.stringify(TREE_BRAIN)});
        const rootFile = path.join(DIR, 'reflection.md');
        const errorsFile = path.join(DIR, 'errors.md');
        const patternsFile = path.join(DIR, 'patterns.md');
        // The pin grades CONSOLIDATION, not habitat policy: inject the
        // permissive RLS instance (the documented seam round 33 uses).
        const rls = require(ROOT + '/lib/rls');
        rls.init({ check: async () => {}, getShared: () => null });
        require(ROOT + '/lib/sandbox').defaultSandbox.rls = rls;

        const MODE = ${JSON.stringify(mode)};
        const lock = require(ROOT + '/lib/lock');
        const realWithLock = lock.withLock;
        lock.withLock = function (lockPath, fn, opts) {
            if (MODE === 'partial' && String(lockPath).includes('brain-dream__errors')) {
                return Promise.resolve({ ok: false, aborted: true, reason: 'test-held' });
            }
            return realWithLock.call(lock, lockPath, fn, opts);
        };

        const ev = require(ROOT + '/lib/event');
        const dreamEvents = [];
        ev.on('dream:complete', (d) => dreamEvents.push(d && d.consolidated));

        const brain = require(ROOT + '/lib/brain');
        brain.recordInsight(${JSON.stringify(insight)});

        (async () => {
            await brain.endEvolutionSession();
            let results;
            if (MODE === 'pair') {
                const [a, b] = await Promise.all([
                    brain.dream(true, 3, true),
                    brain.dream(true, 3, true)
                ]);
                results = [a && a.result, b && b.result];
            } else {
                const out = await brain.dream(true, 3, true);
                results = [(out && out.result) || null];
            }
            const body = fs.readFileSync(rootFile, 'utf8');
            const errorsBody = fs.readFileSync(errorsFile, 'utf8');
            const patternsBody = fs.readFileSync(patternsFile, 'utf8');
            console.log('DREAM_VERDICT=' + JSON.stringify({
                results,
                body,
                errorsBody,
                patternsBody,
                events: dreamEvents
            }));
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
        label: 'dream-set-' + mode
    }).then((r) => {
        const line = String(r.stdout || '').split('\n').filter((l) => l.startsWith('DREAM_VERDICT=')).pop() || '';
        try {
            return JSON.parse(line.slice('DREAM_VERDICT='.length));
        } catch (e) {
            throw new Error('child printed no verdict: ' + String(r.stdout).slice(-500));
        }
    });
}

// One insight matching every routing keyword, so all three files are ATTEMPTED.
const INSIGHT = 'round39 partial dream ' + STAMP + ' learned strategy from an error bug';

(async () => {
    seedTree();

    await check('R39-S1 one refused file makes the set PARTIAL, not clean', async () => {
        // The tree accumulates sections across pins, so grade DELTAS.
        const errorsBefore = fs.readFileSync(ROOT_ERRORS, 'utf8');
        const patternsBefore = sectionCount(fs.readFileSync(ROOT_PATTERNS, 'utf8'), 'Dream Patterns');
        const out = await dreamChild('partial', INSIGHT);
        assert.ok(!out.crash, 'the child crashed: ' + out.crash);
        const result = (out.results && out.results[0]) || {};
        assert.strictEqual(result.verdict, 'partial',
            'the dream answered verdict ' + JSON.stringify(result.verdict) + ': ' + JSON.stringify(result));
        assert.strictEqual(result.complete, false,
            'a partial consolidation claimed complete: ' + JSON.stringify(result));
        assert.strictEqual(result.partial, true,
            'the partial case was not named: ' + JSON.stringify(result));
        assert.ok(Array.isArray(result.failed) && result.failed.includes('errors'),
            'the refused file was not named in failed: ' + JSON.stringify(result));
        assert.strictEqual(result.attempted, 3,
            'attempted should be 3 (reflection/errors/patterns): ' + JSON.stringify(result));
        assert.strictEqual(result.landed, 2,
            'landed should be 2: ' + JSON.stringify(result));
        assert.strictEqual(result.insights, 1,
            'the landed reflection write was not counted: ' + JSON.stringify(result));
        assert.strictEqual(result.errors, 0,
            'a REFUSED errors write was counted: ' + JSON.stringify(result));
        assert.ok(String(out.body).includes(INSIGHT),
            'the landed reflection section is missing from the root file');
        assert.strictEqual(sectionCount(out.errorsBody, 'Dream Errors'), 0,
            'the refused errors section landed bytes anyway');
        assert.strictEqual(sectionCount(out.patternsBody, 'Dream Patterns') - patternsBefore, 1,
            'the patterns file did not land, so this is not the partial shape under test');
        assert.strictEqual(String(out.errorsBody), String(errorsBefore),
            'the errors file changed despite the refused lock');
    });

    await check('R39-S2 the dream:complete payload carries the same verdict', async () => {
        const out = await dreamChild('partial', INSIGHT + ' again');
        assert.ok(!out.crash, 'the child crashed: ' + out.crash);
        const events = Array.isArray(out.events) ? out.events : [];
        const last = events[events.length - 1];
        assert.ok(last && typeof last === 'object',
            'no dream:complete payload was captured: ' + JSON.stringify(events));
        assert.strictEqual(last.verdict, 'partial',
            'the event claimed verdict ' + JSON.stringify(last.verdict) + ': ' + JSON.stringify(last));
        assert.strictEqual(last.complete, false,
            'the emitted payload claimed a clean consolidation over a partial set: ' + JSON.stringify(last));
        assert.strictEqual(last.partial, true,
            'the emitted payload does not name the partial set: ' + JSON.stringify(last));
    });

    await check('R39-S3 CONTROL: every file landing answers a complete set', async () => {
        const errorsBefore = sectionCount(fs.readFileSync(ROOT_ERRORS, 'utf8'), 'Dream Errors');
        const patternsBefore = sectionCount(fs.readFileSync(ROOT_PATTERNS, 'utf8'), 'Dream Patterns');
        const out = await dreamChild('all', INSIGHT + ' all landing');
        assert.ok(!out.crash, 'the child crashed: ' + out.crash);
        const result = (out.results && out.results[0]) || {};
        assert.strictEqual(result.verdict, 'complete',
            'the dream answered verdict ' + JSON.stringify(result.verdict) + ': ' + JSON.stringify(result));
        assert.strictEqual(result.complete, true,
            'a clean consolidation was not reported complete: ' + JSON.stringify(result));
        assert.ok(!result.partial, 'a clean consolidation was flagged partial: ' + JSON.stringify(result));
        assert.ok(!result.failed, 'a clean consolidation named failures: ' + JSON.stringify(result.failed));
        assert.strictEqual(result.landed, 3, 'landed should be 3: ' + JSON.stringify(result));
        assert.strictEqual(sectionCount(out.errorsBody, 'Dream Errors') - errorsBefore, 1, 'errors did not land');
        assert.strictEqual(sectionCount(out.patternsBody, 'Dream Patterns') - patternsBefore, 1, 'patterns did not land');
    });

    await check('R39-S4 CONTROL: two dreams started together both land, complete', async () => {
        const before = sectionCount(fs.readFileSync(ROOT_REFLECTION, 'utf8'), 'Dream Consolidation');
        const out = await dreamChild('pair', INSIGHT + ' concurrent');
        assert.ok(!out.crash, 'the child crashed: ' + out.crash);
        const results = Array.isArray(out.results) ? out.results : [];
        assert.strictEqual(results.length, 2, 'expected two dream results');
        for (const r of results) {
            assert.ok(r && r.complete === true,
                'a concurrent dream did not report a complete set: ' + JSON.stringify(r));
        }
        const after = sectionCount(fs.readFileSync(ROOT_REFLECTION, 'utf8'), 'Dream Consolidation');
        assert.strictEqual(after - before, 2,
            'two concurrent dreams produced ' + (after - before) + ' section(s), expected 2');
    });

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
