#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
const BRAIN = require('./scratch-brain').scratchBrain('rb-snapshot-scope');

/**
 * A bare `vant snapshot` sealed EVERY brain in the tree into one stone, filed
 * under a single brain's boot dir - `models/public/<brain>/boot/`, which is the
 * TRACKED OS template with a publicly-known password.
 *
 * The smoke battery runs every bin, so one `node tests/ci.js` on a developer's
 * machine sealed 23 brains (memory, escrow books, 16 msg conversations) into a
 * tracked file that the next `git add -A` shipped. The stone committed to this
 * repo decodes to "Brains: 20" - the leak is real and predates this pin.
 *
 * A stone filed under brain B now CONTAINS brain B, the same rule
 * `--brain X implies --brains X` already states; an unscoped capture must be
 * asked for (`--brains all`).
 *
 * Every case mints to `--output` under the suite's own temp dir, so the tracked
 * template is never touched.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SNAPSHOT = path.join(ROOT, 'bin', 'snapshot.js');
const INSPECT = path.join(ROOT, 'bin', 'horcrux.js');
const PW = 'scopepw';

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try { fn(); results.passed++; console.log(`  ✓ ${name}`); }
    catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}

// --output must stay inside the repo, so the stones land in the suite's own
// (gitignored) scratch brain rather than a tracked template dir.
const tmp = path.join(ROOT, 'models', 'private', String(BRAIN), 'tmp-space', 'shared');
fs.mkdirSync(tmp, { recursive: true });

function mint(file, extra = []) {
    return spawnSync(process.execPath, [SNAPSHOT, '--output', file, '--password', PW, ...extra], {
        cwd: ROOT, encoding: 'utf8', timeout: 180000,
        env: { ...process.env, VANT_GATE_QUIET: '1' }
    });
}

function brainCount(file) {
    const r = spawnSync(process.execPath, [INSPECT, 'inspect', file, PW], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000
    });
    const out = (r.stdout || '') + (r.stderr || '');
    const m = /Brains:\s*(\d+)/.exec(out);
    if (!m) throw new Error('inspect printed no brain count: ' + out.slice(0, 200));
    return Number(m[1]);
}

pin('S1 a bare snapshot captures only the brain it is filed under', () => {
    const stone = path.join(tmp, 'one.svg');
    const r = mint(stone);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + ((r.stderr || r.stdout || '')).slice(-200));
    const n = brainCount(stone);
    if (n !== 1) throw new Error(`the stone carries ${n} brains; a bare snapshot must carry the one it is filed under`);
});

pin('S2 the scope is printed, with the escape named', () => {
    const r = mint(path.join(tmp, 'msg.svg'));
    const out = (r.stdout || '') + (r.stderr || '');
    if (!/Payload scope:\s*only \w+/.test(out)) throw new Error('no scoped payload line: ' + out.slice(0, 200));
    if (!/--brains all/.test(out)) throw new Error('the unscoped escape is not named');
});

pin('S3 --brains all still captures every mind (the deliberate escape)', () => {
    const stone = path.join(tmp, 'all.svg');
    const r = mint(stone, ['--brains', 'all']);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + ((r.stderr || r.stdout || '')).slice(-200));
    const n = brainCount(stone);
    if (n < 2) throw new Error(`--brains all captured ${n} brain(s); the escape is broken`);
});

pin('S4 the smoke battery names snapshot as a tracked-tree writer', () => {
    // A battery run must not dirty a checkout; the skip is the receipt.
    const src = fs.readFileSync(path.join(ROOT, 'tests', 'ci.js'), 'utf8');
    const m = /const TRACKED_WRITE_BINS = \{([\s\S]*?)\};/.exec(src);
    if (!m) throw new Error('the battery has no TRACKED_WRITE_BINS table');
    if (!/snapshot:\s*'[^']{40,}'/.test(m[1])) throw new Error('snapshot is not named with a reason');
    if (!/TRACKED_WRITE_BINS\[bin\]/.test(src)) throw new Error('the table is never consulted');
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* scratch */ }

console.log(`\n=== snapshot payload scope: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed === 0 && results.passed > 0 ? 0 : 1);
