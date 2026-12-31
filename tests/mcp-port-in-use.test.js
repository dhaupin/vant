#!/usr/bin/env node
/**
 * (T1281-VANT-X80ZQ) A TAKEN PORT IS A REFUSAL, NOT A SHRUG.
 *
 * Measured before this suite existed:
 *   - `vant headless` SWALLOWED the bind error inside startFull's catch, printed
 *     "Headless pod up" and kept running with no MCP door. Exit 0, forever.
 *   - `vant mcp` exited 1 with the raw Node error
 *     (`listen EADDRINUSE: address already in use 127.0.0.1:3457`): it named the
 *     address, but not the knob that moves it and not one way to find the holder.
 *
 * The posture: never kill, never hop ports, exit non-zero with ONE typed sentence
 * naming the port, the knob and the command that shows the holder. The sentence
 * is built once, in lib/port-guard.js, and both faces require it.
 *
 * PINS: P1 (the sentence), P2/P3 (both faces refuse, bounded), P4 (the named
 * hatch answers), P5 (CONTROL: a free port still starts), P6 (one builder).
 *
 * child-bounds: bounded - every child carries a numeric timeout and a killer.
 */
const assert = require('assert');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('r1282-' + process.pid.toString(36));
const BIN = path.join(ROOT, 'bin');

let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message.split('\n')[0]); }
}
async function apin(name, fn) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message.split('\n')[0]); }
}

const CHILD_ENV = () => ({
    ...process.env,
    VANT_BRAIN: SCRATCH,
    VANT_GATE_STRICT: '0',
    VANT_GATE_QUIET: '1',
    VANT_FRESH_STATE_QUIET: '1',
    VANT_ALLOW_SCRATCH_BRAIN: '1'
});

/** Hold a port with a real socket; resolves the number and a release(). */
function holdPort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer((s) => s.end());
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            resolve({ port, release: () => new Promise((r) => srv.close(r)) });
        });
    });
}

/** A port nothing holds right now (bind 0, read it, close). */
async function freePort() {
    const h = await holdPort();
    await h.release();
    return h.port;
}

