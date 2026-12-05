#!/usr/bin/env node
/**
 * Audit round 36 pins - island DEFINITIONS are scoped by brain.
 *
 * The registry is one shell-wide manifest (`models/private/islands.json`), so
 * before this round every brain in an install saw every definition: a brain's
 * private island appeared in another brain's getAvailable()/findTriggers()/
 * load(), and `vant islands list` could not tell them apart. A definition now
 * carries an optional `brain` (alias `scope`) field; absent = shared.
 *
 *   R36-I1  brain A sees its own scoped island and the shared ones, never B's
 *   R36-I2  brain B sees its own and the shared ones, never A's
 *   R36-I3  an invisible island is answered as ABSENT (getIsland null,
 *           findTriggers omits it, load/status say no), not as a refusal that
 *           names it
 *   R36-I4  createIsland({brain}) records the scope on the persisted row and
 *           the island is invisible to the other brain
 *   R36-I5  CONTROL: shared + DEFAULT islands stay visible to both, and a read
 *           never rewrites the manifest (the other brain's row keeps its scope)
 *
 * Every child runs with cwd = its own throwaway models/ tree; the library
 * under test is the repo's (absolute requires).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHILD_TIMEOUT_MS = 60000;

const TREES = {
    alpha: fs.mkdtempSync(path.join(os.tmpdir(), 'r36island-a-')),
    beta: fs.mkdtempSync(path.join(os.tmpdir(), 'r36island-b-')),
    shared: fs.mkdtempSync(path.join(os.tmpdir(), 'r36island-s-'))
};

const MANIFEST = {
    version: '1.0',
    islands: {
        alphaonly: { name: 'Alpha Only', type: 'static', source: 'corpus', triggers: ['alphaonly'], brain: 'alpha' },
        betaonly: { name: 'Beta Only', type: 'static', source: 'corpus', triggers: ['betaonly'], brain: 'beta' },
        sharedone: { name: 'Shared One', type: 'static', source: 'corpus', triggers: ['sharedone'] }
    }
};

for (const tmp of Object.values(TREES)) {
    fs.mkdirSync(path.join(tmp, 'models', 'private', 'alpha'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'models', 'private', 'beta'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'models', 'private', 'islands.json'), JSON.stringify(MANIFEST, null, 2));
}

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function runChild(tmp, brain, extra) {
    const script = `
        const ROOT = ${JSON.stringify(ROOT)};
        const TMP = ${JSON.stringify(tmp)};
        const BRAIN = ${JSON.stringify(brain)};
        const EXTRA = ${JSON.stringify(extra || null)};
        const fs = require('fs');
        const path = require('path');
        fs.writeFileSync(path.join(TMP, 'models', 'state.json'),
            JSON.stringify({ stack: ['alpha', 'beta'], currentBrain: BRAIN, brains: ['alpha', 'beta'] }, null, 2));
        process.chdir(TMP);
        const islands = require(ROOT + '/lib/islands');
        (async () => {
            const out = { brain: BRAIN };
            if (EXTRA && EXTRA.create) {
                out.created = islands.createIsland(EXTRA.create, { type: 'static', brain: BRAIN });
            }
            const manifest = await islands.getManifest();
            out.manifestKeys = Object.keys(manifest.islands).sort();
            out.availableKeys = islands.getAvailable().map(a => a.key).sort();
            out.getIslandAlpha = !!islands.getIsland('alphaonly');
            out.getIslandBeta = !!islands.getIsland('betaonly');
            out.triggers = islands.findTriggers('alphaonly betaonly sharedone');
            let loadedBeta = 'n/a';
            try { const v = await islands.load('betaonly'); loadedBeta = v === null ? null : (v && v.name) || 'object'; }
            catch (e) { loadedBeta = 'ERR:' + ((e && e.code) || (e && e.message)); }
            out.loadedBeta = loadedBeta;
            const st = await islands.status('betaonly');
            out.statusBetaExists = !!(st && st.exists);
            const badge = islands.Islands ? new islands.Islands().getStatus() : null;
            out.statusCount = badge ? badge.count : null;
            const persisted = JSON.parse(fs.readFileSync(path.join(TMP, 'models', 'private', 'islands.json'), 'utf8'));
            out.persistedRows = Object.keys(persisted.islands).sort();
            out.persistedAlphaScope = persisted.islands.alphaonly ? persisted.islands.alphaonly.brain : null;
            console.log(JSON.stringify(out));
        })();
    `;
    const scriptFile = path.join(tmp, 'child-' + brain + '.js');
    fs.writeFileSync(scriptFile, script);
    const childEnv = Object.assign({}, process.env);
    delete childEnv.VANT_BRAIN;
    const r = spawnSync(process.execPath, [scriptFile], {
        cwd: tmp,
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        env: childEnv
    });
    // The module prints async [INFO] [BRAIN PIPELINE] lines on stdout AFTER the
    // verdict, so "last line" is not the verdict: take the last line that parses
    // as a verdict-shaped object.
    let verdict = null;
    for (const line of String(r.stdout || '').split('\n')) {
        const s = line.trim();
        if (!s.startsWith('{')) continue;
        try {
            const obj = JSON.parse(s);
            if (obj && (obj.brain || obj.error)) verdict = obj;
        } catch (e) { /* an INFO/JSON-hybrid line: skip */ }
    }
    if (verdict) return verdict;
    return {
        error: 'child produced no verdict',
        status: r.status,
        signal: r.signal,
        stdout: String(r.stdout || '').slice(-400),
        stderr: String(r.stderr || '').slice(0, 500)
    };
}

