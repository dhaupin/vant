#!/usr/bin/env node
/**
 * First-run onboarding pins (issue #431 lane: "make the first five minutes
 * work for a person and for an agent").
 *
 * Four surfaces a new install hits, each pinned in BOTH directions:
 *
 *   1. `vant init` with no terminal. A piped or redirected stdin has no TTY to
 *      answer on, so readline resolved every prompt as EOF: the wizard printed
 *      one question and exited 0 having written NOTHING. It now runs the --yes
 *      defaults and says so. The control case (`vant init --yes`) must keep
 *      working, and the interactive branch must still exist for a real TTY.
 *   2. Discoverability. The bare `vant` banner and `vant help` must name the
 *      two commands a first-run needs (init, qc); neither was listed before.
 *   3. The untouched-sandbox advisory. config and storage both consult the same
 *      stub, so a scope-keyed latch printed the identical sentence twice on
 *      every command. One message = one line; a DIFFERENT message still warns.
 *   4. First-run brain integrity. health anchors a baseline on the first run,
 *      then the install keeps writing, so the next command reported DIVERGED
 *      (with a re-anchor recipe) for changes the install itself made. A lone
 *      bootstrap anchor now re-anchors with a first-run notice; once a second
 *      anchor exists the baseline is a real defense line and divergence is
 *      still a FAIL.
 *
 * Run: node tests/onboard-first-run.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        const err = fn();
        if (err) throw err;
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function run(bin, args, opts = {}) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd: opts.cwd || ROOT,
        encoding: 'utf8',
        timeout: opts.timeout || 90000,
        // stdin 'ignore' = no terminal, the agent/pipe posture under test.
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(opts.env || {}) }
    });
    return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function tmpdir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// ---------------------------------------------------------------- 1. init ---

test('init with no terminal runs the --yes defaults and writes config.ini + .env', () => {
    const dir = tmpdir('vant-init-notty-');
    const r = run('init.js', [], { cwd: dir });
    assert(r.code === 0, `exit ${r.code}`);
    assert(fs.existsSync(path.join(dir, 'config.ini')), 'config.ini not written');
    assert(fs.existsSync(path.join(dir, '.env')), '.env not written');
    assert(/no terminal detected/i.test(r.out), 'did not say it fell back to the defaults');
    assert(/init summary/.test(r.out), 'no summary printed');
});

test('init --yes still runs the same steps (control)', () => {
    const dir = tmpdir('vant-init-yes-');
    const r = run('init.js', ['--yes'], { cwd: dir });
    assert(r.code === 0, `exit ${r.code}`);
    assert(fs.existsSync(path.join(dir, 'config.ini')), 'config.ini not written');
    assert(/init summary/.test(r.out), 'no summary printed');
});

test('init keeps an existing config.ini (rerun is not destructive)', () => {
    const dir = tmpdir('vant-init-rerun-');
    fs.writeFileSync(path.join(dir, 'config.ini'), 'GITHUB_REPO=mine/repo\n');
    const r = run('init.js', [], { cwd: dir });
    assert(r.code === 0, `exit ${r.code}`);
    assert(/exists — kept/.test(r.out), 'did not report keeping the file');
    assert(fs.readFileSync(path.join(dir, 'config.ini'), 'utf8').includes('mine/repo'), 'config.ini was overwritten');
});

// ------------------------------------------------------- 2. discoverability ---

test('the bare vant banner names init and qc under "Start here"', () => {
    const r = run('vant.js', [], { timeout: 60000 });
    const start = r.out.slice(r.out.indexOf('Start here:'), r.out.indexOf('Core:'));
    assert(start.length > 0, 'no "Start here" block');
    assert(/vant init/.test(start), 'init missing from Start here');
    assert(/vant qc/.test(start), 'qc missing from Start here');
});

test('vant help lists init and qc as commands', () => {
    const r = run('help.js', [], { timeout: 60000 });
    assert(/^\s+init\s/m.test(r.out), 'init missing from help');
    assert(/^\s+qc\s/m.test(r.out), 'qc missing from help');
});

// ------------------------------------------------- 3. advisory deduplication ---

test('vant help <cmd> opens with ONE advisory, not two', () => {
    // The help/api/mcp delegations spawned without VANT_GATE_QUIET, so the
    // parent's dispatch read and the child's own read each printed it.
    const r = run('vant.js', ['help', 'init'], { timeout: 60000, env: { VANT_GATE_QUIET: '' } });
    const lines = r.out.split('\n').filter((l) => /Sandbox not configured/.test(l));
    assert(lines.length === 1, `expected 1 advisory line, got ${lines.length}: ${JSON.stringify(lines)}`);
    assert(/Command: vant init/.test(r.out), 'the specific help did not render');
});

test('the untouched-sandbox advisory prints once for the same message, twice for two', () => {
    // In a child so the per-process latch starts empty and the untouched stub
    // is the real one (this test must not depend on the parent's posture).
    const script = `
        const gate = require(${JSON.stringify(path.join(ROOT, 'lib', 'gate.js'))});
        const lines = [];
        const orig = console.warn;
        console.warn = (m) => lines.push(String(m));
        gate.checkCapability('canRead', { scope: 'config' });
        gate.checkCapability('canWrite', { scope: 'storage' });
        gate.checkCapability('canRead', { scope: 'other', sandbox: { can: () => true } });
        console.warn = orig;
        console.log(JSON.stringify(lines));
    `;
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000,
        env: { ...process.env, VANT_GATE_QUIET: '', VANT_GATE_STRICT: '0' }
    });
    assert(r.status === 0, `child exit ${r.status}: ${r.stderr}`);
    const lines = JSON.parse((r.stdout || '').trim().split('\n').pop());
    const advisories = lines.filter((l) => /Sandbox not configured/.test(l));
    assert(advisories.length === 1, `expected 1 advisory line, got ${advisories.length}: ${JSON.stringify(advisories)}`);
});

// ------------------------------------------------- 3b. sync refusal names the gap ---

test('an unconfigured sync names WHICH setting is missing, and exits 1', () => {
    const dir = tmpdir('vant-sync-unconfigured-');
    const r = run('sync.js', ['--push', 'first'], {
        cwd: dir, timeout: 60000, env: { GITHUB_TOKEN: '', VANT_GITHUB_TOKEN: '' }
    });
    assert(r.code === 1, `exit ${r.code}`);
    assert(/GITHUB_REPO/.test(r.out), 'GITHUB_REPO not named');
    assert(/GITHUB_TOKEN/.test(r.out), 'GITHUB_TOKEN not named');
    assert(/vant init/.test(r.out), 'the remedy does not point at vant init');
});

// ----------------------------------------------- 4. first-run brain integrity ---

/** A throwaway brain tree: one content file, plus the anchor ledger health writes. */
function brainFixture() {
    const dir = tmpdir('vant-brain-firstrun-');
    fs.writeFileSync(path.join(dir, 'identity.md'), '# identity\nfirst\n');
    return dir;
}

