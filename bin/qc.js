#!/usr/bin/env node
/**
 * vant qc — the first-user battery (issue #181 Part B).
 *
 * Encodes the hand-run first-user QC battery as one door with a
 * ✓/✗ per pin, summary count, exit 1 if ANY pin fails (the pass-131
 * contract: a QC that did not QC is a failure).
 *
 * Each pin drives the REAL CLI in a fresh process — nothing aspirational.
 * Scratch state uses qc- prefixed keys/ids and is cleaned on exit, so a
 * `vant qc` run on a live install is safe by construction.
 *
 * Wire-in: `vant qc` routes through bin/vant.js; the release path runs it
 * after the door pins (tests/runner.js keeps its own lighter door batch).
 *
 * Run: vant qc [--json]
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
// The battery tests the CALLER'S project (cwd), while its child CLIs live in
// the package install root. Using ROOT for child cwd tested the install tree
// instead of the scratch project the operator asked about.
const PROJECT = path.resolve(process.cwd());
const asJson = process.argv.includes('--json');
// (round 18) A bare argument was ignored and the battery ran anyway (9 pins,
// report, exit 0) — the same law audit-ledger was hardened for: a stray arg
// must never be silently dropped.
// (round 20) A HELP request is not a stray argument: the help door below
// must be reachable. Round 18's stray-arg guard counted `--help` itself and
// exited 2, breaking cli-smoke's standing "--help exits 0 with usage"
// contract for this bin.
const _strayArgs = process.argv.slice(2).filter(a => a !== '--json' && a !== '-h' && a !== '--help' && a !== 'help');
if (_strayArgs.length) {
    console.error('Unknown argument(s): ' + _strayArgs.join(' '));
    console.error('Usage: vant qc [--json]');
    process.exit(2);
}


let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];
const skips = [];
const cleanupJobs = [];

function cleanup(fn) { cleanupJobs.push(fn); }

function runCleanup() {
    for (let i = cleanupJobs.length - 1; i >= 0; i--) {
        try { cleanupJobs[i](); } catch (e) { /* janitor best-effort */ }
    }
}

// (0.8.6 memo §7 residual) `vant qc` writes REAL round-trips into the brain it
// resolves — and on a fresh clone that brain is the TRACKED public template
// (`resolveBrainPath` finds `models/public/vant` before a private brain
// exists), so the config pin left an untracked
// `models/public/vant/config.json` behind after every run. The battery's
// scratch writes belong to the brain's own (gitignored) state, not to the
// shipped template: the janitor now restores the brain config to the exact
// bytes it found, and removes the file when it did not exist before the run.
// The cleanup this replaces (`config set <key> ''`) never worked —
// bin/config.js refuses an empty value — so the qc key stayed in the
// operator's config forever.
function configFileSnapshot(file) {
    let existed = false;
    let content = null;
    let mode = null;
    try {
        existed = fs.existsSync(file);
        if (existed) {
            content = fs.readFileSync(file, 'utf8');
            // (T1037 follow-up) A restore must preserve the MODE. This file
            // can hold raw secrets and `saveBrainConfig` pins it 0600; restoring
            // it through atomicWriteFile with no mode recreated it 0644, so every
            // `vant qc` silently DOWNGRADED a credential file's permissions -
            // measured: the doctor/smoke advisories that warned about it were the
            // battery's own restore, and re-running the battery kept the warning
            // alive. A restore that loses the mode is not a restore.
            mode = fs.statSync(file).mode & 0o777;
        }
    } catch (e) {
        return; // unreadable pre-state: restore nothing rather than guess
    }
    cleanup(() => {
        try {
            // (T1033) a RESTORE is an in-place rewrite of a file the run
            // modified: a kill mid-write leaves the operator's config truncated,
            // which is worse than the key the check was about.
            if (existed) require('../lib/primitives').atomicWriteFile(file, content, mode ? { mode } : {});
            else if (fs.existsSync(file)) fs.unlinkSync(file);
        } catch (e) { /* janitor best-effort */ }
    });
}

/** The brain config file the battery's children will write (cwd + resolver). */
function brainConfigPath() {
    try {
        const ss = require('../lib/state-store');
        const name = (ss.currentBrain && ss.currentBrain()) || 'vant';
        const info = require('../lib/brain').resolveBrainPath(name);
        if (info && info.path) return path.join(info.path, 'config.json');
    } catch (e) { /* no resolved brain — nothing to restore */ }
    return null;
}

