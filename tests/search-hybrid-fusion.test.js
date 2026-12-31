'use strict';

// A direct `node tests/search-hybrid-fusion.test.js` must behave like the sweep. The runner
// mints a scratch brain and sets VANT_GATE_STRICT=0 for every child; a bare
// run got neither, so the read gate refuses without a posture, and the index lives in the brain
// and the default-deny gate refused before a pin could grade anything.
// Requiring this helper pins the brain AND the posture in one line.
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('ag-search-hybrid-fusion-' + process.pid);
/**
 * tests/search-hybrid-fusion.test.js — `git` and `vector` are equal modes at
 * RETRIEVAL, not only in the resolver (vant#712).
 *
 * Round 39 made `search.hybrid` honest: it answered `mode: 'bm25'`,
 * `fusion: 'none'`, because `_rrf` was never called. That honesty is kept for
 * the default `local` mode. This file pins the other half:
 *
 *   1. a selected lane supplies the second ranking, and `_rrf` fuses the two;
 *   2. the join is the corpus id, so `h1` (brain doc) meets `h1#000` (chunk);
 *   3. a lane hit with no brain document still reaches the caller, labelled;
 *   4. a lane that cannot answer degrades to BM25 and SAYS SO - it never
 *      reports `fusion: 'rrf'` for a fusion that did not run;
 *   5. a lane pinned to contract 2 refuses contract 1 at connect() (#711);
 *   6. `getStorage('vector')` actually uses the resolved lane, and a typo in
 *      the mode is a refusal, never a silent `local`.
 *
 * No Python and no real sidecar: a node:http fake answers /health, /search and
 * /flush on 127.0.0.1.
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');

const brain = require('../lib/brain');
const search = require('../lib/search');

// The default hash embedder answers 384D; the fake sidecar must agree or the
// connector refuses the query vector as a dimension mismatch.
const DIM = 384;

/** A fake mycelium sidecar. `hits` are the rows /search answers. */
function startFake(options = {}) {
    const hits = options.hits || [
        { id: 'h1#000', score: 0.9, text: 'needle chunk', metadata: { title: 'h1' } },
        { id: 'lane-only#002', score: 0.5, text: 'only the lane holds this', metadata: { title: 'lane only' } }
    ];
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
                    contract: options.contract === undefined ? 2 : options.contract,
                    store: 'open',
                    dim: DIM,
                    count: hits.length
                });
            }
            if (route === 'POST /search') {
                const parsed = JSON.parse(body || '{}');
                if (!Array.isArray(parsed.vector)) return send(400, { ok: false, error: 'missing vector' });
                return send(200, { ok: true, results: hits });
            }
            if (route === 'POST /index') return send(200, { ok: true, indexed: 0, count: hits.length });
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

