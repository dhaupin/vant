#!/usr/bin/env node
/**
 * Audit round 30 pins - `vant lock` as an authorization lease.
 *
 * Each pin drives the REAL door (`bin/vant.js lock ...`) as a child process in
 * a throwaway tree, so both the verdict AND the exit code are graded.
 *
 *   L1  every invocation used the constant agent 'brain', so VANT_AGENT_ID was
 *       ignored, a second acquire "refreshed" the first, and the door could not
 *       report contention at all. Two identities must now contend.
 *   L2  a refused acquire and an absent release printed a ✗ and exited 0, so
 *       `vant lock acquire && write` wrote with no lease. Both must be rc != 0.
 *   L3  the release token was ONE repo-root 0644 file, so a second brain's
 *       acquire clobbered the first's and its release was denied. Tokens are
 *       per brain, 0600, and each brain can release its own lease.
 *   L4  CONTROL: --help is rc 0, a normal acquire -> status -> release is rc 0,
 *       and the door never writes the legacy install-wide token file.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round30-lockcli.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r30lock-'));
const MODELS = path.join(TMP, 'models');
// lib/brain-lock.js anchors its store at path.join(getBrainPath(), '..'), and
// getBrainPath() answers models/private/<brain> — so the lease (and the token
// record beside it) live in models/private/.locks, not models/.locks.
const LOCK_DIR = path.join(MODELS, 'private', '.locks');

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

function assert(cond, msg) { if (!cond) throw new Error(msg); }

// Throwaway tree: two brains plus a state pointer, so nothing here can touch
// the repo's models/ (the child's cwd anchors the stores).
for (const b of ['alpha', 'beta', 'gamma', 'delta']) {
    fs.mkdirSync(path.join(MODELS, 'private', b), { recursive: true });
}
fs.writeFileSync(path.join(MODELS, 'state.json'),
    JSON.stringify({ stack: ['alpha'], currentBrain: 'alpha' }, null, 2));

function run(argv, { brain = 'alpha', agent = 'agent-pin' } = {}) {
    const env = { ...process.env, VANT_BRAIN: brain, VANT_AGENT_ID: agent, VANT_GATE_QUIET: '1' };
    delete env.VANT_REPO_ROOT;
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'lock', ...argv], {
        cwd: TMP,
        encoding: 'utf8',
        timeout: 90000,
        env
    });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), signal: r.signal };
}

function tokenFiles() {
    let names = [];
    try { names = fs.readdirSync(LOCK_DIR); } catch (e) { return []; }
    return names
        .filter((n) => n.startsWith('.lock-token-'))
        .map((n) => path.join(LOCK_DIR, n));
}

check('L1 two identities contend: the second acquire is refused', () => {
    const first = run(['acquire'], { brain: 'alpha', agent: 'hodler' });
    assert(first.code === 0, 'first acquire failed (rc ' + first.code + '): ' + first.out.slice(0, 300));
    const second = run(['acquire'], { brain: 'alpha', agent: 'other-agent' });
    assert(second.code !== 0,
        'a SECOND identity acquired the lease the first holds (rc ' + second.code + '): ' +
        second.out.slice(0, 300));
    assert(/Could not acquire/i.test(second.out),
        'the refusal does not say it could not acquire: ' + second.out.slice(0, 300));
    assert(/held/i.test(second.out) || /hodler/.test(second.out),
        'the refusal does not name contention or the holder: ' + second.out.slice(0, 300));
});

check('L2 a refused acquire and an absent release both exit non-zero', () => {
    // alpha is held by hodler from L1.
    const denied = run(['acquire'], { brain: 'alpha', agent: 'third-agent' });
    assert(denied.code !== 0, 'a refused acquire exited 0: ' + denied.out.slice(0, 200));
    const nothing = run(['release'], { brain: 'gamma', agent: 'third-agent' });
    assert(nothing.code !== 0,
        'releasing with no lease held exited 0: ' + nothing.out.slice(0, 200));
    assert(/No lock to release/i.test(nothing.out),
        'the absent release did not say why: ' + nothing.out.slice(0, 200));
});

check('L3 each brain keeps its own 0600 token and can release its own lease', () => {
    // alpha is already held (hodler). A different brain must acquire cleanly.
    const beta = run(['acquire'], { brain: 'beta', agent: 'beta-agent' });
    assert(beta.code === 0, 'beta acquire clobbered/failed (rc ' + beta.code + '): ' + beta.out.slice(0, 300));

    const files = tokenFiles();
    const alphaFile = path.join(LOCK_DIR, '.lock-token-alpha');
    const betaFile = path.join(LOCK_DIR, '.lock-token-beta');
    assert(fs.existsSync(alphaFile), 'no alpha token record: ' + JSON.stringify(files));
    assert(fs.existsSync(betaFile), 'no beta token record: ' + JSON.stringify(files));
    assert(fs.readFileSync(alphaFile, 'utf8') !== fs.readFileSync(betaFile, 'utf8'),
        'the two brains share one token record');
    for (const f of [alphaFile, betaFile]) {
        const mode = fs.statSync(f).mode & 0o777;
        assert(mode === 0o600, 'token record ' + path.basename(f) + ' is mode 0' + mode.toString(8) +
            ', expected 0600');
    }

    // Releasing alpha must succeed using the identity that acquired it, even
    // though this invocation is a different process (and beta's token exists).
    const relAlpha = run(['release'], { brain: 'alpha', agent: 'someone-else' });
    assert(relAlpha.code === 0, 'alpha release failed (rc ' + relAlpha.code + '): ' + relAlpha.out.slice(0, 300));
    const alphaStatus = run(['status'], { brain: 'alpha' });
    assert(/No lock held/.test(alphaStatus.out),
        'alpha still shows a lease after release: ' + alphaStatus.out.slice(0, 300));

    // ...and beta's lease survived the whole exchange.
    const betaStatus = run(['status'], { brain: 'beta' });
    assert(/Agent:\s*beta-agent/.test(betaStatus.out),
        'beta lost its lease: ' + betaStatus.out.slice(0, 300));
    const relBeta = run(['release'], { brain: 'beta', agent: 'beta-agent' });
    assert(relBeta.code === 0, 'beta release failed (rc ' + relBeta.code + '): ' + relBeta.out.slice(0, 300));
});

check('L4 CONTROL: --help rc 0, acquire/status/release rc 0, no legacy root token', () => {
    const help = run(['--help'], { brain: 'delta' });
    assert(help.code === 0, '--help exited ' + help.code);
    assert(/Vant Brain Lock Management/.test(help.out), '--help printed no usage');

    const acq = run(['acquire'], { brain: 'delta', agent: 'delta-agent' });
    assert(acq.code === 0, 'delta acquire failed: ' + acq.out.slice(0, 300));
    const st = run(['status'], { brain: 'delta' });
    assert(st.code === 0, 'delta status exited ' + st.code);
    assert(/Agent:\s*delta-agent/.test(st.out), 'status did not name the holder: ' + st.out.slice(0, 300));
    const rel = run(['release'], { brain: 'delta', agent: 'delta-agent' });
    assert(rel.code === 0, 'delta release failed: ' + rel.out.slice(0, 300));
    assert(/Lock released/.test(rel.out), 'release did not confirm: ' + rel.out.slice(0, 300));

    assert(!fs.existsSync(path.join(ROOT, '.lock-brain-token')),
        'the CLI wrote the legacy install-wide token file at the repo root');
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
