#!/usr/bin/env node
/**
 * TUF remote root rotation and delegated targets roles (T1199-VANT-MKCB0).
 *
 * The dependency-provenance known gap named three TUF residuals after wave v11:
 * the mirror could not rotate the root, delegated roles were not followed and
 * responses were not conditionally cached. This suite pins root rotation and
 * delegated targets roles while keeping publisher-signed provenance as the
 * named residual:
 *
 *   R1  pure: delegation blocks and path/hash-prefix matching validate strictly
 *   R2  CLI: a signed sequential root chain rotates from the mirror, verifies
 *       old+new thresholds and key removal, persists the final root version and
 *       reports the rotation in the legend
 *   R3  CLI: root.json fallback rotates a single update, and a same-version
 *       root.json is a no-op rather than a rollback failure
 *   R4  CLI: wrong-key, expired, conflicting-key, filename/version, rollback
 *       floor and over-limit root chains fail verification without writing state
 *   R5  CLI: local and mirror delegated targets roles verify with snapshot
 *       version/hash/length binding and nested path/hash-prefix restrictions
 *   R6  CLI: delegated threshold, expiry, path and snapshot-chain failures fail
 *       verification; unknown/malformed delegation shapes and missing files
 *       fail closed as tool faults
 *   R7  CLI: the optional conditional cache sends If-None-Match/If-Modified-Since,
 *       accepts 304 only with a cached body, verifies cached bytes through the
 *       full checks, refuses tampered/malformed cache state and never writes
 *       cache or state after failure
 *
 * Run: node tests/known-gap-dep-tuf-rotation.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
// The provenance lane's zero-dep shape: the script resolves its manifest from
// its OWN directory, so the spawned copy measures a throwaway tree. The checkout
// carries a post-baseline dependency since T1265 and these pins mean "no
// registry call". The in-process require stays on the real file for its exports.
const SCRIPT_TREE = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-tuf-rot-'));
fs.mkdirSync(path.join(SCRIPT_TREE, 'scripts'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'scripts', 'audit-deps.js'), path.join(SCRIPT_TREE, 'scripts', 'audit-deps.js'));
fs.writeFileSync(path.join(SCRIPT_TREE, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: {} }, null, 2) + '\n');
fs.writeFileSync(path.join(SCRIPT_TREE, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3, packages: { '': { name: 'fixture', version: '1.0.0' } },
}, null, 2) + '\n');
const SCRIPT = path.join(SCRIPT_TREE, 'scripts', 'audit-deps.js');
const depstruct = require(path.join(ROOT, 'scripts', 'audit-deps.js'));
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

// Deterministic Ed25519 keys (same shape as tests/known-gap-dep-review-clock.test.js).
const TUF_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const TUF_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function tufKey(seedByte) {
    const priv = crypto.createPrivateKey({
        key: Buffer.concat([TUF_PKCS8_PREFIX, Buffer.alloc(32, seedByte)]),
        format: 'der', type: 'pkcs8',
    });
    const spki = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
    const raw = spki.subarray(TUF_SPKI_PREFIX.length);
    return { priv, hex: raw.toString('hex') };
}
function tufCanonical(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return '[' + value.map(tufCanonical).join(',') + ']';
    if (typeof value === 'object') {
        return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + tufCanonical(value[k])).join(',') + '}';
    }
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'number') return JSON.stringify(value);
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    throw new Error('unsupported test TUF value');
}
function keyEntry(key) {
    return { keytype: 'ed25519', scheme: 'ed25519', keyval: { public: key.hex } };
}
function signObj(signed, signers) {
    const bytes = Buffer.from(tufCanonical(signed), 'utf8');
    return {
        signed,
        signatures: signers.map(([keyid, key]) => ({
            keyid,
            sig: crypto.sign(null, bytes, key.priv).toString('hex'),
        })),
    };
}
function bufferOf(obj) {
    return Buffer.from(JSON.stringify(obj), 'utf8');
}
function metaEntry(obj, bytes) {
    return {
        version: obj.signed.version,
        length: bytes.length,
        hashes: { sha256: crypto.createHash('sha256').update(bytes).digest('hex') },
    };
}

const K = {
    oldRoot: tufKey(0x11),
    newRoot: tufKey(0x22),
    timestamp: tufKey(0x33),
    snapshot: tufKey(0x44),
    targets: tufKey(0x55),
    deleg: tufKey(0x66),
    subDeleg: tufKey(0x77),
    attacker: tufKey(0x88),
};
const ID = {
    oldRoot: 'key-old-root',
    newRoot: 'key-new-root',
    timestamp: 'key-timestamp',
    snapshot: 'key-snapshot',
    targets: 'key-targets',
    deleg: 'key-deleg',
    subDeleg: 'key-sub-deleg',
    attacker: 'key-attacker',
};
const EXPIRES = '2035-01-01T00:00:00Z';
const NOW = ['--now', '2026-12-28'];
const TARGET_DESC = { length: 128, hashes: { sha256: 'a'.repeat(64) } };

const ROLE_KEYS = [
    [ID.timestamp, K.timestamp],
    [ID.snapshot, K.snapshot],
    [ID.targets, K.targets],
];

function makeRoot(opts = {}) {
    const version = opts.version === undefined ? 1 : opts.version;
    const expires = opts.expires || EXPIRES;
    const rootKeys = opts.rootKeys || [[ID.oldRoot, K.oldRoot]];
    const rootKeyids = opts.rootKeyids || rootKeys.map((entry) => entry[0]);
    const keys = {};
    for (const [keyid, key] of [...rootKeys, ...ROLE_KEYS]) keys[keyid] = keyEntry(key);
    if (opts.keyOverride) {
        for (const [keyid, key] of Object.entries(opts.keyOverride)) keys[keyid] = keyEntry(key);
    }
    if (opts.removeKeys) for (const keyid of opts.removeKeys) delete keys[keyid];
    const roles = {
        root: { keyids: rootKeyids, threshold: opts.rootThreshold === undefined ? 1 : opts.rootThreshold },
        timestamp: { keyids: [ID.timestamp], threshold: 1 },
        snapshot: { keyids: [ID.snapshot], threshold: 1 },
        targets: { keyids: [ID.targets], threshold: 1 },
    };
    const signed = { _type: 'root', version, expires, keys, roles };
    const signers = opts.signers || [[ID.oldRoot, K.oldRoot]];
    return { obj: signObj(signed, signers), bytes: null };
}
function finishRoot(root) {
    root.bytes = bufferOf(root.obj);
    return root;
}
const ROOT_V1 = finishRoot(makeRoot({ version: 1 }));
const ROOT_V2 = finishRoot(makeRoot({
    version: 2,
    rootKeys: [[ID.oldRoot, K.oldRoot], [ID.newRoot, K.newRoot]],
    rootKeyids: [ID.oldRoot, ID.newRoot],
    rootThreshold: 2,
    signers: [[ID.oldRoot, K.oldRoot], [ID.newRoot, K.newRoot]],
}));
const ROOT_V3 = finishRoot(makeRoot({
    version: 3,
    rootKeys: [[ID.newRoot, K.newRoot]],
    rootKeyids: [ID.newRoot],
    rootThreshold: 1,
    signers: [[ID.oldRoot, K.oldRoot], [ID.newRoot, K.newRoot]],
}));

function delegationBlock(keys, roles) {
    const out = {};
    for (const [keyid, key] of Object.entries(keys)) out[keyid] = keyEntry(key);
    return { keys: out, roles };
}

function makeBundle(opts = {}) {
    const expires = opts.expires || EXPIRES;
    const targetSigned = {
        _type: 'targets',
        version: opts.targetsVersion || 1,
        expires,
        targets: opts.targets || { 'fixture-new-dep-1.2.3.tgz': TARGET_DESC },
    };
    if (opts.delegations !== undefined) targetSigned.delegations = opts.delegations;
    const targetsObj = signObj(targetSigned, [[ID.targets, K.targets]]);
    const targetsBytes = bufferOf(targetsObj);
    const delegatedFiles = opts.delegatedFiles || [];
    const meta = { 'targets.json': metaEntry(targetsObj, targetsBytes) };
    for (const file of delegatedFiles) {
        file.bytes = bufferOf(file.obj);
        meta[`${file.name}.json`] = metaEntry(file.obj, file.bytes);
    }
    if (opts.mutateMeta) opts.mutateMeta(meta, delegatedFiles);
    const snapshotSigned = {
        _type: 'snapshot',
        version: opts.snapshotVersion || 1,
        expires,
        meta,
    };
    const snapshotObj = signObj(snapshotSigned, [[ID.snapshot, K.snapshot]]);
    const snapshotBytes = bufferOf(snapshotObj);
    const timestampSigned = {
        _type: 'timestamp',
        version: opts.timestampVersion || 1,
        expires,
        meta: { 'snapshot.json': metaEntry(snapshotObj, snapshotBytes) },
    };
    const timestampObj = signObj(timestampSigned, [[ID.timestamp, K.timestamp]]);
    const timestampBytes = bufferOf(timestampObj);
    const routes = {
        '/mirror/timestamp.json': timestampBytes,
        '/mirror/snapshot.json': snapshotBytes,
        '/mirror/targets.json': targetsBytes,
    };
    for (const file of delegatedFiles) routes[`/mirror/${file.name}.json`] = file.bytes;
    return {
        targetsObj, targetsBytes, snapshotObj, snapshotBytes, timestampObj, timestampBytes,
        delegatedFiles, routes,
        files: {
            'timestamp.json': timestampBytes,
            'snapshot.json': snapshotBytes,
            'targets.json': targetsBytes,
            ...Object.fromEntries(delegatedFiles.map((file) => [`${file.name}.json`, file.bytes])),
        },
    };
}

function makeDelegatedFile(name, targets, opts = {}) {
    const signed = {
        _type: 'targets',
        version: opts.version || 1,
        expires: opts.expires || EXPIRES,
        targets,
    };
    if (opts.delegations !== undefined) signed.delegations = opts.delegations;
    const obj = signObj(signed, opts.signers || [[opts.keyid || ID.deleg, opts.key || K.deleg]]);
    return { name, obj };
}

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

function runProvenance(env, extraArgs = []) {
    const args = ['--provenance-check', '--json', ...NOW, ...extraArgs];
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [SCRIPT, ...args], {
            cwd: SCRIPT_TREE,
            env: cleanEnv(env),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', (e) => {
            clearTimeout(timer);
            resolve({ status: null, text: stdout + stderr + String(e), json: null });
        });
        child.on('close', (status) => {
            clearTimeout(timer);
            const text = stdout + stderr;
            let json = null;
            try { json = JSON.parse(stdout); } catch (e) { /* tool-fault text is checked directly */ }
            resolve({ status, text, stdout, json });
        });
    });
}

function tempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function writeRoot(dir, root) {
    const file = path.join(dir, 'root.json');
    fs.writeFileSync(file, root.bytes);
    return file;
}

async function startMirror(routes = {}, opts = {}) {
    const sockets = new Set();
    const requests = [];
    const requestLog = [];
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        requests.push(pathname);
        requestLog.push({ path: pathname, headers: { ...req.headers } });
        let route = routes[pathname];
        if (!route && opts.dynamicRoute) route = opts.dynamicRoute(pathname);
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
        requests,
        requestLog,
        close: () => new Promise((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
        }),
    };
}

function routesWithRoots(bundle, rootRoutes = {}) {
    return { ...bundle.routes, ...rootRoutes };
}
function makeRootRoute(root, name = 'root.json') {
    return { [`/mirror/${name}`]: root.bytes };
}
function conditionalRoute(bytes, etag, lastModified) {
    return (req, res) => {
        if (req.headers['if-none-match'] === etag || req.headers['if-modified-since'] === lastModified) {
            res.statusCode = 304;
            res.setHeader('etag', etag);
            res.setHeader('last-modified', lastModified);
            res.end();
            return;
        }
        res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': bytes.length,
            etag,
            'last-modified': lastModified,
        });
        res.end(bytes);
    };
}
function hasFinding(result, id, re) {
    assert.ok(result.json, 'expected JSON findings, got: ' + result.text);
    return result.json.findings.some((f) => (id === null || f.id === id) && (!re || re.test(f.message)));
}

