/**
 * Release provenance pins (vant#539).
 *
 * The rule: the verifier must PASS on the clean triple and FIRE on each
 * defect separately. The certificate is a real X.509 cert generated in the
 * test with a URI SAN, so the identity check parses DER bytes instead of
 * trusting a string the bundle claims.
 *
 * The docker-image half of vant#539 rides here too. Those pins are SHAPE
 * guards, stated honestly: they read .github/workflows/docker.yml and fail if
 * the signing lane disappears, but no pin can mint a real Sigstore signature
 * offline. The behavioural proof for them is the workflow's own final step,
 * which verifies its signature against Rekor and refuses the job otherwise.
 *
 * Run from the repo root:
 *   node tests/release-provenance.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const rv = require(path.join(ROOT, 'lib', 'release-verify.js'));
const BIN = path.join(ROOT, 'bin', 'verify.js');
const WORKFLOW = 'https://github.com/dhaupin/vant/.github/workflows/release.yml';

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed += 1;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function tmpdir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-verify-'));
}

function makeCert(dir, uri) {
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    const der = path.join(dir, 'cert.der');
    execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', key, '-out', cert, '-days', '2',
        '-subj', '/CN=sigstore',
        '-addext', 'subjectAltName=URI:' + uri
    ], { stdio: 'ignore', timeout: 60000 });
    execFileSync('openssl', ['x509', '-in', cert, '-outform', 'DER', '-out', der], { stdio: 'ignore', timeout: 60000 });
    return fs.readFileSync(der).toString('base64');
}

function fixture(dir, opts = {}) {
    const artifact = path.join(dir, 'vant-os-0.8.6.tgz');
    fs.writeFileSync(artifact, opts.bytes || Buffer.from('release bytes for vant#539\n'));
    const digest = crypto.createHash('sha512').update(fs.readFileSync(artifact)).digest('hex');

    const provenance = path.join(dir, 'provenance.json');
    const statement = {
        _type: 'https://in-toto.io/Statement/v0.1',
        subject: [{ name: 'vant-os-0.8.6.tgz', digest: { sha512: opts.provenanceDigest || digest } }],
        predicateType: 'https://slsa.dev/provenance/v0.2',
        predicate: { buildType: 'https://github.com/dhaupin/vant/.github/workflows/release.yml' }
    };
    fs.writeFileSync(provenance, JSON.stringify(statement));

    const sbom = path.join(dir, 'sbom.cdx.json');
    fs.writeFileSync(sbom, JSON.stringify({
        bomFormat: 'CycloneDX',
        specVersion: '1.5',
        metadata: {
            component: {
                name: 'vant-os',
                version: '0.8.6',
                hashes: [{ alg: 'SHA-512', content: opts.sbomDigest || digest }]
            }
        }
    }));

    const rawBytes = makeCert(dir, opts.identity || WORKFLOW + '@refs/tags/v0.8.6');
    const bundle = path.join(dir, 'bundle.json');
    fs.writeFileSync(bundle, JSON.stringify({
        mediaType: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
        messageSignature: { signature: Buffer.from('signature-placeholder').toString('base64') },
        verificationMaterial: {
            x509CertificateChain: { certificates: [{ rawBytes }] }
        }
    }));
    return { artifact, provenance, sbom, bundle, digest };
}

const passed_with_openssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore', timeout: 60000 }); return true; } catch (e) { return false; } })();

if (!passed_with_openssl) {
    console.log('  \u2717 openssl is missing, so a real certificate cannot be made');
    console.log('=== release provenance: 0 passed, 1 failed ===');
    process.exit(1);
}

pin('a clean artifact, provenance, SBOM and certificate verify', () => {
    const dir = tmpdir();
    const f = fixture(dir);
    const r = rv.verify(f);
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
    assert.strictEqual(r.checks.length, 3);
    assert.ok(r.checks.every((c) => c.ok));
});

pin('a tampered tarball fails on the provenance subject digest', () => {
    const dir = tmpdir();
    const f = fixture(dir);
    fs.appendFileSync(f.artifact, Buffer.from('tampered'));
    const r = rv.verify(f);
    assert.strictEqual(r.ok, false);
    assert.ok(r.errors.some((e) => /provenance subject digest does not match/.test(e)), JSON.stringify(r.errors));
});

pin('an SBOM checksum that disagrees fails', () => {
    const dir = tmpdir();
    const f = fixture(dir, { sbomDigest: 'a'.repeat(128) });
    const r = rv.verify(f);
    assert.strictEqual(r.ok, false);
    assert.ok(r.errors.some((e) => /SBOM declares no checksum/.test(e)), JSON.stringify(r.errors));
});

pin('a certificate from another workflow fails the identity check', () => {
    const dir = tmpdir();
    const f = fixture(dir, { identity: 'https://github.com/evil/fork/.github/workflows/release.yml@refs/tags/v0.8.6' });
    const r = rv.verify(f);
    assert.strictEqual(r.ok, false);
    assert.ok(r.errors.some((e) => /certificate identity .* does not match/.test(e)), JSON.stringify(r.errors));
});

pin('a bundle with no certificate fails closed', () => {
    const dir = tmpdir();
    const f = fixture(dir);
    fs.writeFileSync(f.bundle, JSON.stringify({
        mediaType: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
        messageSignature: { signature: 'AAAA' }
    }));
    const r = rv.verify(f);
    assert.strictEqual(r.ok, false);
    assert.ok(r.errors.some((e) => /no certificate URI identity/.test(e)), JSON.stringify(r.errors));
});

pin('a provenance DSSE envelope is accepted (base64 payload)', () => {
    const dir = tmpdir();
    const f = fixture(dir);
    const statement = JSON.parse(fs.readFileSync(f.provenance, 'utf8'));
    fs.writeFileSync(f.provenance, JSON.stringify({
        mediaType: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
        dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64'), signatures: [] }
    }));
    const r = rv.verify(f);
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
});

pin('the CLI exits 1 on a tampered tarball and 0 on a clean one', () => {
    const dir = tmpdir();
    const f = fixture(dir);
    const args = ['--provenance', f.provenance, '--sbom', f.sbom, '--bundle', f.bundle];
    const clean = spawnSync(process.execPath, [BIN, f.artifact, ...args], { encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(clean.status, 0, clean.stdout + clean.stderr);
    assert.ok(/VERIFIED/.test(clean.stdout));
    fs.appendFileSync(f.artifact, Buffer.from('tampered'));
    const bad = spawnSync(process.execPath, [BIN, f.artifact, ...args], { encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
    assert.ok(/REFUSED \(E_RELEASE_VERIFY\)/.test(bad.stderr + bad.stdout));
});

// --- the container image lane (vant#539) ---------------------------------

const DOCKER_WF = path.join(ROOT, '.github', 'workflows', 'docker.yml');
const dockerWf = fs.readFileSync(DOCKER_WF, 'utf8');

function dockerStep(name) {
    const start = dockerWf.indexOf('- name: ' + name);
    assert.notStrictEqual(start, -1, 'docker.yml has no "' + name + '" step');
    const next = dockerWf.indexOf('\n      - name:', start + 10);
    return dockerWf.slice(start, next > -1 ? next : undefined);
}

pin('the build job may mint an OIDC token and write an attestation', () => {
    const job = dockerWf.slice(dockerWf.indexOf('\n  build:'));
    const perms = job.slice(0, job.indexOf('steps:'));
    assert.ok(/id-token: write/.test(perms), 'the build job needs id-token: write for keyless cosign');
    assert.ok(/attestations: write/.test(perms), 'the build job needs attestations: write for the GitHub SLSA attestation');
});

pin('the pushed image digest is resolved from the registry, not from a tag', () => {
    const step = dockerStep('Push to Hub');
    assert.ok(/RepoDigests/.test(step), 'the push step must read the registry digest (RepoDigests)');
    assert.ok(/\^sha256:\[0-9a-f\]\{64\}\$/.test(step), 'a tag without a sha256 digest must refuse the job');
    assert.ok(/echo "digest=\$DIGEST" >> "\$GITHUB_OUTPUT"/.test(step), 'the digest must leave the step as an output');
});

pin('cosign signs and attests the digest with an SLSA predicate', () => {
    const step = dockerStep('cosign sign + attest the image digest');
    assert.ok(/cosign sign --yes "\$IMAGE_REF"/.test(step), 'cosign sign must run on the digest ref');
    assert.ok(/cosign attest --yes --predicate "\$PREDICATE" --type slsaprovenance "\$IMAGE_REF"/.test(step),
        'cosign attest must carry the SLSA predicate over the digest');
    assert.ok(/IMAGE_REF: dhaupin\/vant@\$\{\{ steps\.push\.outputs\.digest \}\}/.test(step),
        'the signed subject must be dhaupin/vant@<digest> from the push step output');
});

pin('the GitHub SLSA attestation names the image digest', () => {
    const step = dockerStep('SLSA build provenance (GitHub attestations)');
    assert.ok(/actions\/attest-build-provenance@[0-9a-f]{40}/.test(step), 'the attestation action must stay commit-pinned');
    assert.ok(/subject-name: dhaupin\/vant/.test(step), 'the attestation subject must be the image name');
    assert.ok(/subject-digest: \$\{\{ steps\.push\.outputs\.digest \}\}/.test(step), 'the attestation subject must be the pushed digest');
});

pin('an unsigned or unverifiable push refuses the job', () => {
    const step = dockerStep('the signature must resolve (an unsigned push refuses the job)');
    assert.ok(/cosign verify "\$IMAGE_REF"/.test(step), 'the job must verify its own signature');
    assert.ok(/--certificate-identity-regexp "\^\$IDENTITY"/.test(step), 'the identity must be the docker workflow, anchored');
    assert.ok(/token\.actions\.githubusercontent\.com/.test(step), 'the OIDC issuer must be the Actions issuer');
    assert.ok(/seq 1 12/.test(step), 'the Rekor lag poll must be bounded');
    assert.ok(/::error title=Unsigned image::/.test(step) && /exit 1/.test(step), 'past the budget the job must fail by name');
});

pin('no run block interpolates a GitHub expression (injection rule)', () => {
    const bad = [];
    for (const block of dockerWf.split(/\n\s+(?:-\s+)?run:\s*/).slice(1)) {
        const body = block.split(/\n\s+- name:/)[0];
        if (/\$\{\{/.test(body)) bad.push(body.slice(0, 40));
    }
    assert.deepStrictEqual(bad, [], 'context values must reach shell through env: ' + bad.join(' | '));
});

console.log('=== release provenance: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed ? 1 : 0);