function healthOut(brainDir) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'health.js')], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'],
        // (issue #451) health resolves through the libraries' order, so an
        // ambient VANT_BRAIN (the sweep harness injects one into every suite)
        // outranks this legacy path escape. Clear it: the pin is about
        // measuring the SEEDED fixture tree, not the run's scratch brain.
        env: { ...process.env, MODEL_PATH: brainDir, VANT_BRAIN: '', VANT_GATE_QUIET: '1' }
    });
    return `${r.stdout || ''}${r.stderr || ''}`;
}

function integrityBlock(out) {
    const i = out.indexOf('Brain integrity');
    assert(i >= 0, 'no integrity block in health output');
    const rest = out.slice(i);
    const end = rest.indexOf('Backup staleness');
    return end > 0 ? rest.slice(0, end) : rest;
}

test('health anchors a baseline on the first run instead of failing', () => {
    const brain = brainFixture();
    const block = integrityBlock(healthOut(brain));
    assert(/baseline anchored/.test(block), `first run did not anchor a baseline:\n${block}`);
    assert(!/DIVERGED/.test(block), 'first run reported DIVERGED');
});

test('init leaves a baseline, so the next health run is not DIVERGED', () => {
    // `vant init` writes brain content (models/private/<brain>/config.json).
    // (health-no-write lane) The FIRST run used to anchor on a bare dir and mint
    // models/private/<brain> while anchoring, so health wrote the very brain it
    // then graded. Anchoring now needs a report with no failing row: a bare dir
    // gets the named FAIL, writes nothing and leaves no anchor, and `vant init`
    // is what leaves the baseline. The invariant is unchanged - the install's
    // own bootstrap must not open the next run as DIVERGED.
    const home = tmpdir('vant-init-home-');
    const dir = tmpdir('vant-init-run-');
    const brainName = 'init-baseline-' + process.pid;
    const env = { ...process.env, HOME: home, VANT_BRAIN: brainName, VANT_GATE_QUIET: '1' };
    delete env.MODEL_PATH;

    const first = run('health.js', [], { cwd: dir, env, timeout: 120000 });
    assert(/Health: FAIL/.test(first.out), `a bare dir should FAIL health:\n${first.out.slice(-400)}`);
    assert(!/baseline anchored/.test(first.out), `a failing tree anchored a baseline:\n${first.out.slice(-400)}`);
    assert(!fs.existsSync(path.join(dir, 'models')), 'health minted the brain it then graded');

    const init = run('init.js', ['--yes'], { cwd: dir, env, timeout: 180000 });
    assert(init.code === 0, `init exited ${init.code}:\n${init.out.slice(-600)}`);

    const after = run('health.js', [], { cwd: dir, env, timeout: 120000 });
    const block = integrityBlock(after.out);
    assert(!/DIVERGED/.test(block), `init left the brain diverged from its baseline:\n${block}`);
    assert(/verified against last anchor|baseline anchored/.test(block),
        `expected a verified (or freshly anchored) baseline after init:\n${block}`);
    fs.rmSync(path.join(dir, 'models'), { recursive: true, force: true });
});

test('tampering right after the first anchor is still a FAIL (the crashtest invariant)', () => {
    const brain = brainFixture();
    healthOut(brain);                                                   // anchor 1: health's first
    fs.writeFileSync(path.join(brain, 'identity.md'), '# identity\nTAMPERED\n');
    const block = integrityBlock(healthOut(brain));
    assert(/DIVERGED from last anchor/.test(block), `tampering was not reported:\n${block}`);
    assert(/re-anchor/.test(block), 'no re-anchor recipe on a real divergence');
    assert(!/first-run/.test(block), 'a tamper was excused as a first-run bootstrap');
});

console.log(`\n=== onboard-first-run: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed === 0 ? 0 : 1);
