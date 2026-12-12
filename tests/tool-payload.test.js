#!/usr/bin/env node
/**
 * A tool call is an untrusted JSON document (vant#633).
 *
 * THE MEASUREMENT (on `10b3824e`, against a live MCP door and the in-process
 * seam - the numbers in the module header):
 *
 *   extra field          200, the tool ran, the smuggled key was ignored
 *   duplicate key        200, `{"a":1,"a":2}` arrived as `{a:2}`
 *   1000-level nesting   200, the nested object reached the handler
 *   2 MB body            413 (the door's own MCP_BODY_LIMIT, unchanged)
 *   10 MB, in-process    accepted - `mcp.execute(name, args)` had no cap
 *
 * The pins below therefore grade the CODE and the door STATUS. A body over
 * 1 MiB was already refused before this change, so the size pin is the
 * IN-PROCESS seam (which had no cap) plus the module's own text cap; the door
 * size control (T10) proves that path did not change.
 *
 *   T1  CONTROL: a normal payload parses and its keys survive
 *   T2  a duplicate key is refused on the text (module)
 *   T3  a duplicate key is refused at the DOOR (DISCRIMINATING: pre-fix 200)
 *   T4  an undeclared argument is refused at the DOOR (DISCRIMINATING: pre-fix
 *       200 and the tool answered)
 *   T5  1000-level nesting is refused at the DOOR, before it is parsed
 *       (DISCRIMINATING: pre-fix 200)
 *   T6  10 MB of arguments are refused in-process, typed 413 (DISCRIMINATING:
 *       pre-fix the tool ran)
 *   T7  the module's text cap refuses before parse (413)
 *   T8  an escaped-equivalent duplicate key (`"a"` and `"\u0061"`) is refused
 *   T9  CONTROL: a schema-less tool and an `additionalProperties:true` tool
 *       still accept an undeclared field (no over-reach)
 *   T10 CONTROL: the door's own 1 MiB BODY cap still answers 413
 *   T11 the tokenizer agrees with `JSON.parse` on a corpus of valid documents
 *   T12 the per-array / per-object / per-string / depth caps each refuse
 *   T13 the STDIO lane refuses a duplicate key on the text and dispatches
 *       nothing (DISCRIMINATING: pre-fix the tool ran - measured)
 *
 * Run: node tests/tool-payload.test.js
 */

'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { runBin } = require('./_child');

const ROOT = path.resolve(__dirname, '..');

// The door's rate limiter is per identity; this suite makes a handful of calls
// and must not be refused by its own budget.
process.env.VANT_MCP_RATE_LIMIT = process.env.VANT_MCP_RATE_LIMIT || '240';

const toolPayload = require(path.join(ROOT, 'lib', 'tool-payload'));
const errors = require(path.join(ROOT, 'lib', 'error'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

const results = { passed: 0, failed: 0 };

async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

function post(port, raw) {
    return new Promise((resolve) => {
        const req = http.request({
            host: '127.0.0.1', port, method: 'POST', path: '/mcp/exec',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) }
        }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message }));
        req.end(raw);
    });
}

