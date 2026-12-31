#!/usr/bin/env node
/**
 * TUF target artifacts, succinct hash bins, delegated version floors and
 * publisher identity pins (T1207-VANT-RP5T9).
 *
 * Completes the named code residuals in scripts/audit-deps.js without
 * pretending verification proves publisher intent:
 *
 *   C1  pure: succinct_roles parse/validate, hash-bin routing, malformed shapes
 *   C2  CLI: verified mirror target artifacts (top-level and delegated) fetch
 *       with safe paths and atomic writes; bad hash/length, traversal/symlink,
 *       missing target and local-metadata faults fail closed
 *   C3  CLI: succinct_roles bins are fetched from the mirror, threshold/expiry/
 *       snapshot-bound, routed by hash bin, and malformed/missing bins fail
 *   C4  CLI: delegated role versions persist in state schema v2; v1 state is
 *       accepted, rollback refuses and never overwrites the floor file
 *   C5  pure/CLI: publisher identity pins match bundle certificate URI/email
 *       SANs; mismatch, missing pin and malformed/empty pins fail closed
 *
 * Run: node tests/known-gap-dep-tuf-complete.test.js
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

const SRC = fs.readFileSync(SCRIPT, 'utf8');
const depstruct = require(SCRIPT);
const DEAD_REGISTRY = 'http://127.0.0.1:1';
const NOW = ['--now', '2026-12-28'];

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

// Deterministic Ed25519 keys (same shape as the other depstruct TUF pins).
const TUF_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const TUF_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function tufKey(seedByte) {
    const priv = crypto.createPrivateKey({
        key: Buffer.concat([TUF_PKCS8_PREFIX, Buffer.alloc(32, seedByte)]),
        format: 'der', type: 'pkcs8',
    });
    const spki = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
    return { priv, hex: spki.subarray(TUF_SPKI_PREFIX.length).toString('hex') };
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
    root: tufKey(0x21),
    timestamp: tufKey(0x32),
    snapshot: tufKey(0x43),
    targets: tufKey(0x54),
    deleg: tufKey(0x65),
    attacker: tufKey(0x76),
};
const ID = {
    root: 'key-root',
    timestamp: 'key-timestamp',
    snapshot: 'key-snapshot',
    targets: 'key-targets',
    deleg: 'key-deleg',
    attacker: 'key-attacker',
};
const EXPIRES = '2035-01-01T00:00:00Z';

function makeRoot() {
    const keys = {};
    for (const [keyid, key] of [[ID.root, K.root], [ID.timestamp, K.timestamp], [ID.snapshot, K.snapshot], [ID.targets, K.targets]]) {
        keys[keyid] = keyEntry(key);
    }
    const signed = {
        _type: 'root',
        version: 1,
        expires: EXPIRES,
        keys,
        roles: {
            root: { keyids: [ID.root], threshold: 1 },
            timestamp: { keyids: [ID.timestamp], threshold: 1 },
            snapshot: { keyids: [ID.snapshot], threshold: 1 },
            targets: { keyids: [ID.targets], threshold: 1 },
        },
    };
    return bufferOf(signObj(signed, [[ID.root, K.root]]));
}

function delegationBlock(keys, roles) {
    const out = {};
    for (const [keyid, key] of Object.entries(keys)) out[keyid] = keyEntry(key);
    return { keys: out, roles };
}

function makeDelegatedFile(name, targets, opts = {}) {
    const signed = {
        _type: 'targets',
        version: opts.version || 1,
        expires: opts.expires || EXPIRES,
        targets,
    };
    if (opts.delegations !== undefined) signed.delegations = opts.delegations;
    const obj = signObj(signed, opts.signers || [[ID.deleg, K.deleg]]);
    return { name, obj };
}

function makeBundle(opts = {}) {
    const targetSigned = {
        _type: 'targets',
        version: 1,
        expires: EXPIRES,
        targets: opts.targets || {},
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
    const snapshotObj = signObj({ _type: 'snapshot', version: 1, expires: EXPIRES, meta }, [[ID.snapshot, K.snapshot]]);
    const snapshotBytes = bufferOf(snapshotObj);
    const timestampObj = signObj({
        _type: 'timestamp', version: 1, expires: EXPIRES,
        meta: { 'snapshot.json': metaEntry(snapshotObj, snapshotBytes) },
    }, [[ID.timestamp, K.timestamp]]);
    const timestampBytes = bufferOf(timestampObj);
    const routes = {
        '/mirror/timestamp.json': timestampBytes,
        '/mirror/snapshot.json': snapshotBytes,
        '/mirror/targets.json': targetsBytes,
    };
    for (const file of delegatedFiles) routes[`/mirror/${file.name}.json`] = file.bytes;
    return { targetsObj, targetsBytes, snapshotObj, snapshotBytes, timestampObj, timestampBytes, delegatedFiles, routes };
}

function descFor(bytes) {
    return {
        length: bytes.length,
        hashes: { sha256: crypto.createHash('sha256').update(bytes).digest('hex') },
    };
}

function cleanEnv(extra = {}) {
    const env = { ...process.env, VANT_BRAIN: '', VANT_DEPSTRUCT_REGISTRY: DEAD_REGISTRY };
    for (const key of Object.keys(env)) {
        if (key.startsWith('VANT_DEPSTRUCT_')) delete env[key];
    }
    delete env.VANT_DEPSTRUCT_REGISTRY;
    env.VANT_DEPSTRUCT_REGISTRY = DEAD_REGISTRY;
    Object.assign(env, extra);
    return env;
}

function runProvenance(env, extraArgs = []) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [SCRIPT, '--provenance-check', '--json', ...NOW, ...extraArgs], {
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
            try { json = JSON.parse(stdout); } catch (e) { /* tool-fault text */ }
            resolve({ status, text, stdout, json });
        });
    });
}

function tempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function writeRoot(dir, bytes) {
    const file = path.join(dir, 'root.json');
    fs.writeFileSync(file, bytes);
    return file;
}

async function startMirror(routes = {}) {
    const sockets = new Set();
    const requests = [];
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        requests.push(pathname);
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
        res.writeHead(200, { 'content-length': route.length });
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
        close: () => new Promise((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
        }),
    };
}

function hasFinding(result, id, re) {
    assert.ok(result.json, 'expected JSON findings, got: ' + result.text);
    return result.json.findings.some((f) => (id === null || f.id === id) && (!re || re.test(f.message)));
}

// ---- publisher identity fixture ----
const SLSA_PREDICATE = 'https://slsa.dev/provenance/v1';
const ATTESTATION_PATH = '/-/npm/v1/attestations/fixture-new-dep@1.2.3';
const FIXTURE_DIGEST_HEX = 'e43415344aecb24d1a7cda534c7526fea64f53888a47d39874d89df086f8a6eab880734dbc659986ddb363887d6bc24c17de3d224ea6f2042eb659553db8dd9f';
const FIXTURE_INTEGRITY = 'sha512-' + Buffer.from(FIXTURE_DIGEST_HEX, 'hex').toString('base64');
const PUBLISHER_CERT_B64 = 'MIICSDCCAe+gAwIBAgIUKE5JTZQG2eE3bC+ZEYaIsnOs1MIwCgYIKoZIzj0EAwIwNzEVMBMGA1UECgwMc2lnc3RvcmUuZGV2MR4wHAYDVQQDDBVzaWdzdG9yZS1pbnRlcm1lZGlhdGUwHhcNMjYxMjI4MDc0NzMxWhcNMzYxMjI1MDc0NzMxWjA3MRUwEwYDVQQKDAxzaWdzdG9yZS5kZXYxHjAcBgNVBAMMFXNpZ3N0b3JlLWludGVybWVkaWF0ZTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABFVqML9r7pwvLdvSsd7PBsrg95aQ2irWE35FTOEXrXrA0zkS+JeqdVqqqgxgOqTE0QM/Gy8gcfxojD1LImkCGtijgdgwgdUwHQYDVR0OBBYEFFFSRHrbf8RHg62irL7f25mctHXGMB8GA1UdIwQYMBaAFFFSRHrbf8RHg62irL7f25mctHXGMHIGA1UdEQRrMGmGUWh0dHBzOi8vZ2l0aHViLmNvbS9leGFtcGxlL25ldy1kZXAvLmdpdGh1Yi93b3JrZmxvd3MvcHVibGlzaC55bWxAcmVmcy90YWdzL3YxLjIuM4EUcmVsZWFzZUBleGFtcGxlLnRlc3QwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAoQwCgYIKoZIzj0EAwIDRwAwRAIgf47dQCr4Qt96+YuredyJAGyjVyj2J0ES5CccXGOR2kUCIFShYyAyn3oE+pPwMil13FtFFuyn8rVsHQ48BEleUQYE';
const PUBLISHER_KEY_PEM = '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgJF9RYpnKTmzAAi1S\nxVkF7tgdkUNKEgrbjRmzzJX7tX2hRANCAARVajC/a+6cLy3b0rHezwbK4PeWkNoq\n1hN+RUzhF616wNM5EviXqnVaqqoMYDqkxNEDPxsvIHH8aIw9SyJpAhrY\n-----END PRIVATE KEY-----';
const PUBLISHER_CERT = new crypto.X509Certificate(Buffer.from(PUBLISHER_CERT_B64, 'base64'));
const PUBLISHER_URI = 'https://github.com/example/new-dep/.github/workflows/publish.yml@refs/tags/v1.2.3';
const PUBLISHER_EMAIL = 'release@example.test';
const PUBLISHER_INTEGRATED_TIME = Math.floor(PUBLISHER_CERT.validFromDate.getTime() / 1000) + 60;

