#!/usr/bin/env node
/**
 * Size caps at the doors: one policy, and a refusal BEFORE buffering (vant#617).
 *
 * MEASURED ON THE PRE-FIX TREE (this suite copied in, lib/ unchanged):
 *
 *   A. REST door, `Content-Length: 5242880`, zero body bytes sent
 *      -> answered 408 at the 700ms request timeout. NOT 413: the cap was only
 *         checked on arriving chunks, so the door waited for a body it should
 *         have refused from the header.
 *   B. MCP door, the same header, zero body bytes sent
 *      -> no answer at all within 1200ms (the door waited for the body).
 *   C. relay hop answer of 1,572,908 bytes
 *      -> `{ok: true, status: 200, body: <1,077,088 chars>}` and the body no
 *         longer parses as JSON. A SILENT partial body was reported as success.
 *   D. `new Server({requestLimit: cap * 4}).options.requestLimit`
 *      -> 4 MiB: a caller could raise its own door's ceiling ABOVE the policy.
 *
 * THE FIX, in three places:
 *   - lib/server.js: the default cap IS `limits.capOf('rest.body').bytes`, an
 *     explicit `requestLimit` may only tighten it, and a declared
 *     Content-Length over the cap answers 413 before one body byte is read.
 *   - lib/mcp.js: the same pre-buffering 413, with the cap from
 *     `limits.capOf('mcp.body')`.
 *   - lib/api.js: the relay hop's answer cap comes from the policy, and an
 *     oversized answer REFUSES (`ok:false`, error names the cap) instead of
 *     returning a truncated body.
 *
 * WHICH PINS DISCRIMINATE (they fail on the pre-fix tree): F1, F3, F5, F7.
 * F2, F4, F6 are CONTROLS - a streamed body, a small answer, and a tightened
 * option all behave the same on both trees, which is what proves the fix did
 * not over-reach. F8 is a shape guard on the policy.
 *
 * Run: node tests/door-size-caps.test.js
 */

'use strict';

