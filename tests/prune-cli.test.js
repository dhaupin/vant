#!/usr/bin/env node
/**
 * Prune CLI pins - the safety flag stops being inverted.
 *
 * `main()` handed every handler `args.slice(1)`, dropping the very flag the
 * handler then looked for. So the documented `vant prune --force` was a dry
 * run, and `vant prune --dry-run --force` was a REAL prune. `--stale-days=`
 * never parsed at all (a fixed slice offset produced '=30' -> NaN -> the
 * 90-day default), `0` was swallowed by `|| DEFAULT`, and `prune.autoClean`
 * was declared in the registry and read by nothing.
 *
 * Run: node tests/prune-cli.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

// Every case gets its own throwaway brain (the pass-378 law).
const _SB = require('./scratch-brain');
const _SCRATCH_BRAIN = _SB.scratchBrain('prune-cli-' + process.pid);

const results = { passed: 0, failed: 0 };

const pending = [];
function test(name, fn) {
    const done = (r) => {
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  \u2713 ${name}`);
        } else {
            results.failed++;
            console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    };
    try {
        const r = fn();
        if (r && typeof r.then === 'function') {
            pending.push(r.then(done, (e) => done({ success: false, error: e.message })));
            return;
        }
        done(r);
    } catch (e) {
        done({ success: false, error: e.message });
    }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const brainDir = (name) => path.join(ROOT, 'models', 'private', name);
const lessonFile = (name) => path.join(brainDir(name), 'v0.5.0', 'learnings', 'old.md');

function fixture(name, ageDays = 5) {
    _SB.scratchBrain(name);
    const dir = path.join(brainDir(name), 'v0.5.0', 'learnings');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'old.md');
    fs.writeFileSync(f, 'A durable lesson about the flywheel: the engine arms on charge and fires exactly once on the tick that decays back through the threshold, then resets. Long enough that the fluff detector keeps it.\n');
    const t = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
    fs.utimesSync(f, t, t);
    return name;
}

function cli(brain, argv, extraEnv = {}) {
    return execFileSync(process.execPath, [path.join(ROOT, 'bin', 'prune.js'), ...argv], {
        encoding: 'utf8',
        cwd: ROOT,
        timeout: 30000,
        env: { ...process.env, VANT_BRAIN: brain, VANT_GATE_QUIET: '1', VANT_PRUNE_STALE_DAYS: '', ...extraEnv }
    });
}

console.log('\n🧹 PRUNE CLI PINS\n');

test('--force with --stale-days=1 actually removes the stale file', () => {
    const b = fixture('prune-cli-force-' + process.pid);
    cli(b, ['--force', '--stale-days=1']);
    return fs.existsSync(lessonFile(b))
        ? { success: false, error: 'the file survived a forced prune' }
        : { success: true };
});

test('--dry-run wins over --force: a preview never deletes', () => {
    const b = fixture('prune-cli-dry-' + process.pid);
    // VANT_PRUNE_STALE_DAYS makes the file stale regardless of flag parsing,
    // so this pin grades the dispatch inversion alone.
    cli(b, ['--dry-run', '--force'], { VANT_PRUNE_STALE_DAYS: '1' });
    return fs.existsSync(lessonFile(b))
        ? { success: true }
        : { success: false, error: '--dry-run --force DELETED the file (the safety flag is inverted)' };
});

test('--stale-days=3650 keeps a five-day-old file', () => {
    const b = fixture('prune-cli-keep-' + process.pid);
    cli(b, ['--force', '--stale-days=3650']);
    return fs.existsSync(lessonFile(b))
        ? { success: true }
        : { success: false, error: 'a 3650-day threshold pruned a five-day-old file' };
});

test('--stale-days=0 is a VALUE (everything older than today)', () => {
    const b = fixture('prune-cli-zero-' + process.pid);
    const out = cli(b, ['--list', '--stale-days=0']);
    return /old\.md/.test(out)
        ? { success: true }
        : { success: false, error: 'a zero-day threshold listed nothing: ' + out.trim().slice(0, 80) };
});

test('prune.autoClean is consulted: a plain run cleans when it is on', () => {
    const on = fixture('prune-cli-auto-' + process.pid);
    cli(on, ['--force', '--stale-days=3650']); // seed the config store (no-op prune)
    execFileSync(process.execPath, [path.join(ROOT, 'bin', 'config.js'), 'set', 'prune.autoClean', 'true'], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, VANT_BRAIN: on, VANT_GATE_QUIET: '1' }
    });
    cli(on, ['--stale-days=1']); // no --force: autoClean is the operator's consent
    const cleaned = !fs.existsSync(lessonFile(on));

    const off = fixture('prune-cli-noforce-' + process.pid);
    cli(off, ['--stale-days=1']); // preview: autoClean unset
    const kept = fs.existsSync(lessonFile(off));

    if (!cleaned) return { success: false, error: 'autoClean=true did not reach the CLI' };
    if (!kept) return { success: false, error: 'a plain run pruned without autoClean or --force' };
    return { success: true };
});

test('the documented short flags dispatch (-l)', () => {
    const b = fixture('prune-cli-short-' + process.pid);
    const out = cli(b, ['-l', '--stale-days=1']);
    if (/Vant Prune CLI v/.test(out)) return { success: false, error: '-l printed the help screen' };
    return /Prunable files|No prunable files/.test(out)
        ? { success: true }
        : { success: false, error: 'unexpected -l output: ' + out.trim().slice(0, 80) };
});

test('the help text stops promising a background daemon', () => {
    const src = read('bin/prune.js');
    if (/Run as background daemon/.test(src)) return { success: false, error: 'still claims a background daemon' };
    return /foreground/.test(src) ? { success: true } : { success: false, error: 'does not say foreground' };
});

test('prune:completed reports numbers, not undefined keys', () => {
    const b = fixture('prune-cli-event-' + process.pid);
    process.env.VANT_BRAIN = b;
    const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
    sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
    const bus = require(path.join(ROOT, 'lib', 'event'));
    const prune = require(path.join(ROOT, 'lib', 'prune'));
    const seen = [];
    const onDone = (d) => seen.push(d);
    bus.on('prune:completed', onDone);
    return (async () => {
        try {
            await prune.prune({ dryRun: true, staleDays: 1, userCtx: { role: 'admin', id: 'pin' } });
            if (!seen.length) return { success: false, error: 'no prune:completed event' };
            const d = seen[0];
            if (typeof d.removed !== 'number') return { success: false, error: 'removed is ' + typeof d.removed };
            if (typeof d.retained !== 'number') return { success: false, error: 'retained is ' + typeof d.retained };
            return { success: true };
        } finally {
            bus.off('prune:completed', onDone);
        }
    })();
});

(async () => {
    await Promise.all(pending);
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