function makePublisherBundle() {
    const statement = {
        _type: 'https://in-toto.io/Statement/v1',
        subject: [{ name: 'fixture-new-dep@1.2.3', digest: { sha512: FIXTURE_DIGEST_HEX } }],
        predicateType: SLSA_PREDICATE,
        predicate: {},
    };
    const payloadBytes = Buffer.from(JSON.stringify(statement), 'utf8');
    const payloadType = 'application/vnd.in-toto+json';
    const pae = Buffer.concat([
        Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType, 'utf8')} `, 'utf8'),
        Buffer.from(payloadType, 'utf8'),
        Buffer.from(` ${payloadBytes.length} `, 'utf8'),
        payloadBytes,
    ]);
    const sig = crypto.sign('sha256', pae, { key: PUBLISHER_KEY_PEM, dsaEncoding: 'der' }).toString('base64');
    const bundle = {
        mediaType: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
        verificationMaterial: {
            certificate: { rawBytes: PUBLISHER_CERT_B64 },
            tlogEntries: [{ logIndex: '1', logId: { keyId: 'Zml4dHVyZQ==' }, integratedTime: String(PUBLISHER_INTEGRATED_TIME) }],
            timestampVerificationData: { rfc3161Timestamps: [] },
        },
        dsseEnvelope: {
            payloadType,
            payload: payloadBytes.toString('base64'),
            signatures: [{ sig, keyid: '' }],
        },
    };
    return { attestations: [{ predicateType: SLSA_PREDICATE, bundle }] };
}

function publisherPackument() {
    return {
        name: 'fixture-new-dep',
        license: 'MIT',
        versions: {
            '1.2.3': {
                license: 'MIT',
                dist: {
                    integrity: FIXTURE_INTEGRITY,
                    attestations: {
                        url: `https://registry.npmjs.org${ATTESTATION_PATH}`,
                        provenance: { predicateType: SLSA_PREDICATE },
                    },
                    signatures: [{ keyid: 'SHA256:fixture', sig: 'Zml4dHVyZQ==' }],
                },
            },
        },
    };
}

function tempTree() {
    const dir = tempDir('vant-dep-tuf-complete-cli-');
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    const anchor = 'const LEDGER = {\n';
    const row = {
        lane: 'code', license: 'MIT', why: 'fixture', size: '1 KB', alternatives: 'none',
        reviewedAt: '2026-12-01', reviewedBy: 'reviewer', reviewBy: '2027-03-01',
    };
    const mutated = SRC.replace(anchor, anchor + "    'fixture-new-dep': " + JSON.stringify(row) + ",\n");
    fs.writeFileSync(path.join(dir, 'scripts', 'audit-deps.js'), mutated);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'fixture', version: '1.0.0', dependencies: { 'fixture-new-dep': '^1.0.0' },
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
        lockfileVersion: 3,
        packages: {
            '': { name: 'fixture', version: '1.0.0' },
            'node_modules/fixture-new-dep': { version: '1.2.3' },
        },
    }, null, 2) + '\n');
    return dir;
}

function runTree(dir, env = {}) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(dir, 'scripts', 'audit-deps.js'), '--provenance-check', '--json', ...NOW], {
            cwd: dir,
            env: cleanEnv(env),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
        child.stdout.on('data', (c) => { out += c; });
        child.stderr.on('data', (c) => { out += c; });
        child.on('close', (status) => {
            clearTimeout(timer);
            let json = null;
            try { json = JSON.parse(out.slice(out.indexOf('{'))); } catch (e) { /* text checked */ }
            resolve({ status, text: out, json });
        });
    });
}

