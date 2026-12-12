#!/usr/bin/env node
/**
 * Cross-brain isolation (vant#623)
 *
 * THE GAP: `models/state.json` selects one brain at a time and three memos
 * remembered the previous selection. Two were already brain-qualified (the
 * per-file read cache and the Cache instance), but the CORPUS cache was keyed
 * by MODE alone. Measured on the pre-fix tree, with `identity.md` and
 * `notes.md` in two brains holding different content:
 *
 *   switchBrain('alpha') -> loadCorpus()  -> "NAME: alpha-brain"
 *   switchBrain('beta')  -> loadCorpus()  -> "NAME: alpha-brain"   <- stale
 *   switchBrain('beta')  -> read('identity') -> "NAME: beta-brain" (correct)
 *
 * So a reader that took the corpus (search, RAG, onboarding, the CLI list)
 * answered the OLD brain's documents while the pointer, every path and every
 * per-file read said the NEW one. The same hole opened on the raw pointer
 * setter (`currentBrain(name)`), which clears nothing, and on
 * `withActiveBrain()`, whose whole point is a scoped brain.
 *
 * THE FIX under test: the corpus cache records the resolved private and public
 * roots plus the mode - the exact inputs `loadCorpus()` reads - so a row built
 * from A can never answer a B read, and a switch, a raw pointer change, a mode
 * change and an active-brain override each drop the resident corpus.
 *
 * DISCRIMINATION, stated honestly: every pin here runs a child process against
 * a temp models tree, and I1-I4 fail on the pre-fix tree by CONTENT (the
 * assertion reads "alpha" where "beta" is required) - a behavioural flip, not
 * a missing symbol. I5 is the CONTROL for the fix: two loads of the same brain
 * return the SAME array, so a "fix" that simply deleted the cache would fail
 * here. I6 is the write half of the same question: a write after a switch must
 * land in the new brain's directory only.
 *
 * Each scenario runs in its own temp directory (its own models/ root), so the
 * operator's brain is never read, and `VANT_BRAIN` is cleared so no ambient
 * pin can answer for the tree under test.
 *
 * Run: node tests/cross-brain-isolation.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };
const roots = [];

function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else {
        results.failed++;
        console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`);
    }
}

/** A temp models root with two private brains that share file names. */
function tree() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-crossbrain-'));
    roots.push(root);
    const write = (rel, body) => {
        const p = path.join(root, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, body);
    };
    write('models/private/alpha/identity.md', 'NAME: alpha-brain\n');
    write('models/private/alpha/notes.md', 'alpha notes\n');
    write('models/private/beta/identity.md', 'NAME: beta-brain\n');
    write('models/private/beta/notes.md', 'beta notes\n');
    write('models/state.json', JSON.stringify({ stack: ['alpha', 'beta'], currentBrain: 'alpha' }));
    return root;
}

/**
 * Run a scenario in a fresh temp cwd. The body has `brain`, `fs`, `path` and
 * `out` in scope; `out(x)` prints one `##{json}` line and the harness parses
 * the last one.
 */
function scenario(body) {
    const root = tree();
    const file = path.join(root, 'scenario.js');
    fs.writeFileSync(file, [
        'const ROOT = ' + JSON.stringify(ROOT) + ';',
        "const brain = require(ROOT + '/lib/brain');",
        "const fs = require('fs');",
        "const path = require('path');",
        "const out = (x) => console.log('##' + JSON.stringify(x));",
        '(async () => {',
        body,
        "})().catch((e) => { console.error(e && e.stack); process.exit(1); });",
        ''
    ].join('\n'));
    const run = cp.spawnSync(process.execPath, [file], {
        cwd: root,
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '', VANT_BRAIN_QUIET: '1' })
    });
    const lines = String(run.stdout || '').split('\n').filter((l) => l.startsWith('##'));
    let json = null;
    try { json = JSON.parse(lines[lines.length - 1].slice(2)); } catch (e) { json = null; }
    return { status: run.status, json, stdout: run.stdout, stderr: run.stderr, root };
}