(async () => {
    console.log('\n=== tool-payload ===\n');

    const srv = await mcp.start({ port: 0, bind: '127.0.0.1' });
    const port = srv.port;

    try {
        await pin('T1 (control) a normal payload parses and its keys survive', () => {
            const value = toolPayload.parse('{"tool":"vant_health","args":{"a":1,"b":[true,null,2.5e3]}}');
            assert.strictEqual(value.tool, 'vant_health', 'the tool name changed');
            assert.deepStrictEqual(value.args.b, [true, null, 2500], 'the array value changed');
        });

        await pin('T2 a duplicate key is refused on the text (module)', () => {
            let err = null;
            try { toolPayload.parse('{"a":1,"a":2}'); } catch (e) { err = e; }
            assert.ok(err, 'a duplicate key parsed silently');
            assert.strictEqual(err.code, 'E_TOOL_PAYLOAD_DUPLICATE_KEY', 'the refusal is not typed: ' + err.code);
            assert.strictEqual(errors.httpStatusFor(err), 400, 'the door status is ' + errors.httpStatusFor(err));
            assert.strictEqual(err.details && err.details.key, 'a', 'the refusal does not name the key: ' + JSON.stringify(err.details));
        });

        await pin('T3 a duplicate key is refused at the DOOR', async () => {
            const out = await post(port, '{"tool":"vant_health","args":{"a":1,"a":2}}');
            assert.strictEqual(out.status, 400, 'the door answered ' + out.status + ': ' + out.body.slice(0, 200));
            const body = JSON.parse(out.body);
            assert.strictEqual(body.error && body.error.reason, 'E_TOOL_PAYLOAD_DUPLICATE_KEY',
                'the refusal does not carry its code: ' + out.body.slice(0, 200));
        });

        await pin('T4 an undeclared argument is refused at the DOOR', async () => {
            const out = await post(port, '{"tool":"vant_config_get","args":{"key":"mcp.port","smuggled":{"deep":1}}}');
            assert.strictEqual(out.status, 400, 'the door answered ' + out.status + ': ' + out.body.slice(0, 200));
            const body = JSON.parse(out.body);
            assert.strictEqual(body.code, 'E_TOOL_ARGUMENT_UNKNOWN', 'the refusal is not typed: ' + out.body.slice(0, 200));
            assert.match(String(body.error), /smuggled/, 'the refusal does not name the field: ' + body.error);
            assert.doesNotMatch(String(body.error), /\{"deep"/, 'the refusal echoes the value it refused');
        });

        await pin('T5 1000-level nesting is refused at the DOOR', async () => {
            let raw = '{"tool":"vant_health","args":{"x":';
            for (let i = 0; i < 1000; i++) raw += '{"a":';
            raw += '1';
            for (let i = 0; i < 1000; i++) raw += '}';
            raw += '}}';
            const out = await post(port, raw);
            assert.strictEqual(out.status, 400, 'the door answered ' + out.status + ': ' + out.body.slice(0, 200));
            const body = JSON.parse(out.body);
            assert.strictEqual(body.error && body.error.reason, 'E_TOOL_PAYLOAD_INVALID',
                'the refusal does not carry its code: ' + out.body.slice(0, 200));
        });

        await pin('T6 10 MB of arguments are refused in-process, typed 413', async () => {
            let err = null;
            try {
                // Pre-fix this call ran the tool and answered the config value.
                await mcp.execute('vant_config_get', { key: 'mcp.port', pad: 'x'.repeat(10 * 1024 * 1024) });
            } catch (e) { err = e; }
            assert.ok(err, '10 MB of arguments were accepted in-process');
            assert.strictEqual(err.code, 'E_TOOL_PAYLOAD_TOO_LARGE', 'the refusal is not typed: ' + err.code);
            assert.strictEqual(errors.httpStatusFor(err), 413, 'the door status is ' + errors.httpStatusFor(err));
            assert.strictEqual(err.details && err.details.tool, 'vant_config_get', 'the refusal does not name the tool');
        });

        await pin('T7 the module refuses a text payload over the cap before parsing', () => {
            const big = '{"a":"' + 'x'.repeat(2 * 1024 * 1024) + '"}';
            let err = null;
            try { toolPayload.parse(big); } catch (e) { err = e; }
            assert.ok(err, 'a 2 MiB text payload parsed');
            assert.strictEqual(err.code, 'E_TOOL_PAYLOAD_TOO_LARGE', 'the refusal is not typed: ' + err.code);
            assert.strictEqual(errors.httpStatusFor(err), 413, 'the status is ' + errors.httpStatusFor(err));
        });

        await pin('T8 an escaped-equivalent duplicate key is refused', () => {
            let err = null;
            try { toolPayload.parse('{"a":1,"\\u0061":2}'); } catch (e) { err = e; }
            assert.ok(err, '"a" and "\\u0061" are the same key and were read as two');
            assert.strictEqual(err.code, 'E_TOOL_PAYLOAD_DUPLICATE_KEY', 'the refusal is not typed: ' + err.code);
        });

        await pin('T9 (control) a schema-less tool still accepts an undeclared field', () => {
            assert.strictEqual(toolPayload.declaredKeys(undefined), null, 'a missing schema closed the object');
            assert.strictEqual(toolPayload.declaredKeys({ type: 'object' }), null, 'a bare object schema closed the object');
            assert.deepStrictEqual(toolPayload.declaredKeys({ type: 'object', properties: {} }), null,
                'an empty properties map closed the object');
            assert.deepStrictEqual(
                toolPayload.declaredKeys({ type: 'object', properties: { a: { type: 'string' } }, additionalProperties: true }),
                null, 'additionalProperties:true was ignored');
            assert.deepStrictEqual(
                toolPayload.declaredKeys({ type: 'object', properties: { a: { type: 'string' } } }),
                ['a'], 'a declared-property schema is not closed');
            // The positive half: nothing is refused.
            const args = { anything: 1, nested: { deep: 2 } };
            assert.strictEqual(toolPayload.assertArguments('legacy_tool', args, { type: 'object' }), args,
                'a schema-less tool lost its arguments');
            assert.deepStrictEqual(toolPayload.assertArguments('open_tool', { extra: 1 },
                { type: 'object', properties: { a: {} }, additionalProperties: true }), { extra: 1 },
                'an additionalProperties:true tool lost an undeclared field');
        });

        await pin('T10 (control) the door still refuses a 2 MB body with 413', async () => {
            const out = await post(port, '{"tool":"vant_health","args":{"pad":"' + 'x'.repeat(2 * 1024 * 1024) + '"}}');
            assert.strictEqual(out.status, 413, 'the body cap answered ' + out.status + ': ' + out.body.slice(0, 160));
            assert.match(out.body, /too large/i, 'the body cap message changed: ' + out.body.slice(0, 160));
        });

        await pin('T11 the tokenizer agrees with JSON.parse on a corpus', () => {
            const corpus = [
                '{}', '[]', '0', '-0', '1.5e-3', 'true', 'false', 'null',
                '"a\\tb\\u00e9\\/"', '{"a":{"b":[1,2,{"c":null}]}}',
                ' \n\t{ "a" : [ 1 , 2 ] } \r\n',
                '{"k":-12.25E+4}', '["\\ud83d\\ude00"]', '{"":""}'
            ];
            for (const text of corpus) {
                assert.deepStrictEqual(toolPayload.parse(text), JSON.parse(text),
                    'the gate disagreed with JSON.parse on ' + JSON.stringify(text));
            }
            for (const bad of ['', '{', '{"a":}', '{"a" 1}', '[1,]', 'tru', '01', '{"a":1}x', '"\\x"']) {
                assert.throws(() => toolPayload.parse(bad), (e) => e.code === 'E_TOOL_PAYLOAD_INVALID',
                    'a malformed document passed: ' + JSON.stringify(bad));
            }
        });

        await pin('T12 the per-array, per-object, per-string and depth caps each refuse', () => {
            const cases = [
                ['array', { list: new Array(toolPayload.MAX_ARRAY + 1).fill(1) }, /items/],
                ['object', Object.fromEntries(Array.from({ length: toolPayload.MAX_KEYS + 1 }, (_, i) => ['k' + i, 1])), /keys/],
                ['depth', (() => { let v = 1; for (let i = 0; i <= toolPayload.MAX_DEPTH; i++) v = { a: v }; return v; })(), /deeper/],
                ['string', { s: 'x'.repeat(toolPayload.MAX_STRING + 1) }, /string longer/]
            ];
            for (const [label, args, re] of cases) {
                let err = null;
                try { toolPayload.assertArguments('cap_tool', args, { type: 'object' }); } catch (e) { err = e; }
                assert.ok(err, 'the ' + label + ' cap did not refuse');
                assert.strictEqual(err.code, 'E_TOOL_PAYLOAD_INVALID', 'the ' + label + ' refusal is not typed: ' + err.code);
                assert.match(String(err.message), re, 'the ' + label + ' refusal is unclear: ' + err.message);
            }
        });
        await pin('T13 the stdio lane refuses a duplicate key on the text (-32700, nothing dispatched)', async () => {
            // The child gets its own models root, so this suite never arms a
            // door against the operator's brain.
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-stdio-'));
            fs.mkdirSync(path.join(root, 'models', 'private', 'vant'), { recursive: true });
            fs.writeFileSync(path.join(root, 'models', 'private', 'vant', 'identity.md'), '# identity\n');
            fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({
                stack: ['vant'], currentBrain: 'vant', currentBrainType: 'private'
            }));
            const env = Object.assign({}, process.env, { VANT_GATE_QUIET: '1', VANT_ALLOW_SCRATCH_BRAIN: '1' });
            delete env.VANT_BRAIN;
            const reply = (stdout) => {
                const line = String(stdout).split('\n').reverse().find((l) => l.trim().startsWith('{'));
                assert(line, 'the stdio lane printed no JSON reply: ' + String(stdout).slice(0, 300));
                return JSON.parse(line);
            };
            try {
                const bad = await runBin(path.join(ROOT, 'bin', 'mcp.js'), ['--stdio'], {
                    cwd: root, env, label: 'mcp stdio',
                    input: '{"jsonrpc":"2.0","id":1,"method":"vant_health","params":{"a":1,"a":2}}'
                });
                const refused = reply(bad);
                assert.strictEqual(refused.error && refused.error.code, -32700,
                    'the stdio lane answered ' + JSON.stringify(refused).slice(0, 300));
                assert.strictEqual(refused.error.reason, 'E_TOOL_PAYLOAD_DUPLICATE_KEY',
                    'the refusal is not typed: ' + JSON.stringify(refused.error).slice(0, 300));
                assert.strictEqual(refused.result, undefined, 'the tool ran on a duplicate-key payload');

                // CONTROL: the same lane still answers a valid request.
                const ok = await runBin(path.join(ROOT, 'bin', 'mcp.js'), ['--stdio'], {
                    cwd: root, env, label: 'mcp stdio',
                    input: '{"jsonrpc":"2.0","id":2,"method":"vant_health","params":{}}'
                });
                const answered = reply(ok);
                assert.ok(answered.result, 'a valid stdio request was refused: ' + JSON.stringify(answered).slice(0, 300));
                assert.strictEqual(answered.error, undefined, 'a valid stdio request answered an error');
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    } finally {
        try { await new Promise((resolve) => srv.server.close(resolve)); } catch (e) { /* already down */ }
    }

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(results.failed ? 1 : 0);
})().catch((e) => { console.error('FATAL ' + (e && e.stack || e)); process.exit(1); });
