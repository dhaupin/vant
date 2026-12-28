#!/usr/bin/env node
/**
 * T1212-VANT-2AC7K pins: documented CLI behavior fixes.
 *
 * C1  `vant consensus propose <topic>` prints a real proposal ID, not undefined
 * C2  the proposal persists and a new process reads it back (`consensus history`)
 * C3  `vant embed batch one two` succeeds and returns two embeddings
 * C4  a batch item that hits VAF is still refused (item-level injection checks)
 * C5  `vant resolution resolve` on a missing file prints a clean error, no stack
 * C6  `vant hybrid --public` suggests the routed `vant hybrid --set` command
 * C7  `vant relay status` reports mounted true while a serving process holds /relay
 *
 * Every CLI pin runs in its own temp cwd with its own models/ tree.
 * Run: node tests/wave-v14-cli-behaviors.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
let passed = 0;
let failed = 0;
const failures = [];
const roots = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const detail = String((e && e.message) || e).split('\n')[0];
        failures.push(name + ': ' + detail);
        console.log('  \u2717 ' + name + ': ' + detail);
    }
}

async function checkAsync(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const detail = String((e && e.message) || e).split('\n')[0];
        failures.push(name + ': ' + detail);
        console.log('  \u2717 ' + name + ': ' + detail);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || 'not equal') + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }

function makeDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-t1212-'));
    roots.push(dir);
    return dir;
}

function cleanEnv(extra) {
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: 'vant',
        VANT_GATE_QUIET: '1'
    });
    for (const key of [
        'VANT_GATE_STRICT', 'VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_KEY', 'VANT_TOKEN_SECRET',
        'VANT_AUDIT_HEAD_SECRET', 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED', 'VANT_MEMORY_REQUIRE_EXPECT_REV',
        'VANT_MODEL_GATEWAY_REQUIRED', 'VANT_WEBHOOK_PORT', 'VANT_WEBHOOK_BIND'
    ]) {
        delete env[key];
    }
    return Object.assign(env, extra || {});
}

function runVant(args, cwd, extraEnv) {
    const r = cp.spawnSync(process.execPath, [VANT].concat(args), {
        cwd,
        env: cleanEnv(extraEnv),
        encoding: 'utf8',
        timeout: 30000
    });
    return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), signal: r.signal };
}

function startRelayMount(cwd) {
    const script = [
        "const relay = require(" + JSON.stringify(path.join(ROOT, 'lib', 'api')) + ").relay;",
        "const st = relay.mount({ port: 0 });",
        "const srv = relay._getMountedState() && relay._getMountedState().server;",
        "if (!st.mounted || !srv) { console.error('mount failed'); process.exit(1); }",
        "const report = () => console.log('PORT=' + srv.address().port);",
        "if (srv.listening) report(); else srv.on('listening', report);",
        "setTimeout(() => {}, 15000);"
    ].join('\n');
    return new Promise((resolve, reject) => {
        const child = cp.spawn(process.execPath, ['-e', script], {
            cwd,
            env: cleanEnv({ VANT_GATE_STRICT: '0' }),
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let out = '';
        let err = '';
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
            reject(new Error('relay child did not report a port; stderr=' + err.slice(-300)));
        }, 8000);
        child.stdout.on('data', (chunk) => {
            out += chunk;
            const m = out.match(/^PORT=(\d+)$/m);
            if (m && !settled) {
                settled = true;
                clearTimeout(timer);
                resolve({ child, port: Number(m[1]) });
            }
        });
        child.stderr.on('data', (chunk) => { err += chunk; });
        child.on('exit', (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(new Error('relay child exited ' + code + '; stderr=' + err.slice(-300)));
        });
    });
}

function stopChild(child) {
    if (!child) return;
    try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
}

(async () => {
    console.log('\nT1212-VANT-2AC7K CLI behaviors\n');

    check('C1/C2 consensus propose prints real ID and persists across processes', () => {
        const dir = makeDir();
        const r = runVant(['consensus', 'propose', 'wave14-topic'], dir);
        eq(r.status, 0, 'propose exit status (stderr=' + r.stderr.trim() + ')');
        assert(/^\s*ID:\s*wave14-topic\s*$/m.test(r.stdout), 'propose printed ID: ' + JSON.stringify(r.stdout));
        assert(!/ID:\s*undefined/.test(r.stdout + r.stderr), 'proposal ID must not be undefined');

        const history = runVant(['consensus', 'history'], dir);
        eq(history.status, 0, 'history exit status');
        assert(/Consensus history:\s*1 proposals/.test(history.stdout), 'persisted proposal not read back: ' + JSON.stringify(history.stdout));

        const dup = runVant(['consensus', 'propose', 'wave14-topic'], dir);
        assert(dup.status !== 0, 'duplicate propose must fail');
        assert(/Could not create proposal/.test(dup.stderr), 'duplicate error missing: ' + dup.stderr);
        assert(!/ID:\s*undefined/.test(dup.stdout + dup.stderr), 'duplicate propose printed undefined ID');
    });

    check('C3 embed batch succeeds for normal item pairs', () => {
        const dir = makeDir();
        const r = runVant(['embed', 'batch', 'one', 'two'], dir);
        eq(r.status, 0, 'embed batch exit status (stderr=' + r.stderr.trim() + ')');
        let vectors;
        try { vectors = JSON.parse(r.stdout); } catch (e) { throw new Error('embed batch stdout was not JSON: ' + r.stdout.slice(0, 120)); }
        assert(Array.isArray(vectors) && vectors.length === 2, 'expected 2 embeddings, got ' + (Array.isArray(vectors) ? vectors.length : typeof vectors));
        assert(Array.isArray(vectors[0]) && vectors[0].length > 0, 'first embedding missing');
    });

    check('C4 embed batch keeps item-level VAF injection refusal', () => {
        const dir = makeDir();
        const r = runVant(['embed', 'batch', 'one|two', 'three'], dir);
        assert(r.status !== 0, 'pipe-bearing batch item must be refused');
        assert(/Content blocked|\|/.test(r.stderr + r.stdout), 'expected VAF content refusal, got: ' + (r.stderr + r.stdout).slice(0, 200));
        assert(!/\[\s*\[/.test(r.stdout), 'refused batch must not print vectors');
    });

    check('C5 resolution resolve missing file prints clean error without stack trace', () => {
        const dir = makeDir();
        const r = runVant(['resolution', 'resolve', 'missing', 'entry', 'reason'], dir);
        assert(r.status !== 0, 'missing file resolve must exit nonzero');
        const out = r.stdout + r.stderr;
        assert(/File not found:\s*missing\.md/.test(out), 'missing-file message absent: ' + out.slice(0, 200));
        assert(/Next:/.test(out), 'next-step hint absent: ' + out.slice(0, 200));
        assert(!/\n\s+at\s+/.test(out), 'stack trace leaked: ' + out.slice(0, 300));
        assert(!/VantError:/.test(out), 'uncaught VantError leaked: ' + out.slice(0, 200));
    });

    check('C6 hybrid --public suggests routed vant hybrid --set command', () => {
        const dir = makeDir();
        const r = runVant(['hybrid', '--public'], dir);
        const out = r.stdout + r.stderr;
        assert(r.status !== 0, 'hybrid --public without public repos must exit nonzero');
        assert(/vant hybrid --set/.test(out), 'routed suggestion missing: ' + out.slice(0, 300));
        assert(!/vant hybrid-sync/.test(out), 'unrouted hybrid-sync suggestion still shown: ' + out.slice(0, 300));
    });

    await checkAsync('C7 relay status sees mounted route in serving process', async () => {
        const dir = makeDir();
        eq(runVant(['relay', 'gate'], dir).status, 0, 'relay gate');
        eq(runVant(['config', 'set', 'relay.enabled', 'true'], dir).status, 0, 'config set relay.enabled');
        const { child, port } = await startRelayMount(dir);
        try {
            const st = runVant(['relay', 'status'], dir, { VANT_WEBHOOK_PORT: String(port) });
            eq(st.status, 0, 'relay status exit status (stderr=' + st.stderr.trim() + ')');
            assert(/^\s*mounted:\s+true\b/m.test(st.stdout), 'serving relay not reported mounted: ' + JSON.stringify(st.stdout.split('\n').slice(0, 8).join('\n')));
            assert(!/restart the boot/.test(st.stdout), 'mounted status still carries restart hint');
        } finally {
            stopChild(child);
        }
    });

    for (const dir of roots) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }

    console.log('\nRESULTS: ' + passed + ' passed, ' + failed + ' failed');
    if (failed > 0) {
        for (const f of failures) console.error('  FAIL ' + f);
        process.exit(1);
    }
    process.exit(0);
})().catch((e) => {
    console.error('test runner error:', e && e.stack ? e.stack : e);
    for (const dir of roots) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* best effort */ }
    }
    process.exit(1);
});
