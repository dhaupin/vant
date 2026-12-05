#!/usr/bin/env node
'use strict';
/**
 * (leftovers) FOUR SMALL HONESTY DEFECTS, each reported by an earlier pass and
 * left unfixed because it belonged to a surface that pass did not own. They are
 * one class: the surface answers something plausible instead of the truth.
 *
 *   L1  `vant health --jsonn` (any typo) was IGNORED, so the flag read as
 *       accepted and a container healthcheck that meant the machine contract
 *       silently got the human surface. The flag set is closed now: an unknown
 *       flag refuses, exit 2 (the house usage code), naming what is known.
 *   L2  `vant config get <typo>` printed `<key>=null` with exit 0, so "this key
 *       is not configured" and "this key resolves to null" were the same
 *       answer. lib/config.has() asks the same resolver with a sentinel, and
 *       the CLI refuses an absent key with exit 2. A section key, a defaulted
 *       knob and an env override all still answer.
 *   L3  `HEAD /health` answered 404 while `GET /health` answered 200 — and HEAD
 *       is what a container healthcheck and most monitors actually send, so a
 *       live pod read as absent.
 *   L4  `vant server -h` meant `--host` while every sibling bin (mcp, health,
 *       vant) uses `-h` for help, so `-h` read like help and swallowed the next
 *       argument as a bind address. `--host`/`-H` take the address now.
 *
 * Every child carries a deadline (tests/child-bounds.test.js grades the class);
 * every pin runs in a throwaway cwd so the operator's models/ is never touched.
 *
 * Run: node tests/leftover-surface.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const SERVER_BIN = path.join(ROOT, 'bin', 'server.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-leftover-'));
delete process.env.VANT_BRAIN;

/** Run a node argv from the throwaway cwd. Bounded: 30s, then killed. */
function run(argv, env = {}) {
    const r = spawnSync(process.execPath, argv, {
        cwd: TMP,
        env: { ...process.env, VANT_GATE_QUIET: '1', ...env },
        encoding: 'utf8',
        timeout: 30000,
    });
    return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

/** GET/HEAD a path on an ephemeral loopback port, 5s bound. */
function request(port, method, urlPath) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: '127.0.0.1', port, method, path: urlPath, agent: false, timeout: 5000 },
            (res) => {
                let text = '';
                res.setEncoding('utf8');
                res.on('data', (c) => { text += c; });
                res.on('end', () => {
                    let json = null;
                    try { json = JSON.parse(text); } catch (e) { /* an empty HEAD body is expected */ }
                    resolve({ status: res.statusCode, headers: res.headers, text, json });
                });
            }
        );
        req.on('timeout', () => { req.destroy(new Error('request timed out')); });
        req.on('error', reject);
        req.end();
    });
}

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

async function main() {
    console.log('=== leftover-surface: four answers that were not the truth');

    // L1 — the closed flag set.
    await pin('L1a `vant health --bogus` refuses, exit 2, naming the flag', () => {
        const r = run([VANT, 'health', '--bogus']);
        assert.strictEqual(r.code, 2, 'exit ' + r.code + ' (a typo must be a usage error, not a run)');
        assert.ok(/unknown flag .*--bogus/.test(r.err), 'the refusal did not name the flag: ' + JSON.stringify(r.err.slice(-200)));
        assert.ok(/--json/.test(r.err), 'the refusal did not name the known flags');
    });
    await pin('L1b (control) `vant health --json` still answers the machine contract', () => {
        const r = run([VANT, 'health', '--json']);
        assert.ok(r.code === 0 || r.code === 1, 'exit ' + r.code + ' — --json must reach the verdict, not the flag refusal');
        const parsed = JSON.parse(r.out);
        assert.strictEqual(typeof parsed.ok, 'boolean', 'the JSON contract lost its ok field');
        assert.ok(Array.isArray(parsed.checks), 'the JSON contract lost its checks array');
    });

    // L2 — absent vs null.
    await pin('L2a `vant config get <typo>` refuses, exit 2', () => {
        const r = run([VANT, 'config', 'get', 'vant.no.such.key']);
        assert.strictEqual(r.code, 2, 'exit ' + r.code + ' — an absent key printed a value-shaped answer');
        assert.ok(/no such key .*vant\.no\.such\.key/.test(r.err), 'the refusal did not name the key: ' + JSON.stringify(r.err.slice(-200)));
        assert.ok(!/vant\.no\.such\.key=null/.test(r.out), 'the CLI still printed the null-shaped answer');
    });
    await pin('L2b (control) a defaulted knob, an env override and a section key all answer', () => {
        const def = run([VANT, 'config', 'get', 'mcp.port']);
        assert.strictEqual(def.code, 0, 'a defaulted knob refused (exit ' + def.code + ') — has() over-refuses');
        assert.ok(/^mcp\.port=\d+$/m.test(def.out.trim()), 'the defaulted knob printed ' + JSON.stringify(def.out.trim()));
        const env = run([VANT, 'config', 'get', 'mcp.port'], { VANT_MCP_PORT: '3737' });
        assert.ok(/mcp\.port=3737/.test(env.out), 'the env override did not resolve: ' + JSON.stringify(env.out.trim()));
        const section = run([VANT, 'config', 'get', 'github']);
        assert.strictEqual(section.code, 0, 'a section key refused (exit ' + section.code + ')');
        assert.ok(/^github=\{/.test(section.out.trim()), 'the section key printed ' + JSON.stringify(section.out.trim()));
    });

    // L3 — HEAD /health mirrors GET.
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const server = new Server({ port: 0, face: 'server' });
    await server.listen();
    const port = server.address().port;
    try {
        await pin('L3a (control) GET /health answers the liveness shape', async () => {
            const r = await request(port, 'GET', '/health');
            assert.strictEqual(r.status, 200);
            assert.ok(r.json && r.json.status === 'ok', 'GET /health lost its body');
        });
        await pin('L3b HEAD /health answers 200 with no body', async () => {
            const r = await request(port, 'HEAD', '/health');
            assert.strictEqual(r.status, 200, 'HEAD /health answered ' + r.status);
            assert.strictEqual(r.text, '', 'HEAD carried a body: ' + JSON.stringify(r.text.slice(0, 80)));
            assert.strictEqual(r.headers['content-type'], 'application/json', 'HEAD lost the GET headers');
        });
    } finally {
        await server.stop();
    }

    // L4 — -h is help here too.
    await pin('L4a `vant server -h` shows help instead of eating the next argument', () => {
        const r = run([SERVER_BIN, '-h']);
        assert.strictEqual(r.code, 0, 'exit ' + r.code);
        assert.ok(/Vant Server/.test(r.out), '`-h` did not print the help banner: ' + JSON.stringify(r.out.slice(0, 120)));
        assert.ok(/-H, --host/.test(r.out), 'the help does not document the -H alias');
        assert.ok(/-h, --help/.test(r.out), 'the help does not document -h as help');
    });
    await pin('L4b (control) --host still takes an address and refuses a missing one', () => {
        const bare = run([SERVER_BIN, '--host']);
        assert.strictEqual(bare.code, 2, 'a bare --host exited ' + bare.code);
        assert.ok(/--host needs an address/.test(bare.err), 'the refusal did not name --host: ' + JSON.stringify(bare.err.slice(-160)));
        const upper = run([SERVER_BIN, '-H']);
        assert.strictEqual(upper.code, 2, 'a bare -H exited ' + upper.code + ' — the alias is not wired to the same guard');
    });

    console.log(`\n=== leftover-surface: ${passed} passed, ${failed} failed ===`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
});
