#!/usr/bin/env node
/**
 * Runtime gap pins for two docs-exposed defects:
 *
 *   P1  vant node --enable-polling with a typed AGREE starts polling and stays up
 *   P2  vant node --enable-polling with any other answer exits 1 (manual mode)
 *   R1  vant_remote_call posts { tool, args } to /mcp/exec, never /rpc
 *   R2  remote_call sends apiKey as X-API-Key; a 401 door returns success false
 *   R3  remote_call returns the door's result on success
 *
 * Run: node tests/runtime-gaps.test.js
 */
'use strict';

require('./scratch-brain').scratchBrain('rg-runtime-gaps');

const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function check(name, ok, detail) {
    if (ok) {
        passed++;
        console.log('  ✓ ' + name);
    } else {
        failed++;
        console.log('  ✗ ' + name + ': ' + (detail || 'failed'));
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanEnv() {
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    delete env.VANT_AGREE_AUTO_SYNC;
    return env;
}

function runNode(args, input) {
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'node', ...args], {
        cwd: ROOT,
        env: cleanEnv(),
        input,
        encoding: 'utf8',
        timeout: 15000
    });
}

function unwrapTaint(value) {
    let out = value;
    for (let i = 0; i < 3 && out && out.schema === 'vant.taint/1' && 'value' in out; i++) {
        out = out.value;
    }
    return out;
}

function testPromptAgree() {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'node', '--enable-polling'], {
            cwd: ROOT,
            env: cleanEnv(),
            stdio: ['pipe', 'pipe', 'pipe']
        });
        let out = '';
        let err = '';
        let settled = false;
        const timer = setTimeout(() => finish(false, 'timed out; out=' + out.slice(-300) + ' err=' + err.slice(-200)), 15000);

        async function finish(ok, detail) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const aliveBeforeKill = child.exitCode === null && child.signalCode === null;
            if (aliveBeforeKill && ok) {
                try { child.kill('SIGTERM'); } catch (e) { /* best effort */ }
                await Promise.race([new Promise((r) => child.once('exit', r)), sleep(2000)]);
                if (child.exitCode === null && child.signalCode === null) {
                    try { child.kill('SIGKILL'); } catch (e) { /* best effort */ }
                }
            }
            check('typed AGREE starts vant node --enable-polling and keeps it up', ok, detail);
            resolve();
        }

        child.stdout.on('data', (chunk) => {
            out += String(chunk);
            if (/Poll: enabled \(opt-in confirmed\)/.test(out) && /Starting GitHub polling/.test(out)) {
                finish(true);
            }
        });
        child.stderr.on('data', (chunk) => { err += String(chunk); });
        child.on('exit', (code, signal) => {
            if (!settled) finish(false, 'exited early code=' + code + ' signal=' + signal + ' out=' + out.slice(-300) + ' err=' + err.slice(-200));
        });
        child.stdin.write('AGREE\n');
    });
}

async function testRemoteCall() {
    const sandbox = require('../lib/sandbox');
    const previousCaps = sandbox.defaultSandbox.getCapabilities();
    sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true });

    const network = require('../lib/network');
    const previousDomains = Array.isArray(network.CONFIG.allowedDomains) ? [...network.CONFIG.allowedDomains] : [];
    network.setAllowedDomains(['127.0.0.1']);

    const seen = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            seen.push({ method: req.method, url: req.url, key: req.headers['x-api-key'], body });
            if (req.headers['x-api-key'] !== 'remote-key') {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: -32600, message: 'Unauthorized' } }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ result: { ok: true, from: 'mock-door' } }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const mcp = require('../lib/mcp');

    try {
        const denied = unwrapTaint(await mcp.call('vant_remote_call', {
            host: '127.0.0.1', port, tool: 'brain_read', args: { name: 'identity' }
        }));
        check('remote_call surfaces a 401 door refusal as success false',
            denied && denied.success === false && /401/.test(String(denied.error || '')),
            JSON.stringify(denied));

        const ok = unwrapTaint(await mcp.call('vant_remote_call', {
            host: '127.0.0.1', port, tool: 'brain_read', args: { name: 'identity' }, apiKey: 'remote-key'
        }));
        check('remote_call returns the remote door result',
            ok && ok.success === true && ok.result && ok.result.ok === true && ok.result.from === 'mock-door',
            JSON.stringify(ok));

        check('remote_call posts to /mcp/exec and never /rpc',
            seen.length === 2 && seen.every((row) => row.method === 'POST' && row.url === '/mcp/exec'),
            JSON.stringify(seen));

        const last = seen[seen.length - 1] || {};
        check('remote_call sends apiKey as X-API-Key and body { tool, args }',
            last.key === 'remote-key' &&
            last.body === JSON.stringify({ tool: 'brain_read', args: { name: 'identity' } }),
            JSON.stringify(last));
    } finally {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        network.setAllowedDomains(previousDomains);
        sandbox.defaultSandbox.setCapabilities(previousCaps);
    }
}

(async () => {
    console.log('\nRUNTIME GAP PINS\n');

    await testPromptAgree();

    const deniedRun = runNode(['--enable-polling'], 'NO\n');
    const deniedOut = String(deniedRun.stdout || '') + String(deniedRun.stderr || '');
    check('wrong prompt answer keeps manual mode and exits 1',
        deniedRun.status === 1 && /Auto-polling NOT confirmed/.test(deniedOut) &&
        /nothing to serve/.test(deniedOut) && !/AUTO-POLLING ENABLED/.test(deniedOut),
        'status=' + deniedRun.status + ' out=' + deniedOut.slice(-300));

    await testRemoteCall();

    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${passed}`);
    console.log(`  Failed:  ${failed}`);
    process.exit(failed > 0 ? 1 : 0);
})();