const alpha = runChild(TREES.alpha, 'alpha');
const beta = runChild(TREES.beta, 'beta');

check('R36-I1 brain alpha sees its own and the shared island, never beta\'s', () => {
    assert.ok(!alpha.error, 'alpha child failed: ' + JSON.stringify(alpha).slice(0, 400));
    assert.ok(alpha.manifestKeys.includes('alphaonly'), 'alpha cannot see its own island: ' + JSON.stringify(alpha.manifestKeys));
    assert.ok(!alpha.manifestKeys.includes('betaonly'), 'alpha sees beta\'s scoped island: ' + JSON.stringify(alpha.manifestKeys));
    assert.ok(alpha.availableKeys.includes('sharedone'), 'alpha lost the shared island');
    assert.ok(!alpha.availableKeys.includes('betaonly'), 'getAvailable() leaked beta\'s island to alpha');
});

check('R36-I2 brain beta sees its own and the shared island, never alpha\'s', () => {
    assert.ok(!beta.error, 'beta child failed: ' + JSON.stringify(beta).slice(0, 400));
    assert.ok(beta.manifestKeys.includes('betaonly'), 'beta cannot see its own island');
    assert.ok(!beta.manifestKeys.includes('alphaonly'), 'beta sees alpha\'s scoped island: ' + JSON.stringify(beta.manifestKeys));
    assert.ok(beta.availableKeys.includes('sharedone'), 'beta lost the shared island');
});

check('R36-I3 an invisible island is ABSENT, not a named refusal', () => {
    assert.strictEqual(alpha.getIslandBeta, false, 'getIsland(betaonly) answered a definition to alpha');
    assert.strictEqual(alpha.getIslandAlpha, true, 'alpha lost getIsland(alphaonly)');
    assert.ok(!alpha.triggers.includes('betaonly'), 'findTriggers matched beta\'s island for alpha: ' + JSON.stringify(alpha.triggers));
    assert.ok(alpha.triggers.includes('alphaonly'), 'findTriggers lost alpha\'s own island');
    assert.strictEqual(alpha.loadedBeta, null,
        'load(betaonly) under alpha answered ' + JSON.stringify(alpha.loadedBeta));
    assert.strictEqual(alpha.statusBetaExists, false, 'status(betaonly) claims it exists for alpha');
    // and the badge count is the visible set, not the whole registry
    assert.ok(Number.isInteger(alpha.statusCount) && alpha.statusCount === alpha.availableKeys.length,
        'Islands status count (' + alpha.statusCount + ') is not the visible set (' + alpha.availableKeys.length + ')');
});

check('R36-I4 a scoped create is recorded and invisible to the other brain', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r36island-c-'));
    fs.mkdirSync(path.join(tmp, 'models', 'private', 'alpha'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'models', 'private', 'beta'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'models', 'private', 'islands.json'), JSON.stringify(MANIFEST, null, 2));
    const made = runChild(tmp, 'alpha', { create: 'alphaown' });
    assert.ok(!made.error, 'create child failed: ' + JSON.stringify(made).slice(0, 400));
    assert.ok(made.created && made.created.brain === 'alpha',
        'createIsland did not record the scope: ' + JSON.stringify(made.created));
    assert.ok(made.persistedRows.includes('alphaown'), 'the scoped island was not persisted');
    const other = runChild(tmp, 'beta');
    assert.ok(!other.error, 'beta child failed: ' + JSON.stringify(other).slice(0, 400));
    assert.ok(!other.manifestKeys.includes('alphaown'),
        'beta sees an island alpha created for itself: ' + JSON.stringify(other.manifestKeys));
    assert.ok(!other.availableKeys.includes('alphaown'), 'beta sees alpha\'s created island in getAvailable()');
});

check('R36-I5 CONTROL: shared + defaults visible to both, reads never rewrite the manifest', () => {
    for (const out of [alpha, beta]) {
        assert.ok(!out.error, 'a child failed: ' + JSON.stringify(out).slice(0, 300));
        assert.ok(out.manifestKeys.includes('sharedone'), 'a brain lost the shared island');
        assert.ok(out.manifestKeys.includes('identity'),
            'a brain lost a DEFAULT island (identity): ' + JSON.stringify(out.manifestKeys));
    }
    assert.strictEqual(alpha.persistedAlphaScope, 'alpha',
        'a read dropped the scope from alpha\'s persisted row: ' + JSON.stringify(alpha.persistedAlphaScope));
    assert.ok(alpha.persistedRows.includes('betaonly'),
        'a read DELETED beta\'s row from the shared manifest: ' + JSON.stringify(alpha.persistedRows));
    assert.deepStrictEqual(alpha.persistedRows, beta.persistedRows,
        'the two brains persisted different manifests after read-only runs');
});

for (const tmp of Object.values(TREES)) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
