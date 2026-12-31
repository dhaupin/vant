#!/usr/bin/env node
/**
 * New-dependency review clock and provenance check (T1135-VANT-F82XX).
 *
 * The known-gaps row "Third-party code is trusted by version" named two
 * missing controls for a NEW dependency: provenance checks and a review clock.
 * This suite pins both for the post-baseline lane, while keeping the 17
 * grandfathered baseline rows exempt:
 *
 *   R1  pure: a valid review row passes (reviewBy inside 180 days)
 *   R2  pure: missing reviewedAt/reviewedBy/reviewBy are named
 *   R3  pure: malformed dates and a reviewBy before reviewedAt fail
 *   R4  pure: a review window over MAX_REVIEW_DAYS (180) fails
 *   R5  pure: a review past reviewBy fails against --now; a future reviewedAt fails
 *   P1  pure: gradeProvenance passes integrity + SLSA attestation + signature + license match
 *   P2  pure: missing/malformed integrity, attestation, signature, license mismatch or unknown version fail
 *   P3  pure: the legacy URL-keyed attestation map and scoped attestation paths are accepted
 *   B1  pure: a valid integrity-bound SLSA bundle with a verifiable DSSE signature passes
 *   B2  pure: digest, package name, version or missing subject mismatches fail
 *   B3  pure: malformed attestation responses fail provenance:bundle or integrity
 *   B4  pure: bad DSSE signature, missing certificate, missing tlog and out-of-window time fail
 *   B5  pure: pinned trust root passes a valid chain; self-signed, wrong-root and unpinned tlog logId fail
 *   B6  pure: pinned chain rejects expired/missing intermediates and malformed trust-root objects
 *   B7  pure: pinned tlog Rekor inclusion proof rejects missing/malformed/mismatched proofs
 *   B8  pure: pinned tlog signed checkpoint rejects bad/missing signatures, hints and root/size mismatches
 *   G1  pure: pinned registry keys verify ECDSA P-256 signatures over name@version:integrity
 *   G2  pure: registry signature tampering, wrong/unknown keyid, rotation and malformed keyrings fail closed
 *   R6  pure: multi-root staged rollover, root/tlog validFor windows and downgrade/malformed roots fail closed
 *   R7  pure: tlog key rotation works across staged current + previous pinned roots
 *   R8  pure: loadTrustRoots refuses previous-alone/empty/malformed/conflicting-key rollover inputs
 *   T1  pure: TUF root metadata verifies a threshold of distinct Ed25519 signatures and fails closed
 *   T2  pure: TUF staged rollover requires previous threshold/expiry, forward version and old+new signatures
 *   T3  pure: TUF update metadata shapes, role thresholds, chain/state parsing and state writes fail closed
 *   T4  CLI: TUF timestamp/snapshot/targets chain verifies, persisted state floor blocks rollback, tamper/expiry/input faults fail
 *   A1  CLI: --require-new --manifest passes a post-baseline row with a current review
 *   A2  CLI: overdue review fails with --now; missing metadata fails
 *   A3  CLI: the live census agrees with package.json and --require-new admits every post-baseline dep
 *   V1  CLI: provenance check passes a fixture registry (packument + fetched attestation bundle)
 *   V2  CLI: provenance check fails missing attestation, missing signature, license mismatch
 *   V2b CLI: bundle digest/signature mismatches fail, and a bundle fetch fault is exit 2
 *   V3  CLI: registry 404 is a tool fault (exit 2), never a clean bill
 *   V4  CLI: zero post-baseline deps exits 0 with NO registry call (dead registry URL)
 *       (V4/V6/V9/T4 measure a zero-dep fixture tree, not the live checkout)
 *   V5  CLI: --provenance-check refuses a mixed lane (usage, exit 2)
 *   V6  CLI: pinned trust root passes a valid chain and labels the Rekor/TUF residual;
 *       self-signed rejects; missing/malformed root files exit 2 (also with zero deps)
 *   V7  CLI: pinned registry signatures verify via env and trust-root metadata; tamper/wrong key fail
 *   V8  CLI: malformed/partial rollover or keyring inputs exit 2; staged rollover verifies old/new
 *   V9  CLI: pinned TUF root metadata verifies threshold/rollover, labels remaining TUF residual and fails closed
 *
 * Run: node tests/known-gap-dep-review-clock.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'audit-deps.js'), 'utf8');
const depstruct = require(path.join(ROOT, 'scripts', 'audit-deps.js'));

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

const DAY = 86400000;
const NOW = depstruct.parseDay('2026-12-27');
const validRow = {
    lane: 'code', license: 'MIT', why: 'fixture', size: '1 KB', alternatives: 'none',
    reviewedAt: '2026-12-01', reviewedBy: 'reviewer', reviewBy: '2027-03-01',
};

/** A throwaway tree around a copy of the real script with one fixture LEDGER row. */
function tempTree(rowLiteral) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-clock-'));
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    const anchor = 'const LEDGER = {\n';
    assert.ok(SRC.includes(anchor), 'ledger anchor not found in scripts/audit-deps.js');
    const mutated = SRC.replace(anchor, anchor + '    ' + rowLiteral + ',\n');
    fs.writeFileSync(path.join(dir, 'scripts', 'audit-deps.js'), mutated);
    return dir;
}

/**
 * A tree with the real audit-deps.js and NO dependencies: the provenance lane's
 * "zero post-baseline deps" shape. The live checkout is not that shape (T1265
 * added a dev dependency), and a pin that means "no registry call" must own the
 * tree it measures rather than assume the checkout has not grown.
 */
let ZERO_DEP_TREE = null;
function zeroDepTree() {
    if (ZERO_DEP_TREE) return ZERO_DEP_TREE;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-zero-'));
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'audit-deps.js'), SRC);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: {} }, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
        lockfileVersion: 3, packages: { '': { name: 'fixture', version: '1.0.0' } },
    }, null, 2) + '\n');
    ZERO_DEP_TREE = dir;
    return dir;
}

function candidateManifest(dir) {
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
}

function runTree(dir, args, env = {}) {
    const out = spawnSync(process.execPath, [path.join(dir, 'scripts', 'audit-deps.js'), ...args], {
        cwd: dir, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, VANT_BRAIN: '', ...env },
    });
    return { status: out.status, text: String(out.stdout || '') + String(out.stderr || '') };
}

function runLive(args, env = {}) {
    const out = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'audit-deps.js'), ...args], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, VANT_BRAIN: '', ...env },
    });
    const raw = String(out.stdout || '');
    let json = null;
    try { json = JSON.parse(raw.slice(raw.indexOf('{'))); } catch (e) { json = null; }
    return { status: out.status, text: String(out.stdout || '') + String(out.stderr || ''), json };
}

function runAsync(dir, args, env = {}) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(dir, 'scripts', 'audit-deps.js'), ...args], {
            cwd: dir, env: { ...process.env, VANT_BRAIN: '', ...env },
        });
        let out = '';
        child.stdout.on('data', (c) => { out += c; });
        child.stderr.on('data', (c) => { out += c; });
        child.on('close', (status) => {
            let json = null;
            try { json = JSON.parse(out.slice(out.indexOf('{'))); } catch (e) { json = null; }
            resolve({ status, text: out, json });
        });
    });
}

function withRegistry(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
    });
}

const SLSA_PREDICATE = 'https://slsa.dev/provenance/v1';
const ATTESTATION_PATH = '/-/npm/v1/attestations/fixture-new-dep@1.2.3';
const FIXTURE_DIGEST_HEX = 'e43415344aecb24d1a7cda534c7526fea64f53888a47d39874d89df086f8a6eab880734dbc659986ddb363887d6bc24c17de3d224ea6f2042eb659553db8dd9f';
const FIXTURE_INTEGRITY = 'sha512-' + Buffer.from(FIXTURE_DIGEST_HEX, 'hex').toString('base64');
// Test-only self-signed P-256 certificate and key; issuer names Sigstore so the
// shape/issuer check can be exercised without network or a trust root.
const FIXTURE_CERT_B64 = 'MIIBwjCCAWmgAwIBAgIUN0iuKpPWJb+mwX5SWdSWw+shllkwCgYIKoZIzj0EAwIwNzEVMBMGA1UECgwMc2lnc3RvcmUuZGV2MR4wHAYDVQQDDBVzaWdzdG9yZS1pbnRlcm1lZGlhdGUwHhcNMjYxMjI3MDIwNzMxWhcNMzYxMjI0MDIwNzMxWjA3MRUwEwYDVQQKDAxzaWdzdG9yZS5kZXYxHjAcBgNVBAMMFXNpZ3N0b3JlLWludGVybWVkaWF0ZTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABLIflbJRIWJKoivMp8PTzgQK/PgatKWCMjXFeo1+W5xVKbtiNluUnOEuSLVgZiFkN+uvMhEPpExl/TlvZDo8jdKjUzBRMB0GA1UdDgQWBBSX7j+ng1Jd/1yS2FIkhjx62RMIDTAfBgNVHSMEGDAWgBSX7j+ng1Jd/1yS2FIkhjx62RMIDTAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0cAMEQCIC4nIM7BJTqX/SasSU2XeGgzdvvG+bGuTSGTFJcq36WRAiBA2f1UV8qIMkrm944TNpbzX3Ku/nci7OoXudUEOfpNRQ==';
const FIXTURE_KEY_PEM = '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIJct2cC2XDGGN+FYvblsZCKmq81bQDUOORVgv87f5+6IoAoGCCqGSM49\nAwEHoUQDQgAEsh+VslEhYkqiK8ynw9POBAr8+Bq0pYIyNcV6jX5bnFUpu2I2W5Sc\n4S5ItWBmIWQ3668yEQ+kTGX9OW9kOjyN0g==\n-----END EC PRIVATE KEY-----';
const FIXTURE_CERT = new crypto.X509Certificate(Buffer.from(FIXTURE_CERT_B64, 'base64'));
const FIXTURE_INTEGRATED_TIME = Math.floor(FIXTURE_CERT.validFromDate.getTime() / 1000) + 60;

// Test-only fixture PKI: root -> intermediate -> leaf, plus an expired
// intermediate and a leaf signed by it. The trusted-root fixture pins the root,
// intermediate, and a self-signed Rekor tlog public key/logId.
const TRUST_ROOT_FIXTURE_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-trusted-root.json');
const TRUST_ROOT_FIXTURE = JSON.parse(fs.readFileSync(TRUST_ROOT_FIXTURE_PATH, 'utf8'));
const NEXT_TRUST_ROOT_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-trusted-root-next.json');
const NEXT_TRUST_ROOT = JSON.parse(fs.readFileSync(NEXT_TRUST_ROOT_PATH, 'utf8'));
const TUF_ROOT_FIXTURE_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-root.json');
const TUF_ROOT_FIXTURE = JSON.parse(fs.readFileSync(TUF_ROOT_FIXTURE_PATH, 'utf8'));
const NEXT_TUF_ROOT_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-root-next.json');
const NEXT_TUF_ROOT = JSON.parse(fs.readFileSync(NEXT_TUF_ROOT_PATH, 'utf8'));
const UPDATE_TUF_ROOT_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-root-update.json');
const UPDATE_TUF_ROOT = JSON.parse(fs.readFileSync(UPDATE_TUF_ROOT_PATH, 'utf8'));
const TUF_TIMESTAMP_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-timestamp.json');
const TUF_SNAPSHOT_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-snapshot.json');
const TUF_TARGETS_PATH = path.join(ROOT, 'tests', 'fixtures', 'depstruct-tuf-targets.json');
const TUF_NOW = Date.parse('2026-12-28T00:00:00Z');
const CHAIN_FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'depstruct-chain.json'), 'utf8'));
const CHAIN_LEAF_KEY_PEM = '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIDZ+lgUSx//5P8qUF/kLSlxJ2DOXOKDdguLgzhvzKWgfoAoGCCqGSM49\nAwEHoUQDQgAEYaYI7CQ19oyEFVgVtu9x6+yXRVBXBcZpN9sz0Bd/1B7cHaLp2oUN\nPYPYgsHR13rXyo7GW6D7vpjZ6MjaYr0ecA==\n-----END EC PRIVATE KEY-----\n';
const CHAIN_LEAF_CERT = new crypto.X509Certificate(Buffer.from(CHAIN_FIXTURE.leaf.rawBytes, 'base64'));
const CHAIN_INTEGRATED_TIME = Math.floor(CHAIN_LEAF_CERT.validFromDate.getTime() / 1000) + 60;
const PINNED_LOG_ID = TRUST_ROOT_FIXTURE.tlogs[0].logId.keyId;
const PINNED_LOG_HINT = Buffer.from(PINNED_LOG_ID, 'base64').subarray(0, 4);
// Test-only Rekor tlog key pair; the public DER and its SHA-256 logId live in
// tests/fixtures/depstruct-trusted-root.json.
const TLOG_KEY_PEM = '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg4mVNu9+DG3oTiWd0\n0HSpbLUqjKWVNJdBUWiJ2TriPxShRANCAATeCEN7khZpzenl/5NbPovATZVmbBq+\n0sLFzZTuUwPJEjdzXR4EvgHgg1vrDzP2QxHWH74Wg010rEFb2Th5wl4H\n-----END PRIVATE KEY-----\n';

