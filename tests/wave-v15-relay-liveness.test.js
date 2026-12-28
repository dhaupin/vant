#!/usr/bin/env node
/**
 * T1217-VANT-76NKZ pins: relay liveness counters report truth across processes.
 *
 * THE DEFECT (docs pass, wave v15). `vant relay status` printed the counters
 * of its own short-lived process, so a fresh CLI showed zeros even while a
 * serving boot had refused hops or served rides. The mount line already
 * probed the serving boot through unauthenticated `/info/relay`; the counters
 * stayed per-process and the header even said so.
 *
 * THE FIX. The serving boot publishes its non-secret `_relayStats` snapshot
 * through `/info/relay` (webhook `liveInfo` hook, wired by `relay.mount`).
 * `vant relay status` reads the serving boot's counters and labels them
 * honestly; with no serving boot it labels its own counters as such.
 *
 * PINS:
 *   L1  `/info/relay` from the serving boot carries `liveness.stats` and no
 *       secret material. Fails pre-fix (no liveness field).
 *   L2  a bad-origin signed hop refused by the serving boot increments its
 *       `gateRefused`; a FRESH `vant relay status` process prints
 *       `liveness (serving boot):` and `gate refusals: 1`. Fails pre-fix
 *       (pre-fix prints 0 under "this process").
 *   L3  after the serving boot is gone, a fresh `vant relay status` says
 *       `no serving boot answered` and reports its own zeros (honest label).
 *
 * Run: node tests/wave-v15-relay-liveness.test.js
 */

'use strict';

const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const KEY = 'a'.repeat(64);
const CHANNEL = 'c'.repeat(64);
const CHILD_ENV = Object.assign({}, process.env, {
    VANT_BRAIN: 'vant',
    VANT_GATE_STRICT: '0',
    VANT_GATE_QUIET: '1'
});

const cleanup = [];
function tempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v15-relay-'));
    const brain = path.join(dir, 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(brain, 'config.json'), JSON.stringify({
        relay: { enabled: true, gateKey: KEY, channelKey: CHANNEL }
    }, null, 2));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function stopChild(child) {
    try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
}

/** Start a serving boot that mounts the relay webhook on an ephemeral port. */
function startRelay(dir) {
    const script = [
        'const api = require(' + JSON.stringify(path.join(ROOT, 'lib', 'api')) + ');',
        'const relay = api.relay;',
        'const r = relay.mount({ port: 0 });',
        'const state = typeof relay._getMountedState === "function" ? relay._getMountedState() : null;',
        'const srv = state && state.server;',
        'if (!r || !r.mounted || !srv) { console.error("relay mount failed: " + JSON.stringify(r)); process.exit(2); }',
        'function ready() {',
        '  const port = srv.address().port;',
        '  console.log("PORT=" + port);',
        '  const Encrypt = require(' + JSON.stringify(path.join(ROOT, 'lib', 'encrypt')) + ').default;',
        '  const body = { event: "relay.hop", ts: Date.now(), nonce: "pin-" + Date.now(), v: { major: 2 }, payload: { origin: "ftp://pin.invalid/x", path: "/", ct: "pin" } };',
        '  const raw = JSON.stringify(body);',
        '  const sig = Encrypt.hmacSign(raw, ' + JSON.stringify(KEY) + ');',
        '  const req = require("http").request({ host: "127.0.0.1", port, path: "/relay", method: "POST", headers: { "Content-Type": "application/json", "X-Signature-256": sig, "Content-Length": Buffer.byteLength(raw) } }, (res) => {',
        '    let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => {',
        '      console.log("POST=" + res.statusCode);',
        '      console.log("REPLY=" + b.replace(/\\n/g, " "));',
        '      console.log("STATS=" + JSON.stringify(relay.status().stats));',
        '    });',
        '  });',
        '  req.on("error", (e) => { console.log("POSTERR=" + e.message); });',
        '  req.end(raw);',
        '}',
        'if (srv.listening) ready(); else srv.once("listening", ready);',
        'setTimeout(() => {}, 30000);'
    ].join('\n');

    return new Promise((resolve, reject) => {
        const child = cp.spawn(process.execPath, ['-e', script], {
            cwd: dir,
            env: CHILD_ENV,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        cleanup.push(() => stopChild(child));
        let out = '';
        let err = '';
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            stopChild(child);
            reject(new Error('relay serving boot did not become ready. stdout=' + out.slice(-400) + ' stderr=' + err.slice(-400)));
        }, 10000);
        const onData = () => {
            if (settled) return;
            const pm = out.match(/^PORT=(\d+)$/m);
            if (pm && /^POST=/m.test(out) === false && /^STATS=/m.test(out)) {
                // no-op: wait below for POST + STATS together
            }
            if (pm && /^STATS=\{/m.test(out) && /^POST=/m.test(out)) {
                settled = true;
                clearTimeout(timer);
                resolve({ child, port: Number(pm[1]), output: () => out });
            }
        };
        child.stdout.on('data', (d) => { out += d.toString('utf8'); onData(); });
        child.stderr.on('data', (d) => { err += d.toString('utf8'); });
        child.on('exit', (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(new Error('relay serving boot exited with ' + code + '. stdout=' + out.slice(-400) + ' stderr=' + err.slice(-400)));
        });
    });
}

function cliStatus(dir, port) {
    const env = Object.assign({}, CHILD_ENV, port ? { VANT_WEBHOOK_PORT: String(port) } : {});
    delete env.VANT_WEBHOOK_BIND;
    return cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'relay.js'), 'status'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        timeout: 20000
    });
}

