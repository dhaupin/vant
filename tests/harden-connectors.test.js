#!/usr/bin/env node
/**
 * Connector hardening pins (T1092-VANT-CF0H5).
 *
 * Four classes found by reading lib/connectors/ and lib/remote.js:
 *
 *   A. A child interpreter may not buffer output without a ceiling. BaseConnector
 *      and RustConnector collected stdout/stderr forever; one 2 MiB print now
 *      refuses by name on either stream (stdout or stderr) and the deadline
 *      still hard-kills with the same one-settlement guard.
 *
 *   B. compute.invoke() builds source by interpolating the function name and the
 *      JSON arguments. Double-quoted strings INTERPOLATE in Ruby (`#{}`), Julia
 *      (`$()`), and PHP (`$var`), and the Rust raw string ended at a `"#` inside
 *      the arguments. Ruby/Julia/PHP/Go now emit escaped literals, Python emits
 *      True/False/None, Rust uses a plain escaped literal, and every connector
 *      refuses a function name that is not a dotted identifier.
 *
 *   C. GoConnector passed the Go SOURCE as `go run <argv>` (a filename);
 *      every eval/invoke failed. It now writes a mkdtemp main.go and removes it.
 *      RustConnector.run used a predictable /tmp/vant-rust-<pid>-<ms> binary and
 *      ignored the caller's timeout; it now uses mkdtemp and threads timeout.
 *
 *   D. Provider surfaces: GitHub/Gitea stored RAW owner/repo segments after
 *      validating their encoded form and discarding it, so `repo: 'o/r?x=1'`
 *      injected a query into every endpoint. Non-object contents answers
 *      (a directory listing array) read as `undefined` or threw raw TypeError.
 *      Pinecone followed redirects with its Api-Key header attached. CrewAI
 *      crashed on null skill rows. SidecarConnector dropped its handle on an
 *      eval failure without stopping the live process, leaked an unhealthy
 *      handle, and skipped its kill backstop when /stop rejected. Git tree
 *      answers with malformed rows threw raw TypeErrors.
 *
 * Pre-fix discrimination was probed on every pin: each finding-shaped pin
 * fails on the pre-fix file and passes here. No sockets; fake fetch responses
 * and stubbed `_request`/`_launch` only. The Python real-invoke pin skips
 * honestly when python3 is absent.
 *
 * Run: node tests/harden-connectors.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { BaseConnector, MAX_OUTPUT_BYTES } = require(path.join(ROOT, 'lib/connectors/base'));
const wire = require(path.join(ROOT, 'lib/connectors/wire'));
const python = require(path.join(ROOT, 'lib/connectors/python'));
const ruby = require(path.join(ROOT, 'lib/connectors/ruby'));
const php = require(path.join(ROOT, 'lib/connectors/php'));
const julia = require(path.join(ROOT, 'lib/connectors/julia'));
const go = require(path.join(ROOT, 'lib/connectors/go'));
const nodeConn = require(path.join(ROOT, 'lib/connectors/node'));
const { RustConnector } = require(path.join(ROOT, 'lib/connectors/rust'));
const { SidecarConnector } = require(path.join(ROOT, 'lib/connectors/sidecar'));
const { CrewAIConnector } = require(path.join(ROOT, 'lib/connectors/crewai'));
const { PineconeConnector } = require(path.join(ROOT, 'lib/connectors/pinecone'));
const { GitHubProvider } = require(path.join(ROOT, 'lib/connectors/github'));
const { GiteaProvider } = require(path.join(ROOT, 'lib/connectors/gitea'));

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        const detail = (e && e.message) || String(e);
        failures.push(name + ': ' + detail);
        console.log('  ✗ ' + name + ': ' + detail.split('\n')[0]);
    }
}

function throwsCode(fn, code) {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    assert.ok(err, 'expected a refusal, got none');
    assert.strictEqual(err.code, code, 'wanted ' + code + ', got ' + (err.code || err.message));
    return err;
}

class NodeArgv extends BaseConnector {
    getLang() { return 'node'; }
    getCmd() { return process.execPath; }
    getArgs(code) { return ['-e', code]; }
}

(async () => {
    console.log('\nCONNECTOR HARDENING (T1092-VANT-CF0H5)\n');

    // ── A. subprocess output ceiling and deadline ───────────────────────────
    await test('A1 a stdout flood past the cap rejects and kills the child', async () => {
        assert.strictEqual(MAX_OUTPUT_BYTES, 1024 * 1024);
        const started = Date.now();
        let err = null;
        try {
            await new NodeArgv().execute(`process.stdout.write('x'.repeat(${MAX_OUTPUT_BYTES + 4096}))`, { timeout: 8000 });
        } catch (e) { err = e; }
        assert.ok(err, 'a 1 MiB+ stdout flood resolved successfully');
        assert.match(err.message, /output exceeded/i);
        assert.match(err.message, /stdout/i);
        assert.ok(Date.now() - started < 8000, 'the cap did not short-circuit the 30s deadline');
    });

    await test('A2 a stderr flood past the cap also rejects', async () => {
        let err = null;
        try {
            await new NodeArgv().execute(`process.stderr.write('y'.repeat(${MAX_OUTPUT_BYTES + 4096}))`, { timeout: 8000 });
        } catch (e) { err = e; }
        assert.ok(err, 'a 1 MiB+ stderr flood resolved successfully');
        assert.match(err.message, /output exceeded/i);
        assert.match(err.message, /stderr/i);
    });

    await test('A3 (control) small output still resolves with the same shape', async () => {
        const r = await new NodeArgv().execute("process.stdout.write('hello')", { timeout: 5000 });
        assert.strictEqual(r.success, true);
        assert.strictEqual(r.stdout, 'hello');
        assert.strictEqual(r.code, 0);
    });

    await test('A4 a hung child still rejects at the deadline', async () => {
        const started = Date.now();
        let err = null;
        try {
            await new NodeArgv().execute('setInterval(() => {}, 1000)', { timeout: 150 });
        } catch (e) { err = e; }
        assert.ok(err, 'the hung child resolved');
        assert.match(err.message, /timed out after 150ms/i);
        assert.ok(Date.now() - started < 3000, 'the timeout path took too long');
    });

    // ── B. data-to-code in invoke() codegen ─────────────────────────────────
    await test('B1 wire.identifier refuses code-shaped function names', async () => {
        throwsCode(() => wire.identifier('__import__("os").system("id")', 'fn'), 'VAF_INPUT_INVALID');
        throwsCode(() => wire.identifier("f(); require('fs')", 'fn'), 'VAF_INPUT_INVALID');
        assert.strictEqual(wire.identifier('numpy.linalg.eig', 'fn'), 'numpy.linalg.eig');
        assert.strictEqual(wire.identifier('Calculator.sum', 'fn'), 'Calculator.sum');
    });

    await test('B2 each language _funcToCode refuses a code-shaped function name', async () => {
        const bad = '__import__("os").system("id")';
        for (const conn of [python, ruby, php, julia, go, nodeConn]) {
            throwsCode(() => conn._funcToCode(bad, {}), 'VAF_INPUT_INVALID');
        }
        const r = new RustConnector();
        const origEval = r.eval;
        try {
            r.eval = async () => ({ success: true });
            await assert.rejects(() => r.invoke(bad, {}), (e) => e && e.code === 'VAF_INPUT_INVALID');
        } finally { r.eval = origEval; }
    });

    await test('B3 Ruby arguments use single-quoted literals, so #{} cannot interpolate', async () => {
        const code = ruby._funcToCode('puts', { a: '#{1+1}', b: true, c: null, d: "it's\\ok" });
        assert.ok(code.includes("'#{1+1}'"), 'payload not single-quoted: ' + code);
        assert.ok(!code.includes('"#{1+1}"'), 'payload stayed in a double-quoted string: ' + code);
        assert.ok(code.includes("'a' => '#{1+1}'"), 'hash key/value literal lost: ' + code);
        assert.ok(code.includes('true') && code.includes('nil'), 'boolean/null mapping broken: ' + code);
        assert.ok(code.includes("'it\\'s\\\\ok'"), 'single-quote/backslash escape broken: ' + code);
    });

    await test('B4 Julia string literals escape $ in values and object keys', async () => {
        const code = julia._funcToCode('println', { $key: '$(1+1)', plain: '$x' });
        assert.ok(code.includes('"\\$key"'), 'object key dollar was not escaped: ' + code);
        assert.ok(code.includes('"\\$(1+1)"'), 'value interpolation was not escaped: ' + code);
        assert.ok(code.includes('"\\$x"'), 'bare dollar was not escaped: ' + code);
        assert.ok(!code.includes('"$key"') && !code.includes('"$(1+1)"'), 'an unescaped interpolation survived: ' + code);
        // control: a plain string is byte-identical to the pinned shape
        assert.ok(code.includes('"plain" => "\\$x"'));
    });

    await test('B5 PHP arguments use single-quoted strings and PHP arrays', async () => {
        const code = php._funcToCode('json_encode', { a: '$x', b: true, c: null, d: "it's\\ok" });
        assert.ok(code.includes("['a' => '$x', 'b' => true, 'c' => null, 'd' => 'it\\'s\\\\ok']"), 'PHP literal wrong: ' + code);
        assert.ok(!code.includes('"$x"'), 'dollar payload stayed in a double-quoted string: ' + code);
        const listCode = php._funcToCode('json_encode', [1, 'two']);
        assert.ok(listCode.includes("[1, 'two']"), 'PHP list literal wrong: ' + listCode);
    });

    await test('B6 Python emits True/False/None and escaped strings (real python3 invoke works)', async () => {
        const code = python._funcToCode('json.dumps', { a: true, b: false, c: null, d: 'x' });
        assert.ok(code.includes('{"a": True, "b": False, "c": None, "d": "x"}'), 'Python literal wrong: ' + code);
        assert.ok(!code.includes('"a":true'), 'JSON booleans leaked into Python: ' + code);
        const shortcut = python._funcToCode('json.load', { x: true });
        assert.ok(shortcut.includes('import json; json.load({"x": True})'), 'shortcut literal wrong: ' + shortcut);

        if (await python.ping()) {
            const r = await python.invoke('json.dumps', { flag: true, empty: null, text: '$(x)' });
            assert.strictEqual(r.success, true, 'real python invoke failed: ' + JSON.stringify(r).slice(0, 200));
            const parsed = JSON.parse(r.stdout);
            assert.deepStrictEqual(parsed, { flag: true, empty: null, text: '$(x)' });
        } else {
            console.log('    (skip real python3 invoke: python3 not on PATH)');
        }
    });

    await test('B7 Rust invoke uses a plain escaped literal, not a breakable r# raw string', async () => {
        const r = new RustConnector();
        let captured = null;
        const origEval = r.eval;
        try {
            r.eval = async (code) => { captured = code; return { success: true }; };
            const payload = 'x"#); println!("INJECT"); //';
            await r.invoke('f', { a: payload });
            const display = 'f(' + JSON.stringify({ a: payload }) + ')';
            const expected = 'println!("{}", "' + display
                .replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '");';
            assert.strictEqual(captured, expected, 'Rust codegen changed unexpectedly: ' + captured);
            assert.ok(!captured.includes('r#'), 'raw string delimiter still present: ' + captured);
        } finally { r.eval = origEval; }
    });

    await test('B8 Go codegen emits Go literals (object -> map, bool/null -> true/nil) and imports fmt once', async () => {
        const code = go._funcToCode('fmt.Println', { a: true, b: null, c: 'x' });
        assert.ok(code.includes('map[string]interface{}{"a": true, "b": nil, "c": "x"}'), 'Go literal wrong: ' + code);
        assert.ok(!code.includes('{"a":true'), 'JSON braces leaked into Go: ' + code);
        const fmtImports = (code.match(/"fmt"/g) || []).length;
        assert.strictEqual(fmtImports, 1, 'fmt imported twice: ' + code);
        const single = go._funcToCode('len', [1, 2]);
        assert.ok(single.includes('result := len([]interface{}{1, 2})'), 'single-identifier Go code wrong: ' + single);
    });

    // ── C. Go and Rust file/temp execution ──────────────────────────────────
    await test('C1 Go eval writes a temp main.go and removes it after the run', async () => {
        const origLaunch = go._launch;
        const seen = [];
        try {
            go._launch = async (cmd, args, options) => {
                seen.push({
                    cmd,
                    args: args.slice(),
                    options,
                    exists: fs.existsSync(args[1]),
                    content: fs.existsSync(args[1]) ? fs.readFileSync(args[1], 'utf8') : null
                });
                return { code: 0, stdout: '4', stderr: '', success: true };
            };
            const r = await go.eval('fmt.Println(2 + 2)', { timeout: 1234 });
            assert.strictEqual(r.success, true);
            assert.strictEqual(seen.length, 1);
            assert.strictEqual(seen[0].cmd, 'go');
            assert.strictEqual(seen[0].args[0], 'run');
            assert.strictEqual(seen[0].options.timeout, 1234);
            assert.strictEqual(seen[0].exists, true, 'go run was pointed at a non-file: ' + seen[0].args[1].slice(0, 60));
            assert.ok(seen[0].content.includes('package main'));
            assert.ok(seen[0].content.includes('fmt.Println(2 + 2)'));
            assert.strictEqual(fs.existsSync(seen[0].args[1]), false, 'temp main.go survived the run');
            assert.strictEqual(fs.existsSync(path.dirname(seen[0].args[1])), false, 'temp go dir survived the run');
        } finally { go._launch = origLaunch; }
    });

    await test('C2 Go invoke escapes the call text inside a valid Go string and still uses a temp file', async () => {
        const origLaunch = go._launch;
        let captured = null;
        try {
            go._launch = async (cmd, args) => {
                captured = { path: args[1], content: fs.readFileSync(args[1], 'utf8') };
                return { code: 0, stdout: '', stderr: '', success: true };
            };
            await go.invoke('fmt.Println', ['a"b']);
            const display = 'fmt.Println(' + JSON.stringify(['a"b']) + ')';
            assert.ok(captured.content.includes('fmt.Println(' + JSON.stringify(display) + ')'),
                'display string was not escaped as a Go literal: ' + captured.content);
            assert.strictEqual(fs.existsSync(captured.path), false, 'temp main.go survived invoke');
        } finally { go._launch = origLaunch; }
    });

    await test('C3 Go eval removes its temp dir when the spawn fails', async () => {
        const origLaunch = go._launch;
        let capturedPath = null;
        try {
            go._launch = async (cmd, args) => {
                capturedPath = args[1];
                throw new Error('spawn boom');
            };
            await assert.rejects(() => go.eval('fmt.Println(1)', { timeout: 1000 }), /spawn boom/);
            assert.ok(capturedPath);
            assert.strictEqual(fs.existsSync(path.dirname(capturedPath)), false, 'temp dir survived a spawn failure');
        } finally { go._launch = origLaunch; }
    });

    await test('C4 Rust _spawn inherits the BaseConnector output ceiling', async () => {
        let err = null;
        try {
            await new RustConnector()._spawn(process.execPath,
                ['-e', `process.stdout.write('z'.repeat(${MAX_OUTPUT_BYTES + 4096}))`], 8000);
        } catch (e) { err = e; }
        assert.ok(err, 'RustConnector._spawn still buffered a 1 MiB+ flood unbounded');
        assert.match(err.message, /output exceeded/i);
    });

    await test('C5 Rust run uses a mkdtemp directory, honors the caller timeout, and removes the directory', async () => {
        const r = new RustConnector();
        const origSpawn = r._spawn;
        let compileCall = null;
        try {
            r._spawn = async (cmd, args, timeout) => {
                compileCall = { cmd, args: args.slice(), timeout };
                const outIdx = args.indexOf('-o');
                const binPath = args[outIdx + 1];
                return {
                    code: 1, stdout: '',
                    stderr: 'compile ok? dir-exists=' + fs.existsSync(path.dirname(binPath)),
                    success: false
                };
            };
            const res = await r.run('/tmp/whatever.rs', [], { timeout: 1234 });
            assert.strictEqual(res.success, false);
            assert.ok(compileCall, 'compile never ran');
            assert.strictEqual(compileCall.timeout, 1234, 'caller timeout was ignored');
            const outIdx = compileCall.args.indexOf('-o');
            const binPath = compileCall.args[outIdx + 1];
            assert.notStrictEqual(path.dirname(binPath), os.tmpdir(), 'binary landed directly in shared /tmp: ' + binPath);
            assert.ok(/dir-exists=true/.test(res.stderr), 'mkdtemp dir was not there for compile');
            assert.strictEqual(fs.existsSync(path.dirname(binPath)), false, 'rust run temp dir survived');
        } finally { r._spawn = origSpawn; }
    });

    // ── D. provider and connector boundary gaps ─────────────────────────────
    await test('D1 GitHub encodes owner/repo into the base path (no query injection)', async () => {
        const p = new GitHubProvider({ repo: 'o/r?x=1', token: 't' });
        const seen = [];
        p._request = async (endpoint) => { seen.push(endpoint); return {}; };
        await p.getIssue(3);
        assert.strictEqual(seen[0], '/repos/o/r%3Fx%3D1/issues/3');
        const ownerInjected = new GitHubProvider({ repo: 'o#frag/r', token: 't' });
        const seen2 = [];
        ownerInjected._request = async (endpoint) => { seen2.push(endpoint); return {}; };
        await ownerInjected.getIssue(4);
        assert.strictEqual(seen2[0], '/repos/o%23frag/r/issues/4');
        // control: ordinary owner/repo unchanged
        const plain = new GitHubProvider({ repo: 'o/r', token: 't' });
        const seen3 = [];
        plain._request = async (endpoint) => { seen3.push(endpoint); return {}; };
        await plain.getIssue(5);
        assert.strictEqual(seen3[0], '/repos/o/r/issues/5');
    });

    await test('D2 Gitea encodes owner/repo into the base path (no query injection)', async () => {
        const g = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r?x=1', token: 't' });
        const seen = [];
        g._request = async (endpoint) => { seen.push(endpoint); return []; };
        await g.getIssues();
        assert.strictEqual(seen[0], '/repos/o/r%3Fx%3D1/issues');
        const ownerInjected = new GiteaProvider({ url: 'https://gitea.example', repo: 'o#frag/r', token: 't' });
        const seen2 = [];
        ownerInjected._request = async (endpoint) => { seen2.push(endpoint); return []; };
        await ownerInjected.getIssues();
        assert.strictEqual(seen2[0], '/repos/o%23frag/r/issues');
        // control
        const plain = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        const seen3 = [];
        plain._request = async (endpoint) => { seen3.push(endpoint); return []; };
        await plain.getIssues();
        assert.strictEqual(seen3[0], '/repos/o/r/issues');
    });

    await test('D3 GitHub getFile/getFileSha refuse a directory listing instead of undefined', async () => {
        const p = new GitHubProvider({ repo: 'o/r', token: 't' });
        p._request = async () => ([{ name: 'a.md', type: 'file' }]);
        await assert.rejects(() => p.getFile('docs'), (e) => e && e.code === 'API_RESPONSE_ERROR');
        await assert.rejects(() => p.getFileSha('docs'), (e) => e && e.code === 'API_RESPONSE_ERROR');
        const ok = new GitHubProvider({ repo: 'o/r', token: 't' });
        ok._request = async () => ({ encoding: 'base64', content: Buffer.from('hello').toString('base64'), sha: 's1' });
        assert.strictEqual(await ok.getFile('docs/a.md'), 'hello');
        assert.strictEqual(await ok.getFileSha('docs/a.md'), 's1');
    });

    await test('D4 GitHub setFile refuses a directory listing at the SHA pre-fetch (no blind PUT)', async () => {
        const p = new GitHubProvider({ repo: 'o/r', token: 't' });
        const calls = [];
        p._request = async (endpoint, options = {}) => {
            calls.push({ endpoint, method: options.method || 'GET' });
            return [{ name: 'a.md' }];
        };
        await assert.rejects(() => p.setFile('docs', 'body'), (e) => e && e.code === 'API_RESPONSE_ERROR');
        assert.strictEqual(calls.length, 1, 'a PUT went out after a malformed contents answer');
        assert.notStrictEqual(calls[0].method, 'PUT');
    });

    await test('D5 Gitea contents/blob/tree answers with the wrong shape refuse typed', async () => {
        const g = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        g._request = async () => ([{ name: 'dir' }]);
        await assert.rejects(() => g.getFileContent('docs'), (e) => e && e.code === 'API_RESPONSE_ERROR');
        await assert.rejects(() => g.getBlob('s1'), (e) => e && e.code === 'API_RESPONSE_ERROR');
        await assert.rejects(() => g.getTree('HEAD', true), (e) => e && e.code === 'API_RESPONSE_ERROR');
        g._request = async () => ({ content: Buffer.from('hello').toString('base64'), sha: 's1', tree: [{ path: 'a.md', type: 'blob', sha: 's1' }] });
        assert.strictEqual(await g.getFileContent('docs/a.md'), 'hello');
        assert.strictEqual((await g.getBlob('s1')).content, 'hello');
        assert.strictEqual((await g.getTree('HEAD', true)).length, 1);
    });

    await test('D6 Pinecone refuses a redirect instead of replaying Api-Key', async () => {
        const prevFetch = global.fetch;
        const calls = [];
        try {
            global.fetch = async (url, opts) => {
                calls.push({ url: String(url), opts: opts || {} });
                return { ok: false, status: 302, type: 'opaqueredirect', text: async () => '' };
            };
            const c = new PineconeConnector({ apiKey: 'k', environment: 'us-west1-gcp', index: 'vant-memory' });
            const res = await c.search('q', { vector: [0.1] });
            assert.strictEqual(res.ok, false);
            assert.match(String(res.error), /redirect/i, 'redirect refusal not named: ' + res.error);
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0].opts.redirect, 'manual');
        } finally { global.fetch = prevFetch; }
    });

    await test('D7 CrewAI brainToAgent skips null/primitive skill rows instead of throwing', async () => {
        const c = new CrewAIConnector();
        const origLog = console.log;
        console.log = () => {};
        try {
            const agent = c.brainToAgent({ skills: [null, 5, 'x', { name: 'remember', description: 'recall' }] });
            assert.strictEqual(agent.tools.length, 1);
            assert.strictEqual(agent.tools[0].name, 'remember');
            assert.ok(agent.backstory.includes('remember: recall'));
        } finally { console.log = origLog; }
    });

    await test('D8 SidecarConnector stops and kills its handle when an eval fails', async () => {
        const sidecarRuntime = require(path.join(ROOT, 'lib/sidecar'));
        const saved = {
            buildSpec: sidecarRuntime.buildSpec,
            spawnAndWait: sidecarRuntime.spawnAndWait,
            healthy: sidecarRuntime.healthy,
            evalOn: sidecarRuntime.evalOn,
            stop: sidecarRuntime.stop
        };
        let stopped = false;
        let killed = false;
        try {
            sidecarRuntime.buildSpec = () => ({ lang: 'julia', host: '127.0.0.1', port: 1, token: 't' });
            sidecarRuntime.spawnAndWait = async (spec) => ({
                proc: { exitCode: null, kill() { killed = true; } },
                spec
            });
            sidecarRuntime.healthy = async () => true;
            sidecarRuntime.evalOn = async () => { throw new Error('transport broke'); };
            sidecarRuntime.stop = async () => { stopped = true; };
            const c = new SidecarConnector({ lang: 'julia', mode: 'sidecar' });
            const res = await c.eval('println(1)');
            assert.strictEqual(res.success, false);
            assert.match(res.stderr, /transport broke/);
            assert.strictEqual(stopped, true, 'eval failure dropped the handle without /stop');
            assert.strictEqual(killed, true, 'eval failure dropped the handle without killing the process');
            assert.strictEqual(c._handle, null);
        } finally {
            Object.assign(sidecarRuntime, saved);
        }
    });

    await test('D9 SidecarConnector stops and kills an unhealthy handle before respawning', async () => {
        const sidecarRuntime = require(path.join(ROOT, 'lib/sidecar'));
        const saved = {
            buildSpec: sidecarRuntime.buildSpec,
            spawnAndWait: sidecarRuntime.spawnAndWait,
            healthy: sidecarRuntime.healthy,
            stop: sidecarRuntime.stop
        };
        const oldHandle = {
            proc: { exitCode: null, kill() { this.killed = true; } },
            spec: { lang: 'julia', port: 1, token: 'old' }
        };
        const newHandle = {
            proc: { exitCode: null, kill() {} },
            spec: { lang: 'julia', port: 2, token: 'new' }
        };
        let stoppedSpec = null;
        try {
            sidecarRuntime.healthy = async () => false;
            sidecarRuntime.stop = async (spec) => { stoppedSpec = spec; };
            sidecarRuntime.spawnAndWait = async () => newHandle;
            sidecarRuntime.buildSpec = () => newHandle.spec;
            const c = new SidecarConnector({ lang: 'julia', mode: 'sidecar' });
            c._handle = oldHandle;
            const spec = await c._ensureSidecar();
            assert.strictEqual(spec, newHandle.spec);
            assert.strictEqual(stoppedSpec, oldHandle.spec, 'old handle never got /stop');
            assert.strictEqual(oldHandle.proc.killed, true, 'unhealthy old process survived');
            assert.strictEqual(c._handle, newHandle);
        } finally {
            Object.assign(sidecarRuntime, saved);
        }
    });

    await test('D10 GitHub and Gitea trees refuse malformed rows instead of a raw TypeError', async () => {
        const gh = new GitHubProvider({ repo: 'o/r', token: 't' });
        gh._request = async () => ({ tree: [null], truncated: false });
        await assert.rejects(() => gh.getTree('HEAD'), (e) => e && e.name === 'VantError');
        const g = new GiteaProvider({ url: 'https://gitea.example', repo: 'o/r', token: 't' });
        g._request = async () => ({ tree: [5] });
        await assert.rejects(() => g.getTree('HEAD'), (e) => e && e.code === 'API_RESPONSE_ERROR');
    });

    await test('D11 SidecarConnector.stop kills its process when /stop rejects', async () => {
        const sidecarRuntime = require(path.join(ROOT, 'lib/sidecar'));
        const saved = { stop: sidecarRuntime.stop };
        const handle = {
            proc: { exitCode: null, kill() { this.killed = true; } },
            spec: { lang: 'julia', port: 3, token: 't' }
        };
        try {
            sidecarRuntime.stop = async () => { throw new Error('stop endpoint broke'); };
            const c = new SidecarConnector({ lang: 'julia', mode: 'sidecar' });
            c._handle = handle;
            await c.stop();
            assert.strictEqual(handle.proc.killed, true, '/stop rejection left the process alive');
            assert.strictEqual(c._handle, null, 'handle survived a failed stop');
        } finally {
            Object.assign(sidecarRuntime, saved);
        }
    });

    console.log(`\n=== harden-connectors: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log(failures.map(f => '  - ' + f).join('\n'));
        process.exit(1);
    }
})();
