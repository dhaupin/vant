'use strict';
// Hermetic: every pin runs in a sandbox child (lib/brain anchors models/ at
// the cwd it is required from); the repo's own models/ tree is never touched.

/**
 * lib/context.js brain-scope pins.
 *
 *   1. build({ brain }) reads the REQUESTED brain's static files. The static
 *      layer used brain.getBrainPath() -- the CURRENT brain -- so a build for
 *      another brain (context_build MCP tool, buildStack, buildBrain) served
 *      the current brain's identity.md relabeled as the requested brain's.
 *
 * Run: node tests/context-brain-scope.test.js  (picked up by tests/run-all.js)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
let failures = 0;
function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `: ${detail}`}`);
}

/** Sandbox with two private brains (alpha current, beta not stacked). */
function makeRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-ctx-scope-'));
    for (const b of ['alpha', 'beta']) {
        fs.mkdirSync(path.join(root, 'models', 'private', b), { recursive: true });
        fs.writeFileSync(path.join(root, 'models', 'private', b, 'identity.md'), 'I am ' + b.toUpperCase());
    }
    fs.writeFileSync(path.join(root, 'models', 'state.json'),
        JSON.stringify({ stack: ['alpha'], currentBrain: 'alpha', currentBrainType: 'private' }));
    return root;
}

function runRoot(root, body) {
    return spawnSync(process.execPath, ['-e', body], {
        cwd: root,
        encoding: 'utf8',
        timeout: 60000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '' }),
    });
}

function lastJson(out) {
    const lines = String(out || '').split('\n').filter((l) => l.startsWith('{'));
    try { return JSON.parse(lines[lines.length - 1]); } catch (e) { return null; }
}

const LEAN = '{ includeTools: false, includeHistory: false, includeDynamic: false }';

// ---- 1: build({ brain }) serves the requested brain's static files ----
{
    const root = makeRoot();
    const r = runRoot(root, `
        const context = require(${JSON.stringify(path.join(REPO, 'lib', 'context.js'))});
        (async () => {
            const ctx = await context.build(Object.assign({ brain: 'beta' }, ${LEAN}));
            const id = ctx.layers.static.files.find((f) => f.name === 'identity.md');
            console.log(JSON.stringify({ brain: ctx.brain, identity: id ? id.content : null }));
        })().catch((e) => { console.log(JSON.stringify({ error: e.message })); });
    `);
    const out = lastJson(r.stdout);
    check('build({ brain: "beta" }) reads beta\'s identity, not the current brain\'s',
        out && out.brain === 'beta' && out.identity === 'I am BETA',
        JSON.stringify(out) + ' ' + String(r.stderr || '').slice(-200));
    fs.rmSync(root, { recursive: true, force: true });
}

// ---- 2: buildBrain() leaves the persisted stack as it found it ----
// pushBrain() persists the stack; the old finally called removeBrain() with
// NO name (a no-op), so an unstacked brain stayed on models/state.json.
{
    const root = makeRoot();
    const r = runRoot(root, `
        const fs = require('fs');
        const context = require(${JSON.stringify(path.join(REPO, 'lib', 'context.js'))});
        const brain = require(${JSON.stringify(path.join(REPO, 'lib', 'brain.js'))});
        (async () => {
            await context.buildBrain('beta', ${LEAN});
            await context.buildBrain('alpha', ${LEAN}); // already stacked: must stay
            await new Promise((res) => setTimeout(res, 200)); // let the stack save land
            const disk = JSON.parse(fs.readFileSync('models/state.json', 'utf8'));
            console.log(JSON.stringify({ mem: brain.getStack(), disk: disk.stack }));
        })().catch((e) => { console.log(JSON.stringify({ error: e.message })); });
    `);
    const out = lastJson(r.stdout);
    check('buildBrain() does not leave the built brain on the stack (memory + state.json)',
        out && JSON.stringify(out.mem) === '["alpha"]' && JSON.stringify(out.disk) === '["alpha"]',
        JSON.stringify(out) + ' ' + String(r.stderr || '').slice(-200));
    fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\ncontext-brain-scope: ${failures === 0 ? 'ALL PINS PASS' : `${failures} pin(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