function getInfo(port) {
    return new Promise((resolve, reject) => {
        const req = http.get({ hostname: '127.0.0.1', port, path: '/info/relay', timeout: 3000 }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => {
                try { resolve({ status: res.statusCode, json: JSON.parse(body), raw: body }); }
                catch (e) { reject(new Error('bad /info/relay json: ' + body.slice(0, 200))); }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { try { req.destroy(); } catch (e) { /* noop */ } reject(new Error('/info/relay timed out')); });
    });
}

(async () => {
    let passed = 0, failed = 0;
    const failures = [];
    async function pin(name, fn) {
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

    console.log('\nT1217-VANT-76NKZ relay liveness counters across processes\n');

    let serving = null;
    let dir = null;
    let port = 0;

    try {
        dir = tempDir();
        serving = await startRelay(dir);
        port = serving.port;
        assert.strictEqual(serving.child.exitCode, null, 'serving boot exited early');

        console.log('  (serving boot output: ' + serving.output().split('\n').filter((l) => /^(POST|REPLY|STATS)=/.test(l)).join(' | ').slice(0, 300) + ')');

        await pin('L1 /info/relay carries liveness.stats and no secret material', async () => {
            const info = await getInfo(port);
            assert.strictEqual(info.status, 200, '/info/relay status ' + info.status);
            assert.ok(info.json && info.json.id === 'relay', '/info/relay is not the relay route');
            assert.ok(info.json.liveness && info.json.liveness.stats && typeof info.json.liveness.stats === 'object',
                '/info/relay has no liveness.stats: ' + info.raw.slice(0, 240));
            assert.strictEqual(typeof info.json.liveness.stats.gateRefused, 'number', 'liveness.stats.gateRefused is not a number');
            assert.ok(!info.raw.includes(KEY), '/info/relay leaked the gate key');
            assert.ok(!info.raw.includes(CHANNEL), '/info/relay leaked the channel key');
            assert.deepStrictEqual(Object.keys(info.json.liveness), ['stats'], 'liveness carries unexpected fields: ' + Object.keys(info.json.liveness).join(','));
        });

        await pin('L2 fresh vant relay status reports the serving boot counters', async () => {
            const stats = await (async () => {
                for (let i = 0; i < 20; i++) {
                    const info = await getInfo(port);
                    if (info.json.liveness.stats.gateRefused >= 1) return info.json.liveness.stats;
                    await new Promise((r) => setTimeout(r, 100));
                }
                return null;
            })();
            assert.ok(stats && stats.gateRefused >= 1, 'the signed bad-origin hop was never counted by the serving boot');
            const res = cliStatus(dir, port);
            assert.strictEqual(res.status, 0, 'relay status exited ' + res.status + ': ' + (res.stderr || '').slice(0, 300));
            const out = res.stdout;
            assert.ok(/mounted:\s+true/.test(out), 'status did not see the serving mount: ' + out.slice(0, 300));
            assert.ok(/liveness \(serving boot\)/.test(out), 'status did not label the serving boot counters: ' + out.slice(0, 400));
            assert.ok(/gate refusals:\s+1\b/.test(out), 'status did not print the serving boot refusals: ' + out.slice(0, 400));
            assert.ok(!/liveness \(this process; the serving boot counts its own\)/.test(out), 'old per-process label is still present');
        });

        stopChild(serving.child);
        serving = null;
        await new Promise((r) => setTimeout(r, 250));

        await pin('L3 with no serving boot, status says so and reports its own counters', async () => {
            const res = cliStatus(dir, null);
            assert.strictEqual(res.status, 0, 'relay status exited ' + res.status + ': ' + (res.stderr || '').slice(0, 300));
            const out = res.stdout;
            assert.ok(/liveness \(this process; no serving boot answered\)/.test(out), 'status did not label its own counters: ' + out.slice(0, 400));
            assert.ok(/gate refusals:\s+0\b/.test(out), 'fresh process should have zero refusals: ' + out.slice(0, 400));
        });
    } catch (e) {
        failed++;
        failures.push('harness: ' + String((e && e.message) || e));
        console.log('  \u2717 harness: ' + String((e && e.message) || e));
    } finally {
        if (serving) stopChild(serving.child);
        for (const fn of cleanup.reverse()) {
            try { fn(); } catch (e) { /* cleanup is best-effort */ }
        }
    }

    console.log('\n=== wave v15 relay liveness: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failures.length) for (const f of failures) console.log('  FAILED: ' + f);
    process.exit(failed ? 1 : 0);
})();
