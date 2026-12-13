'use strict';
/**
 * tests/vector-mode-parity.test.js — `git` and `vector` are EQUAL modes.
 *
 * The mode registry (lib/vector-modes.js) already promises that both lanes
 * answer the same resolver shape. This file pins the half that matters to a
 * caller: both lanes hand back a connector and an adapter with the same
 * surface, and the `vector` lane is actually installed (it was a name with no
 * files until the two modules were vendored from mycelium @ fb451ee).
 *
 * No Python, no real sidecar. A node:http fake answers /health, /search and
 * /index on 127.0.0.1, so the vendored connector's wire behaviour is measured
 * (contract 1 vs 2 vs 3, an unreachable port, the async-only refusal).
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const modes = require('../lib/vector-modes');
const { MyceliumConnector } = require('../lib/connectors/mycelium');
const { VectorStorage } = require('../lib/storage/vector');

const DIM = 4;
const embed = (text) => [String(text).length % 7, 1, 0, 0.5];

/** A fake mycelium sidecar. `health` overrides the /health body. */
function startFake(health = {}) {
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            const send = (status, payload) => {
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(JSON.stringify(payload));
            };
            const route = `${req.method} ${req.url}`;
            if (route === 'GET /health') {
                return send(200, {
                    ok: true,
                    service: 'mycelium',
                    contract: 2,
                    store: 'open',
                    dim: DIM,
                    count: 2,
                    ...health
                });
            }
            if (route === 'POST /search') {
                const parsed = JSON.parse(body || '{}');
                if (!Array.isArray(parsed.vector)) {
                    return send(400, { ok: false, error: 'missing vector' });
                }
                return send(200, {
                    ok: true,
                    results: [
                        { id: 'alpha', score: 0.9, text: 'alpha', metadata: {} },
                        { id: 'beta', score: 0.4, text: 'beta', metadata: {} }
                    ]
                });
            }
            if (route === 'POST /index') {
                const parsed = JSON.parse(body || '{}');
                const items = Array.isArray(parsed.items) ? parsed.items : [];
                return send(200, { ok: true, indexed: items.length, count: items.length });
            }
            if (route === 'POST /flush') return send(200, { ok: true });
            return send(404, { ok: false, error: `no route ${route}` });
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
        });
    });
}

function stop(server) {
    return new Promise((resolve) => server.close(resolve));
}

test('connect settles contract 2 and takes the dim from health', async () => {
    const { server, url } = await startFake();
    try {
        const connector = new MyceliumConnector({ url, embed });
        const health = await connector.connect();
        assert.equal(health.connected, true);
        assert.equal(health.contract, 2);
        assert.equal(connector.dim, DIM);
    } finally {
        await stop(server);
    }
});

// (vant#711) The lane pins contract 2. Contract 1 has no /get-many, no
// /compare-and-set and no /write-batch, so accepting it moved the failure from
// connect() to the first caller that needed a missing route. Both a newer and
// an older contract now refuse by name at connect().
test('contract 2 is the only accepted contract; 1 and 3 are refused by name', async () => {
    for (const [contract, connected, code] of [
        [1, false, 'E_MYCELIUM_CONTRACT_UNSUPPORTED'],
        [3, false, 'E_MYCELIUM_CONTRACT_UNSUPPORTED']
    ]) {
        const { server, url } = await startFake({ contract });
        try {
            const health = await new MyceliumConnector({ url, embed }).connect();
            assert.equal(health.connected, connected, `contract ${contract}`);
            if (code) assert.equal(health.code, code);
        } finally {
            await stop(server);
        }
    }
});

test('an unreachable sidecar is a typed refusal with a remedy, never an empty result', async () => {
    const { server, url } = await startFake();
    await stop(server);
    const health = await new MyceliumConnector({ url, embed, timeoutMs: 2000 }).connect();
    assert.equal(health.connected, false);
    assert.equal(health.code, 'MYCELIUM_UNREACHABLE');
    assert.match(health.hint, /mycelium-sidecar/);
});

test('searchAsync answers hits; the sync surfaces refuse the async lane', async () => {
    const { server, url } = await startFake();
    try {
        const connector = new MyceliumConnector({ url, embed });
        await connector.connect();
        const hits = await connector.searchAsync('query', { topK: 2 });
        assert.equal(hits.length, 2);
        assert.equal(hits[0].id, 'alpha');
        assert.throws(() => connector.search(), (error) => error.code === 'MYCELIUM_ASYNC_ONLY');
        const store = new VectorStorage({ connector });
        assert.throws(() => store.search('query'), (error) => error.code === 'MYCELIUM_ASYNC_ONLY');
    } finally {
        await stop(server);
    }
});

test('git and vector are equal modes: same connector and adapter surface', async () => {
    const { server, url } = await startFake();
    try {
        const git = modes.create({ mode: 'git' });
        const vector = modes.create({ mode: 'vector', url, embed });
        const connectorSurface = ['connect', 'addAsync', 'addBulk', 'searchAsync', 'close'];
        const adapterSurface = ['search', 'close'];
        for (const [label, created] of [['git', git], ['vector', vector]]) {
            assert.ok(created.connector, `${label} answers a connector`);
            assert.ok(created.adapter, `${label} answers an adapter`);
            for (const method of connectorSurface) {
                assert.equal(
                    typeof created.connector[method], 'function',
                    `${label} connector is missing ${method}`
                );
            }
            for (const method of adapterSurface) {
                assert.equal(
                    typeof created.adapter[method], 'function',
                    `${label} adapter is missing ${method}`
                );
            }
            const deletes = ['deleteAsync', 'deleteBulk', 'delete'];
            assert.ok(
                deletes.some((method) => typeof created.connector[method] === 'function'),
                `${label} connector has no delete path`
            );
        }
        assert.equal(vector.adapter.connector.type, 'mycelium');
        assert.equal(git.adapter.connector.type, 'git-vector');
    } finally {
        await stop(server);
    }
});

test('every resolved mode is installed in THIS tree', () => {
    for (const mode of modes.MODE_NAMES) {
        assert.equal(modes.available(mode), true, `mode ${mode} is not installed`);
    }
});
