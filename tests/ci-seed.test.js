#!/usr/bin/env node
/**
 * `ci.js --seed` is the wall's PRECONDITION, not a gate.
 *
 * The sweep's fresh-install pins read on-disk state a booted tree has
 * (`models/state.json`, the brain state dir, the layout marker). Before this
 * pass every shard job paid the whole smoke batch (~19.5s) for that side
 * effect alone; `--seed` runs only the bins that CREATE the state (measured:
 * 10 of them; `snapshot` was removed because it rewrote the tracked boot
 * stone, a backup operation, not precondition state - see S5). The full batch
 * still runs on every push in `ci` (node 22) and `ceiling` (node 24), and in
 * `floor` on the oldest node.
 *
 * The pins:
 *   S1 --seed runs the seed bins and NOTHING else (no lib tests, no other bin)
 *   S2 the seed leaves the state the wall reads (the precondition itself)
 *   S3 every SEED_BINS name exists in bin/ (the list cannot rot silently)
 *   S4 the workflow wires --seed into the shard lanes and keeps the full batch
 *      in the lanes that are the gate
 *   S5 a seed run does not rewrite the tracked boot stone (the artifact
 *      `bin/snapshot.js` used to overwrite on every shard)
 *
 * Run: node tests/ci-seed.test.js
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { BRAIN_SEGMENT_RE } = require('../lib/state-store');

const ROOT = path.resolve(__dirname, '..');
const CI = path.join(ROOT, 'tests', 'ci.js');
const WF = path.join(ROOT, '.github', 'workflows', 'test.yml');
const STONE = path.join(ROOT, 'models', 'public', 'vant', 'boot', 'axolotl-p_axolotl2026.svg');
// Captured at module load, BEFORE seedRun() is ever called.
const stoneBefore = fs.existsSync(STONE) ? fs.readFileSync(STONE) : null;

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        const r = fn();
        if (r === true) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${r || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

// The seed list is read from the shipped file, so the pins grade what runs.
const ciSource = fs.readFileSync(CI, 'utf8');
const seedBlock = ciSource.match(/const SEED_BINS = \[([\s\S]*?)\];/);
const SEED_BINS = seedBlock
    ? seedBlock[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean)
    : [];

let run = null;
function seedRun() {
    if (run) return run;
    const r = spawnSync(process.execPath, [CI, '--seed', '--json'], {
        cwd: ROOT, encoding: 'utf8', timeout: 180000,
        env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' }
    });
    run = { status: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
    return run;
}

console.log('🌱 CI SEED PINS\n');

test('S1 --seed runs the seed bins and nothing else', () => {
    const r = seedRun();
    if (r.status !== 0) return `--seed exited ${r.status}: ${r.err.slice(-200)}`;
    let doc;
    try { doc = JSON.parse(r.out); } catch (e) { return `--seed --json did not print JSON (${e.message})`; }
    const names = doc.tests.map((t) => t.name);
    const smoke = names.filter((n) => n.startsWith('smoke:')).map((n) => n.slice(6));
    // Only the preflight (`node:`/`file:`/`syntax:`) and the seed's own smoke
    // rows are allowed. A library test records `<category>:<lib>` (unit,
    // security, ...), so anything else means the gate ran too.
    const stray = names.filter((n) => !/^(node:|file:|syntax:|smoke:)/.test(n));
    if (stray.length) return `--seed ran ${stray.length} non-seed checks (e.g. ${stray.slice(0, 3).join(', ')})`;
    if (smoke.length !== SEED_BINS.length) return `--seed ran ${smoke.length} bins, the list has ${SEED_BINS.length}`;
    const extra = smoke.filter((b) => !SEED_BINS.includes(b));
    const missing = SEED_BINS.filter((b) => !smoke.includes(b));
    if (extra.length) return `--seed ran bins outside the list: ${extra.join(', ')}`;
    if (missing.length) return `--seed skipped listed bins: ${missing.join(', ')}`;
    if (doc.failed !== 0) return `${doc.failed} seed checks failed`;
    return true;
});

test('S2 the seed leaves the state the wall reads', () => {
    if (seedRun().status !== 0) return 'the seed run failed, so its state proves nothing';
    // The fresh-install default is 'vant', but a workspace with a stacked
    // active brain seeds that brain instead. Grade the active brain the wall
    // will read rather than assuming the default name.
    let active = 'vant';
    try {
        const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'models', 'state.json'), 'utf8'));
        if (typeof state.currentBrain === 'string' && BRAIN_SEGMENT_RE.test(state.currentBrain)) {
            active = state.currentBrain;
        }
    } catch (e) { /* keep the fresh-install default */ }
    const needed = [
        path.join(ROOT, 'models', 'state.json'),
        path.join(ROOT, 'models', 'private', '.layout-version.json'),
        path.join(ROOT, 'models', 'private', active, '.state.json')
    ];
    const gone = needed.filter((p) => !fs.existsSync(p));
    if (gone.length) return `the seed did not create: ${gone.map((p) => path.relative(ROOT, p)).join(', ')}`;
    const stateDir = path.join(ROOT, 'models', 'private', active, 'state');
    if (!fs.existsSync(stateDir) || fs.readdirSync(stateDir).length === 0) {
        return 'the seed did not populate the brain state dir';
    }
    return true;
});

