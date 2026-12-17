#!/usr/bin/env node
/**
 * (round 123) RETURNED-REFUSAL WIRE TEXT HYGIENE.
 *
 * A returned refusal keeps HTTP 200 and carries the handler's own text. That
 * text can hold terminal escape sequences (ANSI CSI/OSC) or an unbounded
 * string. lib/mcp.js now sanitizes the refusal text fields on its copy with
 * lib/term.sanitize and a 2000-char bound; code, tool, booleans and data stay
 * untouched, and a degraded success (data beside error) is not a refusal so it
 * stays byte-identical.
 *
 * PINS:
 *   W1  mcp.execute: a dirty refusal has ESC/control bytes stripped from
 *       error/reason/message/problems, error capped at 2000 + ellipsis, code
 *       preserved, isError true; the input object is not mutated
 *   W2  ordinary refusal text is byte-identical
 *   W3  a degraded success (data beside error) is not rewritten and has no
 *       isError
 *   W4  the live MCP HTTP door 200 body carries no raw ESC/C0 bytes and the
 *       sanitized refusal shape (code + isError kept)
 *
 * Run: node tests/refusal-wire-hygiene.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r123-wire-hygiene');

process.env.VANT_GATE_QUIET = '1';
process.env.VANT_TOOL_TIER = 'all';

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

const ESC = '\u001b';
const DIRTY = 'bad ' + ESC + '[2K\r' + ESC + '[32mOK' + ESC + '[0m ' + 'x'.repeat(3000);

// C0/C1 controls that are never valid in wire text (tab/newline allowed).
function hasControl(text) {
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c <= 8 || (c >= 11 && c <= 31) || (c >= 127 && c <= 159)) return true;
    }
    return false;
}

function post(port, body) {
    return new Promise((resolve) => {
        const data = JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1', port, method: 'POST', path: '/mcp/exec',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => {
            let b = '';
            res.on('data', (c) => { b += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(b); } catch (e) { json = null; }
                resolve({ status: res.statusCode, body: b, json });
            });
        });
        req.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message, json: null }));
        req.write(data);
        req.end();
    });
}

async function withHandler(name, handler, fn) {
    const tool = mcp.methods.get(name);
    assert(tool && typeof tool.handler === 'function', name + ' handler not found');
    const original = tool.handler;
    tool.handler = handler;
    try { return await fn(); } finally { tool.handler = original; }
}

async function main() {
    console.log('\n=== returned-refusal wire text hygiene (round 123): pins ===\n');

    await test('W1: dirty refusal through mcp.execute is sanitized and capped; input not mutated', async () => {
        const dirty = { ok: false, code: 'VALIDATION_FAILED', error: DIRTY, problems: ['p' + ESC + '[31m'] };
        const res = await withHandler('brain_list', async () => dirty, () => mcp.execute('brain_list', {}));
        assert.strictEqual(res.isError, true, 'isError missing: ' + JSON.stringify(res).slice(0, 160));
        assert.strictEqual(res.code, 'VALIDATION_FAILED', 'code changed: ' + JSON.stringify(res.code));
        assert(!res.error.includes(ESC), 'ESC survived in error: ' + JSON.stringify(res.error.slice(0, 80)));
        assert(!hasControl(res.error),
            'control character survived in error: ' + JSON.stringify(res.error.slice(0, 80)));
        assert(res.error.startsWith('bad OK '), 'normal text changed: ' + JSON.stringify(res.error.slice(0, 40)));
        assert(res.error.length <= 2002, 'error not capped: length ' + res.error.length);
        assert(res.error.endsWith('\u2026'), 'capped error lacks the ellipsis: ' + JSON.stringify(res.error.slice(-10)));
        assert.deepStrictEqual(res.problems, ['p'], 'problems not sanitized: ' + JSON.stringify(res.problems));
        assert.strictEqual(dirty.error, DIRTY, 'input object was mutated');
        assert(dirty.error.includes(ESC), 'input escape sequence was removed');
        assert.deepStrictEqual(dirty.problems, ['p' + ESC + '[31m'], 'input problems were mutated');
    });

    await test('W2: ordinary refusal text is byte-identical (isError added only)', async () => {
        const plain = { ok: false, code: 'NOT_FOUND', error: 'Listing not found', reason: 'missing row', problems: ['id is required'] };
        const res = await withHandler('brain_list', async () => plain, () => mcp.execute('brain_list', {}));
        assert.deepStrictEqual(res, { ...plain, isError: true },
            'ordinary refusal changed: ' + JSON.stringify(res));
    });

    await test('W3: degraded success (data beside error) is not rewritten and has no isError', async () => {
        const degraded = { query: 'x', results: [], error: 'note ' + ESC + '[2K' };
        const res = await withHandler('brain_list', async () => degraded, () => mcp.execute('brain_list', {}));
        assert.strictEqual(res.isError, undefined, 'degraded success got isError: ' + JSON.stringify(res));
        assert.strictEqual(res.error, 'note ' + ESC + '[2K', 'degraded success error was rewritten');
        assert.deepStrictEqual(res, degraded, 'degraded success shape changed');
    });

    // ------------------------------------------------------------------- W4
    const srv = await mcp.start({ port: 0 });
    const port = (srv && srv.port) || (srv && srv.address && srv.address().port)
        || (srv && srv.server && srv.server.address().port);
    assert(port, 'mcp.start returned no port');
    try {
        await withHandler('brain_list', async () => ({
            ok: false, code: 'VALIDATION_FAILED', error: DIRTY, problems: ['p' + ESC + '[31m']
        }), async () => {
            const r = await post(port, { tool: 'brain_list', args: {} });

            await test('W4: live MCP HTTP door 200 body carries no raw ESC/C0 bytes and keeps code + isError', () => {
                assert.strictEqual(r.status, 200, 'status ' + r.status + ': ' + r.body.slice(0, 160));
                assert(!r.body.includes('\\u001b'), 'raw ESC byte reached the wire: ' + r.body.slice(0, 200));
                assert(!hasControl(r.body),
                    'raw control byte reached the wire: ' + JSON.stringify(r.body.slice(0, 120)));
                const result = r.json && r.json.result;
                assert(result && result.isError === true, 'result.isError missing: ' + r.body.slice(0, 200));
                assert.strictEqual(result.code, 'VALIDATION_FAILED', 'code lost on the wire: ' + r.body.slice(0, 200));
                assert(result.error.length <= 2002 && result.error.endsWith('\u2026'),
                    'wire error not capped: length ' + result.error.length);
                assert.deepStrictEqual(result.problems, ['p'], 'wire problems not sanitized: ' + JSON.stringify(result.problems));
            });
        });
    } finally {
        try { mcp.stop(); } catch (e) { /* best-effort stop */ }
    }

    console.log(`\n=== refusal wire hygiene: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('Test harness error:', e);
    process.exit(1);
});
