#!/usr/bin/env node
/**
 * Audit round 18 pins — usage is not success.
 *
 * Every pin fails against the pre-fix tree. Run from the repo root with
 * VANT_BRAIN unset:  node tests/audit-round18.test.js
 *
 *   C1  `vant rate zzz`      printed usage and exited 0
 *   C2  `vant lock zzz`      printed usage and exited 0
 *   C3  `vant market zzz`    printed its OWN "exit 2 usage" contract and exited 0
 *   C4  `vant node`          printed "running, press Ctrl+C" and exited 0 in ~70ms
 *   C5  `vant repos zzz`     fell through to `list` (registry, exit 0)
 *   C6  `vant hybrid-sync zzz` printed the sync banner (exit 0)
 *   C7  `vant qc zzz`        ignored the argument and ran the full battery
 *   C8  `vant audit zzz`     ignored the argument and generated the report
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round18');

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

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }
function fresh(name) { const d = path.join(SCRATCH, name); rmrf(d); fs.mkdirSync(d, { recursive: true }); return d; }
function run(bin, args, cwd) {
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 90000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
}

async function main() {
    console.log('\n\ud83e\uddf1 AUDIT ROUND 18 PINS\n');
    fs.mkdirSync(SCRATCH, { recursive: true });

    const cwd = fresh('cli');

    const cases = [
        ['C1', 'rate.js', ['zzz'], 'vant rate'],
        ['C2', 'lock.js', ['zzz'], 'vant lock'],
        ['C3', 'market.js', ['zzz'], 'vant market'],
        ['C5', 'repos.js', ['zzz'], 'vant repos'],
        ['C6', 'hybrid-sync.js', ['zzz'], 'vant hybrid-sync'],
        ['C7', 'qc.js', ['zzz'], 'vant qc'],
        ['C8', 'audit.js', ['zzz'], 'vant audit']
    ];

    for (const [id, bin, args, label] of cases) {
        await check(id + ': `' + label + ' ' + args.join(' ') + '` refuses with rc 2', () => {
            const r = run(bin, args, cwd);
            assert(r.status === 2, 'exit was ' + r.status + ' (expected 2); stderr: ' + String(r.stderr).slice(-200));
        });
    }

    await check('C4: `vant node` does not claim to run with nothing to serve', () => {
        const r = run('node.js', [], cwd);
        assert(r.status === 1, 'exit was ' + r.status + ' (expected 1); stdout: ' + String(r.stdout).slice(-200));
        assert(/nothing to serve/.test(r.stderr), 'no refusal on stderr: ' + String(r.stderr).slice(-200));
        assert(!/Vant Node is running/.test(r.stdout), 'still printed the running banner: ' + String(r.stdout).slice(-200));
    });

    console.log('\n=== audit round 18: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch(e => {
    console.error('audit round 18 crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
