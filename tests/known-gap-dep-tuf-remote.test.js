#!/usr/bin/env node
/**
 * Remote TUF metadata fetch for dependency provenance (T1194-VANT-Q0YNS).
 *
 * The known-gaps dependency-provenance residual named remote TUF network
 * fetching as absent beside the pinned local root/update metadata and version
 * floor. This suite grades the mirror lane:
 *
 *   F1  pure: mirror URLs allow https or loopback http only, refuse credentials,
 *       query/fragment, non-loopback http and private/link-local/metadata IPs
 *   F2  CLI: a valid mirror fetch verifies timestamp -> snapshot -> targets
 *       against the pinned root, persists the version floor, and reports the
 *       remote fetch in the legend
 *   F3  CLI: tampered snapshot chain binding and tampered timestamp signature
 *       fail verification (exit 1) and never write state
 *   F4  CLI: expired remote metadata fails verification (exit 1)
 *   F5  CLI: a persisted version floor refuses a lower remote timestamp (exit 1)
 *   F6  CLI: redirects, oversized responses, missing metadata and hangs are
 *       tool faults (exit 2), never a clean bill
 *   F7  CLI: malformed env, mirror+local ambiguity, mirror without root and an
 *       invalid timeout fail closed (exit 2)
 *
 * Run: node tests/known-gap-dep-tuf-remote.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
// The provenance lane's zero-dep shape. The script resolves its manifest from
// its OWN directory, so a copy in a throwaway tree measures that tree - the
// checkout carries a post-baseline dependency since T1265, and these pins mean
// "zero new deps, no registry call".
const SCRIPT_TREE = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-tuf-'));
fs.mkdirSync(path.join(SCRIPT_TREE, 'scripts'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'scripts', 'audit-deps.js'), path.join(SCRIPT_TREE, 'scripts', 'audit-deps.js'));
fs.writeFileSync(path.join(SCRIPT_TREE, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: {} }, null, 2) + '\n');
fs.writeFileSync(path.join(SCRIPT_TREE, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3, packages: { '': { name: 'fixture', version: '1.0.0' } },
}, null, 2) + '\n');
const SCRIPT = path.join(SCRIPT_TREE, 'scripts', 'audit-deps.js');

const depstruct = require(SCRIPT);

const UPDATE_TUF_ROOT_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-root-update.json');
const TUF_TIMESTAMP_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-timestamp.json');
const TUF_SNAPSHOT_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-snapshot.json');
const TUF_TARGETS_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-targets.json');
const DEAD_REGISTRY = 'http://127.0.0.1:1';

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try {
        fn();
        results.passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed += 1;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}
async function pinAsync(name, fn) {
    try {
        await fn();
        results.passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed += 1;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

const FIXTURES = {
    timestamp: fs.readFileSync(TUF_TIMESTAMP_PATH),
    snapshot: fs.readFileSync(TUF_SNAPSHOT_PATH),
    targets: fs.readFileSync(TUF_TARGETS_PATH),
};

function cleanEnv(extra = {}) {
    const env = { ...process.env, VANT_BRAIN: '', VANT_DEPSTRUCT_REGISTRY: DEAD_REGISTRY };
    for (const key of Object.keys(env)) {
        if (key.startsWith('VANT_DEPSTRUCT_TUF_')) delete env[key];
    }
    delete env.VANT_DEPSTRUCT_TRUST_ROOT;
    delete env.VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS;
    delete env.VANT_DEPSTRUCT_REGISTRY_KEYS;
    Object.assign(env, extra);
    return env;
}

function runProvenance(env, extraArgs = [], opts = {}) {
    const args = ['--provenance-check', ...(opts.json === false ? [] : ['--json']), ...extraArgs];
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [SCRIPT, ...args], {
            cwd: SCRIPT_TREE,
            env: cleanEnv(env),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, 15000);
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', (e) => {
            clearTimeout(timer);
            resolve({ status: null, stdout, text: stdout + stderr + String(e), json: null });
        });
        child.on('close', (status) => {
            clearTimeout(timer);
            const text = stdout + stderr + (timedOut ? ' [child killed after timeout]' : '');
            let json = null;
            try {
                json = JSON.parse(stdout);
            } catch (e) { /* non-JSON tool-fault output is checked through text */ }
            resolve({ status, text, stdout, json });
        });
    });
}

function tempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Start a loopback server whose routes live under `/mirror/`. Each route value
 * is a Buffer, or a function(req, res) that writes its own response.
 */
async function startMirror(overrides = {}) {
    const routes = {
        '/mirror/timestamp.json': FIXTURES.timestamp,
        '/mirror/snapshot.json': FIXTURES.snapshot,
        '/mirror/targets.json': FIXTURES.targets,
        ...overrides,
    };
    const sockets = new Set();
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        const route = routes[pathname];
        if (!route) {
            res.statusCode = 404;
            res.end('missing');
            return;
        }
        if (typeof route === 'function') {
            route(req, res);
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': route.length });
        res.end(route);
    });
    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    return {
        base: `http://127.0.0.1:${port}/mirror`,
        close: () => new Promise((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
        }),
    };
}

async function main() {
    console.log('\n=== remote TUF metadata fetch (T1194-VANT-Q0YNS) ===\n');

    pin('F1 mirror URLs allow https or loopback http only and refuse unsafe shapes', () => {
        assert.strictEqual(depstruct.parseTufMirrorUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/');
        assert.strictEqual(depstruct.parseTufMirrorUrl('http://localhost:9000/mirror'), 'http://localhost:9000/mirror/');
        assert.strictEqual(depstruct.parseTufMirrorUrl('http://[::1]:9100/tuf'), 'http://[::1]:9100/tuf/');
        assert.strictEqual(depstruct.parseTufMirrorUrl('https://mirror.example/tuf'), 'https://mirror.example/tuf/');
        const bad = [
            ['', /set but empty/],
            ['ftp://mirror.example/tuf', /must use https/],
            ['http://mirror.example/tuf', /http only on loopback/i],
            ['http://10.0.0.5/tuf', /private, link-local or metadata IP literal|http only on loopback/i],
            ['https://10.0.0.5/tuf', /private, link-local or metadata IP literal/],
            ['https://169.254.169.254/latest', /private, link-local or metadata IP literal/],
            ['https://[fe80::1]/tuf', /private, link-local or metadata IP literal/],
            ['https://[fd00::1]/tuf', /private, link-local or metadata IP literal/],
            ['http://user:pass@127.0.0.1:8080/tuf', /must not carry credentials/],
            ['http://127.0.0.1:8080/tuf?x=1', /must not carry a query string or fragment/],
            ['http://127.0.0.1:8080/tuf#frag', /must not carry a query string or fragment/],
        ];
        for (const [url, re] of bad) {
            assert.throws(() => depstruct.parseTufMirrorUrl(url), re, url);
        }
    });

    await pinAsync('F2 a valid mirror fetch verifies the chain, persists state and reports the remote lane', async () => {
        const mirror = await startMirror();
        try {
            const dir = tempDir('vant-dep-tuf-mirror-');
            const stateFile = path.join(dir, 'tuf-state.json');
            const env = {
                VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH,
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            };
            const pass = await runProvenance(env);
            assert.strictEqual(pass.status, 0, pass.text);
            assert.ok(pass.json, 'expected JSON output: ' + pass.text);
            assert.match(pass.json._census.legend, /TUF root metadata threshold verified \+ remote TUF timestamp\/snapshot\/targets metadata fetched from mirror \+ hash\/length chain verified/);
            assert.match(pass.json._census.legend, /persisted rollback state and publisher-signed provenance not verified/);
            assert.doesNotMatch(pass.json._census.legend, /remote TUF network fetch/);
            const state1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            assert.strictEqual(state1.schema, depstruct.TUF_STATE_SCHEMA);
            assert.deepStrictEqual(state1.versions, { root: 1, timestamp: 1, snapshot: 1, targets: 1 });

            const human = await runProvenance(env, [], { json: false });
            assert.strictEqual(human.status, 0, human.text);
            assert.match(human.text, /remote TUF timestamp\/snapshot\/targets metadata fetched from mirror \+ hash\/length chain verified \+ persisted TUF version state floor enforced/);

            // Idempotent equal-version rerun leaves the state file unchanged.
            await new Promise((resolve) => setTimeout(resolve, 25));
            const before = fs.readFileSync(stateFile, 'utf8');
            const rerun = await runProvenance(env);
            assert.strictEqual(rerun.status, 0, rerun.text);
            assert.strictEqual(fs.readFileSync(stateFile, 'utf8'), before);
        } finally {
            await mirror.close();
        }
    });

    await pinAsync('F3 tampered snapshot chain binding and timestamp signature fail verification without writing state', async () => {
        const badSnapshot = Buffer.concat([FIXTURES.snapshot, Buffer.from(' ')]);
        const tsObj = JSON.parse(FIXTURES.timestamp.toString('utf8'));
        tsObj.signatures[0].sig = (tsObj.signatures[0].sig[0] === 'a' ? 'b' : 'a') + tsObj.signatures[0].sig.slice(1);
        const badTimestamp = Buffer.from(JSON.stringify(tsObj));
        const mirror = await startMirror({
            '/mirror/snapshot.json': badSnapshot,
            '/mirror/timestamp.json': badTimestamp,
        });
        try {
            const dir = tempDir('vant-dep-tuf-bad-');
            const chainState = path.join(dir, 'chain-state.json');
            const chain = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH,
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_STATE: chainState,
            });
            assert.strictEqual(chain.status, 1, chain.text);
            assert.ok(chain.json, 'expected JSON findings: ' + chain.text);
            assert.ok(chain.json.findings.some((f) => f.id === 'provenance:tuf-timestamp' && /signature threshold not met/.test(f.message)), chain.text);
            assert.ok(chain.json.findings.some((f) => f.id === 'provenance:tuf-chain' && /length binding refused/.test(f.message)), chain.text);
            assert.ok(chain.json.findings.some((f) => f.id === 'provenance:tuf-chain' && /hash binding refused/.test(f.message)), chain.text);
            assert.strictEqual(fs.existsSync(chainState), false);
        } finally {
            await mirror.close();
        }
    });

    await pinAsync('F4 expired remote metadata fails verification', async () => {
        const mirror = await startMirror();
        try {
            const expired = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH,
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
            }, ['--now', '2036-01-01']);
            assert.strictEqual(expired.status, 1, expired.text);
            assert.ok(expired.json, 'expected JSON findings: ' + expired.text);
            for (const role of ['root', 'timestamp', 'snapshot', 'targets']) {
                assert.ok(expired.json.findings.some((f) => f.id === `provenance:tuf-${role}` && /expired/.test(f.message)), role + ': ' + expired.text);
            }
        } finally {
            await mirror.close();
        }
    });

    await pinAsync('F5 a persisted version floor refuses a lower remote timestamp', async () => {
        const mirror = await startMirror();
        try {
            const dir = tempDir('vant-dep-tuf-floor-');
            const floorFile = path.join(dir, 'floor.json');
            fs.writeFileSync(floorFile, JSON.stringify({
                schema: depstruct.TUF_STATE_SCHEMA,
                versions: { root: 1, timestamp: 2, snapshot: 1, targets: 1 },
            }));
            const rollback = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH,
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_STATE: floorFile,
            });
            assert.strictEqual(rollback.status, 1, rollback.text);
            assert.ok(rollback.json, 'expected JSON findings: ' + rollback.text);
            assert.ok(rollback.json.findings.some((f) => f.id === 'provenance:tuf-rollback' && /timestamp v1 is below persisted state floor v2/.test(f.message)), rollback.text);
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(floorFile, 'utf8')).versions, { root: 1, timestamp: 2, snapshot: 1, targets: 1 });
        } finally {
            await mirror.close();
        }
    });

    await pinAsync('F6 redirects, oversized bodies, missing metadata and hangs are tool faults', async () => {
        // Redirect: any 3xx answer is refused before the body is read.
        const redirectMirror = await startMirror({
            '/mirror/timestamp.json': (req, res) => {
                res.statusCode = 302;
                res.setHeader('location', '/mirror/timestamp.json');
                res.end();
            },
        });
        try {
            const redirect = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH,
                VANT_DEPSTRUCT_TUF_MIRROR: redirectMirror.base,
            });
            assert.strictEqual(redirect.status, 2, redirect.text);
            assert.match(redirect.text, /redirects are refused/);
            assert.match(redirect.text, /tool fault, not a clean bill/);
        } finally {
            await redirectMirror.close();
        }

        // Oversized chunked body crosses the 1 MiB cap.
        const oversizedMirror = await startMirror({
            '/mirror/timestamp.json': (req, res) => {
                res.on('error', () => { /* client abort is the expected refusal path */ });
                res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
                const chunk = Buffer.alloc(256 * 1024, 0x20);
                for (let i = 0; i < 5; i++) res.write(chunk);
                res.end();
            },
        });
        try {
            const oversized = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH,
                VANT_DEPSTRUCT_TUF_MIRROR: oversizedMirror.base,
            });
            assert.strictEqual(oversized.status, 2, oversized.text);
            assert.match(oversized.text, /exceeded the 1048576-byte limit/);
            assert.match(oversized.text, /tool fault, not a clean bill/);
        } finally {
            await oversizedMirror.close();
        }

        // Missing child metadata file: HTTP 404 is a tool fault.
        const missingMirror = await startMirror({
            '/mirror/snapshot.json': (req, res) => {
                res.statusCode = 404;
                res.end('missing');
            },
        });
        try {
            const missing = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH,
                VANT_DEPSTRUCT_TUF_MIRROR: missingMirror.base,
            });
            assert.strictEqual(missing.status, 2, missing.text);
            assert.match(missing.text, /TUF mirror snapshot\.json fetch failed: TUF mirror answered HTTP 404/);
            assert.match(missing.text, /tool fault, not a clean bill/);
        } finally {
            await missingMirror.close();
        }

        // Hung response: the bounded timeout turns it into a tool fault.
        const hangMirror = await startMirror({
            '/mirror/timestamp.json': (req, res) => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.write('{');
                // Intentionally never end; the client timeout destroys it.
            },
        });
        try {
            const hang = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH,
                VANT_DEPSTRUCT_TUF_MIRROR: hangMirror.base,
                VANT_DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS: '100',
            });
            assert.strictEqual(hang.status, 2, hang.text);
            assert.match(hang.text, /did not answer within 100ms/);
            assert.match(hang.text, /tool fault, not a clean bill/);
        } finally {
            await hangMirror.close();
        }
    });

    await pinAsync('F7 malformed env, mirror+local ambiguity and mirror-only config fail closed', async () => {
        const base = {
            VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH,
            VANT_DEPSTRUCT_TUF_MIRROR: 'http://127.0.0.1:1/mirror',
        };
        const cases = [
            [{ ...base, VANT_DEPSTRUCT_TUF_MIRROR: 'http://mirror.example/tuf' }, /http only on loopback/i],
            [{ ...base, VANT_DEPSTRUCT_TUF_MIRROR: 'https://10.0.0.5/tuf' }, /private, link-local or metadata IP literal/],
            [{ ...base, VANT_DEPSTRUCT_TUF_MIRROR: '' }, /set but empty/],
            [{ ...base, VANT_DEPSTRUCT_TUF_TIMESTAMP: TUF_TIMESTAMP_PATH }, /cannot be combined with local TUF metadata pins/],
            [{ VANT_DEPSTRUCT_TUF_MIRROR: 'http://127.0.0.1:1/mirror' }, /requires VANT_DEPSTRUCT_TUF_ROOT/],
            [{ ...base, VANT_DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS: 'abc' }, /must be an integer between 100 and 60000/],
            [{ ...base, VANT_DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS: '50' }, /must be between 100 and 60000/],
            [{ ...base, VANT_DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS: '60001' }, /must be between 100 and 60000/],
        ];
        for (const [env, re] of cases) {
            const got = await runProvenance(env);
            assert.strictEqual(got.status, 2, JSON.stringify(env) + ' -> ' + got.text);
            assert.match(got.text, re, JSON.stringify(env) + ' -> ' + got.text);
            assert.match(got.text, /tool fault, not a clean bill/);
        }
        assert.throws(() => depstruct.loadTufPins({ VANT_DEPSTRUCT_TUF_MIRROR: base.VANT_DEPSTRUCT_TUF_MIRROR }), /loadTufPinsAsync/);
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exitCode = results.failed ? 1 : 0;
}

main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exitCode = 1;
});
