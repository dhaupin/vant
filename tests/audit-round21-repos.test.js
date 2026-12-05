#!/usr/bin/env node
/**
 * Audit round 21 pins — the repos registry's own opt-in and its missing verb.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round21-repos.test.js
 *
 *   R21-R1  `pull()` gated on `storage.autoSync` read through the
 *           ConfigStorage face (a cwd-relative `vant.config.js`) while
 *           `vant config set storage.autoSync true` writes
 *           models/private/<brain>/config.json through lib/config. Measured:
 *           the brain config said true, lib/config answered true, and pull()
 *           refused with "Auto-sync disabled" every time — the documented
 *           opt-in was unreachable.
 *   R21-R2  `vant repos --unmount <name>` answered "Unknown argument(s)" rc 2:
 *           `ReposStorage.unmount()` existed but nothing called it and no verb
 *           removed the registered row, so a URL could only be retracted by
 *           hand-editing models/repos/config.json. The verb now unmounts AND
 *           forgets, with removed/unknown/missing-arg verdicts.
 *   R21-R3  docs/reference/storage.md claimed FileStorage.list({absolute:false})
 *           "is not available yet" while lib/storage/file.js implements it.
 *
 * DISCRIMINATION: each code pin fails against the `git show HEAD:` sources
 * (restored from /tmp afterwards; never `git checkout`).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round21-repos');
const BIN = path.join(ROOT, 'bin', 'repos.js');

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

/** A throwaway tree with a vant brain in it; every child runs here. */
function fixture(tag) {
    const dir = path.join(SCRATCH, tag);
    rmrf(dir);
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
    return dir;
}

/** Run a child with a hard deadline (tests/child-bounds.test.js law). */
function runNode(script, cwd) {
    const res = spawnSync(process.execPath, ['-e', script], {
        cwd,
        encoding: 'utf8',
        timeout: 60_000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, {
            VANT_BRAIN: 'vant',
            VANT_GATE_QUIET: '1',
            VANT_NODE_PARITY: 'off',
            VANT_MCP_PORT: '0'
        })
    });
    return {
        status: res.status,
        signal: res.signal,
        out: String(res.stdout || ''),
        err: String(res.stderr || '')
    };
}

function runCli(cwd, args) {
    const res = spawnSync(process.execPath, [BIN, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 60_000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, {
            VANT_BRAIN: 'vant',
            VANT_GATE_QUIET: '1',
            VANT_NODE_PARITY: 'off'
        })
    });
    return {
        status: res.status,
        signal: res.signal,
        out: (String(res.stdout || '') + String(res.stderr || ''))
    };
}

(async () => {
    fs.mkdirSync(SCRATCH, { recursive: true });

    await check('R21-R1 the auto-sync opt-in is read through the store the CLI writes', async () => {
        const dir = fixture('r1');
        const verdict = runNode(`
const R = ${JSON.stringify(ROOT)};
const cfg = require(R + '/lib/config');
const set = cfg.setConfig('storage.autoSync', true);
const repos = require(R + '/lib/storage').get('repos');
repos.pull().then((r) => {
    console.log('R21JSON ' + JSON.stringify({ set, pulled: r && r.pulled, skipped: r && r.skipped }));
}).catch((e) => {
    console.log('R21JSON ' + JSON.stringify({ set, error: e && e.message }));
});
`, dir);

        assert(verdict.status === 0, 'child exited ' + verdict.status + '\n' + verdict.out + verdict.err);
        const line = verdict.out.split('\n').filter(l => l.startsWith('R21JSON ')).pop();
        assert(line, 'child printed no verdict:\n' + verdict.out + verdict.err);
        const out = JSON.parse(line.slice('R21JSON '.length));

        // The write must actually land where the docs say it does, or this pin
        // would pass for the wrong reason (a no-op set leaves both stores false).
        const brainCfg = JSON.parse(fs.readFileSync(path.join(dir, 'models', 'private', 'vant', 'config.json'), 'utf8'));
        assert(brainCfg.storage && brainCfg.storage.autoSync === true,
            'vant config set did not persist storage.autoSync: ' + JSON.stringify(brainCfg));

        assert(!out.error || !/Auto-sync disabled/.test(out.error),
            'pull() refused an opt-in that lib/config reports as true: ' + out.error);
        assert(Array.isArray(out.pulled), 'pull() answered no verdict: ' + JSON.stringify(out));
    });

    await check('R21-R2 --unmount removes the registered row, with honest verdicts', async () => {
        const dir = fixture('r2');
        // ReposStorage anchors at MODELS_PATH() + '/repos', and MODELS_PATH() is
        // brain.getBrainPath() — so the registry lives under the BRAIN dir, not
        // models/repos (measured: models/private/vant/repos/config.json).
        const cfgFile = path.join(dir, 'models', 'private', 'vant', 'repos', 'config.json');

        const reg = runCli(dir, ['--register', 'alpha', 'https://example.invalid/alpha.git']);
        assert(reg.status === 0, 'register rc=' + reg.status + '\n' + reg.out);
        assert(fs.existsSync(cfgFile), 'register wrote no registry at ' + cfgFile);
        assert(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).repos.alpha,
            'register did not persist the row: ' + fs.readFileSync(cfgFile, 'utf8'));

        const mount = runCli(dir, ['--mount', 'alpha']);
        assert(mount.status === 0, 'mount rc=' + mount.status + '\n' + mount.out);

        const off = runCli(dir, ['--unmount', 'alpha']);
        assert(off.status === 0, '--unmount answered rc=' + off.status + ' (the verb was unknown): ' + off.out.trim());
        assert(!JSON.parse(fs.readFileSync(cfgFile, 'utf8')).repos.alpha,
            'the registered row survived --unmount: ' + fs.readFileSync(cfgFile, 'utf8'));
        assert(!JSON.parse(fs.readFileSync(cfgFile, 'utf8')).mounted.includes('alpha'),
            'the mounted row survived --unmount');

        const list = runCli(dir, ['--list']);
        assert(!/\balpha\b/.test(list.out), 'the removed repo is still listed:\n' + list.out);

        const again = runCli(dir, ['--unmount', 'alpha']);
        assert(again.status === 1, 'unmounting an unknown repo answered rc=' + again.status + ' (expected 1): ' + again.out.trim());

        const noArg = runCli(dir, ['--unmount']);
        assert(noArg.status === 2, 'a missing name answered rc=' + noArg.status + ' (expected 2): ' + noArg.out.trim());
    });

    await check('R21-R3 the storage doc no longer claims the option is unavailable', async () => {
        const doc = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'storage.md'), 'utf8');
        assert(!/FileStorage\.list\(pattern, \{absolute: false\}\)` is \*\*not\*\* available yet/.test(doc),
            'the doc still says FileStorage.list({absolute:false}) is unavailable');
        assert(/FileStorage\.list\(pattern, \{absolute: false\}\)` answers store-relative/.test(doc),
            'the doc does not describe the implemented FileStorage relative shape');
        const impl = fs.readFileSync(path.join(ROOT, 'lib', 'storage', 'file.js'), 'utf8');
        assert(/opts && opts\.absolute === false/.test(impl),
            'the implementation the doc now promises is missing from lib/storage/file.js');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