try {
    // ---------------------------------------------------------------- I1 ---
    // The measured bug: switch alpha -> beta, then read the corpus. Before the
    // fix both the sync and the async load answered alpha's documents.
    {
        const r = scenario([
            "brain.switchBrain('alpha');",
            "const a = brain.loadCorpus({ sync: true });",
            "brain.switchBrain('beta');",
            "const b = brain.loadCorpus({ sync: true });",
            'const bAsync = await brain.loadCorpus();',
            "const read = (await brain.read('identity')).content.trim();",
            'out({',
            '  aIdentity: a.find((x) => x.id === "identity").content.trim(),',
            '  bIdentity: b.find((x) => x.id === "identity").content.trim(),',
            '  bNotes: b.find((x) => x.id === "notes").content.trim(),',
            '  asyncIdentity: bAsync.find((x) => x.id === "identity").content.trim(),',
            '  leaked: b.filter((x) => /alpha/.test(x.content)).map((x) => x.id),',
            '  read,',
            '  current: brain.currentBrain()',
            '});'
        ].join('\n'));
        const j = r.json || {};
        report('I1 after alpha -> beta the corpus, the async load and a read all answer beta',
            r.status === 0 && j.aIdentity === 'NAME: alpha-brain' && j.bIdentity === 'NAME: beta-brain'
                && j.bNotes === 'beta notes' && j.asyncIdentity === 'NAME: beta-brain'
                && Array.isArray(j.leaked) && j.leaked.length === 0 && j.read === 'NAME: beta-brain'
                && j.current === 'beta',
            JSON.stringify({ status: r.status, j, err: String(r.stderr || '').trim().split('\n').pop() }));
    }

    // ---------------------------------------------------------------- I2 ---
    // Both directions: switching back re-reads alpha, so the cache is re-keyed
    // rather than simply disabled after the first switch.
    {
        const r = scenario([
            "brain.switchBrain('alpha');",
            "const a1 = brain.loadCorpus({ sync: true });",
            "brain.switchBrain('beta');",
            "const b1 = brain.loadCorpus({ sync: true });",
            "brain.switchBrain('alpha');",
            "const a2 = brain.loadCorpus({ sync: true });",
            'out({ a: a1.find((x) => x.id === "identity").content.trim(),',
            '  b: b1.find((x) => x.id === "identity").content.trim(),',
            '  back: a2.find((x) => x.id === "identity").content.trim(),',
            '  notes: a2.find((x) => x.id === "notes").content.trim() });'
        ].join('\n'));
        const j = r.json || {};
        report('I2 a switch back to alpha answers alpha again (the key turns both ways)',
            r.status === 0 && j.a === 'NAME: alpha-brain' && j.b === 'NAME: beta-brain'
                && j.back === 'NAME: alpha-brain' && j.notes === 'alpha notes',
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- I3 ---
    // The RAW pointer setter (no switchBrain) is the path sync callers take and
    // it clears nothing. The key alone must catch it, or the old rows ride on.
    {
        const r = scenario([
            "brain.switchBrain('alpha');",
            "const a = brain.loadCorpus({ sync: true });",
            "brain.currentBrain('beta');",
            "const b = brain.loadCorpus({ sync: true });",
            'out({ a: a.find((x) => x.id === "identity").content.trim(),',
            '  b: b.find((x) => x.id === "identity").content.trim(),',
            '  notes: b.find((x) => x.id === "notes").content.trim() });'
        ].join('\n'));
        const j = r.json || {};
        report('I3 a raw currentBrain() change re-keys the corpus (no switchBrain needed)',
            r.status === 0 && j.a === 'NAME: alpha-brain' && j.b === 'NAME: beta-brain'
                && j.notes === 'beta notes',
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- I4 ---
    // withActiveBrain is the scoped switch: inside it the corpus is that
    // brain's, and the outer brain is restored afterwards.
    {
        const r = scenario([
            "brain.switchBrain('alpha');",
            "const outer = brain.loadCorpus({ sync: true });",
            "const inner = brain.withActiveBrain('beta', () => brain.loadCorpus({ sync: true }));",
            "const after = brain.loadCorpus({ sync: true });",
            'out({ outer: outer.find((x) => x.id === "identity").content.trim(),',
            '  inner: inner.find((x) => x.id === "identity").content.trim(),',
            '  after: after.find((x) => x.id === "identity").content.trim(),',
            '  nestedNotes: inner.find((x) => x.id === "notes").content.trim() });'
        ].join('\n'));
        const j = r.json || {};
        report('I4 an active-brain override reads its own corpus and restores the outer one',
            r.status === 0 && j.outer === 'NAME: alpha-brain' && j.inner === 'NAME: beta-brain'
                && j.after === 'NAME: alpha-brain' && j.nestedNotes === 'beta notes',
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- I5 ---
    // CONTROL: the cache is still a cache. Two sync loads in one brain hand
    // back the SAME array, and the async load resolves to it. A "fix" that
    // removed the cache entirely would fail this and nothing else.
    {
        const r = scenario([
            "brain.switchBrain('beta');",
            "const one = brain.loadCorpus({ sync: true });",
            "const two = brain.loadCorpus({ sync: true });",
            'const async = await brain.loadCorpus();',
            'out({ same: one === two, sameAsync: async === one, size: one.length,',
            '  identity: one.find((x) => x.id === "identity").content.trim() });'
        ].join('\n'));
        const j = r.json || {};
        report('I5 CONTROL: two loads of one brain reuse the cache (the fix re-keys, it does not disable)',
            r.status === 0 && j.same === true && j.sameAsync === true && j.size === 2
                && j.identity === 'NAME: beta-brain',
            JSON.stringify({ status: r.status, j }));
    }

    // ---------------------------------------------------------------- I6 ---
    // The write half of the same question: after a switch, a write lands in the
    // NEW brain's directory and nothing appears in the old one.
    {
        const r = scenario([
            "brain.switchBrain('alpha');",
            "brain.loadCorpus({ sync: true });",
            "brain.switchBrain('beta');",
            "await brain.write('memo', 'switch-note', 'written after the switch');",
            'const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {',
            '  const p = path.join(dir, e.name);',
            '  return e.isDirectory() ? walk(p) : [p];',
            '});',
            "const alphaFiles = walk('models/private/alpha');",
            "const betaFiles = walk('models/private/beta');",
            "const has = (files) => files.some((f) => fs.readFileSync(f, 'utf8').includes('written after the switch'));",
            'out({ alphaWrote: has(alphaFiles), betaWrote: has(betaFiles),',
            '  alphaFiles: alphaFiles.map((f) => path.relative("models/private/alpha", f)),',
            '  betaFiles: betaFiles.map((f) => path.relative("models/private/beta", f)) });'
        ].join('\n'));
        const j = r.json || {};
        report('I6 a write after the switch lands in beta only, never in alpha',
            r.status === 0 && j.alphaWrote === false && j.betaWrote === true,
            JSON.stringify({ status: r.status, j, err: String(r.stderr || '').trim().split('\n').pop() }));
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\n=== cross-brain isolation: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed > 0 ? 1 : 0);