function malformedTargets(delegations) {
    return {
        signed: {
            _type: 'targets',
            version: 1,
            expires: EXPIRES,
            targets: {},
            delegations,
        },
        signatures: [],
    };
}

async function main() {
    console.log('\n=== remote TUF root rotation and delegated roles (T1199-VANT-MKCB0) ===\n');

    pin('R1 delegation blocks and path/hash-prefix matching validate strictly', () => {
        const valid = delegationBlock({ [ID.deleg]: K.deleg }, [
            { name: 'deps', keyids: [ID.deleg], threshold: 1, paths: ['fixture-*.tgz'] },
            { name: 'scoped', keyids: [ID.deleg], threshold: 1, path_hash_prefixes: ['b'.repeat(64)] },
        ]);
        const parsed = depstruct.parseTufMetadata(malformedTargets(valid), 'targets', 'test targets');
        assert.strictEqual(parsed.delegations.roles.length, 2);
        assert.strictEqual(parsed.delegations.roles[0].name, 'deps');
        assert.deepStrictEqual(parsed.delegations.roles[0].paths, ['fixture-*.tgz']);
        assert.deepStrictEqual(parsed.delegations.roles[1].pathHashPrefixes, ['b'.repeat(64)]);

        const pathRole = { paths: ['fixture-*.tgz'] };
        assert.strictEqual(depstruct.tufDelegationAllowsTarget(pathRole, 'fixture-new-dep-1.2.3.tgz'), true);
        assert.strictEqual(depstruct.tufDelegationAllowsTarget(pathRole, 'other-1.2.3.tgz'), false);
        assert.strictEqual(depstruct.tufDelegationAllowsTarget({ paths: ['a?.txt'] }, 'ab.txt'), true);
        assert.strictEqual(depstruct.tufDelegationAllowsTarget({ paths: ['a?.txt'] }, 'abc.txt'), false);
        const digest = crypto.createHash('sha256').update('nested-target.tgz', 'utf8').digest('hex');
        assert.strictEqual(depstruct.tufDelegationAllowsTarget({ pathHashPrefixes: [digest.slice(0, 16)] }, 'nested-target.tgz'), true);
        assert.strictEqual(depstruct.tufDelegationAllowsTarget({ pathHashPrefixes: ['0'.repeat(64)] }, 'nested-target.tgz'), false);

        const baseRole = { name: 'deps', keyids: [ID.deleg], threshold: 1, paths: ['*'] };
        const noKeys = { roles: [baseRole] };
        const bads = [
            [{ ...valid, succinct_roles: {} }, /succinct_roles\.keyids must be a non-empty array/],
            [noKeys, /delegations\.keys must be a non-empty object/],
            [{ keys: {}, roles: [baseRole] }, /delegations\.keys must be a non-empty object/],
            [{ keys: { [ID.deleg]: { keytype: 'rsa', scheme: 'ed25519', keyval: { public: K.deleg.hex } } }, roles: [baseRole] }, /keytype/],
            [{ keys: { [ID.deleg]: keyEntry(K.deleg) }, roles: [] }, /roles must be a non-empty array/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, name: '../bad' }]), /safe role name/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, name: 'targets' }]), /safe role name/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [baseRole, { ...baseRole }]), /safe role name/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, keyids: ['missing-key'] }]), /authorized delegation keyids/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, threshold: 2 }]), /exceeds its 1 authorized/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, path_hash_prefixes: ['b'.repeat(64)] }]), /cannot carry both/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ name: 'deps', keyids: [ID.deleg], threshold: 1 }]), /must carry paths or path_hash_prefixes/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, paths: [] }]), /paths must be a non-empty array/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, paths: ['../escape/*'] }]), /without \.\. segments/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, paths: ['/abs/*'] }]), /without \.\. segments|relative target path/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ name: 'deps', keyids: [ID.deleg], threshold: 1, path_hash_prefixes: ['abcd'] }]), /64-character hex/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, succinct_roles: {} }]), /not a supported delegation field/],
            [delegationBlock({ [ID.deleg]: K.deleg }, [{ ...baseRole, terminating: 'yes' }]), /terminating must be a boolean/],
        ];
        for (const [delegations, re] of bads) {
            assert.throws(() => depstruct.parseTufMetadata(malformedTargets(delegations), 'targets', 'test targets'), re);
        }
        const tooManyRoles = Array.from({ length: depstruct.TUF_DELEGATION_MAX_ROLES + 1 }, (_, i) => ({
            ...baseRole, name: `role-${i}`,
        }));
        assert.throws(() => depstruct.parseTufMetadata(malformedTargets(delegationBlock({ [ID.deleg]: K.deleg }, tooManyRoles)), 'targets', 'test targets'), /role limit/);
        assert.throws(
            () => depstruct.parseTufMetadata(malformedTargets(valid), 'targets', 'test targets', { delegationDepth: depstruct.TUF_DELEGATION_MAX_DEPTH + 1 }),
            /depth limit/
        );
    });

    await pinAsync('R2 a signed sequential root chain rotates from the mirror and persists the final root version', async () => {
        const bundle = makeBundle();
        const mirror = await startMirror(routesWithRoots(bundle, {
            ...makeRootRoute(ROOT_V2, '2.root.json'),
            ...makeRootRoute(ROOT_V3, '3.root.json'),
        }));
        try {
            const dir = tempDir('vant-dep-tuf-rot-');
            const rootPath = writeRoot(dir, ROOT_V1);
            const stateFile = path.join(dir, 'state.json');
            const pass = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: rootPath,
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(pass.status, 0, pass.text);
            assert.match(pass.json._census.legend, /TUF root metadata threshold \+ remote rotation v1→v3 verified \+ remote TUF timestamp\/snapshot\/targets metadata fetched from mirror \+ hash\/length chain verified; TUF target artifact fetch, persisted rollback state and publisher-signed provenance not verified/, pass.json._census.legend);
            const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            assert.deepStrictEqual(state.versions, { root: 3, timestamp: 1, snapshot: 1, targets: 1 });
            const rerun = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: rootPath,
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(rerun.status, 0, rerun.text);
            assert.match(rerun.json._census.legend, /hash\/length chain verified \+ persisted TUF version state floor enforced; TUF target artifact fetch and publisher-signed provenance not verified/);
            assert.ok(mirror.requests.includes('/mirror/2.root.json'));
            assert.ok(mirror.requests.includes('/mirror/3.root.json'));
            assert.ok(mirror.requests.includes('/mirror/4.root.json'), 'expected one 404 probe after the last update');
        } finally {
            await mirror.close();
        }
    });

    await pinAsync('R3 root.json fallback rotates one update and same-version root.json is a no-op', async () => {
        const bundle = makeBundle();
        const rotatedMirror = await startMirror(routesWithRoots(bundle, makeRootRoute(ROOT_V2, 'root.json')));
        try {
            const dir = tempDir('vant-dep-tuf-rootjson-');
            const rootPath = writeRoot(dir, ROOT_V1);
            const pass = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: rootPath,
                VANT_DEPSTRUCT_TUF_MIRROR: rotatedMirror.base,
            });
            assert.strictEqual(pass.status, 0, pass.text);
            assert.match(pass.json._census.legend, /remote rotation v1→v2 verified/);
            assert.ok(rotatedMirror.requests.includes('/mirror/root.json'));
            assert.ok(rotatedMirror.requests.includes('/mirror/2.root.json'));
        } finally {
            await rotatedMirror.close();
        }

        const stableMirror = await startMirror(routesWithRoots(bundle, makeRootRoute(ROOT_V1, 'root.json')));
        try {
            const dir = tempDir('vant-dep-tuf-rootstable-');
            const rootPath = writeRoot(dir, ROOT_V1);
            const pass = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: rootPath,
                VANT_DEPSTRUCT_TUF_MIRROR: stableMirror.base,
            });
            assert.strictEqual(pass.status, 0, pass.text);
            assert.doesNotMatch(pass.json._census.legend, /remote rotation/);
            assert.match(pass.json._census.legend, /TUF root metadata threshold verified \+ remote TUF/);
        } finally {
            await stableMirror.close();
        }
    });

    await pinAsync('R4 unsafe root rotations fail verification and never write state', async () => {
        const bundle = makeBundle();
        const wrongKeyRoot = finishRoot(makeRoot({
            version: 2,
            rootKeys: [[ID.newRoot, K.newRoot]],
            rootKeyids: [ID.newRoot],
            rootThreshold: 1,
            signers: [[ID.attacker, K.attacker]],
        }));
        const expiredRoot = finishRoot(makeRoot({
            version: 2, expires: '2026-01-01T00:00:00Z',
            rootKeys: [[ID.oldRoot, K.oldRoot], [ID.newRoot, K.newRoot]],
            rootKeyids: [ID.oldRoot, ID.newRoot],
            rootThreshold: 2,
            signers: [[ID.oldRoot, K.oldRoot], [ID.newRoot, K.newRoot]],
        }));
        const conflictRoot = finishRoot(makeRoot({
            version: 2,
            rootKeys: [[ID.oldRoot, K.oldRoot]],
            rootKeyids: [ID.oldRoot],
            rootThreshold: 1,
            keyOverride: { [ID.oldRoot]: K.attacker },
            signers: [[ID.oldRoot, K.oldRoot]],
        }));
        const cases = [
            ['/mirror/2.root.json', wrongKeyRoot, 1, 'provenance:tuf-root', /signature threshold not met|not signed by the previous root threshold/],
            ['/mirror/2.root.json', expiredRoot, 1, 'provenance:tuf-root', /expired/],
            ['/mirror/2.root.json', conflictRoot, 1, 'provenance:tuf-root', /conflicting public keys/],
            ['/mirror/2.root.json', ROOT_V3, 1, 'provenance:tuf-root', /filename\/version binding refused/],
        ];
        for (const [routeName, root, code, id, re] of cases) {
            const mirror = await startMirror(routesWithRoots(bundle, { [routeName]: root.bytes }));
            try {
                const dir = tempDir('vant-dep-tuf-badrot-');
                const stateFile = path.join(dir, 'state.json');
                const got = await runProvenance({
                    VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, ROOT_V1),
                    VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                    VANT_DEPSTRUCT_TUF_STATE: stateFile,
                });
                assert.strictEqual(got.status, code, got.text);
                assert.ok(hasFinding(got, id, re), got.text);
                assert.strictEqual(fs.existsSync(stateFile), false, 'failed rotation must not write state');
            } finally {
                await mirror.close();
            }
        }

        // A persisted floor above the chain's final root version refuses the rollback.
        const floorMirror = await startMirror(routesWithRoots(bundle, makeRootRoute(ROOT_V2, '2.root.json')));
        try {
            const dir = tempDir('vant-dep-tuf-rootfloor-');
            const stateFile = path.join(dir, 'state.json');
            const before = JSON.stringify({ schema: depstruct.TUF_STATE_SCHEMA, versions: { root: 4 } });
            fs.writeFileSync(stateFile, before);
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, ROOT_V1),
                VANT_DEPSTRUCT_TUF_MIRROR: floorMirror.base,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(got.status, 1, got.text);
            assert.ok(hasFinding(got, 'provenance:tuf-rollback', /root v2 is below persisted state floor v4/), got.text);
            assert.strictEqual(fs.readFileSync(stateFile, 'utf8'), before);
        } finally {
            await floorMirror.close();
        }

        // More than TUF_ROOT_MAX_UPDATES root revisions refuse instead of truncating.
        const capMirror = await startMirror(bundle.routes, {
            dynamicRoute: (pathname) => {
                const m = /^\/mirror\/(\d+)\.root\.json$/.exec(pathname);
                if (!m) return null;
                const version = Number(m[1]);
                if (version < 2) return null;
                return bufferOf(makeRoot({ version, rootKeys: [[ID.oldRoot, K.oldRoot]], rootKeyids: [ID.oldRoot], rootThreshold: 1, signers: [[ID.oldRoot, K.oldRoot]] }).obj);
            },
        });
        try {
            const dir = tempDir('vant-dep-tuf-rootcap-');
            const stateFile = path.join(dir, 'state.json');
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, ROOT_V1),
                VANT_DEPSTRUCT_TUF_MIRROR: capMirror.base,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(got.status, 1, got.text);
            assert.ok(hasFinding(got, 'provenance:tuf-root', /exceeds the 32-update root rotation limit/), got.text);
            assert.strictEqual(fs.existsSync(stateFile), false);
        } finally {
            await capMirror.close();
        }
    });

    function delegationBundle(opts = {}) {
        const nestedName = opts.nestedName || 'nested-target.tgz';
        const nestedDigest = crypto.createHash('sha256').update(nestedName, 'utf8').digest('hex');
        const subDelegation = delegationBlock({ [ID.subDeleg]: K.subDeleg }, [{
            name: 'scoped', keyids: [ID.subDeleg], threshold: 1, path_hash_prefixes: [nestedDigest],
        }]);
        const deps = makeDelegatedFile('deps', { 'fixture-new-dep-1.2.3.tgz': TARGET_DESC }, {
            delegations: subDelegation,
            expires: opts.depsExpires || EXPIRES,
            signers: opts.depsSigners || [[ID.deleg, K.deleg]],
        });
        const scoped = makeDelegatedFile('scoped', { [nestedName]: TARGET_DESC }, {
            expires: opts.scopedExpires || EXPIRES,
            signers: opts.scopedSigners || [[ID.subDeleg, K.subDeleg]],
        });
        const topRoles = [{
            name: 'deps', keyids: [ID.deleg], threshold: 1, paths: [opts.depsPath || 'fixture-*.tgz'],
        }];
        return makeBundle({
            delegations: delegationBlock({ [ID.deleg]: K.deleg }, topRoles),
            delegatedFiles: [deps, scoped],
            mutateMeta: (meta, files) => {
                if (opts.mutateMeta) opts.mutateMeta(meta, files);
            },
        });
    }

    await pinAsync('R5 delegated targets roles verify locally and from the mirror with snapshot binding', async () => {
        const bundle = delegationBundle();
        const mirror = await startMirror(routesWithRoots(bundle));
        try {
            const dir = tempDir('vant-dep-tuf-deleg-mirror-');
            const stateFile = path.join(dir, 'state.json');
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, ROOT_V1),
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(got.status, 0, got.text);
            assert.match(got.json._census.legend, /2 delegated targets roles verified/);
            assert.ok(mirror.requests.includes('/mirror/deps.json'));
            assert.ok(mirror.requests.includes('/mirror/scoped.json'));
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).versions, {
                root: 1, timestamp: 1, snapshot: 1, targets: 1,
            });
        } finally {
            await mirror.close();
        }

        const localDir = tempDir('vant-dep-tuf-deleg-local-');
        for (const [name, bytes] of Object.entries(bundle.files)) {
            fs.writeFileSync(path.join(localDir, name), bytes);
        }
        const rootPath = writeRoot(localDir, ROOT_V1);
        const got = await runProvenance({
            VANT_DEPSTRUCT_TUF_ROOT: rootPath,
            VANT_DEPSTRUCT_TUF_TIMESTAMP: path.join(localDir, 'timestamp.json'),
            VANT_DEPSTRUCT_TUF_SNAPSHOT: path.join(localDir, 'snapshot.json'),
            VANT_DEPSTRUCT_TUF_TARGETS: path.join(localDir, 'targets.json'),
        });
        assert.strictEqual(got.status, 0, got.text);
        assert.match(got.json._census.legend, /local TUF timestamp\/snapshot\/targets metadata \+ hash\/length chain verified \+ 2 delegated targets roles verified/);
    });

    await pinAsync('R6 bad delegated roles, path/hash mismatches and malformed shapes fail closed', async () => {
        const base = delegationBundle();
        const cases = [
            {
                label: 'delegated threshold',
                routes: (() => {
                    const b = delegationBundle({ depsSigners: [[ID.deleg, K.attacker]] });
                    return routesWithRoots(b);
                })(),
                code: 1, id: 'provenance:tuf-delegation', re: /TUF delegated role deps v1 signature threshold not met/,
            },
            {
                label: 'delegated expiry',
                routes: (() => {
                    const b = delegationBundle({ depsExpires: '2026-01-01T00:00:00Z' });
                    return routesWithRoots(b);
                })(),
                code: 1, id: 'provenance:tuf-delegation', re: /TUF delegated role deps v1 expired/,
            },
            {
                label: 'delegated path mismatch',
                routes: (() => {
                    const b = delegationBundle({ depsPath: 'other-*.tgz' });
                    return routesWithRoots(b);
                })(),
                code: 1, id: 'provenance:tuf-delegation', re: /outside its delegated paths\/hash prefixes/,
            },
            {
                label: 'delegated snapshot hash mismatch',
                routes: (() => {
                    const b = delegationBundle({
                        mutateMeta: (meta) => {
                            const original = meta['deps.json'].hashes.sha256;
                            meta['deps.json'].hashes.sha256 = (original[0] === 'a' ? 'b' : 'a') + original.slice(1);
                        },
                    });
                    return routesWithRoots(b);
                })(),
                code: 1, id: 'provenance:tuf-chain', re: /TUF snapshot names deps\.json sha256 .* hash binding refused/,
            },
            {
                label: 'delegated snapshot missing entry',
                routes: (() => {
                    const b = delegationBundle({ mutateMeta: (meta) => { delete meta['scoped.json']; } });
                    return routesWithRoots(b);
                })(),
                code: 1, id: 'provenance:tuf-chain', re: /TUF snapshot does not name delegated metadata scoped\.json/,
            },
            {
                label: 'missing delegated metadata file',
                routes: (() => {
                    const b = delegationBundle();
                    const routes = routesWithRoots(b);
                    delete routes['/mirror/deps.json'];
                    return routes;
                })(),
                code: 2, id: null, re: /TUF mirror deps\.json fetch failed: TUF mirror answered HTTP 404/,
            },
            {
                label: 'malformed delegation shape',
                routes: (() => {
                    const malformed = {
                        signed: {
                            _type: 'targets', version: 1, expires: EXPIRES,
                            targets: { 'fixture-new-dep-1.2.3.tgz': TARGET_DESC },
                            delegations: { keys: { [ID.deleg]: keyEntry(K.deleg) }, roles: [{ name: 'deps', keyids: [ID.deleg], threshold: 1, paths: ['*'], succinct_roles: {} }] },
                        },
                        signatures: [],
                    };
                    const targetsBytes = bufferOf(malformed);
                    const targetsObj = { signed: malformed.signed, signatures: [] };
                    const snapshotObj = signObj({ _type: 'snapshot', version: 1, expires: EXPIRES, meta: { 'targets.json': metaEntry(targetsObj, targetsBytes) } }, [[ID.snapshot, K.snapshot]]);
                    const snapshotBytes = bufferOf(snapshotObj);
                    const timestampObj = signObj({ _type: 'timestamp', version: 1, expires: EXPIRES, meta: { 'snapshot.json': metaEntry(snapshotObj, snapshotBytes) } }, [[ID.timestamp, K.timestamp]]);
                    return {
                        '/mirror/targets.json': targetsBytes,
                        '/mirror/snapshot.json': snapshotBytes,
                        '/mirror/timestamp.json': bufferOf(timestampObj),
                    };
                })(),
                code: 2, id: null, re: /not a supported delegation field/,
            },
        ];
        for (const c of cases) {
            const mirror = await startMirror(c.routes);
            try {
                const dir = tempDir('vant-dep-tuf-deleg-bad-');
                const got = await runProvenance({
                    VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, ROOT_V1),
                    VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                });
                assert.strictEqual(got.status, c.code, c.label + ': ' + got.text);
                if (c.id) assert.ok(hasFinding(got, c.id, c.re), c.label + ': ' + got.text);
                else assert.match(got.text, c.re, c.label + ': ' + got.text);
            } finally {
                await mirror.close();
            }
        }

        // A local delegated role file that escapes its directory cannot be loaded.
        const localDir = tempDir('vant-dep-tuf-deleg-missing-');
        for (const [name, bytes] of Object.entries(base.files)) {
            if (name === 'deps.json') continue;
            fs.writeFileSync(path.join(localDir, name), bytes);
        }
        const local = await runProvenance({
            VANT_DEPSTRUCT_TUF_ROOT: writeRoot(localDir, ROOT_V1),
            VANT_DEPSTRUCT_TUF_TIMESTAMP: path.join(localDir, 'timestamp.json'),
            VANT_DEPSTRUCT_TUF_SNAPSHOT: path.join(localDir, 'snapshot.json'),
            VANT_DEPSTRUCT_TUF_TARGETS: path.join(localDir, 'targets.json'),
        });
        assert.strictEqual(local.status, 2, local.text);
        assert.match(local.text, /TUF delegated role deps\.json is not readable/);
    });

    await pinAsync('R7 conditional cache sends validators, accepts verified 304 bodies and fails closed', async () => {
        const bundle = makeBundle();
        const stamp = 'Wed, 01 Jan 2025 00:00:00 GMT';
        const routes = {
            ...bundle.routes,
            '/mirror/timestamp.json': conditionalRoute(bundle.files['timestamp.json'], '"timestamp-v1"', stamp),
            '/mirror/snapshot.json': conditionalRoute(bundle.files['snapshot.json'], '"snapshot-v1"', stamp),
            '/mirror/targets.json': conditionalRoute(bundle.files['targets.json'], '"targets-v1"', stamp),
            '/mirror/2.root.json': conditionalRoute(ROOT_V2.bytes, '"root-v2"', stamp),
        };
        const mirror = await startMirror(routes);
        try {
            const dir = tempDir('vant-dep-tuf-cache-');
            const cacheFile = path.join(dir, 'cache', 'tuf-cache.json');
            const stateFile = path.join(dir, 'state.json');
            const env = {
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, ROOT_V1),
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_CACHE: cacheFile,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            };
            const first = await runProvenance(env);
            assert.strictEqual(first.status, 0, first.text);
            assert.strictEqual(fs.existsSync(cacheFile), true, 'clean pass should persist the conditional cache');
            const cache1 = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
            assert.strictEqual(cache1.schema, depstruct.TUF_CACHE_SCHEMA);
            const keys = Object.keys(cache1.entries);
            for (const name of ['timestamp.json', 'snapshot.json', 'targets.json', '2.root.json']) {
                assert.ok(keys.some((key) => key.endsWith('/' + name)), name + ' missing from cache entries');
            }
            const tsEntry = cache1.entries[`${mirror.base}/timestamp.json`];
            assert.strictEqual(tsEntry.etag, '"timestamp-v1"');
            assert.strictEqual(tsEntry.lastModified, stamp);
            assert.ok(Buffer.from(tsEntry.body, 'base64').length > 0);
            const stateBefore = fs.readFileSync(stateFile, 'utf8');
            const logStart = mirror.requestLog.length;

            const second = await runProvenance(env);
            assert.strictEqual(second.status, 0, second.text);
            const secondLog = mirror.requestLog.slice(logStart);
            const timestampReq = secondLog.find((entry) => entry.path === '/mirror/timestamp.json');
            assert.ok(timestampReq, 'expected a second timestamp request');
            assert.strictEqual(timestampReq.headers['if-none-match'], '"timestamp-v1"');
            assert.strictEqual(timestampReq.headers['if-modified-since'], stamp);
            const rootReq = secondLog.find((entry) => entry.path === '/mirror/2.root.json');
            assert.ok(rootReq && rootReq.headers['if-none-match'] === '"root-v2"');
            assert.strictEqual(fs.readFileSync(stateFile, 'utf8'), stateBefore);
            const cache2 = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
            assert.strictEqual(cache2.schema, cache1.schema);
            assert.deepStrictEqual(cache2.entries, cache1.entries);
        } finally {
            await mirror.close();
        }

        // Tampered cached bytes are still verified; 304 never skips signature/chain checks.
        const tamperMirror = await startMirror(routes);
        try {
            const dir = tempDir('vant-dep-tuf-cache-tamper-');
            const cacheFile = path.join(dir, 'cache.json');
            const stateFile = path.join(dir, 'state.json');
            const env = {
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, ROOT_V1),
                VANT_DEPSTRUCT_TUF_MIRROR: tamperMirror.base,
                VANT_DEPSTRUCT_TUF_CACHE: cacheFile,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            };
            const first = await runProvenance(env);
            assert.strictEqual(first.status, 0, first.text);
            const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
            const tsKey = `${tamperMirror.base}/timestamp.json`;
            const tsObj = JSON.parse(Buffer.from(cache.entries[tsKey].body, 'base64').toString('utf8'));
            const sig = tsObj.signatures[0].sig;
            tsObj.signatures[0].sig = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1);
            cache.entries[tsKey].body = Buffer.from(JSON.stringify(tsObj), 'utf8').toString('base64');
            const tamperedCache = JSON.stringify(cache);
            fs.writeFileSync(cacheFile, tamperedCache);
            const stateBefore = fs.readFileSync(stateFile, 'utf8');
            const second = await runProvenance(env);
            assert.strictEqual(second.status, 1, second.text);
            assert.ok(hasFinding(second, 'provenance:tuf-timestamp', /signature threshold not met/), second.text);
            assert.strictEqual(fs.readFileSync(cacheFile, 'utf8'), tamperedCache, 'failed run must not rewrite cache');
            assert.strictEqual(fs.readFileSync(stateFile, 'utf8'), stateBefore, 'failed run must not rewrite state');
        } finally {
            await tamperMirror.close();
        }

        // Malformed cache, 304 without a conditional request and cache without mirror fail closed.
        const rawMirror = await startMirror(bundle.routes);
        try {
            const dir = tempDir('vant-dep-tuf-cache-bad-');
            const rootPath = writeRoot(dir, ROOT_V1);
            const badJson = path.join(dir, 'bad.json');
            fs.writeFileSync(badJson, '{not json');
            const bad = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: rootPath,
                VANT_DEPSTRUCT_TUF_MIRROR: rawMirror.base,
                VANT_DEPSTRUCT_TUF_CACHE: badJson,
            });
            assert.strictEqual(bad.status, 2, bad.text);
            assert.match(bad.text, /VANT_DEPSTRUCT_TUF_CACHE .* is not readable JSON/);
            assert.strictEqual(fs.readFileSync(badJson, 'utf8'), '{not json');

            const badShape = path.join(dir, 'bad-shape.json');
            fs.writeFileSync(badShape, JSON.stringify({ schema: depstruct.TUF_CACHE_SCHEMA, entries: {} }));
            assert.throws(() => depstruct.parseTufCache({ schema: 'wrong', entries: {} }), /schema must be/);
            assert.throws(() => depstruct.parseTufCache({
                schema: depstruct.TUF_CACHE_SCHEMA,
                entries: { 'https://mirror.example/a.json': { etag: 'x', body: '!!notbase64' } },
            }), /body must be non-empty base64/);
            assert.throws(() => depstruct.parseTufCache({
                schema: depstruct.TUF_CACHE_SCHEMA,
                entries: { 'https://mirror.example/a.json': { etag: 'x', body: Buffer.from('{}').toString('base64'), extra: 1 } },
            }), /unknown field extra/);

            const noMirror = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: rootPath,
                VANT_DEPSTRUCT_TUF_CACHE: badShape,
            });
            assert.strictEqual(noMirror.status, 2, noMirror.text);
            assert.match(noMirror.text, /requires VANT_DEPSTRUCT_TUF_MIRROR/);
        } finally {
            await rawMirror.close();
        }

        const unconditional304 = await startMirror({
            ...bundle.routes,
            '/mirror/timestamp.json': (req, res) => { res.statusCode = 304; res.end(); },
        });
        try {
            const dir = tempDir('vant-dep-tuf-cache-304-');
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, ROOT_V1),
                VANT_DEPSTRUCT_TUF_MIRROR: unconditional304.base,
                VANT_DEPSTRUCT_TUF_CACHE: path.join(dir, 'cache.json'),
            });
            assert.strictEqual(got.status, 2, got.text);
            assert.match(got.text, /HTTP 304 without a conditional request/);
            assert.strictEqual(fs.existsSync(path.join(dir, 'cache.json')), false);
        } finally {
            await unconditional304.close();
        }
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exitCode = results.failed ? 1 : 0;
}

main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exitCode = 1;
});