function tlogLeafHash(bytes) {
    return crypto.createHash('sha256').update(Buffer.from([0])).update(bytes).digest();
}

function tlogNodeHash(left, right) {
    return crypto.createHash('sha256').update(Buffer.from([1])).update(left).update(right).digest();
}

/** Build a valid RFC 6962 inclusion proof and signed checkpoint for leaf 1 of 3. */
function makeTlogEntry(opts = {}) {
    const bodyBytes = opts.bodyBytes || Buffer.from(JSON.stringify({ apiVersion: '0.0.2', kind: 'hashedrekord', fixture: true }), 'utf8');
    const index = opts.index === undefined ? 1 : opts.index;
    const treeSize = opts.treeSize === undefined ? 3 : opts.treeSize;
    const proofIndex = opts.proofIndex === undefined ? index : opts.proofIndex;
    const leaf = tlogLeafHash(bodyBytes);
    const left = opts.leftHash || tlogLeafHash(Buffer.from('fixture-leaf-0'));
    const right = opts.rightHash || tlogLeafHash(Buffer.from('fixture-leaf-2'));
    const root = opts.rootHash || tlogNodeHash(tlogNodeHash(left, leaf), right);
    const checkpointRoot = opts.checkpointRoot || root;
    const checkpointSize = opts.checkpointSize === undefined ? treeSize : opts.checkpointSize;
    const logId = opts.logId || PINNED_LOG_ID;
    const origin = opts.origin || 'rekor.fixture.invalid - 1';
    const signer = opts.signer || 'rekor.fixture.invalid';
    const body = `${origin}\n${checkpointSize}\n${checkpointRoot.toString('base64')}\n`;
    let sig = crypto.sign('sha256', Buffer.from(body, 'utf8'), {
        key: opts.signingKeyPem || TLOG_KEY_PEM,
        dsaEncoding: 'der',
    });
    if (opts.badCheckpointSignature) sig = Buffer.from(sig).reverse();
    const hint = opts.wrongHint ? Buffer.from([0, 0, 0, 0]) : Buffer.from(logId, 'base64').subarray(0, 4);
    const noteSig = Buffer.concat([hint, sig]);
    const envelope = opts.checkpointEnvelope !== undefined
        ? opts.checkpointEnvelope
        : body + '\n' + `\u2014 ${signer} ${noteSig.toString('base64')}\n`;
    const hashes = opts.hashes || [left, right];
    return {
        logIndex: String(opts.topIndex === undefined ? index : opts.topIndex),
        logId: { keyId: logId },
        integratedTime: String(opts.integratedTime || CHAIN_INTEGRATED_TIME),
        canonicalizedBody: opts.canonicalizedBody !== undefined ? opts.canonicalizedBody : bodyBytes.toString('base64'),
        inclusionProof: {
            logIndex: String(proofIndex),
            rootHash: (opts.proofRoot || root).toString('base64'),
            treeSize: String(treeSize),
            hashes: hashes.map((h) => (Buffer.isBuffer(h) ? h : Buffer.from(h, 'base64')).toString('base64')),
            checkpoint: { envelope },
        },
    };
}

function fixtureStatement(overrides = {}) {
    const name = overrides.name || 'fixture-new-dep';
    const version = overrides.version || '1.2.3';
    return {
        _type: overrides._type || 'https://in-toto.io/Statement/v1',
        subject: overrides.subject || [{
            name: overrides.subjectName || `pkg:npm/${name}@${version}`,
            digest: { sha512: overrides.digest || FIXTURE_DIGEST_HEX },
        }],
        predicateType: overrides.predicateType || SLSA_PREDICATE,
        predicate: {},
    };
}

function makeBundle(opts = {}) {
    const payloadType = opts.payloadType === undefined ? 'application/vnd.in-toto+json' : opts.payloadType;
    let payload = opts.payload;
    let payloadBytes;
    if (payload === undefined) {
        payloadBytes = Buffer.from(JSON.stringify(opts.statement || fixtureStatement()), 'utf8');
        payload = payloadBytes.toString('base64');
    } else {
        try {
            payloadBytes = Buffer.from(payload, 'base64');
        } catch (e) {
            payloadBytes = Buffer.alloc(0);
        }
    }
    const pae = Buffer.concat([
        Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType, 'utf8')} `, 'utf8'),
        Buffer.from(payloadType, 'utf8'),
        Buffer.from(` ${payloadBytes.length} `, 'utf8'),
        payloadBytes,
    ]);
    let sig = crypto.sign('sha256', pae, { key: FIXTURE_KEY_PEM, dsaEncoding: 'der' }).toString('base64');
    if (opts.badSignature) sig = Buffer.from(sig, 'base64').reverse().toString('base64');
    const tlogs = opts.tlogEntries === undefined
        ? [{ logIndex: '1', logId: { keyId: 'Zml4dHVyZQ==' }, integratedTime: String(opts.integratedTime || FIXTURE_INTEGRATED_TIME) }]
        : opts.tlogEntries;
    const vm = opts.verificationMaterial === undefined
        ? {
            certificate: { rawBytes: opts.certRaw === undefined ? FIXTURE_CERT_B64 : opts.certRaw },
            tlogEntries: tlogs,
            timestampVerificationData: { rfc3161Timestamps: [] },
        }
        : opts.verificationMaterial;
    return {
        mediaType: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
        verificationMaterial: vm,
        dsseEnvelope: {
            payloadType,
            payload,
            signatures: opts.signatures === undefined ? [{ sig, keyid: '' }] : opts.signatures,
        },
    };
}

function fixtureAttestationBody(bundle = makeBundle(), predicateType = SLSA_PREDICATE) {
    return { attestations: [{ predicateType, bundle }] };
}

function makeChainBundle(opts = {}) {
    const payloadType = 'application/vnd.in-toto+json';
    const payloadBytes = Buffer.from(JSON.stringify(opts.statement || fixtureStatement()), 'utf8');
    const payload = payloadBytes.toString('base64');
    const pae = Buffer.concat([
        Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType, 'utf8')} `, 'utf8'),
        Buffer.from(payloadType, 'utf8'),
        Buffer.from(` ${payloadBytes.length} `, 'utf8'),
        payloadBytes,
    ]);
    const sig = crypto.sign('sha256', pae, { key: CHAIN_LEAF_KEY_PEM, dsaEncoding: 'der' }).toString('base64');
    const certs = opts.chainCerts === undefined
        ? [CHAIN_FIXTURE.leaf.rawBytes, CHAIN_FIXTURE.intermediate.rawBytes]
        : opts.chainCerts;
    const tlogs = opts.tlogEntries === undefined
        ? pinnedTlogs(opts.integratedTime || CHAIN_INTEGRATED_TIME)
        : opts.tlogEntries;
    return {
        mediaType: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
        verificationMaterial: {
            x509CertificateChain: { certificates: certs.map((rawBytes) => ({ rawBytes })) },
            tlogEntries: tlogs,
            timestampVerificationData: { rfc3161Timestamps: [] },
        },
        dsseEnvelope: {
            payloadType,
            payload,
            signatures: [{ sig, keyid: '' }],
        },
    };
}

function pinnedTlogs(integratedTime = FIXTURE_INTEGRATED_TIME) {
    return [makeTlogEntry({ integratedTime })];
}

function trustRootWithCerts(certs) {
    return {
        ...TRUST_ROOT_FIXTURE,
        certificateAuthorities: [{
            ...TRUST_ROOT_FIXTURE.certificateAuthorities[0],
            certChain: { certificates: certs.map((rawBytes) => ({ rawBytes })) },
        }],
    };
}

function writeTempTrustRoot(content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-trust-'));
    const file = path.join(dir, 'trusted-root.json');
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
}

// Deterministic Ed25519 keys for TUF root metadata pins: a fixed 32-byte seed
// under the PKCS#8 prefix gives the same key and signature on every run.
const TUF_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const TUF_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function tufKey(seedByte) {
    const priv = crypto.createPrivateKey({
        key: Buffer.concat([TUF_PKCS8_PREFIX, Buffer.alloc(32, seedByte)]),
        format: 'der', type: 'pkcs8',
    });
    const spki = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
    const raw = spki.subarray(TUF_SPKI_PREFIX.length);
    return {
        priv,
        hex: raw.toString('hex'),
        b64: raw.toString('base64'),
        pem: crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' }),
    };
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
function tufKeyEntry(pub, keytype = 'ed25519', scheme = 'ed25519') {
    return { keytype, scheme, keyval: { public: pub } };
}
function makeTufRoot(opts = {}) {
    const signed = {
        _type: 'root',
        version: opts.version === undefined ? 1 : opts.version,
        expires: opts.expires || '2035-01-01T00:00:00Z',
        keys: opts.keys,
        roles: { root: { keyids: opts.keyids, threshold: opts.threshold } },
    };
    const signatures = (opts.signers || []).map((s) => {
        const sig = crypto.sign(null, Buffer.from(tufCanonical(signed), 'utf8'), s.priv);
        return { keyid: s.keyid, sig: s.encoding === 'base64' ? sig.toString('base64') : sig.toString('hex') };
    });
    return { signed, signatures: signatures.concat(opts.extraSignatures || []) };
}
function writeTempTufRoot(content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-tuf-'));
    const file = path.join(dir, 'tuf-root.json');
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
}
function writeTempTufFile(name, content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-tuf-update-'));
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
}
function tufUpdateEnv(rootPath, extra = {}) {
    return {
        VANT_DEPSTRUCT_TUF_ROOT: rootPath,
        VANT_DEPSTRUCT_TUF_TIMESTAMP: TUF_TIMESTAMP_PATH,
        VANT_DEPSTRUCT_TUF_SNAPSHOT: TUF_SNAPSHOT_PATH,
        VANT_DEPSTRUCT_TUF_TARGETS: TUF_TARGETS_PATH,
        ...extra,
    };
}

const REG_KEYID = 'SHA256:fixture-reg';
const REG_PUB_PEM = FIXTURE_CERT.publicKey.export({ type: 'spki', format: 'pem' });
const REG_PUB_DER_B64 = FIXTURE_CERT.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const REG_RING = new Map([[REG_KEYID, FIXTURE_CERT.publicKey]]);
const ROTATION_PAIR = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

function registrySig(name = 'fixture-new-dep', version = '1.2.3', integrity = FIXTURE_INTEGRITY, key = FIXTURE_KEY_PEM, keyid = REG_KEYID) {
    const data = Buffer.from(`${name}@${version}:${integrity}`, 'utf8');
    return { keyid, sig: crypto.sign('sha256', data, { key, dsaEncoding: 'der' }).toString('base64') };
}

function registryPackument(overrides = {}) {
    const p = packument(overrides);
    p.versions['1.2.3'].dist.signatures = [registrySig()];
    return p;
}

function packument(overrides = {}) {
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
        ...overrides,
    };
}

