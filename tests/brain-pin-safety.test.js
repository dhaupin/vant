#!/usr/bin/env node
/**
 * Brain-pin safety pins (the "VANT_BRAIN is radioactive" lane)
 *
 * The lab failure this suite guards against: an ambient VANT_BRAIN pointed at
 * a deleted scratch brain, the identity layer found no state file, silently
 * minted a fresh keypair, and every peer refused the stranger. Four layers of
 * defence, each pinned here:
 *
 *   1. identity fails CLOSED   - an unreadable keys state refuses to mint
 *   2. the pin is validated    - `VANT_BRAIN=../../etc` cannot escape the root
 *      and LOUD                 - one stderr line, once, when the pin is live
 *   3. scratch brains are marked and services refuse them
 *   4. humans get `--brain` and `vant brain current` instead of an ambient export
 *
 * Run: node tests/brain-pin-safety.test.js
 */

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain');
const SCRATCH = scratch.scratchBrain('pin-safety-' + Date.now().toString(36));

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { results.passed++; console.log(`  ✓ ${name}`); })
        .catch((e) => { results.failed++; console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`); });
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

/** Run a node script and collect stdout/stderr/exit code. */
function run(args, env = {}, script = null) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, script ? [script, ...args] : args, {
            cwd: ROOT,
            env: { ...process.env, ...env },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let out = '', err = '';
        child.stdout.on('data', (d) => { out += d.toString(); });
        child.stderr.on('data', (d) => { err += d.toString(); });
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, 30000);
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    });
}

async function main() {
    console.log('\n🧭 BRAIN-PIN SAFETY PINS\n');

    // ---------------------------------------------------------------- layer 1
    await test('layer 1: an unreadable keys state refuses to mint a new identity', async () => {
        const stateDir = path.join(ROOT, 'models', 'private', SCRATCH, 'state');
        fs.mkdirSync(stateDir, { recursive: true });
        const file = path.join(stateDir, 'agent-keys.json');
        fs.writeFileSync(file, '{ this is not vant protocol state');

        delete require.cache[require.resolve('../lib/agent-keys')];
        const keys = require('../lib/agent-keys');
        let thrown = null;
        try { keys.ensure('pin-probe'); } catch (e) { thrown = e; }
        assert(thrown, 'ensure() minted over an unreadable state file');
        assert(thrown.code === 'E_KEYS_STATE_UNREADABLE', 'wrong refusal code: ' + thrown.code);
        assert(keys.hydrateStatus() === 'unreadable', 'status did not report unreadable');

        process.env.VANT_ALLOW_KEY_REINIT = '1';
        const kp = keys.ensure('pin-probe');
        delete process.env.VANT_ALLOW_KEY_REINIT;
        assert(kp && kp.publicKey, 'the explicit re-init escape did not mint');
        fs.unlinkSync(file);
        delete require.cache[require.resolve('../lib/agent-keys')];
    });

    await test('layer 1: an absent state file is still a legitimate fresh mint', async () => {
        delete require.cache[require.resolve('../lib/agent-keys')];
        const keys = require('../lib/agent-keys');
        assert(keys.hydrateStatus() === 'absent', 'fresh brain did not report absent');
        const kp = keys.ensure('pin-fresh');
        assert(kp && kp.publicKey, 'a fresh brain could not mint');
        delete require.cache[require.resolve('../lib/agent-keys')];
    });

    // ---------------------------------------------------------------- layer 2
    await test('layer 2: VANT_BRAIN cannot escape the brain root', async () => {
        const r = await run(['-e', "console.log(require('./lib/brain').getBrainPath())"], { VANT_BRAIN: '../../etc' });
        const line = (r.out.trim().split('\n').pop() || '');
        assert(!line.includes('..'), 'the resolver accepted a traversing name: ' + line);
        assert(/models\/(private|public)\//.test(line), 'the resolver left the brain root: ' + line);
        assert(/ignoring VANT_BRAIN/.test(r.err), 'the bad pin was ignored silently');
    });

    await test('layer 2: the live pin announces itself once, on stderr', async () => {
        const r = await run(['-e',
            "const b=require('./lib/brain'); b.getBrainPath(); b.getBrainPath(); b.getBrainPath();"],
            { VANT_BRAIN: SCRATCH, VANT_BRAIN_QUIET: '' });
        const hits = (r.err.match(/\[brain\] .* via VANT_BRAIN/g) || []);
        assert(hits.length === 1, 'expected exactly one announcement, saw ' + hits.length);
        assert(r.err.includes('(' + SCRATCH + ')') || r.err.includes(SCRATCH), 'the line did not name the brain');
        assert(!r.out.includes('[brain]'), 'the banner polluted stdout');
    });

    await test('layer 2: no pin, no noise', async () => {
        const r = await run(['-e', "require('./lib/brain').getBrainPath()"], { VANT_BRAIN: '' });
        // The fresh-install line is about models/state.json, not the pin, and
        // only a checkout that has never saved state prints it - excluding it
        // keeps this pin from failing on a clean tree (measured on a fresh
        // worktree) while any pin-resolution announcement still fails.
        const noise = r.err.split('\n').filter((l) => !/state\.json missing \(fresh install\)/.test(l)).join('\n');
        assert(!/\[brain\]/.test(noise), 'an unset pin still announced: ' + noise.slice(0, 200));
    });

    await test('layer 2: VANT_BRAIN_STRICT refuses a pinned brain that does not exist', async () => {
        const ghost = 'pin-ghost-' + Date.now().toString(36);
        const r = await run(['bin/vant.js', 'brain', 'current'], { VANT_BRAIN: ghost, VANT_BRAIN_STRICT: '1' });
        assert(r.code !== 0, 'strict mode exited 0 for a missing brain');
        assert(/does not exist/.test(r.err), 'no honest refusal: ' + r.err.slice(0, 300));
        assert(!/\n\s+at /.test(r.err), 'the refusal surfaced as a stack trace: ' + r.err.slice(0, 300));
        assert(r.out.trim() === '', 'a refused command still wrote to stdout: ' + r.out.slice(0, 200));
    });

    await test('layer 2: without strict mode a pinned brain is reported MISSING, not invented', async () => {
        const ghost = 'pin-ghost-' + Date.now().toString(36);
        const r = await run(['bin/vant.js', 'brain', 'current'], { VANT_BRAIN: ghost });
        assert(r.code === 0, 'brain current failed: ' + r.err.slice(0, 200));
        assert(/MISSING/.test(r.out), 'a missing pinned brain was not reported: ' + r.out);
    });

    // ---------------------------------------------------------------- layer 3
    await test('layer 3: a marked scratch brain is refused by the MCP door', async () => {
        assert(fs.existsSync(path.join(ROOT, 'models', 'private', SCRATCH, '.vant-scratch')), 'the harness did not mark the brain');
        const env = { VANT_BRAIN: SCRATCH };
        delete env.VANT_ALLOW_SCRATCH_BRAIN;
        const r = await run(['bin/mcp.js', '-S', '-p', '0'], { ...env, VANT_ALLOW_SCRATCH_BRAIN: '' });
        assert(r.code === 3, 'the door started on a scratch brain (exit ' + r.code + ')');
        assert(/scratch brain/.test(r.err), 'no honest refusal: ' + r.err.slice(0, 300));
    });

    await test('layer 3: the same door starts when the caller opts out explicitly', async () => {
        const r = await run(['-e',
            "require('./lib/brain').assertServiceBrain('probe'); console.log('ALLOWED');"],
            { VANT_BRAIN: SCRATCH, VANT_ALLOW_SCRATCH_BRAIN: '1' });
        assert(/ALLOWED/.test(r.out), 'the explicit override was ignored: ' + r.err.slice(0, 200));
    });

    await test('layer 3: a real brain is never refused', async () => {
        const r = await run(['-e',
            "require('./lib/brain').assertServiceBrain('probe'); console.log('ALLOWED');"],
            { VANT_BRAIN: 'vant', VANT_ALLOW_SCRATCH_BRAIN: '' });
        assert(/ALLOWED/.test(r.out), 'a real brain was refused: ' + r.err.slice(0, 200));
    });

    // ---------------------------------------------------------------- layer 4
    await test('layer 4: --brain is the explicit channel and reports its own source', async () => {
        const r = await run(['bin/vant.js', '--brain', SCRATCH, 'brain', 'current', '--json'],
            { VANT_BRAIN: '', VANT_BRAIN_QUIET: '1' });
        assert(r.code === 0, 'brain current failed: ' + r.err.slice(0, 300));
        const body = JSON.parse(r.out.slice(r.out.indexOf('{')));
        assert(body.name === SCRATCH, '--brain did not take effect: ' + body.name);
        assert(body.source === '--brain', 'source did not credit the flag: ' + body.source);
        assert(body.scratch === true, 'the scratch marker was not reported');
        assert(body.exists === true, 'the brain was reported missing');
    });

    await test('layer 4: --brain refuses an unsafe name instead of resolving it', async () => {
        const r = await run(['bin/vant.js', '--brain', '../etc', 'brain', 'current'], { VANT_BRAIN: '' });
        assert(r.code === 2, 'an unsafe --brain name was accepted (exit ' + r.code + ')');
        assert(/plain brain name/.test(r.err), 'no honest refusal: ' + r.err.slice(0, 200));
    });

    await test('layer 4: health names the ambient pin and flags a scratch brain', async () => {
        const r = await run(['bin/health.js'], { VANT_BRAIN: SCRATCH, VANT_BRAIN_QUIET: '1' });
        // (issue #451) the same disclosure, now reported as the resolver's
        // own source line instead of a bespoke "Pinned by" sentence.
        assert(/Source: VANT_BRAIN/.test(r.out), 'health did not disclose the pin: ' + r.out.slice(0, 400));
        assert(/SCRATCH/.test(r.out), 'health did not flag the scratch brain: ' + r.out.slice(0, 400));
    });

    console.log(`\n${results.failed === 0 ? '✅' : '❌'} ${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('SUITE FAIL:', (e && e.stack) || e); process.exit(1); });
