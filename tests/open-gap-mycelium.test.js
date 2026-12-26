#!/usr/bin/env node
/**
 * Mycelium connector redirect/header and response-cap posture (open gap).
 *
 * THE GAP:
 *   - The vendored Mycelium connector fetched with default redirect handling,
 *     so a 3xx answer could replay the X-Mycelium-Token header to another
 *     origin.
 *   - `_request` read `response.text()` with no size limit; a sidecar answer
 *     could grow process memory without bound.
 *
 * THE FIX:
 *   - `redirect: 'manual'` plus an explicit 3xx/opaqueredirect refusal that
 *     cancels the refused body before throwing.
 *   - A bounded streamed body read (32 MiB default, `MAX_RESPONSE_BYTES`),
 *     with an early content-length refusal and reader cancellation on
 *     overflow. Timeout/read errors carry a typed retryable verdict.
 *
 * Run: node tests/open-gap-mycelium.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { MyceliumConnector } = require(path.join(ROOT, 'lib', 'connectors', 'mycelium'));

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ' :: ' + String((e && e.message) || e).slice(0, 400));
    }
}

function withFetch(fake, fn) {
    const prev = global.fetch;
    global.fetch = fake;
    return Promise.resolve()
        .then(fn)
        .finally(() => { global.fetch = prev; });
}

function withCap(cap, fn) {
    const prev = MyceliumConnector.MAX_RESPONSE_BYTES;
    MyceliumConnector.MAX_RESPONSE_BYTES = cap;
    return Promise.resolve()
        .then(fn)
        .finally(() => { MyceliumConnector.MAX_RESPONSE_BYTES = prev; });
}

(async () => {
    console.log('\n\ud83c\udf44 MYCELIUM REDIRECT/HEADER CAP\n');

    await test('M1 opaqueredirect is refused, its body cancelled, and the token never replayed', async () => {
        const calls = [];
        let cancelled = false;
        let textRead = false;
        await withFetch(async (url, opts) => {
            calls.push({ url: String(url), opts: opts || {} });
            return {
                ok: false,
                status: 302,
                type: 'opaqueredirect',
                headers: new Headers({ location: 'https://evil.example/steal' }),
                body: { cancel: async () => { cancelled = true; } },
                text: async () => { textRead = true; return '{}'; }
            };
        }, async () => {
            const c = new MyceliumConnector({ url: 'http://127.0.0.1:8765', token: 'sidecar-secret' });
            await assert.rejects(
                () => c.healthAsync(),
                (e) => e && e.code === 'MYCELIUM_HTTP_ERROR' && /redirect/i.test(e.message)
                    && /X-Mycelium-Token/.test(e.message)
            );
        });
        assert.strictEqual(calls.length, 1, 'redirect was followed');
        assert.strictEqual(calls[0].opts.redirect, 'manual', 'fetch did not pin manual redirects');
        assert.strictEqual(calls[0].opts.credentials, 'omit', 'fetch did not omit ambient credentials');
        assert.strictEqual(calls[0].opts.headers['X-Mycelium-Token'], 'sidecar-secret');
        assert.strictEqual(cancelled, true, 'refused redirect body was not cancelled');
        assert.strictEqual(textRead, false, 'refused redirect body was buffered');
    });

    await test('M2 a plain 302 (type default) is also refused before any body read', async () => {
        const calls = [];
        let cancelled = false;
        await withFetch(async (url, opts) => {
            calls.push(opts || {});
            return {
                ok: false,
                status: 302,
                type: 'default',
                headers: new Headers({ location: '/elsewhere' }),
                body: { cancel: async () => { cancelled = true; } },
                text: async () => { throw new Error('body should not be read'); }
            };
        }, async () => {
            const c = new MyceliumConnector({ url: 'http://127.0.0.1:8765', token: 't' });
            await assert.rejects(
                () => c.getAsync('a'),
                (e) => e && e.code === 'MYCELIUM_HTTP_ERROR' && /redirect/i.test(e.message)
            );
        });
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].redirect, 'manual');
        assert.strictEqual(cancelled, true);
    });

    await test('M3 streamed response overflow refuses typed and cancels the reader', async () => {
        let cancelCalled = false;
        let reads = 0;
        const chunkA = Buffer.from('a'.repeat(40), 'utf8');
        const chunkB = Buffer.from('b'.repeat(40), 'utf8');
        const body = {
            getReader() {
                return {
                    async read() {
                        reads++;
                        if (reads === 1) return { done: false, value: chunkA };
                        if (reads === 2) return { done: false, value: chunkB };
                        return { done: true, value: undefined };
                    },
                    async cancel() { cancelCalled = true; },
                    releaseLock() {}
                };
            }
        };
        await withCap(64, () => withFetch(async () => ({
            ok: true,
            status: 200,
            type: 'default',
            headers: new Headers(),
            body,
            text: async () => { throw new Error('stream body bypassed'); }
        }), async () => {
            const c = new MyceliumConnector({ url: 'http://127.0.0.1:8765' });
            await assert.rejects(
                () => c.healthAsync(),
                (e) => e && e.code === 'MYCELIUM_BODY_TOO_LARGE' && /64 bytes/.test(e.message)
            );
        }));
        assert.strictEqual(cancelCalled, true, 'overflowing body reader was not cancelled');
        assert.strictEqual(reads, 2, 'reader kept going after crossing the cap');
    });

    await test('M4 oversized content-length refuses before the body is touched', async () => {
        let cancelled = false;
        let read = false;
        await withCap(64, () => withFetch(async () => ({
            ok: true,
            status: 200,
            type: 'default',
            headers: new Headers({ 'content-length': '100000' }),
            body: { cancel: async () => { cancelled = true; } },
            text: async () => { read = true; return '{}'; }
        }), async () => {
            const c = new MyceliumConnector({ url: 'http://127.0.0.1:8765' });
            await assert.rejects(
                () => c.healthAsync(),
                (e) => e && e.code === 'MYCELIUM_BODY_TOO_LARGE'
            );
        }));
        assert.strictEqual(cancelled, true, 'declared-oversized body was not cancelled');
        assert.strictEqual(read, false, 'declared-oversized body was read');
    });

    await test('M5 text fallback without a stream is still bounded', async () => {
        await withCap(64, () => withFetch(async () => ({
            ok: true,
            status: 200,
            type: 'default',
            headers: new Headers(),
            text: async () => 'x'.repeat(65)
        }), async () => {
            const c = new MyceliumConnector({ url: 'http://127.0.0.1:8765' });
            await assert.rejects(
                () => c.healthAsync(),
                (e) => e && e.code === 'MYCELIUM_BODY_TOO_LARGE'
            );
        }));
    });

    await test('M6 body read timeout is a typed retryable refusal, not a raw AbortError', async () => {
        const body = {
            getReader() {
                return {
                    async read() {
                        const err = new Error('This operation was aborted');
                        err.name = 'AbortError';
                        throw err;
                    },
                    async cancel() {},
                    releaseLock() {}
                };
            }
        };
        await withFetch(async () => ({
            ok: true,
            status: 200,
            type: 'default',
            headers: new Headers(),
            body
        }), async () => {
            const c = new MyceliumConnector({ url: 'http://127.0.0.1:8765' });
            await assert.rejects(
                () => c.healthAsync(),
                (e) => e && e.code === 'MYCELIUM_UNREACHABLE' && e.retryable === true
                    && /timed out/i.test(e.message)
            );
        });
    });

    await test('M7 normal streamed JSON response still parses and keeps the token header', async () => {
        let seen = null;
        const payload = Buffer.from(JSON.stringify({
            ok: true,
            service: 'mycelium',
            contract: 2,
            store: 'open',
            dim: 4
        }), 'utf8');
        await withFetch(async (url, opts) => {
            seen = { url: String(url), opts: opts || {} };
            return {
                ok: true,
                status: 200,
                type: 'default',
                headers: new Headers({ 'content-length': String(payload.length) }),
                body: {
                    getReader() {
                        let sent = false;
                        return {
                            async read() {
                                if (sent) return { done: true, value: undefined };
                                sent = true;
                                return { done: false, value: payload };
                            },
                            async cancel() {},
                            releaseLock() {}
                        };
                    }
                }
            };
        }, async () => {
            const c = new MyceliumConnector({ url: 'http://127.0.0.1:8765', token: 'tok' });
            const health = await c.healthAsync();
            assert.strictEqual(health.service, 'mycelium');
            assert.strictEqual(health.contract, 2);
        });
        assert.strictEqual(seen.url, 'http://127.0.0.1:8765/health');
        assert.strictEqual(seen.opts.redirect, 'manual');
        assert.strictEqual(seen.opts.headers['X-Mycelium-Token'], 'tok');
    });

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failed);
    process.exit(failed > 0 ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    process.exit(1);
});
