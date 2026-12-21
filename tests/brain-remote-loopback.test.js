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

    await pin('R2: a name that RESOLVES to loopback but is not literal keeps the wall', async () => {
        sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true });
        const brain = freshBrain();
        // `127.0.0.1.nip.io` resolves to 127.0.0.1 over public DNS. It is a
        // DOMAIN, not a loopback literal, so the internal-IP (DNS-rebinding)
        // guard must refuse it - that is the boundary the literal-only opt-in
        // draws. A sandbox with no DNS answers ENOTFOUND, which is the same
        // verdict for the property under test (no content crossed).
        brain.setRemoteURL('http://127.0.0.1.nip.io:9/');
        await brain.setMode('remote');
        let thrown = null;
        try { await brain.load('remote-loop'); } catch (e) { thrown = e; }
        try { await brain.setMode('dual'); } catch (e) {}
        brain.setRemoteURL('');
        assert.ok(thrown, 'a non-literal loopback name answered a value');
        assert.strictEqual(thrown.code, 'BRAIN_REMOTE_UNREACHABLE', 'wrong code: ' + thrown.code);
        const cause = String(thrown.details.cause);
        if (cause !== 'ENOTFOUND') {
            assert.strictEqual(cause, 'NETWORK_BLOCKED',
                'the DNS-rebinding guard did not refuse a name resolving to loopback: ' + cause);
        }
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
            let thrown = null;
            try { await brain.load('remote-loop'); } catch (e) { thrown = e; }
            assert.ok(thrown, 'a network-denied read answered instead of refusing');
            assert.strictEqual(thrown.code, 'BRAIN_REMOTE_UNREACHABLE', 'wrong code: ' + thrown.code);
            assert.strictEqual(requests, 0, 'the server was reached with canNetwork false');
        } finally {
            srv.close();
            try { await brain.setMode('dual'); } catch (e) {}
            brain.setRemoteURL('');
            sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true });
        }
    });

    await pin('R4: DUAL mode keeps the total null contract (the change is scoped)', async () => {
        sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true });
        const brain = freshBrain();
        brain.setRemoteURL('http://127.0.0.1:1/');   // nothing listens there
        await brain.setMode('dual');
        try {
            const res = await brain.load('remote-loop-definitely-absent');
            assert.strictEqual(res, null, 'dual mode answered a value for a missing document');
        } finally {
            brain.setRemoteURL('');
        }
    });

    console.log('\n=== brain remote loopback pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exit(failed > 0 ? 1 : 0);
})();