async function withRegistry(handler) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function main() {
    console.log('\n=== TUF target artifacts, succinct bins, delegated floors and publisher pins (T1207-VANT-RP5T9) ===\n');

    pin('C1 succinct_roles parse/validate and assign hash bins per TAP 15', () => {
        const signed = {
            _type: 'targets', version: 1, expires: EXPIRES, targets: {},
            delegations: {
                keys: { [ID.deleg]: keyEntry(K.deleg) },
                succinct_roles: { keyids: [ID.deleg], threshold: 1, bit_length: 4, name_prefix: 'bins' },
            },
        };
        const parsed = depstruct.parseTufMetadata({ signed, signatures: [] }, 'targets', 'succinct fixture');
        assert.deepStrictEqual(parsed.delegations.succinctRoles, {
            keyids: [ID.deleg], threshold: 1, bitLength: 4, namePrefix: 'bins', suffixLength: 1,
        });
        assert.deepStrictEqual(parsed.delegations.roles, []);
        const target = 'fixture-new-dep-1.2.3.tgz';
        const digest = crypto.createHash('sha256').update(target, 'utf8').digest('hex');
        assert.strictEqual(depstruct.tufSuccinctRoleName(parsed.delegations.succinctRoles, target),
            `bins-${digest[0]}`);

        const base = {
            keys: { [ID.deleg]: keyEntry(K.deleg) },
            succinct_roles: { keyids: [ID.deleg], threshold: 1, bit_length: 2, name_prefix: 'bins' },
        };
        const bads = [
            [{ ...base, succinct_roles: {} }, /keyids must be a non-empty array/],
            [{ ...base, succinct_roles: { ...base.succinct_roles, keyids: ['missing'] } }, /authorized delegation keyids/],
            [{ ...base, succinct_roles: { ...base.succinct_roles, threshold: 2 } }, /exceeds its 1 authorized/],
            [{ ...base, succinct_roles: { ...base.succinct_roles, bit_length: 0 } }, /between 1 and 32/],
            [{ ...base, succinct_roles: { ...base.succinct_roles, bit_length: 33 } }, /between 1 and 32/],
            [{ ...base, succinct_roles: { ...base.succinct_roles, name_prefix: '../bins' } }, /safe non-empty prefix/],
            [{ ...base, succinct_roles: { ...base.succinct_roles, bitmap: 'AAAA' } }, /not a supported succinct delegation field/],
            [{ keys: base.keys }, /must carry roles or succinct_roles/],
        ];
        for (const [delegations, re] of bads) {
            assert.throws(() => depstruct.parseTufMetadata(
                { signed: { _type: 'targets', version: 1, expires: EXPIRES, targets: {}, delegations }, signatures: [] },
                'targets', 'bad succinct'
            ), re);
        }
    });

    await pinAsync('C2 verified mirror target artifacts fetch atomically; bad hash/length, path/symlink and faults refuse', async () => {
        const topData = Buffer.from('TOP_TARGET_DATA');
        const depsData = Buffer.from('DEPS_TARGET_DATA');
        const topTarget = 'top/one.bin';
        const depsTarget = 'deps/two.bin';
        const depsFile = makeDelegatedFile('deps', { [depsTarget]: descFor(depsData) });
        const bundle = makeBundle({
            targets: { [topTarget]: descFor(topData) },
            delegations: delegationBlock({ [ID.deleg]: K.deleg }, [{ name: 'deps', keyids: [ID.deleg], threshold: 1, paths: ['deps/*'] }]),
            delegatedFiles: [depsFile],
        });
        const routes = {
            ...bundle.routes,
            [`/mirror/${topTarget}`]: topData,
            [`/mirror/${depsTarget}`]: depsData,
        };
        const mirror = await startMirror(routes);
        try {
            const dir = tempDir('vant-dep-tuf-targets-');
            const targetsDir = path.join(dir, 'artifacts');
            const stateFile = path.join(dir, 'state.json');
            const pass = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_TARGETS_DIR: targetsDir,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(pass.status, 0, pass.text);
            assert.match(pass.json._census.legend, /2 TUF target artifacts fetched \+ length\/hash verified/);
            assert.match(pass.json._census.legend, /1 delegated targets role verified/);
            assert.deepStrictEqual(fs.readFileSync(path.join(targetsDir, 'top/one.bin')), topData);
            assert.deepStrictEqual(fs.readFileSync(path.join(targetsDir, 'deps/two.bin')), depsData);
            assert.strictEqual(fs.readdirSync(path.join(targetsDir, 'top')).filter((n) => n.includes('.tmp-')).length, 0);
            const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            assert.strictEqual(state.schema, depstruct.TUF_STATE_SCHEMA);
            assert.deepStrictEqual(state.delegated, { deps: 1 });
            assert.ok(mirror.requests.includes('/mirror/top/one.bin'));
            assert.ok(mirror.requests.includes('/mirror/deps/two.bin'));
        } finally {
            await mirror.close();
        }

        // Hash mismatch: verification failure, no target file and no state.
        const goodTarget = 'fixture.tgz';
        const goodBytes = Buffer.from('expected-target-bytes');
        const badBundle = makeBundle({ targets: { [goodTarget]: descFor(goodBytes) } });
        const badMirror = await startMirror({ ...badBundle.routes, [`/mirror/${goodTarget}`]: Buffer.from('tampered-target-byte') });
        try {
            const dir = tempDir('vant-dep-tuf-target-bad-');
            const targetsDir = path.join(dir, 'artifacts');
            const stateFile = path.join(dir, 'state.json');
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: badMirror.base,
                VANT_DEPSTRUCT_TUF_TARGETS_DIR: targetsDir,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(got.status, 1, got.text);
            assert.ok(hasFinding(got, 'provenance:tuf-target', /length mismatch|sha256 mismatch/), got.text);
            assert.strictEqual(fs.existsSync(path.join(targetsDir, goodTarget)), false);
            assert.strictEqual(fs.existsSync(stateFile), false);
        } finally {
            await badMirror.close();
        }

        // Symlink parent escape is a tool fault and never writes outside.
        const linkTarget = 'link/evil.tgz';
        const linkBundle = makeBundle({ targets: { [linkTarget]: descFor(goodBytes) } });
        const linkMirror = await startMirror({ ...linkBundle.routes, [`/mirror/${linkTarget}`]: goodBytes });
        try {
            const dir = tempDir('vant-dep-tuf-target-link-');
            const targetsDir = path.join(dir, 'artifacts');
            const outside = path.join(dir, 'outside');
            fs.mkdirSync(targetsDir);
            fs.mkdirSync(outside);
            fs.symlinkSync(outside, path.join(targetsDir, 'link'));
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: linkMirror.base,
                VANT_DEPSTRUCT_TUF_TARGETS_DIR: targetsDir,
            });
            assert.strictEqual(got.status, 2, got.text);
            assert.match(got.text, /traverses a symlink or non-directory/);
            assert.strictEqual(fs.existsSync(path.join(outside, 'evil.tgz')), false);
        } finally {
            await linkMirror.close();
        }

        // Traversal target name refuses before any fetch/write.
        const traversal = '../escape.tgz';
        const travBundle = makeBundle({ targets: { [traversal]: descFor(goodBytes) } });
        const travMirror = await startMirror(travBundle.routes);
        try {
            const dir = tempDir('vant-dep-tuf-target-trav-');
            const targetsDir = path.join(dir, 'nested', 'artifacts');
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: travMirror.base,
                VANT_DEPSTRUCT_TUF_TARGETS_DIR: targetsDir,
            });
            assert.strictEqual(got.status, 2, got.text);
            assert.match(got.text, /empty, \. or \.\. path segments/);
            assert.strictEqual(fs.existsSync(path.join(dir, 'escape.tgz')), false);
            assert.strictEqual(fs.existsSync(path.join(dir, 'nested', 'escape.tgz')), false);
        } finally {
            await travMirror.close();
        }

        // Missing target and local-only targetsDir are faults.
        const missingMirror = await startMirror(badBundle.routes);
        try {
            const dir = tempDir('vant-dep-tuf-target-404-');
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: missingMirror.base,
                VANT_DEPSTRUCT_TUF_TARGETS_DIR: path.join(dir, 'artifacts'),
            });
            assert.strictEqual(got.status, 2, got.text);
            assert.match(got.text, /fetch failed: TUF mirror answered HTTP 404/);
            assert.strictEqual(fs.existsSync(path.join(dir, 'artifacts')), false);
        } finally {
            await missingMirror.close();
        }
        const localDir = tempDir('vant-dep-tuf-target-local-');
        const localRoot = writeRoot(localDir, makeRoot());
        for (const [name, bytes] of [['timestamp.json', badBundle.timestampBytes], ['snapshot.json', badBundle.snapshotBytes], ['targets.json', badBundle.targetsBytes]]) {
            fs.writeFileSync(path.join(localDir, name), bytes);
        }
        const local = await runProvenance({
            VANT_DEPSTRUCT_TUF_ROOT: localRoot,
            VANT_DEPSTRUCT_TUF_TIMESTAMP: path.join(localDir, 'timestamp.json'),
            VANT_DEPSTRUCT_TUF_SNAPSHOT: path.join(localDir, 'snapshot.json'),
            VANT_DEPSTRUCT_TUF_TARGETS: path.join(localDir, 'targets.json'),
            VANT_DEPSTRUCT_TUF_TARGETS_DIR: path.join(localDir, 'artifacts'),
        });
        assert.strictEqual(local.status, 2, local.text);
        assert.match(local.text, /requires VANT_DEPSTRUCT_TUF_MIRROR/);
        const empty = await runProvenance({
            VANT_DEPSTRUCT_TUF_ROOT: localRoot,
            VANT_DEPSTRUCT_TUF_MIRROR: 'http://127.0.0.1:1/mirror',
            VANT_DEPSTRUCT_TUF_TARGETS_DIR: '',
        });
        assert.strictEqual(empty.status, 2, empty.text);
        assert.match(empty.text, /VANT_DEPSTRUCT_TUF_TARGETS_DIR is set but empty/);
    });

    await pinAsync('C3 succinct hash-bin delegated roles verify and route targets; malformed/missing/misrouted bins refuse', async () => {
        const goodBytes = Buffer.from('SUCCINCT_DATA');
        const target = 'succinct/target.tgz';
        const succinct = { namePrefix: 'bins', bitLength: 2 };
        const binName = depstruct.tufSuccinctRoleName(succinct, target);
        assert.match(binName, /^bins-[0-3]$/);
        const binFile = makeDelegatedFile(binName, { [target]: descFor(goodBytes) });
        const bundle = makeBundle({
            targets: {},
            delegations: {
                keys: { [ID.deleg]: keyEntry(K.deleg) },
                succinct_roles: { keyids: [ID.deleg], threshold: 1, bit_length: 2, name_prefix: 'bins' },
            },
            delegatedFiles: [binFile],
        });
        const mirror = await startMirror(bundle.routes);
        try {
            const dir = tempDir('vant-dep-tuf-succinct-');
            const stateFile = path.join(dir, 'state.json');
            const pass = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(pass.status, 0, pass.text);
            assert.ok(mirror.requests.includes(`/mirror/${binName}.json`));
            assert.match(pass.json._census.legend, /1 delegated targets role verified/);
            const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            assert.deepStrictEqual(state.delegated, { [binName]: 1 });
        } finally {
            await mirror.close();
        }

        // A bin listing a target whose hash belongs to a different bin fails.
        let wrongTarget = 'other/file.tgz';
        for (let i = 0; i < 64 && depstruct.tufSuccinctRoleName(succinct, wrongTarget) === binName; i++) {
            wrongTarget = `other/file-${i}.tgz`;
        }
        assert.notStrictEqual(depstruct.tufSuccinctRoleName(succinct, wrongTarget), binName);
        const misroutedBin = makeDelegatedFile(binName, { [wrongTarget]: descFor(goodBytes) });
        const misrouted = makeBundle({
            targets: {},
            delegations: {
                keys: { [ID.deleg]: keyEntry(K.deleg) },
                succinct_roles: { keyids: [ID.deleg], threshold: 1, bit_length: 2, name_prefix: 'bins' },
            },
            delegatedFiles: [misroutedBin],
        });
        const misroutedMirror = await startMirror(misrouted.routes);
        try {
            const dir = tempDir('vant-dep-tuf-succinct-route-');
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: misroutedMirror.base,
            });
            assert.strictEqual(got.status, 1, got.text);
            assert.ok(hasFinding(got, 'provenance:tuf-delegation', /path-hash bin routing refused/), got.text);
        } finally {
            await misroutedMirror.close();
        }

        // A bin signed by an unauthorized key fails the succinct threshold.
        const attackerBin = makeDelegatedFile(binName, { [target]: descFor(goodBytes) }, { signers: [[ID.attacker, K.attacker]] });
        const attackerBundle = makeBundle({
            targets: {},
            delegations: {
                keys: { [ID.deleg]: keyEntry(K.deleg) },
                succinct_roles: { keyids: [ID.deleg], threshold: 1, bit_length: 2, name_prefix: 'bins' },
            },
            delegatedFiles: [attackerBin],
        });
        const attackerMirror = await startMirror(attackerBundle.routes);
        try {
            const dir = tempDir('vant-dep-tuf-succinct-sig-');
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: attackerMirror.base,
            });
            assert.strictEqual(got.status, 1, got.text);
            assert.ok(hasFinding(got, 'provenance:tuf-delegation', new RegExp(`TUF succinct role ${binName} v1 signature threshold not met`)), got.text);
        } finally {
            await attackerMirror.close();
        }

        // Succinct roles with no bin metadata named in snapshot fail closed.
        const emptyBundle = makeBundle({
            targets: {},
            delegations: {
                keys: { [ID.deleg]: keyEntry(K.deleg) },
                succinct_roles: { keyids: [ID.deleg], threshold: 1, bit_length: 2, name_prefix: 'bins' },
            },
        });
        const emptyMirror = await startMirror(emptyBundle.routes);
        try {
            const dir = tempDir('vant-dep-tuf-succinct-empty-');
            const got = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: emptyMirror.base,
            });
            assert.strictEqual(got.status, 1, got.text);
            assert.ok(hasFinding(got, 'provenance:tuf-delegation', /declares succinct_roles bins but no succinct bin metadata files are present/), got.text);
        } finally {
            await emptyMirror.close();
        }
    });

    await pinAsync('C4 delegated versions persist in state v2, v1 state is accepted, and rollback is refused', async () => {
        const data = Buffer.from('role-data');
        const target = 'deps/item.tgz';
        const depsFile = makeDelegatedFile('deps', { [target]: descFor(data) });
        const bundle = makeBundle({
            targets: {},
            delegations: delegationBlock({ [ID.deleg]: K.deleg }, [{ name: 'deps', keyids: [ID.deleg], threshold: 1, paths: ['deps/*'] }]),
            delegatedFiles: [depsFile],
        });
        const mirror = await startMirror(bundle.routes);
        try {
            const dir = tempDir('vant-dep-tuf-statev2-');
            const stateFile = path.join(dir, 'state.json');
            fs.writeFileSync(stateFile, JSON.stringify({
                schema: depstruct.TUF_STATE_SCHEMA_V1,
                versions: { root: 1, timestamp: 1, snapshot: 1, targets: 1 },
            }));
            const pass = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(pass.status, 0, pass.text);
            const upgraded = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            assert.strictEqual(upgraded.schema, depstruct.TUF_STATE_SCHEMA);
            assert.deepStrictEqual(upgraded.versions, { root: 1, timestamp: 1, snapshot: 1, targets: 1 });
            assert.deepStrictEqual(upgraded.delegated, { deps: 1 });

            fs.writeFileSync(stateFile, JSON.stringify({
                schema: depstruct.TUF_STATE_SCHEMA,
                versions: { root: 1, timestamp: 1, snapshot: 1, targets: 1 },
                delegated: { deps: 2 },
            }));
            const before = fs.readFileSync(stateFile, 'utf8');
            const rollback = await runProvenance({
                VANT_DEPSTRUCT_TUF_ROOT: writeRoot(dir, makeRoot()),
                VANT_DEPSTRUCT_TUF_MIRROR: mirror.base,
                VANT_DEPSTRUCT_TUF_STATE: stateFile,
            });
            assert.strictEqual(rollback.status, 1, rollback.text);
            assert.ok(hasFinding(rollback, 'provenance:tuf-rollback', /TUF delegated role deps v1 is below persisted state floor v2/), rollback.text);
            assert.strictEqual(fs.readFileSync(stateFile, 'utf8'), before);
        } finally {
            await mirror.close();
        }

        const parsedV1 = depstruct.parseTufState({
            schema: depstruct.TUF_STATE_SCHEMA_V1,
            versions: { root: 1 },
        });
        assert.strictEqual(parsedV1.schema, depstruct.TUF_STATE_SCHEMA);
        assert.deepStrictEqual(parsedV1.delegated, {});
        assert.throws(() => depstruct.parseTufState({
            schema: depstruct.TUF_STATE_SCHEMA_V1,
            versions: { root: 1 },
            delegated: { deps: 1 },
        }), /legacy schema does not support delegated/);
        assert.throws(() => depstruct.parseTufState({
            schema: depstruct.TUF_STATE_SCHEMA,
            versions: { root: 1 },
            delegated: { '../bad': 1 },
        }), /invalid role/);
        assert.throws(() => depstruct.parseTufState({
            schema: depstruct.TUF_STATE_SCHEMA,
            versions: { root: 1 },
            delegated: { deps: 0 },
        }), /positive integer/);

        const dir = tempDir('vant-dep-tuf-write-');
        const stateFile = path.join(dir, 'nested', 'state.json');
        const first = depstruct.writeTufState(stateFile, { root: 1 }, null, { deps: 1 });
        assert.strictEqual(first.written, true);
        assert.deepStrictEqual(first.delegated, { deps: 1 });
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).delegated, { deps: 1 });
        const same = depstruct.writeTufState(stateFile, { root: 1 }, depstruct.parseTufState(JSON.parse(fs.readFileSync(stateFile, 'utf8'))), { deps: 1 });
        assert.strictEqual(same.written, false);
    });

    pin('C5 publisher identity parsing and bundle certificate SAN pinning are strict', () => {
        const map = depstruct.parsePublisherIdentities(JSON.stringify({
            'fixture-new-dep': [PUBLISHER_URI, `URI:${PUBLISHER_EMAIL}`],
        }));
        assert.deepStrictEqual(map.get('fixture-new-dep'), [PUBLISHER_URI, PUBLISHER_EMAIL]);
        const bads = [
            ['', /set but empty/],
            ['{', /not valid JSON/],
            ['[]', /JSON object mapping package names/],
            ['{}', /must map at least one package/],
            [JSON.stringify({ 'fixture-new-dep': '' }), /non-empty SAN identity/],
            [JSON.stringify({ 'fixture-new-dep': [] }), /at least one publisher identity/],
            [JSON.stringify({ '': PUBLISHER_URI }), /invalid package name/],
        ];
        for (const [raw, re] of bads) {
            assert.throws(() => depstruct.parsePublisherIdentities(raw), re);
        }
        const body = makePublisherBundle();
        const base = ['fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, body, SLSA_PREDICATE];
        assert.deepStrictEqual(depstruct.gradeAttestationBundle(...base, { publisherIdentities: [PUBLISHER_URI] }), []);
        assert.deepStrictEqual(depstruct.gradeAttestationBundle(...base, { publisherIdentities: [PUBLISHER_EMAIL] }), []);
        const wrong = depstruct.gradeAttestationBundle(...base, { publisherIdentities: ['https://github.com/other/repo/.github/workflows/publish.yml@refs/tags/v1.2.3'] });
        assert.ok(wrong.some((p) => p.id === 'provenance:publisher'), JSON.stringify(wrong));
        const empty = depstruct.gradeAttestationBundle(...base, { publisherIdentities: [] });
        assert.ok(empty.some((p) => p.id === 'provenance:publisher'), JSON.stringify(empty));
        assert.deepStrictEqual(depstruct.gradeAttestationBundle(...base), []);
    });

    await pinAsync('C6 CLI enforces publisher identity pins: match passes, mismatch/missing/malformed refuse', async () => {
        const body = makePublisherBundle();
        const pack = publisherPackument();
        const { server, url } = await withRegistry((req, res) => {
            if (req.url === '/fixture-new-dep') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(pack));
                return;
            }
            if (req.url === ATTESTATION_PATH) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(body));
                return;
            }
            res.writeHead(404);
            res.end('{}');
        });
        try {
            const dir = tempTree();
            const pass = await runTree(dir, {
                VANT_DEPSTRUCT_REGISTRY: url,
                VANT_DEPSTRUCT_PUBLISHER_IDENTITIES: JSON.stringify({ 'fixture-new-dep': PUBLISHER_URI }),
            });
            assert.strictEqual(pass.status, 0, pass.text);
            assert.match(pass.json._census.legend, /publisher identity pins enforced for new deps/);

            const mismatch = await runTree(dir, {
                VANT_DEPSTRUCT_REGISTRY: url,
                VANT_DEPSTRUCT_PUBLISHER_IDENTITIES: JSON.stringify({ 'fixture-new-dep': 'https://github.com/other/repo' }),
            });
            assert.strictEqual(mismatch.status, 1, mismatch.text);
            assert.ok(mismatch.json.findings.some((f) => f.id === 'provenance:publisher'), mismatch.text);

            const missing = await runTree(dir, {
                VANT_DEPSTRUCT_REGISTRY: url,
                VANT_DEPSTRUCT_PUBLISHER_IDENTITIES: JSON.stringify({ 'other-dep': PUBLISHER_URI }),
            });
            assert.strictEqual(missing.status, 1, missing.text);
            assert.ok(missing.json.findings.some((f) => f.id === 'provenance:publisher' && /no pinned publisher identity/.test(f.message)), missing.text);

            for (const raw of ['', '{bad', '{}', JSON.stringify({ 'fixture-new-dep': '' })]) {
                const bad = await runTree(dir, {
                    VANT_DEPSTRUCT_REGISTRY: url,
                    VANT_DEPSTRUCT_PUBLISHER_IDENTITIES: raw,
                });
                assert.strictEqual(bad.status, 2, raw + ': ' + bad.text);
                assert.match(bad.text, /tool fault, not a clean bill/);
            }
        } finally {
            server.close();
        }
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exitCode = results.failed ? 1 : 0;
}

main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exitCode = 1;
});
