'use strict';
/**
 * Remote-mode brain reads: the loopback door, and the wall around it.
 *
 * `brain.setRemoteURL(url)` + `setMode('remote')` is the operator's own trust
 * decision, and a literal loopback origin is the documented dev/test case. The
 * SSRF wall's DOMAIN check refuses every loopback origin, so `_fetchRemote`
 * answered null for a fixture the census had been measuring since it shipped -
 * the crashtest row `vant-brain/brain-remote-watch-cache-laws` failed with
 * `{content:false, source:null}` and the row was the only receipt.
 *
 * The fix is narrow on purpose: the domain check is skipped for a LITERAL
 * loopback host (127.0.0.0/8, ::1, localhost) and for nothing else. A name that
 * merely looks loopback (`127.0.0.1.evil.example`) keeps the wall, and the
 * internal-IP wall (metadata, private ranges) is never opted out of.
 *
 * Pins:
 *   R1  a literal loopback remote loads REAL content, source named remote
 *   R2  a look-alike hostname keeps the wall (no server is even reached)
 *   R3  the capability gate still runs first: no canNetwork = no read, and the
 *       refusal is not silently upgraded to a network call
 */
const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sandbox = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;

let passed = 0, failed = 0;
function pin(name, fn) {
    return Promise.resolve().then(fn).then(
        () => { passed++; console.log('  \u2713 ' + name); },
        (e) => { failed++; console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e)); });
}

(async () => {
    console.log('\n=== brain remote loopback pins ===\n');

    // A fresh module per pin: _remoteURL/_mode are module state.
    const freshBrain = () => {
        delete require.cache[require.resolve(path.join(ROOT, 'lib', 'brain.js'))];
        return require(path.join(ROOT, 'lib', 'brain.js'));
    };

    await pin('R1: a literal loopback remote serves REAL content, source named remote', async () => {
        sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true });
        const brain = freshBrain();
        const srv = http.createServer((req, res) => {
            if (req.url && req.url.indexOf('brain/remote-loop.json') !== -1) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ name: 'remote-loop', content: 'LOOPBACK-PAYLOAD' }));
            } else { res.writeHead(404); res.end(); }
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', () => r()));
        try {
            brain.setRemoteURL('http://127.0.0.1:' + srv.address().port + '/');
            await brain.setMode('remote');
            const res = await brain.load('remote-loop');
            assert(res && res.content === 'LOOPBACK-PAYLOAD', 'loopback remote answered ' + JSON.stringify(res));
            assert.strictEqual(res.source, 'remote');
        } finally {
            srv.close();
            try { await brain.setMode('dual'); } catch (e) {}
            brain.setRemoteURL('');
        }
    });

    await pin('R2: a look-alike hostname keeps the SSRF wall (nothing is fetched)', async () => {
        sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true });
        const brain = freshBrain();
        // `127.0.0.1.evil.example` is a DOMAIN, not a loopback literal: it must
        // ride the domain wall like any other remote.
        brain.setRemoteURL('http://127.0.0.1.evil.example/');
        await brain.setMode('remote');
        const res = await brain.load('remote-loop');
        assert.strictEqual(res, null, 'a look-alike host was fetched: ' + JSON.stringify(res));
        try { await brain.setMode('dual'); } catch (e) {}
        brain.setRemoteURL('');
    });

    await pin('R3: the capability gate runs first — no canNetwork means no read at all', async () => {
        sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: false });
        const brain = freshBrain();
        let requests = 0;
        const srv = http.createServer((req, res) => { requests++; res.writeHead(200); res.end('{}'); });
        await new Promise((r) => srv.listen(0, '127.0.0.1', () => r()));
        try {
            brain.setRemoteURL('http://127.0.0.1:' + srv.address().port + '/');
            await brain.setMode('remote');
            const res = await brain.load('remote-loop');
            assert.strictEqual(res, null, 'a network-denied read answered content');
            assert.strictEqual(requests, 0, 'the server was reached with canNetwork false');
        } finally {
            srv.close();
            try { await brain.setMode('dual'); } catch (e) {}
            brain.setRemoteURL('');
            sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true });
        }
    });

    console.log('\n=== brain remote loopback pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exit(failed > 0 ? 1 : 0);
})();