(async () => {
    console.log('\n=== MCP/headless port-in-use pins ===');

    pin('P1 the refusal names the port, the knob and the holder command', () => {
        const portGuard = require('../lib/port-guard');
        const e = portGuard.refusal('mcp', 3457, { code: 'EADDRINUSE' }, '127.0.0.1');
        assert.strictEqual(e.code, 'PORT_IN_USE', 'the refusal carries no typed code: ' + e.code);
        assert.strictEqual(e.statusCode, 409, 'the refusal does not answer 409: ' + e.statusCode);
        assert.ok(e.message.includes('3457'), 'the message does not name the port: ' + e.message);
        assert.ok(e.message.includes('VANT_MCP_PORT'), 'the message does not name the knob: ' + e.message);
        assert.ok(e.message.includes('vant network port 3457'), 'the message does not name the hatch: ' + e.message);
        assert.strictEqual(e.details.knob, 'VANT_MCP_PORT', 'details.knob is wrong');
        assert.strictEqual(e.details.holderCommand, 'vant network port 3457', 'details.holderCommand is wrong');
        // The REST face answers its own knob, not the MCP one.
        const api = portGuard.refusal('api', 3456, { code: 'EADDRINUSE' }, '127.0.0.1');
        assert.ok(api.message.includes('VANT_SERVER_PORT'), 'the REST face names the wrong knob: ' + api.message);
        // A non-busy bind error is not silently called "in use".
        const priv = portGuard.refusal('mcp', 80, { code: 'EACCES' }, '127.0.0.1');
        assert.ok(/privilege/.test(priv.message), 'EACCES is not explained: ' + priv.message);
    });

    const held = await holdPort();

    await apin('P2 the MCP door refuses a taken port with the typed line, exit 1', () => {
        const r = spawnSync(process.execPath, [path.join(BIN, 'mcp.js'), '-S', '-p', String(held.port)],
            { cwd: ROOT, timeout: 45000, encoding: 'utf8', env: CHILD_ENV() });
        const out = String(r.stdout || '') + String(r.stderr || '');
        assert.strictEqual(r.status, 1, 'the door did not exit 1 on a taken port: ' + r.status + ' | ' + out.slice(-300));
        assert.ok(out.includes('[PORT_IN_USE 409]'), 'the door did not name the class: ' + out.slice(-300));
        assert.ok(out.includes('VANT_MCP_PORT'), 'the door did not name the knob: ' + out.slice(-300));
        assert.ok(out.includes('vant network port ' + held.port), 'the door did not name the hatch: ' + out.slice(-300));
        assert.ok(!/listen EADDRINUSE/.test(out), 'the raw Node error is still the message: ' + out.slice(-300));
    });

    await apin('P3 headless refuses a taken port instead of claiming a pod is up', async () => {
        const apiPort = await freePort();
        const r = spawnSync(process.execPath, [path.join(BIN, 'vant.js'), 'headless',
            '--port', String(held.port), '--api-port', String(apiPort)],
            { cwd: ROOT, timeout: 60000, encoding: 'utf8', env: CHILD_ENV() });
        const out = String(r.stdout || '') + String(r.stderr || '');
        assert.notStrictEqual(r.status, 0, 'headless exited 0 with no door: ' + out.slice(-400));
        assert.ok(!out.includes('Headless pod up'), 'headless claimed a pod was up: ' + out.slice(-400));
        assert.ok(out.includes('[PORT_IN_USE 409]'), 'headless did not name the class: ' + out.slice(-400));
        assert.ok(out.includes('vant network port ' + held.port), 'headless did not name the hatch: ' + out.slice(-400));
    });

    await apin('P3b the REST face names its OWN knob, not the MCP one', async () => {
        const mcpPort = await freePort();
        const r = spawnSync(process.execPath, [path.join(BIN, 'vant.js'), 'headless',
            '--port', String(mcpPort), '--api-port', String(held.port)],
            { cwd: ROOT, timeout: 60000, encoding: 'utf8', env: CHILD_ENV() });
        const out = String(r.stdout || '') + String(r.stderr || '');
        assert.notStrictEqual(r.status, 0, 'headless exited 0 with no REST listener: ' + out.slice(-400));
        assert.ok(!out.includes('Headless pod up'), 'headless claimed a pod was up: ' + out.slice(-400));
        assert.ok(out.includes('REST listener'), 'the refusal does not name the face: ' + out.slice(-400));
        assert.ok(out.includes('VANT_SERVER_PORT'), 'the REST refusal names the wrong knob: ' + out.slice(-400));
        assert.ok(out.includes('vant network port ' + held.port), 'the REST refusal names no hatch: ' + out.slice(-400));
    });

    await apin('P4 the named hatch answers: busy names the knobs, free says free', async () => {
        const busy = spawnSync(process.execPath, [path.join(BIN, 'network.js'), 'port', String(held.port)],
            { cwd: ROOT, timeout: 30000, encoding: 'utf8', env: CHILD_ENV() });
        const busyOut = String(busy.stdout || '') + String(busy.stderr || '');
        assert.strictEqual(busy.status, 1, 'a busy port did not exit 1: ' + busy.status + ' | ' + busyOut.slice(-200));
        assert.ok(/in use/.test(busyOut), 'the hatch does not say the port is in use: ' + busyOut.slice(-200));
        assert.ok(busyOut.includes('VANT_MCP_PORT'), 'the hatch does not name the knob: ' + busyOut.slice(-200));
        const open = await freePort();
        const free = spawnSync(process.execPath, [path.join(BIN, 'network.js'), 'port', String(open)],
            { cwd: ROOT, timeout: 30000, encoding: 'utf8', env: CHILD_ENV() });
        const freeOut = String(free.stdout || '') + String(free.stderr || '');
        assert.strictEqual(free.status, 0, 'a free port did not exit 0: ' + free.status + ' | ' + freeOut.slice(-200));
        assert.ok(/is free/.test(freeOut), 'the hatch does not say the port is free: ' + freeOut.slice(-200));
    });

    await apin('P5 CONTROL: a free port still starts the door (the guard does not refuse a healthy start)', () => {
        return new Promise((resolve, reject) => {
            freePort().then((port) => {
                const child = spawn(process.execPath, [path.join(BIN, 'mcp.js'), '-S', '-p', String(port)],
                    { cwd: ROOT, env: CHILD_ENV(), stdio: ['ignore', 'pipe', 'pipe'] });
                let out = '';
                let settled = false;
                const finish = (err) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(killer);
                    try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
                    if (err) reject(err); else resolve();
                };
                // The child is a SERVER by design: bound, and killed by this pin.
                const killer = setTimeout(() => finish(new Error('the door never announced its port: ' + out.slice(-200))), 30000);
                child.stdout.on('data', (c) => {
                    out += c;
                    if (out.includes('Server running on port ' + port)) finish(null);
                });
                child.stderr.on('data', (c) => { out += c; });
                child.once('exit', (code) => {
                    if (!settled) finish(new Error('the door exited ' + code + ' on a free port: ' + out.slice(-200)));
                });
            }).catch(reject);
        });
    });

    pin('P6 one builder: both faces require lib/port-guard (no second sentence)', () => {
        const fs = require('fs');
        const mcpBin = fs.readFileSync(path.join(BIN, 'mcp.js'), 'utf8');
        const libVant = fs.readFileSync(path.join(ROOT, 'lib', 'vant.js'), 'utf8');
        assert.ok(/require\('\.\.\/lib\/port-guard'\)/.test(mcpBin), 'bin/mcp.js builds its own sentence');
        assert.ok(/require\('\.\/port-guard'\)/.test(libVant), 'lib/vant.js does not use the one builder');
        // A second copy of the wording is the defect: only port-guard may spell it.
        const sentence = 'to see what holds it';
        assert.ok(!mcpBin.includes(sentence), 'bin/mcp.js repeats the refusal sentence');
        assert.ok(!libVant.includes(sentence), 'lib/vant.js repeats the refusal sentence');
    });

    await held.release();
    console.log(`\n${passed} passed, ${failed} failed\n`);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.message));
    process.exit(1);
});
