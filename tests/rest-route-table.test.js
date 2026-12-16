#!/usr/bin/env node
/**
 * The REST route table is DATA, validated before it mounts (#601).
 *
 * Two defects share this file:
 *
 *   1. A row was {method, path, handler} with the tool name spelled inside the
 *      closure, so nothing could answer "which capability does this route
 *      need?" without reading eighteen closures - and `vant api routes`
 *      answered a DIFFERENT question (it printed MCP tool names, ten of them).
 *      The row now names its tool and the capability is derived from the same
 *      write classifier the MCP chain runs; `startREST` refuses to mount a
 *      table with a row that names no tool, names a tool that is not
 *      registered, repeats a (method, path), or has no handler.
 *
 *   2. The classifier's tail heuristic read a DOMAIN VERB as a read verb:
 *      `market_list` CREATES a listing and `vant_memory_state` STORES a row,
 *      and both answered `_isMcpWriteMethod() === false`, so both rode the
 *      PUBLIC pipeline - no capability gate, no escrow.
 *
 *   T1  every row names its tool (structural: pre-fix no row had one)
 *   T2  the real table validates clean, every capability derived (CONTROL)
 *   T3  POST /market/list is write-classified (BEHAVIOURAL: verified failing
 *       against the old classifier with the override removed)
 *   T4  vant_memory_state is write-classified (BEHAVIOURAL, same proof)
 *   T5  a bent table is refused, each shape named (structural unit)
 *   T6  startREST REFUSES to mount a bent table (structural)
 *   T7  `vant api routes` prints the real table (BEHAVIOURAL: verified
 *       failing against the old command, which printed MCP tool names)
 *   T8  a healthy table mounts and a read route answers (CONTROL)
 *
 * Honest note on discrimination: T1/T5/T6 cannot flip behaviourally because
 * the contract they grade did not exist before this pass (no row carried a
 * tool name, no validator existed) - they are the guard that keeps the new
 * shape from drifting back. T3/T4/T7 are the ones that were measured red
 * against the old tree.
 *
 * Run: node tests/rest-route-table.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
if (!process.env.VANT_BRAIN) require('./scratch-brain').scratchBrain('rest-route-table-suite');

const api = require(path.join(ROOT, 'lib', 'api.js'));
const mcp = require(path.join(ROOT, 'lib', 'mcp.js'));

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function get(port, p) {
    return new Promise((resolve) => {
        const r = http.request({ host: '127.0.0.1', port, method: 'GET', path: p }, (res) => {
            let b = '';
            res.on('data', (c) => { b += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: b }));
        });
        r.on('error', (e) => resolve({ status: 0, body: 'ERR ' + e.message }));
        r.end();
    });
}

(async () => {
    test('T1: every REST route row names the tool it backs onto', () => {
        const nameless = api.REST_ROUTES.filter((r) => !r.tool).map((r) => r.method + ' ' + r.path);
        assert.strictEqual(nameless.length, 0,
            'rows with no tool name (so no derivable capability): ' + nameless.join(', '));
    });

    const table = api.validateRouteTable();
    test('T2: the real table validates clean and derives every capability', () => {
        assert.strictEqual(table.ok, true, 'the real table refused to validate: ' + table.problems.join('; '));
        assert.ok(table.rows.length >= 18, 'the table shrank: ' + table.rows.length + ' rows');
        const bad = table.rows.filter((r) => !['read', 'write'].includes(r.capability));
        assert.strictEqual(bad.length, 0, 'rows with no derived capability: ' + JSON.stringify(bad));
    });

    test('T3: market_list is WRITE-classified (it creates a listing)', () => {
        assert.strictEqual(mcp._isMcpWriteMethod('market_list'), true,
            'market_list is still read-classified, so POST /market/list rides the PUBLIC pipeline');
        const guests = require(path.join(ROOT, 'lib', 'guests'));
        assert.strictEqual(guests.classifyTool('market_list'), 'write',
            'market_list must be write-class at the guest door');
        const observer = guests.authorize('market_list', {
            isGuest: true, caps: ['canRead'], guest: { role: 'observer', tools: null }
        });
        assert.strictEqual(observer.allowed, false,
            'observer guest must not reach market_list: ' + JSON.stringify(observer));
    });

    test('T4: vant_memory_state is WRITE-classified (it stores a row)', () => {
        assert.strictEqual(mcp._isMcpWriteMethod('vant_memory_state'), true,
            'vant_memory_state is still read-classified, so it rides the PUBLIC pipeline');
    });

    test('T5: a bent table is refused, each shape named', () => {
        const okRow = () => ({ method: 'get', path: '/x', tool: 'brain_list', handler: () => {} });
        const cases = [
            ['no tool', [{ method: 'get', path: '/x', handler: () => {} }], /names no tool/],
            ['unknown tool', [{ method: 'get', path: '/x', tool: 'no_such_tool_zzz', handler: () => {} }], /unregistered tool/],
            ['bad path', [{ method: 'get', path: 'x', tool: 'brain_list', handler: () => {} }], /must start with/],
            ['bad method', [{ method: 'fetch', path: '/x', tool: 'brain_list', handler: () => {} }], /unknown method/],
            ['no handler', [{ method: 'get', path: '/x', tool: 'brain_list' }], /no handler/],
            ['duplicate', [okRow(), okRow()], /registered twice/],
        ];
        for (const [label, rows, re] of cases) {
            const v = api.validateRouteTable(rows);
            assert.strictEqual(v.ok, false, label + ': the bent table validated clean');
            assert.ok(v.problems.some((p) => re.test(p)),
                label + ': expected a problem matching ' + re + ', got: ' + v.problems.join('; '));
        }
        assert.strictEqual(api.validateRouteTable([okRow()]).ok, true, 'CONTROL: a clean one-row table was refused');
    });

    let refused = null;
    try {
        await api.startREST({ port: 0, rows: [{ method: 'post', path: '/x', handler: () => {} }] });
    } catch (e) {
        refused = e;
    }
    test('T6: startREST REFUSES to mount a table with an unclassified row', () => {
        assert.ok(refused, 'startREST mounted a table whose row names no tool');
        assert.ok(/route table refused/i.test(refused.message), 'wrong refusal: ' + refused.message);
    });

    test('T7: `vant api routes` prints the real table, not MCP tool names', () => {
        const out = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'api.js'), 'routes'], {
            cwd: ROOT, encoding: 'utf8', env: { ...process.env, VANT_GATE_QUIET: '1' }, timeout: 60000,
        });
        assert.ok(/REST routes: \d+/.test(out), 'the command does not print a REST route count: ' + out.slice(0, 200));
        assert.ok(out.includes('POST /market/list'), 'the table is missing POST /market/list');
        assert.ok(/POST \/market\/list\s+write/.test(out), 'POST /market/list is not printed as write: ' + out.slice(0, 400));
        assert.ok(/GET\s+\/brain\/:name\s+read/.test(out), 'GET /brain/:name is not printed as read');
        assert.ok(!/API Routes \(MCP tools\)/.test(out), 'the command still prints the MCP tool census');
    });

    // T8 needs the real table mounted.
    const { Server } = require(path.join(ROOT, 'lib', 'server.js'));
    const server = new Server({ port: 0, face: 'api' });
    await server.listen();
    for (const r of api.REST_ROUTES) server.route(r.path, r.handler, r.method);
    const port = server.address().port;
    const listed = await get(port, '/streams');
    test('T8: a healthy table mounts and a read route answers', () => {
        assert.strictEqual(listed.status, 200, 'GET /streams answered ' + listed.status + ': ' + listed.body.slice(0, 160));
        // stream_list with no filters answers the stream ARRAY (empty on a fresh
        // brain) - the claim here is that the row still dispatches and serialises.
        let parsed;
        assert.doesNotThrow(() => { parsed = JSON.parse(listed.body); }, 'GET /streams answered non-JSON: ' + listed.body.slice(0, 160));
        assert.ok(Array.isArray(parsed), 'GET /streams did not answer the stream array: ' + listed.body.slice(0, 160));
    });
    await server.stop();

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