/** A port nothing listens on: bind 0, read the port, close it. */
function closedPort() {
    return new Promise((resolve) => {
        const probe = net.createServer();
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

/** Set env for one test and always put it back. */
async function withEnv(vars, run) {
    const saved = {};
    for (const key of Object.keys(vars)) {
        saved[key] = process.env[key];
        if (vars[key] === undefined) delete process.env[key];
        else process.env[key] = vars[key];
    }
    try {
        return await run();
    } finally {
        for (const key of Object.keys(saved)) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    }
}

test('a selected lane supplies the second ranking and _rrf fuses it (vant#712)', async () => {
    const { server, url } = await startFake();
    const originalLoadCorpus = brain.loadCorpus;
    brain.loadCorpus = async () => ([
        { id: 'h1', name: 'h1.md', content: 'needle in the haystack' },
        { id: 'h2', name: 'h2.md', content: 'nothing here' }
    ]);
    try {
        const answer = await withEnv({ VANT_VECTOR_MODE: 'vector', VANT_VECTOR_URL: url }, () =>
            search.hybrid('needle', { maxResults: 5 })
        );
        assert.equal(answer.mode, 'hybrid', 'a fused answer must say hybrid');
        assert.equal(answer.fusion, 'rrf', 'a fused answer must name the fusion');
        assert.ok(answer.vector, 'the payload must name the lane');
        assert.equal(answer.vector.mode, 'vector');
        assert.equal(answer.vector.ok, true);
        assert.equal(answer.vector.hits, 2);
        assert.equal(answer.vector.joined, 1, 'only h1#000 joins a brain document');
        assert.equal(answer.vector.degraded, false);

        assert.equal(answer.results.length, 2, 'both rankings contribute a row');
        assert.equal(answer.results[0].id, 'h1', 'the document both rankings name comes first');
        assert.equal(answer.results[0].matched, 'both');
        assert.equal(answer.results[1].id, 'lane-only#002', 'a lane-only row survives');
        assert.equal(answer.results[1].matched, 'vector');
        assert.equal(answer.results[1].content, 'only the lane holds this');
    } finally {
        brain.loadCorpus = originalLoadCorpus;
        await stop(server);
    }
});

test('git mode fuses exactly like vector mode: the same store, no daemon', async () => {
    // The grail claim: `git` and `vector` are equal at retrieval. A committed
    // MYCS3 base is the whole lane here - no server, no process, no Python.
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { MyceliumSnapshot } = require('../lib/vendor/mycelium/mycelium-snapshot');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-hybrid-git-'));
    const file = path.join(dir, 'store.mycs3');
    const records = [
        { key: 'h1#000', vector: Float32Array.from({ length: DIM }, (_, i) => (i === 0 ? 1 : 0)), payload: { text: 'needle chunk', metadata: { title: 'h1' } } },
        { key: 'lane-only#002', vector: Float32Array.from({ length: DIM }, (_, i) => (i === 1 ? 1 : 0)), payload: { text: 'only the lane holds this', metadata: { title: 'lane only' } } }
    ];
    MyceliumSnapshot.create(DIM, records).save(file);

    const originalLoadCorpus = brain.loadCorpus;
    brain.loadCorpus = async () => ([
        { id: 'h1', name: 'h1.md', content: 'needle in the haystack' },
        { id: 'h2', name: 'h2.md', content: 'nothing here' }
    ]);
    try {
        const answer = await withEnv({ VANT_VECTOR_MODE: 'git', VANT_VECTOR_PATH: file }, () =>
            search.hybrid('needle', { maxResults: 5 })
        );
        assert.equal(answer.mode, 'hybrid');
        assert.equal(answer.fusion, 'rrf');
        assert.equal(answer.vector.mode, 'git');
        assert.equal(answer.vector.ok, true);
        assert.equal(answer.vector.joined, 1);
        assert.equal(answer.results[0].id, 'h1');
        assert.equal(answer.results[0].matched, 'both');
        assert.equal(answer.results[1].matched, 'vector');
    } finally {
        brain.loadCorpus = originalLoadCorpus;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('local mode is unchanged: bm25, no fusion, no lane in the payload', async () => {
    const originalLoadCorpus = brain.loadCorpus;
    brain.loadCorpus = async () => ([
        { id: 'h1', name: 'h1.md', content: 'needle in the haystack' }
    ]);
    try {
        const answer = await withEnv({ VANT_VECTOR_MODE: undefined, VANT_VECTOR_URL: undefined }, () =>
            search.hybrid('needle', { maxResults: 5 })
        );
        assert.equal(answer.mode, 'bm25');
        assert.equal(answer.fusion, 'none');
        assert.equal(answer.vector, null, 'local has no lane to report');
        assert.equal(answer.results.length, 1);
    } finally {
        brain.loadCorpus = originalLoadCorpus;
    }
});

test('a lane that cannot answer degrades to bm25 and says so', async () => {
    const port = await closedPort();
    const originalLoadCorpus = brain.loadCorpus;
    brain.loadCorpus = async () => ([
        { id: 'h1', name: 'h1.md', content: 'needle in the haystack' }
    ]);
    try {
        const answer = await withEnv(
            { VANT_VECTOR_MODE: 'vector', VANT_VECTOR_URL: `http://127.0.0.1:${port}` },
            () => search.hybrid('needle', { maxResults: 5 })
        );
        assert.equal(answer.mode, 'bm25', 'a degraded answer must not claim hybrid');
        assert.equal(answer.fusion, 'none', 'a degraded answer must not claim rrf');
        assert.equal(answer.vector.ok, false);
        assert.equal(answer.vector.degraded, true);
        assert.equal(answer.vector.code, 'MYCELIUM_UNREACHABLE');
        assert.equal(answer.results.length, 1, 'BM25 still answers');
    } finally {
        brain.loadCorpus = originalLoadCorpus;
    }
});

test('contract 1 is refused at connect() by a contract-2 lane (vant#711)', async () => {
    const { server, url } = await startFake({ contract: 1 });
    const originalLoadCorpus = brain.loadCorpus;
    brain.loadCorpus = async () => ([
        { id: 'h1', name: 'h1.md', content: 'needle in the haystack' }
    ]);
    try {
        const answer = await withEnv({ VANT_VECTOR_MODE: 'vector', VANT_VECTOR_URL: url }, () =>
            search.hybrid('needle', { maxResults: 5 })
        );
        assert.equal(answer.vector.ok, false);
        assert.equal(answer.vector.code, 'E_MYCELIUM_CONTRACT_UNSUPPORTED');
        assert.equal(answer.mode, 'bm25');
    } finally {
        brain.loadCorpus = originalLoadCorpus;
        await stop(server);
    }
});

test('healthRow names a missing store instead of reporting ok', async () => {
    const modes = require('../lib/vector-modes');
    await withEnv({ VANT_VECTOR_MODE: 'git', VANT_VECTOR_PATH: undefined }, async () => {
        const row = modes.healthRow();
        assert.equal(row.status, 'warn', 'a lane with no store reported ok');
        assert.match(row.detail, /no store/);
        assert.match(row.detail, /VANT_VECTOR_PATH/);
    });
});

test('getStorage("vector") uses the resolved lane; a typo refuses instead of falling back', async () => {
    const { server, url } = await startFake();
    const storage = require('../lib/storage');
    try {
        const store = await withEnv({ VANT_VECTOR_MODE: 'vector', VANT_VECTOR_URL: url }, () =>
            storage.get('vector', { unique: 'lane-store' })
        );
        assert.equal(store.connector.type, 'mycelium', 'the store did not attach the lane connector');

        await withEnv({ VANT_VECTOR_MODE: 'gti', VANT_VECTOR_URL: url }, async () => {
            assert.throws(
                () => storage.get('vector', { unique: 'typo-store' }),
                (error) => error.code === 'CONFIG_INVALID',
                'an unknown mode became a working store'
            );
        });
    } finally {
        await stop(server);
    }
});