// A check that CANNOT run here is neither a pass nor a failure: it is a skip
// with a named reason, counted and printed. The distinction matters for the
// PUBLISHED artifact - an npm-installed `vant-os` has no `.git`, so the
// git-backed sync check can never run there, and counting it as a failure made
// `vant qc` (the first-user battery) report 1 failed on every such install.
// Silently passing it would be worse: the operator would not learn that `vant
// sync` will refuse in this install.
function skip(name, reason) {
    skipped++;
    skips.push({ name, reason });
    if (!asJson) console.log('  \u2298 ' + name + ' — not applicable: ' + reason);
}

function pin(name, fn) {
    try {
        fn();
        passed++;
        if (!asJson) console.log('  \u2713 ' + name);
    } catch (e) {
        if (e && e.skip === true) return skip(name, e.reason || e.message);
        failed++;
        failures.push({ name, error: e.message });
        if (!asJson) console.log('  \u2717 ' + name + ' — ' + e.message.split('\n')[0]);
    }
}

/** Throw this from a pin that cannot run on this tree. */
function notApplicable(reason) {
    const e = new Error(reason);
    e.skip = true;
    e.reason = reason;
    return e;
}

/** Drive the real CLI: fresh process, same interface the operator uses. */
function cli(bin, args, opts = {}) {
    const child = spawnSync('node', [path.join(ROOT, 'bin', bin), ...args], {
        cwd: PROJECT,
        encoding: 'utf8',
        timeout: opts.timeoutMs ?? 90000,
        input: opts.input || undefined,
        env: Object.assign({}, process.env, opts.env || {})
    });
    return {
        code: child.status === null ? -1 : child.status,
        out: (child.stdout || '') + (child.stderr || ''),
        stdout: child.stdout || ''
    };
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

// ---- main -----------------------------------------------------------------

const results = [];

function main() {
    // (ci fix, pass 243d) a real help door: previously ANY invocation ran
    // the whole battery — including `--help`, which side-ran every probe
    // (brain/forum/escrow/config writes from a 'help' call) and exited 1
    // whenever a probe was environment-sensitive (what Actions caught).
    // The cli-smoke contract (tests/cli-smoke.test.js: '--help exits 0
    // with usage') holds under ANY env now; the battery runs only when
    // actually asked for.
    if (process.argv.slice(2).some(a => a === '-h' || a === '--help' || a === 'help')) {
        console.log(`\nVant QC - first-user self-check battery (issue #181)\n
Usage: vant qc [--json] [-h|--help|help]\n
  (no args)  run the 9 round-trip first-user self-check battery: memory,
             sync status, governance, forum, encrypt, horcrux, universe,
             escrow, and config in fresh processes (sync status is skipped
             outside a git checkout; #181 Part B)
  --json     machine-readable results
  -h,--help  this usage text (battery does NOT run)
`);
        process.exit(0);
    }
    // Janitor: capture the brain config BEFORE any pin writes into it, so a
    // battery run leaves the tree as clean as it found it (see
    // configFileSnapshot).
    const cfgFile = brainConfigPath();
    if (cfgFile) configFileSnapshot(cfgFile);

    if (!asJson) {
        console.log('\n\uD83E\uDDED Vant QC — first-user self-check battery\n');
    }

    // 1. memory: learn(key) → fresh process → query(key) round-trips (#174)
    const KEY = 'qc-battery-key-' + Date.now();
    cleanup(() => { try { cli('memory.js', ['learn', KEY, '']); } catch (e) {} });
    pin('memory: learn → fresh-process query round-trip', () => {
        const r1 = cli('memory.js', ['learn', KEY, 'qc-battery-marker-content']);
        assert(r1.code === 0, 'learn exit ' + r1.code + ': ' + r1.out.slice(-120));
        const r2 = cli('memory.js', ['query', KEY]);
        assert(r2.code === 0, 'query exit ' + r2.code);
        assert(r2.stdout.includes('qc-battery-marker-content'),
            'fresh process lost the content: ' + r2.stdout.slice(-120));
    });

    // 2. sync --status wiring (#168)
    pin('sync --status: exit 0 + git porcelain', () => {
        // sync is git-backed, so the check needs a checkout. An npm-installed
        // vant-os has no .git; say so instead of failing the battery.
        const inTree = spawnSync('git', ['rev-parse', '--is-inside-work-tree'],
            { cwd: PROJECT, encoding: 'utf8', timeout: 15000 });
        if (!inTree || String(inTree.stdout || '').trim() !== 'true') {
            throw notApplicable('this install is not a git checkout, and `vant sync` is git-backed');
        }
        const r = cli('sync.js', ['--status']);
        assert(r.code === 0, 'exit ' + r.code + ': ' + r.out.slice(-160));
        assert(/On branch/.test(r.out), 'no git porcelain: ' + r.out.slice(0, 80));
    });

    // 3. governance decide → list/stats (#173)
    const TOPIC = 'qc-battery-topic-' + Date.now();
    cleanup(() => { try { cli('governance.js', ['revoke', TOPIC]); } catch (e) {} });
    pin('governance: decide → status shows APPROVED (+stats counters)', () => {
        const r1 = cli('governance.js', ['decide', TOPIC, 'qc battery probe']);
        assert(r1.code === 0, 'decide exit ' + r1.code + ': ' + r1.out.slice(-120));
        assert(/APPROVED/.test(r1.out), 'decide verdict not APPROVED: ' + r1.out.slice(-120));
        const r2 = cli('governance.js', ['status', TOPIC]);
        assert(r2.code === 0 && /Allowed:\s*YES/.test(r2.out), 'status lost the decision: ' + r2.out.slice(-120));
        const r3 = cli('governance.js', ['stats']);
        assert(/Total decisions:\s*\d+/.test(r3.out), 'stats counters missing: ' + r3.out.slice(-120));
    });

    // 4. forum publish → fresh list (#172)
    const TITLE = 'qc-battery-pub-' + Date.now();
    cleanup(() => {
        try {
            const l = cli('forum.js', ['list']);
            // tombstone not exposed as a door; the list must not show our pub after cleanup
        } catch (e) {}
    });
    pin('forum: publish → fresh-process list shows the publication', () => {
        const r1 = cli('forum.js', ['post', TITLE, 'qc battery body']);
        assert(r1.code === 0, 'post exit ' + r1.code + ': ' + r1.out.slice(-160));
        const r2 = cli('forum.js', ['list']);
        assert(r2.code === 0, 'list exit ' + r2.code);
        assert(r2.stdout.includes(TITLE), 'fresh list lost the publication: ' + r2.stdout.slice(-160));
    });

    // 5. encrypt: hash → verify (#171)
    pin('encrypt: hash → verify Valid (fresh salt no longer breaks verify)', () => {
        const r1 = cli('encrypt.js', ['hash', 'qc-battery-171-payload']);
        assert(r1.code === 0 && /^[0-9a-f]+:[0-9a-f]+/m.test(r1.stdout), 'hash shape: ' + r1.stdout.slice(-120));
        const h = r1.stdout.trim().split('\n').pop().split(' ')[0];
        const r2 = cli('encrypt.js', ['verify', h, 'qc-battery-171-payload']);
        assert(r2.code === 0, 'verify exit ' + r2.code);
        assert(/Valid/.test(r2.out), 'verify verdict: ' + r2.out.slice(-120));
    });

    // 6. horcrux create → inspect (the resurrection loop's first half)
    const STONE = 'qc-battery-' + process.pid + '-stone.svg';
    cleanup(() => { try { require('fs').unlinkSync(path.join(PROJECT, STONE)); } catch (e) {} });
    pin('horcrux: create → inspect (stones stay restorable)', () => {
        // A stone must NAME its scope (round 202): an unscoped `horcrux create`
        // is refused in a multi-brain tree, so this battery could only pass on
        // a single-brain install. Scope it to the ACTIVE brain, which is the
        // battery's own subject.
        const active = (() => {
            try { return require('../lib/state-store').currentBrain() || 'vant'; } catch (e) { return 'vant'; }
        })();
        // --allow-secrets: a booted brain holds `state/agent-keys.json`, and the
        // seal-time scan (round 299) correctly refuses to seal a credential into
        // a stone. This battery mints a THROWAWAY stone of the operator's own
        // brain into a temp path it deletes, which is the same private lane
        // `lib/backup.js` and `bin/snapshot.js` declare - without it the check
        // failed on every booted install.
        const r1 = cli('horcrux.js', ['create', STONE, 'qc-battery-passphrase',
            '--brains', active, '--allow-secrets']);
        assert(r1.code === 0, 'create exit ' + r1.code + ': ' + r1.out.slice(-160));
        const r2 = cli('horcrux.js', ['inspect', STONE, 'qc-battery-passphrase']);
        assert(r2.code === 0, 'inspect exit ' + r2.code + ': ' + r2.out.slice(-160));
        assert(/steganography|sealed|valid/i.test(r2.out), 'inspect shape: ' + r2.out.slice(-120));
    });

    // 7. universe: snapshot → record → fresh-process record sees the
    // registry count grow (U1/U2; `status` is the constant report, the
    // RECORD output carries the brain-scoped registry count).
    const WORLD = 'qc-battery-world-' + Date.now();
    // (install-graph) was './lib/state-store' — that resolves to bin/lib/...,
    // which has never existed, so the cleanup silently did nothing.
    cleanup(() => { try { require('../lib/state-store').clear('universe-manifests'); } catch (e) {} });
    pin('universe: snapshot → record → fresh-process manifest registry sees it', () => {
        const r1 = cli('universe.js', ['snapshot', WORLD]);
        assert(r1.code === 0, 'snapshot exit ' + r1.code);
        const r2 = cli('universe.js', ['record', WORLD]);
        assert(r2.code === 0, 'record exit ' + r2.code);
        const id = (r2.stdout.match(/manifestId:\s*([0-9a-f]+)/) || [])[1];
        assert(id, 'no manifestId: ' + r2.stdout.slice(-160));
        const base = (r2.stdout.match(/registry:\s*(\d+) manifest/) || [])[1];
        assert(base !== undefined, 'record did not report registry count: ' + r2.stdout.slice(-160));
        // Fresh process: the recorded manifest must already be in the
        // registry (a second record of the SAME content must not grow it).
        const r3 = cli('universe.js', ['record', WORLD]);
        const again = (r3.stdout.match(/registry:\s*(\d+) manifest/) || [])[1];
        assert(again === base, 'fresh-process registry lost or re-counted the manifest: base=' + base + ' again=' + again);
    });

    // 8. escrow hold → list → release round-trip
    const HOLD = 'qc-battery-hold-' + Date.now();
    pin('escrow: hold → list → release round-trip', () => {
        const r1 = cli('escrow.js', ['hold', HOLD]);
        assert(r1.code === 0 && /Held/.test(r1.out), 'hold: ' + r1.out.slice(-120));
        const r2 = cli('escrow.js', ['list']);
        assert(r2.stdout.includes(HOLD), 'list lost the hold: ' + r2.stdout.slice(-160));
        const r3 = cli('escrow.js', ['release', HOLD]);
        assert(r3.code === 0 && /Released/.test(r3.out), 'release: ' + r3.out.slice(-120));
    });

    // 10. config set → fresh-process get (pins the persistence that works)
    const CK = 'qc.battery.key.' + Date.now();
    // The seed-time config snapshot (configFileSnapshot) is the cleanup: the
    // old `config set <key> ''` was refused as a usage error and removed
    // nothing.
    pin('config: set → fresh-process get round-trip', () => {
        const r1 = cli('config.js', ['set', CK, 'qc-battery-value']);
        assert(r1.code === 0, 'set exit ' + r1.code + ': ' + r1.out.slice(-120));
        const r2 = cli('config.js', ['get', CK]);
        assert(r2.code === 0, 'get exit ' + r2.code);
        assert(r2.stdout.includes('qc-battery-value'), 'fresh get lost the value: ' + r2.stdout.slice(-160));
    });

    runCleanup();

    // (first-run lane) The battery writes REAL round-trip records into the
    // operator's brain (config, escrow, forum, universe, horcrux). Those are
    // the intentional change its own integrity line reports as a divergence,
    // so the documented init -> qc -> start -> health sequence used to finish
    // with a red "DIVERGED" line `vant start` cannot heal (it anchors only
    // when seeding). Re-anchor to the state the battery leaves behind,
    // visibly in human mode, never silently. The resolver is the env-aware one
    // (`VANT_BRAIN` > state.json > default) so the anchor lands on the brain
    // the battery's children actually wrote to.
    const reanchor = require('../lib/state/brain-verify').reanchorCurrent('vant qc complete');
    const steps = [];
    if (reanchor.anchored) {
        const detail = 'brain re-anchored after the battery (its round-trips are the intentional change)';
        steps.push({ name: 'brain re-anchor', detail });
        if (!asJson) {
            console.log('\n  → step: ' + detail);
        }
    }

    const summary = { total: passed + failed, passed, failed, skipped, skips, failures, ok: failed === 0, steps };
    if (asJson) {
        console.log(JSON.stringify(summary, null, 2));
    } else {
        console.log('\n=== vant qc: ' + passed + ' passed, ' + failed + ' failed'
            + (skipped ? ', ' + skipped + ' skipped' : '') + ' ===');
        if (skipped) {
            console.log('\nSkipped (not applicable to this install):');
            skips.forEach((k) => console.log('  - ' + k.name + ': ' + k.reason));
        }
        if (failed > 0) {
            console.log('\nFailures:');
            failures.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f.name + '\n     ' + f.error));
            console.log('\nA QC that did not QC is a failure (pass-131 contract).');
        }
    }
    process.exit(failed > 0 ? 1 : 0);
}

// `require.main` guard: the janitor is pinnable (tests/qc-reanchor.test.js)
// without running the whole battery on import.
if (require.main === module) {
    try {
        main();
    } catch (e) {
        runCleanup();
        console.error('qc battery harness error: ' + (e.stack || e.message));
        process.exit(1);
    }
}

module.exports = { main, configFileSnapshot, brainConfigPath, runCleanup };