const net = require('net');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const limits = require(path.join(ROOT, 'lib', 'limits'));
const { Server } = require(path.join(ROOT, 'lib', 'server'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const relay = require(path.join(ROOT, 'lib', 'api')).relay;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Decode a chunked body (the refusal is written with chunked framing). */
function dechunk(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const nl = text.indexOf('\r\n', i);
        if (nl === -1) break;
        const size = parseInt(text.slice(i, nl), 16);
        if (!Number.isFinite(size) || size <= 0) break;
        out += text.slice(nl + 2, nl + 2 + size);
        i = nl + 2 + size + 2;
    }
    return out || text;
}

/** One raw HTTP request; resolves on the ANSWER (the wait is a deadline, not
 *  the measurement), so a pin can tell "answered at once" from "answered at
 *  the request timeout". */
function rawExchange(port, head, bodyWrites, waitMs) {
    return new Promise((resolve) => {
        const sock = net.connect(port, '127.0.0.1');
        let raw = '';
        let done = false;
        const t0 = Date.now();
        const finish = () => {
            if (done) return;
            done = true;
            const status = Number((raw.match(/^HTTP\/1\.1 (\d{3})/) || [])[1] || 0);
            const split = raw.indexOf('\r\n\r\n');
            const rest = split === -1 ? '' : raw.slice(split + 4);
            const body = /transfer-encoding:\s*chunked/i.test(raw.slice(0, split === -1 ? 0 : split))
                ? dechunk(rest) : rest;
            sock.destroy();
            resolve({ status, body, ms: Date.now() - t0 });
        };
        sock.on('data', (d) => {
            raw += d;
            if (/\r\n\r\n/.test(raw)) setTimeout(finish, 80);
        });
        sock.on('close', () => setTimeout(finish, 10));
        sock.on('error', () => { /* the door closes after a refusal */ });
        sock.on('connect', () => {
            sock.write(head);
            for (const w of bodyWrites || []) sock.write(w);
        });
        sleep(waitMs).then(finish);
    });
}

console.log('\n\ud83d\udcd0 DOOR SIZE CAPS (vant#617)\n');

const CAP = limits.capOf('rest.body').bytes;

(async () => {
    // ---------------------------------------------------------------- F1 ---
    // THE NAMED GAP: a declared body over the cap is refused from the header,
    // before the door waits for (or buffers) the body.
    {
        const door = new Server({ port: 0, host: '127.0.0.1', requestTimeout: 700 });
        await door.listen(0, '127.0.0.1');
        const port = door._server.address().port;
        try {
            const out = await rawExchange(port,
                'POST /call HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n'
                + 'Content-Length: ' + (CAP * 5) + '\r\n\r\n', [], 1000);
            let body = {};
            try { body = JSON.parse(out.body); } catch (e) { body = {}; }
            ok('F1 REST: a declared Content-Length over the cap answers 413 WITHOUT the body',
                out.status === 413 && out.ms < 500,
                JSON.stringify({ status: out.status, ms: out.ms, body: String(out.body).slice(0, 120) }));
            ok('F1b ... and the refusal is typed, carrying the policy code',
                body.code === limits.CODES.EXCEEDED && /too large/i.test(String(body.error)),
                JSON.stringify(body).slice(0, 160));
        } finally {
            await door.stop();
        }
    }

    // ---------------------------------------------------------------- F2 ---
    // CONTROL: a streamed body (no Content-Length) still stops at the cap.
    {
        const door = new Server({ port: 0, host: '127.0.0.1', requestTimeout: 3000 });
        await door.listen(0, '127.0.0.1');
        const port = door._server.address().port;
        try {
            const chunk = 'x'.repeat(CAP + 1024);
            const out = await rawExchange(port,
                'POST /call HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n'
                + 'Transfer-Encoding: chunked\r\n\r\n',
                [chunk.length.toString(16) + '\r\n' + chunk + '\r\n0\r\n\r\n'], 1200);
            ok('F2 (control) a streamed body over the cap still answers 413',
                out.status === 413, JSON.stringify({ status: out.status, ms: out.ms }));
        } finally {
            await door.stop();
        }
    }

    // ---------------------------------------------------------------- F3 ---
    // The MCP door has the same pre-buffering refusal.
    {
        const port = 24457 + (process.pid % 400);
        await mcp.start({ port, silent: true });
        try {
            const out = await rawExchange(port,
                'POST /mcp/exec HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n'
                + 'Content-Length: ' + (limits.capOf('mcp.body').bytes * 5) + '\r\n\r\n', [], 1000);
            let body = {};
            try { body = JSON.parse(out.body); } catch (e) { body = {}; }
            ok('F3 MCP: a declared Content-Length over the cap answers 413 at once (pre-fix: no answer)',
                out.status === 413 && out.ms < 500 && body.error && body.error.code === -32700,
                JSON.stringify({ status: out.status, ms: out.ms, body: String(out.body).slice(0, 140) }));
        } finally {
            await mcp.stop();
        }
    }

    // ---------------------------------------------------------------- F4 ---
    // The relay hop answers a small door response unchanged (control), and
    // REFUSES an oversized one instead of returning a silent partial body.
    {
        const small = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { echo: 'pong' } });
        const huge = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pad: 'x'.repeat(CAP + 512 * 1024) } });
        let reply = small;
        const srv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(reply) });
            res.end(reply);
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const savedPort = process.env.VANT_MCP_PORT;
        const savedBind = process.env.VANT_MCP_BIND;
        process.env.VANT_MCP_PORT = String(srv.address().port);
        process.env.VANT_MCP_BIND = '127.0.0.1';
        try {
            const transport = relay._loopbackDoorTransport();
            const good = await transport({ bearer: null, body: { tool: 'x', args: {} } });
            ok('F4 (control) a small door answer still reaches the caller intact',
                good.ok === true && good.status === 200 && JSON.parse(good.body).result.echo === 'pong',
                JSON.stringify({ ok: good.ok, status: good.status, body: good.body }).slice(0, 160));

            reply = huge;
            const bad = await transport({ bearer: null, body: { tool: 'x', args: {} } });
            ok('F5 a door answer over the cap REFUSES instead of returning a partial body',
                bad.ok === false && bad.body === '' && String(bad.error).includes(String(CAP)),
                JSON.stringify({ ok: bad.ok, status: bad.status, bytes: String(bad.body || '').length, error: bad.error }).slice(0, 220));
        } finally {
            if (savedPort === undefined) delete process.env.VANT_MCP_PORT; else process.env.VANT_MCP_PORT = savedPort;
            if (savedBind === undefined) delete process.env.VANT_MCP_BIND; else process.env.VANT_MCP_BIND = savedBind;
            await new Promise((r) => srv.close(r));
        }
    }

    // ---------------------------------------------------------------- F6-F8 ---
    // The policy IS the door's ceiling: the default is the policy number, an
    // explicit option cannot widen it, and a tightening still holds.
    {
        const plain = new Server({ port: 0 });
        ok('F6 (control) the REST door default is the policy cap',
            plain.options.requestLimit === CAP, JSON.stringify({ door: plain.options.requestLimit, policy: CAP }));
        const wider = new Server({ port: 0, requestLimit: CAP * 4 });
        ok('F7 an explicit requestLimit cannot WIDEN the door past the policy (pre-fix: 4 MiB held)',
            wider.options.requestLimit === CAP,
            JSON.stringify({ door: wider.options.requestLimit, policy: CAP }));
        const tighter = new Server({ port: 0, requestLimit: 4096 });
        ok('F8 a tighter requestLimit still holds (the option is not ignored)',
            tighter.options.requestLimit === 4096, String(tighter.options.requestLimit));
        const zero = new Server({ port: 0, requestLimit: 0 });
        ok('F8b a declared 0 still holds (no body accepted)',
            zero.options.requestLimit === 0, String(zero.options.requestLimit));
        // Every wired door names the policy surface, not a copy of the number.
        const srcs = ['lib/server.js', 'lib/mcp.js', 'lib/api.js'].map((rel) =>
            require('fs').readFileSync(path.join(ROOT, rel), 'utf8'));
        ok('F8c every door references lib/limits instead of carrying its own number',
            srcs.every((s) => /require\('\.\/limits'\)/.test(s))
            && /capOf\('rest\.body'\)/.test(srcs[0]) && /capOf\('mcp\.body'\)/.test(srcs[1])
            && /capOf\('rest\.body'\)/.test(srcs[2]));
    }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.error('  \u2717 suite aborted :: ' + (e && e.code ? e.code + ': ' : '') + (e && e.message));
    process.exit(1);
});