async function main() {
    console.log('\n=== new-dependency review clock and provenance (T1135) ===\n');

    // ---- pure review clock ----
    pin('R1 a valid review row passes', () => {
        const v = depstruct.checkDepReview('fixture-new-dep', validRow, { nowMs: NOW });
        assert.strictEqual(v.ok, true, v.problems.join(' '));
    });

    pin('R2 missing review fields are named', () => {
        const v = depstruct.checkDepReview('fixture-new-dep', { lane: 'code' }, { nowMs: NOW });
        assert.strictEqual(v.ok, false);
        const text = v.problems.join(' ');
        for (const field of depstruct.REVIEW_FIELDS) assert.match(text, new RegExp(field));
    });

    pin('R3 malformed dates and reviewBy before reviewedAt fail', () => {
        const badDate = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewedAt: '2026-13-40' }, { nowMs: NOW });
        assert.strictEqual(badDate.ok, false);
        assert.match(badDate.problems.join(' '), /YYYY-MM-DD/);
        const backwards = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewBy: '2026-11-30' }, { nowMs: NOW });
        assert.strictEqual(backwards.ok, false);
        assert.match(backwards.problems.join(' '), /must be after reviewedAt/);
        const sameDay = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewBy: validRow.reviewedAt }, { nowMs: NOW });
        assert.strictEqual(sameDay.ok, false);
    });

    pin('R4 a review window over 180 days fails, exactly 180 passes', () => {
        const maxDay = new Date(depstruct.parseDay(validRow.reviewedAt) + 180 * DAY).toISOString().slice(0, 10);
        const ok = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewBy: maxDay }, { nowMs: NOW });
        assert.strictEqual(ok.ok, true, ok.problems.join(' '));
        const overDay = new Date(depstruct.parseDay(validRow.reviewedAt) + 181 * DAY).toISOString().slice(0, 10);
        const over = depstruct.checkDepReview('fixture-new-dep', { ...validRow, reviewBy: overDay }, { nowMs: NOW });
        assert.strictEqual(over.ok, false);
        assert.match(over.problems.join(' '), /at most 180 days/);
    });

    pin('R5 the clock fails an overdue review and a future-dated review', () => {
        const overdue = depstruct.checkDepReview('fixture-new-dep', validRow, { nowMs: depstruct.parseDay('2027-03-02') });
        assert.strictEqual(overdue.ok, false);
        assert.match(overdue.problems.join(' '), /overdue by 1 day/);
        const lastDay = depstruct.checkDepReview('fixture-new-dep', validRow, { nowMs: depstruct.parseDay('2027-03-01') });
        assert.strictEqual(lastDay.ok, true, lastDay.problems.join(' '));
        const future = depstruct.checkDepReview('fixture-new-dep', validRow, { nowMs: depstruct.parseDay('2026-11-30') });
        assert.strictEqual(future.ok, false);
        assert.match(future.problems.join(' '), /in the future/);
    });

    // ---- pure provenance grading ----
    pin('P1 a packument with integrity, SLSA attestation, signature and matching license passes', () => {
        assert.deepStrictEqual(depstruct.gradeProvenance('fixture-new-dep', validRow, packument(), '1.2.3'), []);
    });

    pin('P2 missing or malformed integrity, attestation, signature, license mismatch and unknown version fail', () => {
        const noAtt = packument();
        delete noAtt.versions['1.2.3'].dist.attestations;
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, noAtt, '1.2.3').some((p) => p.id === 'provenance:attestation'));
        const noSig = packument();
        delete noSig.versions['1.2.3'].dist.signatures;
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, noSig, '1.2.3').some((p) => p.id === 'provenance:signature'));
        const wrongLic = packument({ license: 'Apache-2.0' });
        wrongLic.versions['1.2.3'].license = 'Apache-2.0';
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, wrongLic, '1.2.3').some((p) => p.id === 'provenance:license'));
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, packument(), '9.9.9').some((p) => p.id === 'provenance:version'));
        const noDeclared = { ...validRow, license: '' };
        const noAttNoDeclared = packument();
        delete noAttNoDeclared.versions['1.2.3'].dist.attestations;
        assert.strictEqual(depstruct.gradeProvenance('fixture-new-dep', noDeclared, noAttNoDeclared, '1.2.3').some((p) => p.id === 'provenance:license'), false);

        const noIntegrity = packument();
        delete noIntegrity.versions['1.2.3'].dist.integrity;
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, noIntegrity, '1.2.3').some((p) => p.id === 'provenance:integrity'));
        const sha256Integrity = packument();
        sha256Integrity.versions['1.2.3'].dist.integrity = 'sha256-' + Buffer.alloc(32, 1).toString('base64');
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, sha256Integrity, '1.2.3').some((p) => p.id === 'provenance:integrity'));

        const emptyAtt = packument();
        emptyAtt.versions['1.2.3'].dist.attestations = {};
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, emptyAtt, '1.2.3').some((p) => p.id === 'provenance:attestation'));
        const nonSlsa = packument();
        nonSlsa.versions['1.2.3'].dist.attestations.provenance.predicateType = 'https://example.test/attestation/v1';
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, nonSlsa, '1.2.3').some((p) => p.id === 'provenance:attestation'));
        const wrongAttUrl = packument();
        wrongAttUrl.versions['1.2.3'].dist.attestations.url = 'https://registry.npmjs.org/-/npm/v1/attestations/other-dep@1.2.3';
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, wrongAttUrl, '1.2.3').some((p) => p.id === 'provenance:attestation'));
        const offRoute = packument();
        offRoute.versions['1.2.3'].dist.attestations.url = 'https://evil.example/fixture-new-dep@1.2.3';
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, offRoute, '1.2.3').some((p) => p.id === 'provenance:attestation'));
        const badSigShape = packument();
        badSigShape.versions['1.2.3'].dist.signatures = [{ keyid: 'SHA256:fixture', sig: 'not base64!' }];
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, badSigShape, '1.2.3').some((p) => p.id === 'provenance:signature'));
    });

    pin('P3 the legacy URL-keyed attestation map and scoped attestation paths are accepted', () => {
        const legacy = packument();
        legacy.versions['1.2.3'].dist.attestations = {
            [`https://registry.npmjs.org${ATTESTATION_PATH}`]: { predicateType: SLSA_PREDICATE },
        };
        assert.deepStrictEqual(depstruct.gradeProvenance('fixture-new-dep', validRow, legacy, '1.2.3'), []);
        const scoped = packument();
        scoped.versions['1.2.3'].dist.attestations.url = 'https://registry.npmjs.org/-/npm/v1/attestations/%40scope%2fpkg@1.2.3';
        assert.deepStrictEqual(depstruct.gradeProvenance('@scope/pkg', validRow, scoped, '1.2.3'), []);
    });

    // ---- pure attestation bundle grading ----
    pin('B1 a valid integrity-bound SLSA bundle with a verifiable DSSE signature passes', () => {
        assert.deepStrictEqual(
            depstruct.gradeAttestationBundle('fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, fixtureAttestationBody(), SLSA_PREDICATE),
            []);
    });

    pin('B2 digest, package name and version subject mismatches fail', () => {
        const check = (body) => depstruct.gradeAttestationBundle('fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, body, SLSA_PREDICATE);
        const wrongDigest = check(fixtureAttestationBody(makeBundle({ statement: fixtureStatement({ digest: '00'.repeat(32) }) })));
        assert.ok(wrongDigest.some((p) => p.id === 'provenance:subject'));
        const wrongName = check(fixtureAttestationBody(makeBundle({ statement: fixtureStatement({ name: 'other-dep' }) })));
        assert.ok(wrongName.some((p) => p.id === 'provenance:subject'));
        const wrongVersion = check(fixtureAttestationBody(makeBundle({ statement: fixtureStatement({ version: '9.9.9' }) })));
        assert.ok(wrongVersion.some((p) => p.id === 'provenance:subject'));
        const noSubject = check(fixtureAttestationBody(makeBundle({ statement: fixtureStatement({ subject: [] }) })));
        assert.ok(noSubject.some((p) => p.id === 'provenance:subject'));
        const scoped = fixtureStatement({ subject: [{ name: 'pkg:npm/%40scope%2fpkg@1.2.3', digest: { sha512: FIXTURE_DIGEST_HEX } }] });
        assert.deepStrictEqual(
            depstruct.gradeAttestationBundle('@scope/pkg', '1.2.3', FIXTURE_INTEGRITY, fixtureAttestationBody(makeBundle({ statement: scoped })), SLSA_PREDICATE),
            []);
    });

    pin('B3 malformed attestation responses fail provenance:bundle or integrity', () => {
        const check = (body, integ = FIXTURE_INTEGRITY, pred = SLSA_PREDICATE) => depstruct.gradeAttestationBundle('fixture-new-dep', '1.2.3', integ, body, pred);
        assert.ok(check(fixtureAttestationBody(), 'sha256-' + Buffer.alloc(32, 1).toString('base64')).some((p) => p.id === 'provenance:integrity'));
        for (const body of [
            {},
            { attestations: [] },
            { attestations: [{ predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1', bundle: makeBundle() }] },
            { attestations: [{ predicateType: SLSA_PREDICATE, bundle: { verificationMaterial: {} } }] },
        ]) {
            assert.ok(check(body).some((p) => p.id === 'provenance:bundle'), JSON.stringify(body).slice(0, 80));
        }
        const cases = [
            makeBundle({ payloadType: 'application/json' }),
            makeBundle({ payload: 'not-base64!' }),
            makeBundle({ statement: fixtureStatement({ _type: 'https://example.test/Statement/v1' }) }),
            makeBundle({ statement: fixtureStatement({ predicateType: 'https://slsa.dev/provenance/v0.2' }) }),
        ];
        for (const bundle of cases) {
            assert.ok(check(fixtureAttestationBody(bundle)).some((p) => p.id === 'provenance:bundle'));
        }
        assert.ok(check(fixtureAttestationBody(), FIXTURE_INTEGRITY, 'https://slsa.dev/provenance/v0.2').some((p) => p.id === 'provenance:bundle'));
    });

    pin('B4 DSSE signature, certificate and transparency-log consistency fail closed', () => {
        const check = (bundle) => depstruct.gradeAttestationBundle('fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, fixtureAttestationBody(bundle), SLSA_PREDICATE);
        assert.ok(check(makeBundle({ badSignature: true })).some((p) => p.id === 'provenance:bundle-signature'));
        assert.ok(check(makeBundle({ signatures: [] })).some((p) => p.id === 'provenance:bundle-signature'));
        assert.ok(check(makeBundle({
            verificationMaterial: {
                publicKey: { hint: 'SHA256:fixture' },
                tlogEntries: [{ logIndex: '1', integratedTime: String(FIXTURE_INTEGRATED_TIME) }],
            },
        })).some((p) => p.id === 'provenance:bundle-signature'));
        assert.ok(check(makeBundle({ certRaw: 'not-base64' })).some((p) => p.id === 'provenance:bundle-certificate'));
        assert.ok(check(makeBundle({ tlogEntries: [] })).some((p) => p.id === 'provenance:bundle-certificate'));
        const tooEarly = Math.floor(FIXTURE_CERT.validFromDate.getTime() / 1000) - 3600;
        assert.ok(check(makeBundle({ integratedTime: tooEarly })).some((p) => p.id === 'provenance:bundle-certificate'));
    });

    const pinnedTrustRoot = depstruct.loadTrustRoot(TRUST_ROOT_FIXTURE_PATH);
    const checkPinned = (body, trustRoot = pinnedTrustRoot) => depstruct.gradeAttestationBundle(
        'fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, body, SLSA_PREDICATE, { trustRoot });

    pin('B5 pinned trust root passes a valid chain; self-signed, wrong root and unpinned tlog logId fail', () => {
        assert.deepStrictEqual(checkPinned(fixtureAttestationBody(makeChainBundle())), []);
        const selfSigned = checkPinned(fixtureAttestationBody(makeBundle({ tlogEntries: pinnedTlogs() })));
        assert.ok(selfSigned.some((p) => p.id === 'provenance:bundle-certificate' && /untrusted self-signed root/.test(p.message)), JSON.stringify(selfSigned));
        const wrongRoot = depstruct.parseTrustRoot(trustRootWithCerts([FIXTURE_CERT_B64]));
        const wrong = checkPinned(fixtureAttestationBody(makeChainBundle({
            chainCerts: [CHAIN_FIXTURE.leaf.rawBytes, CHAIN_FIXTURE.intermediate.rawBytes, CHAIN_FIXTURE.root.rawBytes],
        })), wrongRoot);
        assert.ok(wrong.some((p) => p.id === 'provenance:bundle-certificate' && /untrusted self-signed root/.test(p.message)), JSON.stringify(wrong));
        const badLog = checkPinned(fixtureAttestationBody(makeChainBundle({
            tlogEntries: [{ logIndex: '1', logId: { keyId: 'Zml4dHVyZQ==' }, integratedTime: String(CHAIN_INTEGRATED_TIME) }],
        })));
        assert.ok(badLog.some((p) => p.id === 'provenance:bundle-certificate' && /pinned trusted-root tlog/.test(p.message)), JSON.stringify(badLog));
        // Unset control stays on the legacy loose path.
        assert.deepStrictEqual(
            depstruct.gradeAttestationBundle('fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, fixtureAttestationBody(), SLSA_PREDICATE),
            []);
    });

    pin('B6 pinned chain rejects expired/missing intermediates and malformed trust-root objects', () => {
        const expired = checkPinned(fixtureAttestationBody(makeChainBundle({
            chainCerts: [CHAIN_FIXTURE.leafUnderExpiredIntermediate.rawBytes, CHAIN_FIXTURE.expiredIntermediate.rawBytes],
        })));
        assert.ok(expired.some((p) => p.id === 'provenance:bundle-certificate' && /not valid at transparency-log integratedTime/.test(p.message)), JSON.stringify(expired));
        const rootOnly = depstruct.parseTrustRoot(trustRootWithCerts([CHAIN_FIXTURE.root.rawBytes]));
        const missing = checkPinned(fixtureAttestationBody(makeChainBundle({ chainCerts: [CHAIN_FIXTURE.leaf.rawBytes] })), rootOnly);
        assert.ok(missing.some((p) => p.id === 'provenance:bundle-certificate' && /no issuer/.test(p.message)), JSON.stringify(missing));
        for (const bad of [
            null,
            {},
            { certificateAuthorities: [] },
            { certificateAuthorities: [{ certChain: { certificates: [] } }], tlogs: TRUST_ROOT_FIXTURE.tlogs },
            { certificateAuthorities: TRUST_ROOT_FIXTURE.certificateAuthorities },
            { certificateAuthorities: TRUST_ROOT_FIXTURE.certificateAuthorities, tlogs: [] },
            { certificateAuthorities: [{ certChain: { certificates: [{ rawBytes: 'not-base64!' }] } }], tlogs: TRUST_ROOT_FIXTURE.tlogs },
        ]) {
            assert.throws(() => depstruct.parseTrustRoot(bad), /trust root|certificateAuthorities|certChain|tlogs|rawBytes|X\.509|CA certificate|root certificate/i);
        }
        assert.throws(() => depstruct.loadTrustRoot('/nonexistent/vant-trusted-root.json'), /not readable/);
        assert.throws(() => depstruct.loadTrustRoot(''), /set but empty/);
    });

    pin('B7 pinned tlog Rekor inclusion proof rejects missing, malformed and mismatched proofs', () => {
        const checkEntry = (entry) => checkPinned(fixtureAttestationBody(makeChainBundle({ tlogEntries: [entry] })));
        const has = (problems, id, re) => problems.some((p) => p.id === id && (!re || re.test(p.message)));
        assert.deepStrictEqual(checkEntry(makeTlogEntry()), []);

        const noProof = makeTlogEntry();
        delete noProof.inclusionProof;
        assert.ok(has(checkEntry(noProof), 'provenance:tlog-inclusion', /no inclusionProof/));

        const noBody = makeTlogEntry();
        delete noBody.canonicalizedBody;
        assert.ok(has(checkEntry(noBody), 'provenance:tlog-inclusion', /canonicalizedBody/));

        const tamperedBody = makeTlogEntry();
        tamperedBody.canonicalizedBody = Buffer.from('tampered-body', 'utf8').toString('base64');
        assert.ok(has(checkEntry(tamperedBody), 'provenance:tlog-inclusion', /does not hash the canonicalizedBody/));

        const badRoot = makeTlogEntry();
        badRoot.inclusionProof.rootHash = Buffer.alloc(32, 7).toString('base64');
        assert.ok(has(checkEntry(badRoot), 'provenance:tlog-inclusion', /does not hash the canonicalizedBody/));

        const badIndex = makeTlogEntry({ proofIndex: 2 });
        assert.ok(has(checkEntry(badIndex), 'provenance:tlog-inclusion', /does not match inclusionProof\.logIndex/));

        const badHash = makeTlogEntry();
        badHash.inclusionProof.hashes[0] = 'not-base64!';
        assert.ok(has(checkEntry(badHash), 'provenance:tlog-inclusion', /malformed hash|base64 digest/));

        const shortProof = makeTlogEntry();
        shortProof.inclusionProof.hashes = [];
        assert.ok(has(checkEntry(shortProof), 'provenance:tlog-inclusion', /too few hashes/));

        const badTree = makeTlogEntry({ treeSize: 2 });
        assert.ok(has(checkEntry(badTree), 'provenance:tlog-inclusion', /inclusion proof|hash the canonicalizedBody/));

        const noIndex = makeTlogEntry();
        delete noIndex.logIndex;
        assert.ok(has(checkEntry(noIndex), 'provenance:tlog-inclusion', /logIndex is missing/));
    });

    pin('B8 pinned tlog signed checkpoint rejects bad signatures, hints and root/size mismatches', () => {
        const checkEntry = (entry) => checkPinned(fixtureAttestationBody(makeChainBundle({ tlogEntries: [entry] })));
        const has = (problems, id, re) => problems.some((p) => p.id === id && (!re || re.test(p.message)));

        assert.ok(has(checkEntry(makeTlogEntry({ badCheckpointSignature: true })), 'provenance:tlog-checkpoint', /did not verify/));
        assert.ok(has(checkEntry(makeTlogEntry({ wrongHint: true })), 'provenance:tlog-checkpoint', /no signature matching the pinned tlog logId key hint/));
        assert.ok(has(checkEntry(makeTlogEntry({ signer: 'evil.example' })), 'provenance:tlog-checkpoint', /signature name does not match the pinned tlog baseUrl/));
        assert.ok(has(checkEntry(makeTlogEntry({ signingKeyPem: FIXTURE_KEY_PEM })), 'provenance:tlog-checkpoint', /did not verify/));
        assert.ok(has(checkEntry(makeTlogEntry({ checkpointRoot: Buffer.alloc(32, 9) })), 'provenance:tlog-checkpoint', /checkpoint root hash does not match/));
        assert.ok(has(checkEntry(makeTlogEntry({ checkpointSize: 4 })), 'provenance:tlog-checkpoint', /checkpoint tree size 4 does not match/));
        assert.ok(has(checkEntry(makeTlogEntry({ checkpointEnvelope: 'not-a-checkpoint' })), 'provenance:tlog-checkpoint', /blank-line separator/));

        const noCheckpoint = makeTlogEntry();
        delete noCheckpoint.inclusionProof.checkpoint;
        assert.ok(has(checkEntry(noCheckpoint), 'provenance:tlog-checkpoint', /checkpoint is missing/));

        const malformedSig = makeTlogEntry();
        const rootB64 = malformedSig.inclusionProof.rootHash;
        malformedSig.inclusionProof.checkpoint.envelope = `origin\n3\n${rootB64}\n\nmalformed line\n`;
        assert.ok(has(checkEntry(malformedSig), 'provenance:tlog-checkpoint', /malformed/));
    });

    // ---- pinned registry keys and staged trust-root rotation ----
    pin('G1 pinned registry keys verify ECDSA P-256 signatures over name@version:integrity', () => {
        assert.deepStrictEqual(
            depstruct.gradeProvenance('fixture-new-dep', validRow, registryPackument(), '1.2.3', { registryKeys: REG_RING }),
            []);
        // Unpinned behavior stays shape-only and accepts the legacy fixture signature.
        assert.deepStrictEqual(depstruct.gradeProvenance('fixture-new-dep', validRow, packument(), '1.2.3'), []);
        // Scoped names sign the raw scoped name@version:integrity string.
        const scoped = packument({ name: '@scope/pkg' });
        scoped.versions['1.2.3'].dist.attestations.url = 'https://registry.npmjs.org/-/npm/v1/attestations/%40scope%2fpkg@1.2.3';
        scoped.versions['1.2.3'].dist.signatures = [registrySig('@scope/pkg', '1.2.3', FIXTURE_INTEGRITY)];
        assert.deepStrictEqual(
            depstruct.gradeProvenance('@scope/pkg', validRow, scoped, '1.2.3', { registryKeys: REG_RING }),
            []);
    });

    pin('G2 registry signature tampering, wrong/unknown keyid, rotation and malformed keyrings fail closed', () => {
        const tampered = registryPackument();
        tampered.versions['1.2.3'].dist.integrity = 'sha512-' + Buffer.alloc(64, 9).toString('base64');
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, tampered, '1.2.3', { registryKeys: REG_RING })
            .some((p) => p.id === 'provenance:signature' && /did not verify/.test(p.message)));

        const otherPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const wrongKey = packument();
        wrongKey.versions['1.2.3'].dist.signatures = [registrySig('fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, otherPair.privateKey)];
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, wrongKey, '1.2.3', { registryKeys: REG_RING })
            .some((p) => p.id === 'provenance:signature' && /did not verify/.test(p.message)));

        const unknown = packument();
        unknown.versions['1.2.3'].dist.signatures = [registrySig('fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, FIXTURE_KEY_PEM, 'SHA256:unknown')];
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, unknown, '1.2.3', { registryKeys: REG_RING })
            .some((p) => p.id === 'provenance:signature' && /names no keyid pinned/.test(p.message)));

        const rotatedRing = new Map([[REG_KEYID, FIXTURE_CERT.publicKey], ['SHA256:next', otherPair.publicKey]]);
        const rotated = packument();
        rotated.versions['1.2.3'].dist.signatures = [registrySig('fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, otherPair.privateKey, 'SHA256:next')];
        assert.deepStrictEqual(
            depstruct.gradeProvenance('fixture-new-dep', validRow, rotated, '1.2.3', { registryKeys: rotatedRing }), []);
        assert.ok(depstruct.gradeProvenance('fixture-new-dep', validRow, rotated, '1.2.3', { registryKeys: REG_RING }).length > 0);

        for (const bad of ['', 'not-json', '{}', '[]']) {
            assert.throws(() => depstruct.parseRegistryKeyRing(bad), /VANT_DEPSTRUCT_REGISTRY_KEYS|registry/i);
        }
        assert.throws(() => depstruct.parseRegistryKeyRing(JSON.stringify({ k: 'not-a-key' })), /not a parseable public key/);
        const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
        assert.throws(() => depstruct.parseRegistryKeyRing(JSON.stringify({ k: rsa })), /ECDSA P-256/);
        assert.throws(() => depstruct.parseRegistryKeyRing(JSON.stringify({ k: REG_PUB_PEM, '': REG_PUB_PEM })), /invalid keyid/);
        assert.strictEqual(depstruct.parseRegistryKeyRing(JSON.stringify({ [REG_KEYID]: REG_PUB_DER_B64 })).size, 1);
    });

    pin('R6 multi-root staged rollover, validFor windows and malformed roots fail closed', () => {
        const next = depstruct.loadTrustRoot(NEXT_TRUST_ROOT_PATH);
        const prev = depstruct.loadTrustRoot(TRUST_ROOT_FIXTURE_PATH);
        assert.strictEqual(next.registryKeys instanceof Map && next.registryKeys.size, 1);
        const merged = depstruct.mergeTrustRoots(next, prev);
        assert.strictEqual(merged.rollover, true);
        const check = (body, tr) => depstruct.gradeAttestationBundle(
            'fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, body, SLSA_PREDICATE, { trustRoot: tr });

        // Previous root A bundle passes only across the staged rollover.
        assert.deepStrictEqual(check(fixtureAttestationBody(makeChainBundle()), merged), []);
        const oldOnly = check(fixtureAttestationBody(makeChainBundle()), next);
        assert.ok(oldOnly.some((p) => p.id === 'provenance:bundle-certificate' && /no issuer|untrusted self-signed/.test(p.message)), JSON.stringify(oldOnly));
        // Current root B bundle passes next-only.
        assert.deepStrictEqual(check(fixtureAttestationBody(makeBundle({ tlogEntries: pinnedTlogs() })), next), []);

        const expired = JSON.parse(JSON.stringify(TRUST_ROOT_FIXTURE));
        expired.certificateAuthorities[0].validFor = { start: '2020-01-01T00:00:00Z', end: '2025-01-01T00:00:00Z' };
        expired.tlogs[0].publicKey.validFor = { start: '2020-01-01T00:00:00Z', end: '2025-01-01T00:00:00Z' };
        const expiredMerged = depstruct.mergeTrustRoots(next, depstruct.parseTrustRoot(expired));
        const expiredProblems = check(fixtureAttestationBody(makeChainBundle()), expiredMerged);
        assert.ok(expiredProblems.some((p) => /validFor window/.test(p.message)), JSON.stringify(expiredProblems));

        const expiredTlog = depstruct.parseTrustRoot({ ...TRUST_ROOT_FIXTURE, tlogs: expired.tlogs });
        const tlogProblems = check(fixtureAttestationBody(makeChainBundle()), expiredTlog);
        assert.ok(tlogProblems.some((p) => p.id === 'provenance:tlog-validity'), JSON.stringify(tlogProblems));

        const badWindow = JSON.parse(JSON.stringify(TRUST_ROOT_FIXTURE));
        badWindow.certificateAuthorities[0].validFor = { start: 'not-a-date', end: '2036-01-01T00:00:00Z' };
        assert.throws(() => depstruct.parseTrustRoot(badWindow), /validFor/);
        const badLogId = JSON.parse(JSON.stringify(TRUST_ROOT_FIXTURE));
        badLogId.tlogs[0].logId.keyId = Buffer.alloc(32, 1).toString('base64');
        assert.throws(() => depstruct.parseTrustRoot(badLogId), /logId\.keyId does not match/);
        assert.throws(() => depstruct.parseTrustRoot({ ...TRUST_ROOT_FIXTURE, registryKeys: [] }), /registryKeys is empty/);
    });

    pin('R7 tlog key rotation verifies across staged current and previous roots', () => {
        const nextPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const nextPubDer = nextPair.publicKey.export({ type: 'spki', format: 'der' });
        const nextLogId = crypto.createHash('sha256').update(nextPubDer).digest('base64');
        const nextTlog = JSON.parse(JSON.stringify(TRUST_ROOT_FIXTURE.tlogs[0]));
        nextTlog.baseUrl = 'https://rekor-next.fixture.invalid';
        nextTlog.publicKey.rawBytes = nextPubDer.toString('base64');
        nextTlog.logId.keyId = nextLogId;
        const next = depstruct.parseTrustRoot({ ...NEXT_TRUST_ROOT, tlogs: [nextTlog] });
        const merged = depstruct.mergeTrustRoots(next, depstruct.loadTrustRoot(TRUST_ROOT_FIXTURE_PATH));
        const check = (body, tr) => depstruct.gradeAttestationBundle(
            'fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, body, SLSA_PREDICATE, { trustRoot: tr });

        const entry = makeTlogEntry({
            logId: nextLogId,
            signingKeyPem: nextPair.privateKey,
            origin: 'rekor-next.fixture.invalid - 1',
            signer: 'rekor-next.fixture.invalid',
        });
        const nextBundle = makeBundle({ tlogEntries: [entry] });
        assert.deepStrictEqual(check(fixtureAttestationBody(nextBundle), next), []);
        assert.deepStrictEqual(check(fixtureAttestationBody(makeChainBundle()), merged), []);
        const oldOnly = check(fixtureAttestationBody(makeBundle({ tlogEntries: pinnedTlogs() })), next);
        assert.ok(oldOnly.some((p) => p.id === 'provenance:bundle-certificate' && /does not match a pinned trusted-root tlog/.test(p.message)), JSON.stringify(oldOnly));
    });

    pin('R8 loadTrustRoots refuses previous-alone/empty/malformed/conflicting-key rollover inputs', () => {
        const PREV = depstruct.DEPSTRUCT_TRUST_ROOT_PREVIOUS_ENV;
        const CUR = depstruct.DEPSTRUCT_TRUST_ROOT_ENV;
        assert.throws(() => depstruct.loadTrustRoots({ [PREV]: TRUST_ROOT_FIXTURE_PATH }), /previous root alone/);
        assert.throws(() => depstruct.loadTrustRoots({ [CUR]: TRUST_ROOT_FIXTURE_PATH, [PREV]: '' }), /set but empty/);
        const badFile = writeTempTrustRoot('{bad');
        assert.throws(() => depstruct.loadTrustRoots({ [CUR]: TRUST_ROOT_FIXTURE_PATH, [PREV]: badFile }), /not readable JSON/);
        const rotated = depstruct.loadTrustRoots({ [CUR]: NEXT_TRUST_ROOT_PATH, [PREV]: TRUST_ROOT_FIXTURE_PATH });
        assert.strictEqual(rotated.rollover, true);
        assert.strictEqual(rotated.rootFingerprints.size, 2);
        assert.ok(rotated.tlogs.length >= 2);
        const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        const conflictPrev = writeTempTrustRoot({ ...TRUST_ROOT_FIXTURE, registryKeys: { [REG_KEYID]: other } });
        assert.throws(() => depstruct.loadTrustRoots({ [CUR]: NEXT_TRUST_ROOT_PATH, [PREV]: conflictPrev }), /conflicting public keys/);
    });

    pin('T1 TUF root metadata verifies a threshold of distinct Ed25519 signatures and fails closed', () => {
        const k1 = tufKey(0x44);
        const k2 = tufKey(0x55);
        const k3 = tufKey(0x66);
        const hexKeys = { k1: tufKeyEntry(k1.hex), k2: tufKeyEntry(k2.hex), k3: tufKeyEntry(k3.pem) };
        const rootObj = makeTufRoot({
            keys: hexKeys, keyids: ['k1', 'k2'], threshold: 2,
            signers: [{ keyid: 'k1', priv: k1.priv }, { keyid: 'k2', priv: k2.priv }],
        });
        const parsed = depstruct.parseTufRoot(rootObj);
        assert.deepStrictEqual(depstruct.verifyTufRoot(parsed, { nowMs: TUF_NOW }), { ok: true, findings: [] });

        // Base64 raw and PEM SPKI public keys, and a base64 signature, also verify.
        const mixed = makeTufRoot({
            version: 2, keys: { k1: tufKeyEntry(k1.b64), k3: tufKeyEntry(k3.pem) }, keyids: ['k1', 'k3'], threshold: 2,
            signers: [{ keyid: 'k1', priv: k1.priv, encoding: 'base64' }, { keyid: 'k3', priv: k3.priv, encoding: 'hex' }],
        });
        assert.deepStrictEqual(depstruct.verifyTufRoot(depstruct.parseTufRoot(mixed), { nowMs: TUF_NOW }), { ok: true, findings: [] });

        // One keyid counted twice is still only one distinct signature.
        const duplicate = depstruct.parseTufRoot({
            ...rootObj,
            signatures: [rootObj.signatures[0], { ...rootObj.signatures[0] }, rootObj.signatures[0]],
        });
        const dupVerdict = depstruct.verifyTufRoot(duplicate, { nowMs: TUF_NOW });
        assert.strictEqual(dupVerdict.ok, false);
        assert.match(dupVerdict.findings.map((f) => f.message).join(' '), /1 valid distinct signature\(s\) for threshold 2/);

        // A signature under the wrong keyid and an unauthorized keyid do not count.
        const badSig = { keyid: 'k2', sig: rootObj.signatures[0].sig };
        const unknownKid = { keyid: 'k3', sig: rootObj.signatures[0].sig };
        const badParsed = depstruct.parseTufRoot({
            ...rootObj, signatures: [rootObj.signatures[0], badSig, unknownKid],
        });
        const badVerdict = depstruct.verifyTufRoot(badParsed, { nowMs: TUF_NOW });
        assert.strictEqual(badVerdict.ok, false);
        assert.match(badVerdict.findings.map((f) => f.message).join(' '), /1 valid distinct signature\(s\) for threshold 2/);

        // Expiry is inclusive: at or after expires the root is expired.
        const expired = depstruct.parseTufRoot(makeTufRoot({
            keys: hexKeys, keyids: ['k1', 'k2'], threshold: 2, expires: '2026-12-27T00:00:00Z',
            signers: [{ keyid: 'k1', priv: k1.priv }, { keyid: 'k2', priv: k2.priv }],
        }));
        const expiredVerdict = depstruct.verifyTufRoot(expired, { nowMs: TUF_NOW });
        assert.strictEqual(expiredVerdict.ok, false);
        assert.match(expiredVerdict.findings.map((f) => f.message).join(' '), /expired at 2026-12-27T00:00:00Z/);

        // Input faults fail closed at parse time.
        const p256 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'pem' });
        const badRoots = [
            null,
            {},
            { signed: {}, signatures: [] },
            { ...rootObj, signed: { ...rootObj.signed, _type: 'targets' } },
            { ...rootObj, signed: { ...rootObj.signed, version: 0 } },
            { ...rootObj, signed: { ...rootObj.signed, expires: 'tomorrow' } },
            { ...rootObj, signed: { ...rootObj.signed, keys: {} } },
            { ...rootObj, signed: { ...rootObj.signed, keys: { k1: tufKeyEntry(k1.hex), k2: { ...tufKeyEntry(k2.hex), keytype: 'rsa' } } } },
            { ...rootObj, signed: { ...rootObj.signed, keys: { k1: tufKeyEntry(p256) } }, roles: { root: { keyids: ['k1'], threshold: 1 } } },
            { ...rootObj, signed: { ...rootObj.signed, roles: { root: { keyids: ['k1', 'k2'], threshold: 0 } } } },
            { ...rootObj, signed: { ...rootObj.signed, roles: { root: { keyids: ['k1', 'k2'], threshold: 3 } } } },
            { ...rootObj, signed: { ...rootObj.signed, roles: { root: { keyids: ['k1', 'missing'], threshold: 1 } } } },
            { ...rootObj, signed: { ...rootObj.signed, roles: { root: { keyids: ['k1', 'k1'], threshold: 1 } } } },
            { ...rootObj, signatures: 'not-an-array' },
            { ...rootObj, signatures: [{ keyid: 'k1' }] },
        ];
        for (const bad of badRoots) {
            assert.throws(() => depstruct.parseTufRoot(bad), /TUF|root|signed|key|threshold|signature|expires|Ed25519/i);
        }
    });

    pin('T2 TUF staged rollover requires previous threshold/expiry, forward version and old+new signatures', () => {
        const k1 = tufKey(0x44);
        const k2 = tufKey(0x55);
        const k3 = tufKey(0x66);
        const prevObj = makeTufRoot({
            version: 1, keys: { k1: tufKeyEntry(k1.hex), k2: tufKeyEntry(k2.hex) }, keyids: ['k1', 'k2'], threshold: 2,
            signers: [{ keyid: 'k1', priv: k1.priv }, { keyid: 'k2', priv: k2.priv }],
        });
        const nextObj = makeTufRoot({
            version: 2, keys: { k1: tufKeyEntry(k1.hex), k2: tufKeyEntry(k2.hex), k3: tufKeyEntry(k3.hex) },
            keyids: ['k1', 'k3'], threshold: 2,
            signers: [{ keyid: 'k1', priv: k1.priv }, { keyid: 'k2', priv: k2.priv }, { keyid: 'k3', priv: k3.priv }],
        });
        const prev = depstruct.parseTufRoot(prevObj);
        const next = depstruct.parseTufRoot(nextObj);
        assert.deepStrictEqual(depstruct.verifyTufRoot(next, { nowMs: TUF_NOW, previous: prev }), { ok: true, findings: [] });
        assert.deepStrictEqual(depstruct.verifyTufRoot(depstruct.loadTufRoot(TUF_ROOT_FIXTURE_PATH), { nowMs: TUF_NOW }), { ok: true, findings: [] });
        assert.deepStrictEqual(
            depstruct.verifyTufRoot(depstruct.loadTufRoot(NEXT_TUF_ROOT_PATH), {
                nowMs: TUF_NOW, previous: depstruct.loadTufRoot(TUF_ROOT_FIXTURE_PATH),
            }),
            { ok: true, findings: [] });
        assert.strictEqual(depstruct.loadTufRoots({ VANT_DEPSTRUCT_TUF_ROOT: NEXT_TUF_ROOT_PATH, VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS: TUF_ROOT_FIXTURE_PATH }).rollover, true);
        assert.strictEqual(depstruct.loadTufRoots({ VANT_DEPSTRUCT_TUF_ROOT: TUF_ROOT_FIXTURE_PATH }).rollover, false);
        assert.strictEqual(depstruct.loadTufRoots({}), null);

        // Rollback: equal or lower version is refused even with enough signatures.
        const sameVersion = depstruct.parseTufRoot(makeTufRoot({
            version: 1, keys: { k1: tufKeyEntry(k1.hex), k2: tufKeyEntry(k2.hex), k3: tufKeyEntry(k3.hex) },
            keyids: ['k1', 'k3'], threshold: 2,
            signers: [{ keyid: 'k1', priv: k1.priv }, { keyid: 'k2', priv: k2.priv }, { keyid: 'k3', priv: k3.priv }],
        }));
        const rollback = depstruct.verifyTufRoot(sameVersion, { nowMs: TUF_NOW, previous: prev });
        assert.strictEqual(rollback.ok, false);
        assert.match(rollback.findings.map((f) => f.message).join(' '), /not greater than previous v1 — rollback refused/);

        // The current root must also satisfy the previous root's threshold.
        const newOnly = depstruct.parseTufRoot(makeTufRoot({
            version: 2, keys: { k1: tufKeyEntry(k1.hex), k3: tufKeyEntry(k3.hex) }, keyids: ['k1', 'k3'], threshold: 2,
            signers: [{ keyid: 'k1', priv: k1.priv }, { keyid: 'k3', priv: k3.priv }],
        }));
        const oldMissing = depstruct.verifyTufRoot(newOnly, { nowMs: TUF_NOW, previous: prev });
        assert.strictEqual(oldMissing.ok, false);
        assert.match(oldMissing.findings.map((f) => f.message).join(' '), /not signed by the previous root threshold/);

        // The previous root must itself be unexpired and satisfy its own threshold.
        const oldExpired = depstruct.parseTufRoot(makeTufRoot({
            version: 1, expires: '2026-12-01T00:00:00Z', keys: { k1: tufKeyEntry(k1.hex), k2: tufKeyEntry(k2.hex) },
            keyids: ['k1', 'k2'], threshold: 2, signers: [{ keyid: 'k1', priv: k1.priv }, { keyid: 'k2', priv: k2.priv }],
        }));
        assert.match(depstruct.verifyTufRoot(next, { nowMs: TUF_NOW, previous: oldExpired }).findings.map((f) => f.message).join(' '), /previous TUF root v1 expired/);
        const oldWeak = depstruct.parseTufRoot({ ...prevObj, signatures: [prevObj.signatures[0]] });
        assert.match(depstruct.verifyTufRoot(next, { nowMs: TUF_NOW, previous: oldWeak }).findings.map((f) => f.message).join(' '), /previous TUF root v1 signature threshold not met/);

        // Loader input faults: previous alone, empty path, malformed JSON, conflicting keyid.
        const prevFile = writeTempTufRoot(prevObj);
        const curFile = writeTempTufRoot(nextObj);
        assert.throws(() => depstruct.loadTufRoots({ VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS: prevFile }), /previous TUF root alone/);
        assert.throws(() => depstruct.loadTufRoots({ VANT_DEPSTRUCT_TUF_ROOT: curFile, VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS: '' }), /set but empty/);
        assert.throws(() => depstruct.loadTufRoots({ VANT_DEPSTRUCT_TUF_ROOT: curFile, VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS: writeTempTufRoot('{bad') }), /not readable JSON/);
        const conflictObj = JSON.parse(JSON.stringify(nextObj));
        conflictObj.signed.keys.k1 = tufKeyEntry(k3.hex);
        assert.throws(() => depstruct.loadTufRoots({ VANT_DEPSTRUCT_TUF_ROOT: writeTempTufRoot(conflictObj), VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS: prevFile }), /conflicting public keys/);
    });

    pin('T3 TUF update metadata shapes, role thresholds, chain/state parsing and state writes fail closed', () => {
        // Root fixture with timestamp/snapshot/targets roles loads and every metadata parses.
        const root = depstruct.loadTufRoot(UPDATE_TUF_ROOT_PATH);
        assert.deepStrictEqual(root.roles.timestamp, { keyids: UPDATE_TUF_ROOT.signed.roles.timestamp.keyids, threshold: 1 });
        const timestamp = depstruct.loadTufMetadata(TUF_TIMESTAMP_PATH, depstruct.DEPSTRUCT_TUF_TIMESTAMP_ENV, 'timestamp');
        const snapshot = depstruct.loadTufMetadata(TUF_SNAPSHOT_PATH, depstruct.DEPSTRUCT_TUF_SNAPSHOT_ENV, 'snapshot');
        const targets = depstruct.loadTufMetadata(TUF_TARGETS_PATH, depstruct.DEPSTRUCT_TUF_TARGETS_ENV, 'targets');
        assert.strictEqual(timestamp.metadata.meta['snapshot.json'].version, 1);
        assert.strictEqual(snapshot.metadata.meta['targets.json'].version, 1);
        assert.strictEqual(targets.metadata.version, 1);
        const pins = depstruct.loadTufPins(tufUpdateEnv(UPDATE_TUF_ROOT_PATH));
        const ok = depstruct.verifyTufPins(pins, { nowMs: TUF_NOW });
        assert.strictEqual(ok.ok, true);
        assert.deepStrictEqual(ok.findings, []);
        assert.deepStrictEqual(ok.verifiedVersions, { root: 1, timestamp: 1, snapshot: 1, targets: 1 });
        assert.match(depstruct.tufSummaryText(pins, ok), /local TUF timestamp\/snapshot\/targets metadata \+ hash\/length chain verified/);

        // Persisted floor refuses a lower presented version (equal passes).
        const floorPins = { ...pins, state: { schema: depstruct.TUF_STATE_SCHEMA, versions: { root: 1, timestamp: 2 } } };
        const rollback = depstruct.verifyTufPins(floorPins, { nowMs: TUF_NOW });
        assert.strictEqual(rollback.ok, false);
        assert.ok(rollback.findings.some((f) => f.id === 'provenance:tuf-rollback' && /timestamp v1 is below persisted state floor v2/.test(f.message)));
        assert.strictEqual(depstruct.verifyTufPins({ ...pins, state: { schema: depstruct.TUF_STATE_SCHEMA, versions: { root: 1, timestamp: 1 } } }, { nowMs: TUF_NOW }).ok, true);

        // Root role parsing strictness for the update roles.
        const k = tufKey(0x81);
        const baseRoot = makeTufRoot({ keys: { k1: tufKeyEntry(k.hex) }, keyids: ['k1'], threshold: 1, signers: [{ keyid: 'k1', priv: k.priv }] });
        assert.throws(() => depstruct.parseTufRoot({ ...baseRoot, signed: { ...baseRoot.signed, roles: { ...baseRoot.signed.roles, timestamp: { keyids: ['k1'], threshold: 0 } } } }), /threshold/);
        assert.throws(() => depstruct.parseTufRoot({ ...baseRoot, signed: { ...baseRoot.signed, roles: { ...baseRoot.signed.roles, snapshot: { keyids: ['missing'], threshold: 1 } } } }), /unknown keyid/);
        assert.throws(() => depstruct.parseTufRoot({ ...baseRoot, signed: { ...baseRoot.signed, roles: { ...baseRoot.signed.roles, targets: { keyids: ['k1', 'k1'], threshold: 1 } } } }), /duplicate keyid/);
        assert.strictEqual(depstruct.parseTufRoot(TUF_ROOT_FIXTURE).roles.timestamp, undefined);

        // Metadata shapes fail closed (input fault, exit 2).
        const tsObj = JSON.parse(fs.readFileSync(TUF_TIMESTAMP_PATH, 'utf8'));
        const snapObj = JSON.parse(fs.readFileSync(TUF_SNAPSHOT_PATH, 'utf8'));
        const badMeta = [
            [null, 'timestamp'], [{}, 'timestamp'],
            [{ signed: {}, signatures: [] }, 'timestamp'],
            [{ ...tsObj, signed: { ...tsObj.signed, _type: 'snapshot' } }, 'timestamp'],
            [{ ...tsObj, signed: { ...tsObj.signed, version: 0 } }, 'timestamp'],
            [{ ...tsObj, signed: { ...tsObj.signed, expires: 'tomorrow' } }, 'timestamp'],
            [{ ...tsObj, signed: { ...tsObj.signed, meta: {} } }, 'timestamp'],
            [{ ...tsObj, signed: { ...tsObj.signed, meta: { 'snapshot.json': { ...tsObj.signed.meta['snapshot.json'], hashes: { sha256: 'zz' } } } } }, 'timestamp'],
            [{ ...tsObj, signed: { ...tsObj.signed, meta: { 'snapshot.json': { ...tsObj.signed.meta['snapshot.json'], length: -1 } } } }, 'timestamp'],
            [{ ...snapObj, signed: { ...snapObj.signed, meta: { 'targets.json': { ...snapObj.signed.meta['targets.json'], version: 0 } } } }, 'snapshot'],
            [{ signed: { _type: 'targets', version: 1, expires: '2035-01-01T00:00:00Z', targets: [] }, signatures: [] }, 'targets'],
            [{ signed: { _type: 'targets', version: 1, expires: '2035-01-01T00:00:00Z', targets: { a: { length: -1 } } }, signatures: [] }, 'targets'],
            [{ ...tsObj, signatures: [{ keyid: 'kt' }] }, 'timestamp'],
        ];
        for (const [obj, type] of badMeta) {
            assert.throws(() => depstruct.parseTufMetadata(obj, type, 'fixture'), /TUF|fixture|signed|meta|signature|targets|expires|version|length|hash|keyid/i);
        }
        assert.throws(() => depstruct.parseTufMetadata(tsObj, 'root', 'fixture'), /timestamp, snapshot or targets/);

        // State shapes fail closed and writes merge versions atomically/idempotently.
        const badState = [
            null, {}, { schema: 'other/1', versions: {} },
            { schema: depstruct.TUF_STATE_SCHEMA, versions: [] },
            { schema: depstruct.TUF_STATE_SCHEMA, versions: { root: 0 } },
            { schema: depstruct.TUF_STATE_SCHEMA, versions: { root: 1, nope: 1 } },
            { schema: depstruct.TUF_STATE_SCHEMA, versions: { root: 1 }, updatedAt: 'yesterday' },
        ];
        for (const bad of badState) assert.throws(() => depstruct.parseTufState(bad), /TUF|state|schema|versions|role|positive|updatedAt/i);
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-tuf-state-'));
        const stateFile = path.join(stateDir, 'nested', 'tuf-state.json');
        const first = depstruct.writeTufState(stateFile, { root: 1, timestamp: 1 }, null);
        assert.strictEqual(first.written, true);
        const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assert.strictEqual(saved.schema, depstruct.TUF_STATE_SCHEMA);
        assert.deepStrictEqual(saved.versions, { root: 1, timestamp: 1 });
        const same = depstruct.writeTufState(stateFile, { root: 1, timestamp: 1 }, depstruct.parseTufState(saved));
        assert.strictEqual(same.written, false);
        const bumped = depstruct.writeTufState(stateFile, { root: 2, snapshot: 3 }, depstruct.parseTufState(saved));
        assert.strictEqual(bumped.written, true);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).versions, { root: 2, timestamp: 1, snapshot: 3 });
        assert.strictEqual(fs.readdirSync(path.dirname(stateFile)).filter((n) => n.includes('.tmp-')).length, 0);
    });

    await pinAsync('T4 TUF timestamp/snapshot/targets chain verifies, persisted state floor blocks rollback, tamper/expiry/input faults fail', async () => {
        const dead = 'http://127.0.0.1:1';
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-tuf-cli-'));
        const stateFile = path.join(dir, 'tuf-state.json');
        const env = tufUpdateEnv(UPDATE_TUF_ROOT_PATH, { VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_STATE: stateFile });
        const pass = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], env);
        assert.strictEqual(pass.status, 0, pass.text);
        assert.match(pass.json._census.legend, /TUF root metadata threshold verified \+ local TUF timestamp\/snapshot\/targets metadata \+ hash\/length chain verified/);
        assert.match(pass.json._census.legend, /remote TUF network fetch/);
        const state1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        assert.strictEqual(state1.schema, depstruct.TUF_STATE_SCHEMA);
        assert.deepStrictEqual(state1.versions, { root: 1, timestamp: 1, snapshot: 1, targets: 1 });
        const human = await runAsync(zeroDepTree(), ['--provenance-check'], env);
        assert.strictEqual(human.status, 0, human.text);
        assert.match(human.text, /local TUF timestamp\/snapshot\/targets metadata \+ hash\/length chain verified \+ persisted TUF version state floor enforced/);

        // Idempotent equal-version rerun leaves the state file unchanged (no rewrite).
        await new Promise((resolve) => setTimeout(resolve, 25));
        const before = fs.readFileSync(stateFile, 'utf8');
        const rerun = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], env);
        assert.strictEqual(rerun.status, 0, rerun.text);
        assert.strictEqual(fs.readFileSync(stateFile, 'utf8'), before);

        // Persisted floor refuses a lower presented version and is not overwritten.
        const floorFile = path.join(dir, 'floor.json');
        fs.writeFileSync(floorFile, JSON.stringify({ schema: depstruct.TUF_STATE_SCHEMA, versions: { root: 1, timestamp: 2, snapshot: 1, targets: 1 } }));
        const floorEnv = { ...env, VANT_DEPSTRUCT_TUF_STATE: floorFile };
        const rollback = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], floorEnv);
        assert.strictEqual(rollback.status, 1, rollback.text);
        assert.ok(rollback.json.findings.some((f) => f.id === 'provenance:tuf-rollback' && /timestamp v1 is below persisted state floor v2/.test(f.message)), rollback.text);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(floorFile, 'utf8')).versions, { root: 1, timestamp: 2, snapshot: 1, targets: 1 });

        // Root-only pin still enforces/updates the persisted root floor and keeps other roles.
        const rootFloorFile = path.join(dir, 'root-floor.json');
        fs.writeFileSync(rootFloorFile, JSON.stringify({ schema: depstruct.TUF_STATE_SCHEMA, versions: { root: 1, snapshot: 5 } }));
        const rootOnly = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH, VANT_DEPSTRUCT_TUF_STATE: rootFloorFile });
        assert.strictEqual(rootOnly.status, 0, rootOnly.text);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(rootFloorFile, 'utf8')).versions, { root: 1, snapshot: 5 });
        fs.writeFileSync(rootFloorFile, JSON.stringify({ schema: depstruct.TUF_STATE_SCHEMA, versions: { root: 2 } }));
        const rootRollback = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH, VANT_DEPSTRUCT_TUF_STATE: rootFloorFile });
        assert.strictEqual(rootRollback.status, 1, rootRollback.text);
        assert.ok(rootRollback.json.findings.some((f) => f.id === 'provenance:tuf-rollback' && /root v1 is below persisted state floor v2/.test(f.message)), rootRollback.text);

        // Tampered signature fails verification and never writes state.
        const tsObj = JSON.parse(fs.readFileSync(TUF_TIMESTAMP_PATH, 'utf8'));
        const badSig = JSON.parse(JSON.stringify(tsObj));
        badSig.signatures[0].sig = (badSig.signatures[0].sig[0] === 'a' ? 'b' : 'a') + badSig.signatures[0].sig.slice(1);
        const tamperedState = path.join(dir, 'no-state-tamper.json');
        const tamperedEnv = tufUpdateEnv(UPDATE_TUF_ROOT_PATH, {
            VANT_DEPSTRUCT_REGISTRY: dead,
            VANT_DEPSTRUCT_TUF_TIMESTAMP: writeTempTufFile('timestamp.json', badSig),
            VANT_DEPSTRUCT_TUF_STATE: tamperedState,
        });
        const tampered = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], tamperedEnv);
        assert.strictEqual(tampered.status, 1, tampered.text);
        assert.ok(tampered.json.findings.some((f) => f.id === 'provenance:tuf-timestamp' && /signature threshold not met/.test(f.message)), tampered.text);
        assert.strictEqual(fs.existsSync(tamperedState), false);

        // Chain bindings: hash, length and version mismatches fail without state write.
        const chainState = path.join(dir, 'no-state-chain.json');
        const chainEnv = tufUpdateEnv(UPDATE_TUF_ROOT_PATH, {
            VANT_DEPSTRUCT_REGISTRY: dead,
            VANT_DEPSTRUCT_TUF_SNAPSHOT: writeTempTufFile('snapshot.json', fs.readFileSync(TUF_SNAPSHOT_PATH, 'utf8') + ' '),
            VANT_DEPSTRUCT_TUF_STATE: chainState,
        });
        const chain = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], chainEnv);
        assert.strictEqual(chain.status, 1, chain.text);
        assert.ok(chain.json.findings.some((f) => f.id === 'provenance:tuf-chain' && /length binding refused/.test(f.message)), chain.text);
        assert.ok(chain.json.findings.some((f) => f.id === 'provenance:tuf-chain' && /hash binding refused/.test(f.message)), chain.text);
        assert.strictEqual(fs.existsSync(chainState), false);
        const snapVersionObj = JSON.parse(fs.readFileSync(TUF_SNAPSHOT_PATH, 'utf8'));
        snapVersionObj.signed.version = 2;
        const versionEnv = tufUpdateEnv(UPDATE_TUF_ROOT_PATH, {
            VANT_DEPSTRUCT_REGISTRY: dead,
            VANT_DEPSTRUCT_TUF_SNAPSHOT: writeTempTufFile('snapshot-v2.json', snapVersionObj),
            VANT_DEPSTRUCT_TUF_STATE: path.join(dir, 'no-state-version.json'),
        });
        const version = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], versionEnv);
        assert.strictEqual(version.status, 1, version.text);
        assert.ok(version.json.findings.some((f) => f.id === 'provenance:tuf-chain' && /version binding refused/.test(f.message)), version.text);

        // Expired metadata fails with per-role findings.
        const expired = await runAsync(zeroDepTree(), ['--provenance-check', '--json', '--now', '2036-01-01'], env);
        assert.strictEqual(expired.status, 1, expired.text);
        for (const role of ['root', 'timestamp', 'snapshot', 'targets']) {
            assert.ok(expired.json.findings.some((f) => f.id === `provenance:tuf-${role}` && /expired/.test(f.message)), role + ': ' + expired.text);
        }

        // Input faults (exit 2): malformed state, wrong schema, partial envs, missing root role, state alone.
        for (const badEnv of [
            { ...env, VANT_DEPSTRUCT_TUF_STATE: writeTempTufFile('bad-state.json', '{bad') },
            { ...env, VANT_DEPSTRUCT_TUF_STATE: writeTempTufFile('schema-state.json', JSON.stringify({ schema: 'other/1', versions: {} })) },
            { VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH, VANT_DEPSTRUCT_TUF_TIMESTAMP: TUF_TIMESTAMP_PATH },
            { VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_ROOT: UPDATE_TUF_ROOT_PATH, VANT_DEPSTRUCT_TUF_TIMESTAMP: TUF_TIMESTAMP_PATH, VANT_DEPSTRUCT_TUF_SNAPSHOT: TUF_SNAPSHOT_PATH, VANT_DEPSTRUCT_TUF_TARGETS: '' },
            { ...tufUpdateEnv(TUF_ROOT_FIXTURE_PATH), VANT_DEPSTRUCT_REGISTRY: dead },
            { VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_STATE: path.join(dir, 'alone.json') },
            { ...tufUpdateEnv(UPDATE_TUF_ROOT_PATH), VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_STATE: '' },
        ]) {
            const bad = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], badEnv);
            assert.strictEqual(bad.status, 2, bad.text);
            assert.match(bad.text, /tool fault, not a clean bill/);
        }
    });

    // ---- admission CLI over a candidate manifest ----
    const rowLiteral = (row) => `'fixture-new-dep': ${JSON.stringify(row)}`;

    pin('A1 --require-new passes a post-baseline row with a current review', () => {
        const dir = tempTree(rowLiteral(validRow));
        candidateManifest(dir);
        const r = runTree(dir, ['--require-new', '--manifest', 'package.json', '--now', '2026-12-27']);
        assert.strictEqual(r.status, 0, r.text);
        assert.match(r.text, /DEP ADMISSION PASS/);
        assert.match(r.text, /\u2713 fixture-new-dep: \^1\.0\.0/);
    });

    pin('A2 overdue review and missing metadata fail --require-new with named rows', () => {
        const dir = tempTree(rowLiteral(validRow));
        candidateManifest(dir);
        const overdue = runTree(dir, ['--require-new', '--manifest', 'package.json', '--now', '2027-03-02']);
        assert.strictEqual(overdue.status, 1, overdue.text);
        assert.match(overdue.text, /admission:review/);
        assert.match(overdue.text, /overdue by 1 day/);

        const bare = { lane: 'code', license: 'MIT', why: 'fixture', size: '1 KB', alternatives: 'none' };
        const dir2 = tempTree(rowLiteral(bare));
        candidateManifest(dir2);
        const missing = runTree(dir2, ['--require-new', '--manifest', 'package.json', '--now', '2026-12-27']);
        assert.strictEqual(missing.status, 1, missing.text);
        for (const field of depstruct.REVIEW_FIELDS) assert.match(missing.text, new RegExp(field));
        const json = runTree(dir2, ['--require-new', '--manifest', 'package.json', '--json', '--now', '2026-12-27']);
        assert.strictEqual(json.status, 1);
        const parsed = JSON.parse(json.text.slice(json.text.indexOf('{')));
        assert.ok(parsed.findings.some((f) => f.id === 'admission:review'));
    });

    pin('A3 the live tree passes the census and admits every post-baseline dep', () => {
        // The declared count is READ, not frozen: a dependency added after this
        // pin was written must not turn a healthy tree red (T1265 did exactly
        // that to the old `counts.deps === 17`). What the pin grades is that the
        // census agrees with package.json and admits what it finds.
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const declared = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).length;
        const census = runLive(['--json']);
        assert.strictEqual(census.status, 0, census.text);
        assert.strictEqual(census.json.counts.fail, 0);
        assert.strictEqual(census.json.counts.deps, declared);
        const admission = runLive(['--require-new', '--manifest', 'package.json']);
        assert.strictEqual(admission.status, 0, admission.text);
        assert.match(admission.text, /baseline 17 unchanged/);
        const badNow = runLive(['--now', 'not-a-date']);
        assert.strictEqual(badNow.status, 2);
        assert.match(badNow.text, /--now is not a readable/);
    });

    // ---- provenance-check CLI over a local registry fixture ----
    const provRow = { ...validRow, license: 'MIT' };

    await pinAsync('V1 provenance check passes a fixture registry', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        const { server, url } = await withRegistry((req, res) => {
            if (req.url === '/fixture-new-dep') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(packument()));
                return;
            }
            if (req.url === ATTESTATION_PATH) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(fixtureAttestationBody()));
                return;
            }
            res.writeHead(404); res.end('{}');
        });
        try {
            const r = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r.status, 0, r.text);
            assert.strictEqual(r.json.version, 'depstruct-provenance/1');
            assert.strictEqual(r.json.counts.checked, 1);
            assert.strictEqual(r.json.counts.failed, 0);
            assert.deepStrictEqual(r.json.findings, []);
            assert.match(r.json._census.legend, /full Sigstore trust root\/Rekor inclusion chain not verified/);
            const human = await runAsync(dir, ['--provenance-check'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(human.status, 0, human.text);
            assert.match(human.text, /DEP PROVENANCE PASS/);
            assert.match(human.text, /integrity-bound attestation/);
            assert.match(human.text, /full Sigstore trust chain not verified/);
        } finally {
            server.close();
        }
    });

    await pinAsync('V2 provenance check fails missing attestation, signature and license mismatch', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        const noAtt = packument();
        delete noAtt.versions['1.2.3'].dist.attestations;
        const noSig = packument();
        delete noSig.versions['1.2.3'].dist.signatures;
        const wrongLic = packument({ license: 'Apache-2.0' });
        wrongLic.versions['1.2.3'].license = 'Apache-2.0';
        let mode = 'att';
        const { server, url } = await withRegistry((req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(mode === 'att' ? noAtt : mode === 'sig' ? noSig : wrongLic));
        });
        try {
            mode = 'att';
            const r1 = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r1.status, 1, r1.text);
            assert.ok(r1.json.findings.some((f) => f.id === 'provenance:attestation'));
            mode = 'sig';
            const r2 = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r2.status, 1, r2.text);
            assert.ok(r2.json.findings.some((f) => f.id === 'provenance:signature'));
            mode = 'lic';
            const r3 = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r3.status, 1, r3.text);
            assert.ok(r3.json.findings.some((f) => f.id === 'provenance:license'));
            const human = await runAsync(dir, ['--provenance-check'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(human.status, 1, human.text);
            assert.match(human.text, /DEP PROVENANCE FAILED/);
        } finally {
            server.close();
        }
    });

    await pinAsync('V2b a mismatch in the fetched bundle fails, and a bundle fetch fault is exit 2', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        let mode = 'digest';
        const { server, url } = await withRegistry((req, res) => {
            if (req.url === '/fixture-new-dep') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(packument()));
                return;
            }
            if (req.url === ATTESTATION_PATH) {
                if (mode === 'fetch-fault') {
                    res.writeHead(503, { 'content-type': 'application/json' });
                    res.end('{}');
                    return;
                }
                const bundle = mode === 'digest'
                    ? makeBundle({ statement: fixtureStatement({ digest: '11'.repeat(32) }) })
                    : makeBundle({ badSignature: true });
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(fixtureAttestationBody(bundle)));
                return;
            }
            res.writeHead(404); res.end('{}');
        });
        try {
            mode = 'digest';
            const r1 = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r1.status, 1, r1.text);
            assert.ok(r1.json.findings.some((f) => f.id === 'provenance:subject'));
            mode = 'sig';
            const r2 = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r2.status, 1, r2.text);
            assert.ok(r2.json.findings.some((f) => f.id === 'provenance:bundle-signature'));
            mode = 'fetch-fault';
            const r3 = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r3.status, 2, r3.text);
            assert.ok(r3.json.findings.some((f) => f.id === 'provenance:registry' && /attestation bundle lookup failed/.test(f.message)));
        } finally {
            server.close();
        }
    });

    await pinAsync('V3 a registry fault is exit 2, never a clean bill', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        const { server, url } = await withRegistry((req, res) => { res.writeHead(404); res.end('{}'); });
        try {
            const r = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(r.status, 2, r.text);
            assert.ok(r.json.findings.some((f) => f.id === 'provenance:registry'));
            const human = await runAsync(dir, ['--provenance-check'], { VANT_DEPSTRUCT_REGISTRY: url });
            assert.strictEqual(human.status, 2, human.text);
            assert.match(human.text, /tool fault, not a clean bill/);
        } finally {
            server.close();
        }
        const dead = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: 'http://127.0.0.1:1' });
        assert.strictEqual(dead.status, 2, dead.text);
    });

    await pinAsync('V4 zero post-baseline deps exits 0 with no registry call', async () => {
        const r = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: 'http://127.0.0.1:1' });
        assert.strictEqual(r.status, 0, r.text);
        assert.strictEqual(r.json.counts.checked, 0);
        assert.deepStrictEqual(r.json.findings, []);
        const human = await runAsync(zeroDepTree(), ['--provenance-check'], { VANT_DEPSTRUCT_REGISTRY: 'http://127.0.0.1:1' });
        assert.strictEqual(human.status, 0, human.text);
        assert.match(human.text, /no registry call was needed/);
    });

    pin('V5 --provenance-check refuses a mixed lane', () => {
        const r = runLive(['--provenance-check', '--require-new']);
        assert.strictEqual(r.status, 2, r.text);
        assert.match(r.text, /is its own lane/);
    });

    await pinAsync('V6 pinned trust root passes a valid chain, rejects self-signed, and root file faults exit 2', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        let mode = 'chain';
        const { server, url } = await withRegistry((req, res) => {
            if (req.url === '/fixture-new-dep') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(packument()));
                return;
            }
            if (req.url === ATTESTATION_PATH) {
                const body = mode === 'chain'
                    ? fixtureAttestationBody(makeChainBundle())
                    : fixtureAttestationBody(makeBundle({ tlogEntries: pinnedTlogs() }));
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(body));
                return;
            }
            res.writeHead(404); res.end('{}');
        });
        const pinnedEnv = { VANT_DEPSTRUCT_REGISTRY: url, VANT_DEPSTRUCT_TRUST_ROOT: TRUST_ROOT_FIXTURE_PATH };
        try {
            const jsonPass = await runAsync(dir, ['--provenance-check', '--json'], pinnedEnv);
            assert.strictEqual(jsonPass.status, 0, jsonPass.text);
            assert.strictEqual(jsonPass.json.counts.failed, 0);
            assert.deepStrictEqual(jsonPass.json.findings, []);
            assert.match(jsonPass.json._census.legend, /pinned Fulcio certificate chain against VANT_DEPSTRUCT_TRUST_ROOT root fingerprint/);
            assert.match(jsonPass.json._census.legend, /Rekor inclusion proof and signed checkpoint against the pinned tlog public key/);
            assert.match(jsonPass.json._census.legend, /well-shaped dist\.signatures \(registry keys unverified\)/);
            assert.match(jsonPass.json._census.legend, /TUF update framework not verified/);
            const humanPass = await runAsync(dir, ['--provenance-check'], pinnedEnv);
            assert.strictEqual(humanPass.status, 0, humanPass.text);
            assert.match(humanPass.text, /trust root: pinned Fulcio chain \+ Rekor inclusion\/checkpoint verified/);
            assert.match(humanPass.text, /pinned Fulcio chain \+ pinned tlog logId \+ Rekor inclusion proof\/signed checkpoint \+ well-shaped registry signatures \(registry keys unverified\) \+ license; TUF update framework not verified/);
            mode = 'self-signed';
            const refused = await runAsync(dir, ['--provenance-check', '--json'], pinnedEnv);
            assert.strictEqual(refused.status, 1, refused.text);
            assert.ok(refused.json.findings.some((f) => f.id === 'provenance:bundle-certificate' && /untrusted self-signed root/.test(f.message)));
        } finally {
            server.close();
        }
        const malformed = writeTempTrustRoot('{"certificateAuthorities":[]}');
        const bad = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_TRUST_ROOT: malformed });
        assert.strictEqual(bad.status, 2, bad.text);
        assert.match(bad.text, /trust root has no certificateAuthorities array/);
        const missing = path.join(path.dirname(malformed), 'missing-trusted-root.json');
        const absent = await runAsync(dir, ['--provenance-check', '--json'], { VANT_DEPSTRUCT_TRUST_ROOT: missing });
        assert.strictEqual(absent.status, 2, absent.text);
        assert.match(absent.text, /not readable/);
        const zeroDepsBad = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], { VANT_DEPSTRUCT_TRUST_ROOT: malformed, VANT_DEPSTRUCT_REGISTRY: 'http://127.0.0.1:1' });
        assert.strictEqual(zeroDepsBad.status, 2, zeroDepsBad.text);
        const zeroDepsGood = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], { VANT_DEPSTRUCT_TRUST_ROOT: TRUST_ROOT_FIXTURE_PATH, VANT_DEPSTRUCT_REGISTRY: 'http://127.0.0.1:1' });
        assert.strictEqual(zeroDepsGood.status, 0, zeroDepsGood.text);
        assert.strictEqual(zeroDepsGood.json.counts.checked, 0);
    });

    await pinAsync('V7 pinned registry signatures verify via env and trust-root metadata; tamper and wrong key fail', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        let mode = 'ok';
        const { server, url } = await withRegistry((req, res) => {
            if (req.url === '/fixture-new-dep') {
                const p = registryPackument();
                if (mode === 'tampered') {
                    p.versions['1.2.3'].dist.integrity = 'sha512-' + Buffer.alloc(64, 9).toString('base64');
                } else if (mode === 'wrongkey') {
                    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
                    p.versions['1.2.3'].dist.signatures = [registrySig('fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, pair.privateKey)];
                } else if (mode === 'rotated') {
                    p.versions['1.2.3'].dist.signatures = [registrySig('fixture-new-dep', '1.2.3', FIXTURE_INTEGRITY, ROTATION_PAIR.privateKey, 'SHA256:next')];
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(p));
                return;
            }
            if (req.url === ATTESTATION_PATH) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(fixtureAttestationBody(makeChainBundle())));
                return;
            }
            res.writeHead(404); res.end('{}');
        });
        const env = {
            VANT_DEPSTRUCT_REGISTRY: url,
            VANT_DEPSTRUCT_TRUST_ROOT: TRUST_ROOT_FIXTURE_PATH,
            VANT_DEPSTRUCT_REGISTRY_KEYS: JSON.stringify({ [REG_KEYID]: REG_PUB_PEM }),
        };
        try {
            const pass = await runAsync(dir, ['--provenance-check', '--json'], env);
            assert.strictEqual(pass.status, 0, pass.text);
            assert.match(pass.json._census.legend, /pinned registry integrity signatures/);
            const human = await runAsync(dir, ['--provenance-check'], env);
            assert.strictEqual(human.status, 0, human.text);
            assert.match(human.text, /pinned registry integrity signatures verified/);

            mode = 'tampered';
            const tampered = await runAsync(dir, ['--provenance-check', '--json'], env);
            assert.strictEqual(tampered.status, 1, tampered.text);
            assert.ok(tampered.json.findings.some((f) => f.id === 'provenance:signature'), tampered.text);
            mode = 'wrongkey';
            const wrong = await runAsync(dir, ['--provenance-check', '--json'], env);
            assert.strictEqual(wrong.status, 1, wrong.text);
            assert.ok(wrong.json.findings.some((f) => f.id === 'provenance:signature' && /did not verify/.test(f.message)), wrong.text);

            mode = 'ok';
            const metaRoot = writeTempTrustRoot({ ...TRUST_ROOT_FIXTURE, registryKeys: { [REG_KEYID]: REG_PUB_DER_B64 } });
            const metaOnly = await runAsync(dir, ['--provenance-check', '--json'], {
                VANT_DEPSTRUCT_REGISTRY: url,
                VANT_DEPSTRUCT_TRUST_ROOT: metaRoot,
            });
            assert.strictEqual(metaOnly.status, 0, metaOnly.text);
            assert.match(metaOnly.json._census.legend, /pinned registry integrity signatures/);

            mode = 'rotated';
            const rotationEnv = {
                ...env,
                VANT_DEPSTRUCT_REGISTRY_KEYS: JSON.stringify({
                    [REG_KEYID]: REG_PUB_PEM,
                    'SHA256:next': ROTATION_PAIR.publicKey.export({ type: 'spki', format: 'pem' }),
                }),
            };
            const rotated = await runAsync(dir, ['--provenance-check', '--json'], rotationEnv);
            assert.strictEqual(rotated.status, 0, rotated.text);
        } finally {
            server.close();
        }
    });

    await pinAsync('V8 malformed or partial rollover/keyring inputs exit 2; staged rollover verifies old and new roots', async () => {
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        let mode = 'old';
        const { server, url } = await withRegistry((req, res) => {
            if (req.url === '/fixture-new-dep') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(registryPackument()));
                return;
            }
            if (req.url === ATTESTATION_PATH) {
                const body = mode === 'old'
                    ? fixtureAttestationBody(makeChainBundle())
                    : fixtureAttestationBody(makeBundle({ tlogEntries: pinnedTlogs() }));
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(body));
                return;
            }
            res.writeHead(404); res.end('{}');
        });
        const baseEnv = { VANT_DEPSTRUCT_REGISTRY: url };
        try {
            for (const badEnv of [
                { ...baseEnv, VANT_DEPSTRUCT_REGISTRY_KEYS: '' },
                { ...baseEnv, VANT_DEPSTRUCT_REGISTRY_KEYS: '{bad' },
                { ...baseEnv, VANT_DEPSTRUCT_REGISTRY_KEYS: '{}' },
                { ...baseEnv, VANT_DEPSTRUCT_REGISTRY_KEYS: JSON.stringify({ k: 'bad' }) },
                { ...baseEnv, VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS: TRUST_ROOT_FIXTURE_PATH },
                { ...baseEnv, VANT_DEPSTRUCT_TRUST_ROOT: TRUST_ROOT_FIXTURE_PATH, VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS: '' },
            ]) {
                const r = await runAsync(dir, ['--provenance-check', '--json'], badEnv);
                assert.strictEqual(r.status, 2, r.text);
                assert.match(r.text, /tool fault, not a clean bill/);
            }
            const badPrev = writeTempTrustRoot('{bad');
            const prevBad = await runAsync(dir, ['--provenance-check', '--json'], {
                ...baseEnv,
                VANT_DEPSTRUCT_TRUST_ROOT: NEXT_TRUST_ROOT_PATH,
                VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS: badPrev,
            });
            assert.strictEqual(prevBad.status, 2, prevBad.text);

            const rollEnv = {
                ...baseEnv,
                VANT_DEPSTRUCT_TRUST_ROOT: NEXT_TRUST_ROOT_PATH,
                VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS: TRUST_ROOT_FIXTURE_PATH,
            };
            const oldPass = await runAsync(dir, ['--provenance-check', '--json'], rollEnv);
            assert.strictEqual(oldPass.status, 0, oldPass.text);
            assert.match(oldPass.json._census.legend, /current \+ previous staged rollover/);
            const oldHuman = await runAsync(dir, ['--provenance-check'], rollEnv);
            assert.strictEqual(oldHuman.status, 0, oldHuman.text);
            assert.match(oldHuman.text, /current \+ previous rollover/);

            mode = 'next';
            const nextPass = await runAsync(dir, ['--provenance-check', '--json'], rollEnv);
            assert.strictEqual(nextPass.status, 0, nextPass.text);

            mode = 'old';
            const nextOnly = await runAsync(dir, ['--provenance-check', '--json'], {
                ...baseEnv,
                VANT_DEPSTRUCT_TRUST_ROOT: NEXT_TRUST_ROOT_PATH,
            });
            assert.strictEqual(nextOnly.status, 1, nextOnly.text);
            assert.ok(nextOnly.json.findings.some((f) => f.id === 'provenance:bundle-certificate'), nextOnly.text);

            const expiredPrevObj = JSON.parse(JSON.stringify(TRUST_ROOT_FIXTURE));
            expiredPrevObj.certificateAuthorities[0].validFor = { start: '2020-01-01T00:00:00Z', end: '2025-01-01T00:00:00Z' };
            expiredPrevObj.tlogs[0].publicKey.validFor = { start: '2020-01-01T00:00:00Z', end: '2025-01-01T00:00:00Z' };
            const expiredPrevFile = writeTempTrustRoot(expiredPrevObj);
            const expiredRun = await runAsync(dir, ['--provenance-check', '--json'], {
                ...baseEnv,
                VANT_DEPSTRUCT_TRUST_ROOT: NEXT_TRUST_ROOT_PATH,
                VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS: expiredPrevFile,
            });
            assert.strictEqual(expiredRun.status, 1, expiredRun.text);
            assert.ok(expiredRun.json.findings.some((f) => /validFor window/.test(f.message)), expiredRun.text);
        } finally {
            server.close();
        }
    });

    await pinAsync('V9 pinned TUF root metadata verifies threshold/rollover, labels residual and fails closed', async () => {
        const dead = 'http://127.0.0.1:1';
        const tufEnv = { VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_ROOT: TUF_ROOT_FIXTURE_PATH };
        const pass = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], tufEnv);
        assert.strictEqual(pass.status, 0, pass.text);
        assert.match(pass.json._census.legend, /TUF root metadata threshold verified/);
        assert.match(pass.json._census.legend, /remote TUF update metadata, persisted rollback state and publisher-signed provenance not verified/);
        assert.doesNotMatch(pass.json._census.legend, /TUF update framework not verified/);
        const human = await runAsync(zeroDepTree(), ['--provenance-check'], tufEnv);
        assert.strictEqual(human.status, 0, human.text);
        assert.match(human.text, /TUF root metadata threshold verified/);

        const roll = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_ROOT: NEXT_TUF_ROOT_PATH, VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS: TUF_ROOT_FIXTURE_PATH });
        assert.strictEqual(roll.status, 0, roll.text);
        assert.match(roll.json._census.legend, /TUF root metadata threshold \+ explicit current\/previous rollover verified/);
        assert.match(roll.json._census.legend, /remote TUF update metadata/);

        // Expiry is a verification failure (exit 1), printed in both modes.
        const expired = await runAsync(zeroDepTree(), ['--provenance-check', '--json', '--now', '2036-01-01'], tufEnv);
        assert.strictEqual(expired.status, 1, expired.text);
        assert.ok(expired.json.findings.some((f) => f.id === 'provenance:tuf-root' && /expired/.test(f.message)), expired.text);
        const expiredHuman = await runAsync(zeroDepTree(), ['--provenance-check', '--now', '2036-01-01'], tufEnv);
        assert.strictEqual(expiredHuman.status, 1, expiredHuman.text);
        assert.match(expiredHuman.text, /provenance:tuf-root: TUF root v1 expired/);
        assert.match(expiredHuman.text, /DEP PROVENANCE FAILED/);

        // Rollback (equal version) is a verification failure (exit 1).
        const rollback = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], {
            VANT_DEPSTRUCT_REGISTRY: dead, VANT_DEPSTRUCT_TUF_ROOT: NEXT_TUF_ROOT_PATH, VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS: NEXT_TUF_ROOT_PATH,
        });
        assert.strictEqual(rollback.status, 1, rollback.text);
        assert.ok(rollback.json.findings.some((f) => f.id === 'provenance:tuf-root' && /rollback refused/.test(f.message)), rollback.text);

        // Malformed/missing/partial inputs are tool faults (exit 2).
        const malformed = writeTempTufRoot('{"signed":{}}');
        for (const badEnv of [
            { VANT_DEPSTRUCT_TUF_ROOT: malformed },
            { VANT_DEPSTRUCT_TUF_ROOT: path.join(path.dirname(malformed), 'missing-tuf-root.json') },
            { VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS: TUF_ROOT_FIXTURE_PATH },
            { VANT_DEPSTRUCT_TUF_ROOT: TUF_ROOT_FIXTURE_PATH, VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS: '' },
        ]) {
            const r = await runAsync(zeroDepTree(), ['--provenance-check', '--json'], { VANT_DEPSTRUCT_REGISTRY: dead, ...badEnv });
            assert.strictEqual(r.status, 2, r.text);
            assert.match(r.text, /tool fault, not a clean bill/);
        }

        // With a real post-baseline dep, a valid TUF root passes and an expired
        // one fails the run even when the dependency itself verified.
        const dir = tempTree(rowLiteral(provRow));
        candidateManifest(dir);
        const { server, url } = await withRegistry((req, res) => {
            if (req.url === '/fixture-new-dep') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(registryPackument()));
                return;
            }
            if (req.url === ATTESTATION_PATH) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(fixtureAttestationBody()));
                return;
            }
            res.writeHead(404); res.end('{}');
        });
        const depEnv = { VANT_DEPSTRUCT_REGISTRY: url, VANT_DEPSTRUCT_TUF_ROOT: TUF_ROOT_FIXTURE_PATH };
        try {
            const depPass = await runAsync(dir, ['--provenance-check', '--json'], depEnv);
            assert.strictEqual(depPass.status, 0, depPass.text);
            assert.strictEqual(depPass.json.counts.checked, 1);
            assert.strictEqual(depPass.json.counts.failed, 0);
            assert.match(depPass.json._census.legend, /TUF root metadata threshold verified/);
            const depExpired = await runAsync(dir, ['--provenance-check', '--json', '--now', '2036-01-01'], depEnv);
            assert.strictEqual(depExpired.status, 1, depExpired.text);
            assert.strictEqual(depExpired.json.counts.checked, 1);
            assert.ok(depExpired.json.findings.some((f) => f.id === 'provenance:tuf-root' && /expired/.test(f.message)), depExpired.text);
        } finally {
            server.close();
        }
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exitCode = results.failed ? 1 : 0;
}

main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exitCode = 1; });