test('S3 every SEED_BINS name exists in bin/', () => {
    if (SEED_BINS.length < 5) return `SEED_BINS is empty or unreadable (${SEED_BINS.length})`;
    const bins = fs.readdirSync(path.join(ROOT, 'bin'))
        .filter((f) => f.endsWith('.js')).map((f) => f.replace(/\.js$/, ''));
    const gone = SEED_BINS.filter((b) => !bins.includes(b));
    if (gone.length) return `listed but absent from bin/: ${gone.join(', ')}`;
    // The wall's state producers are the reason the list exists; a list that
    // dropped them would still pass the shape check above.
    for (const must of ['boot', 'init', 'qc']) {
        if (!SEED_BINS.includes(must)) return `${must} (a state producer) is not in SEED_BINS`;
    }
    return true;
});

test('S4 the workflow seeds the shard lanes and keeps the full batch where it gates', () => {
    const wf = fs.readFileSync(WF, 'utf8');
    const jobBlock = (name) => {
        const at = wf.indexOf(`\n  ${name}:`);
        if (at < 0) return '';
        const rest = wf.slice(at + 1);
        const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\s*\n/);
        return next >= 0 ? rest.slice(0, next) : rest;
    };
    const sweeps = jobBlock('sweep');
    const ceilingWall = jobBlock('ceiling-wall');
    if (!/run: node tests\/ci\.js --seed\b/.test(sweeps)) return 'the sweep lane does not seed with --seed';
    if (!/run: node tests\/ci\.js --seed\b/.test(ceilingWall)) return 'the ceiling-wall lane does not seed with --seed';
    for (const gate of ['ci', 'ceiling', 'floor']) {
        const block = jobBlock(gate);
        if (!/node tests\/ci\.js(?!\s*--seed)\s*$/m.test(block)) {
            return `the ${gate} lane no longer runs the full smoke batch`;
        }
    }
    return true;
});

test('S5 a seed run does not rewrite the tracked boot stone', () => {
    if (!stoneBefore) return 'the tracked boot stone is absent, so the pin grades nothing';
    if (seedRun().status !== 0) return 'the seed run failed, so the stone proves nothing';
    if (!fs.existsSync(STONE)) return 'the seed deleted the tracked boot stone';
    const after = fs.readFileSync(STONE);
    if (Buffer.compare(stoneBefore, after) !== 0) {
        return 'the seed rewrote models/public/vant/boot/axolotl-p_axolotl2026.svg (a tracked artifact) - a seed must not take a snapshot';
    }
    return true;
});

console.log(`\n=== ci-seed: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed === 0 ? 0 : 1);
