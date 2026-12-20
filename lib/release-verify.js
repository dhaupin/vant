/**
 * Release provenance verification (vant#539) — `vant.release-verify/1`
 *
 * THE GAP: a release was "trust the npm account". CI published bytes and
 * nothing tied the bytes a consumer holds to this repository's workflow.
 * `npm publish --provenance` mints an attestation, but no consumer-side
 * verifier existed, and the release lane had no gate that refused a cut
 * without provenance.
 *
 * THIS MODULE: four offline checks over three real files plus the artifact.
 *
 *   1. artifact     the tarball's sha512/sha256, computed here.
 *   2. provenance   a subject digest in the in-toto statement (or the DSSE
 *                   envelope a Sigstore bundle carries) equals the artifact.
 *   3. sbom         at least one declared checksum equals the artifact.
 *   4. identity     the cosign bundle carries an X.509 certificate whose
 *                   URI SAN names this repository's release workflow.
 *
 * WHAT IS NOT CHECKED, NAMED: the signature mathematics and the Rekor
 * inclusion proof. Those need the Sigstore trust root and network, and a
 * verifier that pretends to check them offline would be worse than one that
 * says what it did. `vant verify` is the digest/identity gate; `cosign
 * verify-blob` with the published trust root is the signature gate, and the
 * docs show both. The certificate SAN is read from the DER bytes here, not
 * from a caller-supplied string, so the identity check is a real parse.
 *
 * Pure over its inputs: reads the named files, opens no sockets.
 */

'use strict';

const crypto = require('crypto');
const primitives = require('./primitives');
const path = require('path');
const hashlib = require('./hash');

const SCHEMA = 'vant.release-verify/1';
const CODE = 'E_RELEASE_VERIFY';
const DEFAULT_IDENTITY = 'https://github.com/dhaupin/vant/.github/workflows/release.yml';

function _read(file, label) {
    try {
        return primitives.readFileSync(file);
    } catch (e) {
        const err = new Error(label + ' is unreadable: ' + file + ' (' + e.code + ')');
        err.code = CODE;
        throw err;
    }
}

function _json(file, label) {
    try {
        return JSON.parse(_read(file, label).toString('utf8'));
    } catch (e) {
        if (e.code === CODE) throw e;
        const err = new Error(label + ' is not JSON: ' + file + ' (' + e.message + ')');
        err.code = CODE;
        throw err;
    }
}

/** Both digests, so a statement may declare either algorithm. */
function digestFile(file) {
    const bytes = _read(file, 'artifact');
    return {
        sha512: crypto.createHash('sha512').update(bytes).digest('hex'),
        sha256: hashlib.sha256(bytes),
        size: bytes.length
    };
}

/**
 * Normalize a digest a manifest declares: "sha512-<b64>" (npm integrity),
 * "sha512:<hex>", a bare hex string, or {sha512: ...}.
 */
function normalizeDigest(value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const alg of ['sha512', 'sha256']) {
            if (typeof value[alg] === 'string') return normalizeDigest(value[alg]);
        }
        return null;
    }
    if (typeof value !== 'string' || !value.trim()) return null;
    const raw = value.trim();
    const prefixed = /^sha(256|512)[-:](.+)$/i.exec(raw);
    const alg = prefixed ? 'sha' + prefixed[1] : null;
    const body = prefixed ? prefixed[2] : raw;
    if (/^[0-9a-f]+$/i.test(body)) return { alg, hex: body.toLowerCase() };
    try {
        const hex = Buffer.from(body, 'base64').toString('hex');
        return /^[0-9a-f]+$/i.test(hex) ? { alg, hex } : null;
    } catch (e) {
        return null;
    }
}

/** A bundle may wrap the statement in a DSSE envelope. */
function statementOf(doc) {
    if (!doc || typeof doc !== 'object') return null;
    const payload = doc.dsseEnvelope && doc.dsseEnvelope.payload;
    if (typeof payload === 'string' && payload) {
        try {
            return JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
        } catch (e) {
            return null;
        }
    }
    if (doc.statement && typeof doc.statement === 'object') return doc.statement;
    return doc;
}

function provenanceDigests(doc) {
    const statement = statementOf(doc);
    const subjects = statement && Array.isArray(statement.subject) ? statement.subject : [];
    const out = [];
    for (const subject of subjects) {
        const d = normalizeDigest(subject && subject.digest);
        if (d) out.push({ name: (subject && subject.name) || null, alg: d.alg, hex: d.hex });
    }
    return out;
}

/** Collect checksums a CycloneDX or SPDX SBOM declares. */
function sbomDigests(doc) {
    const out = [];
    const push = (value) => {
        const d = normalizeDigest(value);
        if (d) out.push(d);
    };
    if (!doc || typeof doc !== 'object') return out;
    const component = doc.metadata && doc.metadata.component;
    if (component) {
        if (Array.isArray(component.hashes)) for (const h of component.hashes) push(h && (h.content || h.value));
        push(component.digest);
    }
    if (Array.isArray(doc.subject)) for (const s of doc.subject) push(s && s.digest);
    if (Array.isArray(doc.packages)) {
        for (const p of doc.packages) {
            if (Array.isArray(p && p.checksums)) {
                for (const c of p.checksums) push(c && (c.checksumValue || c.value));
            }
        }
    }
    push(doc.artifactDigest);
    push(doc.digest);
    if (doc.artifact) push(doc.artifact.digest || doc.artifact.sha512 || doc.artifact);
    return out;
}

function bundleCertificate(bundle) {
    if (!bundle || typeof bundle !== 'object') return null;
    const pem = bundle.cert || bundle.certificate ||
        (Array.isArray(bundle.certChain) ? bundle.certChain[0] : null);
    try {
        if (typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE')) {
            return new crypto.X509Certificate(pem);
        }
        const material = bundle.verificationMaterial || {};
        const chain = material.x509CertificateChain && material.x509CertificateChain.certificates;
        const raw = (Array.isArray(chain) && chain[0] && chain[0].rawBytes) ||
            (material.certificate && material.certificate.rawBytes);
        if (typeof raw === 'string' && raw) {
            return new crypto.X509Certificate(Buffer.from(raw, 'base64'));
        }
    } catch (e) {
        return null;
    }
    return null;
}

function bundleIdentities(bundle) {
    const cert = bundleCertificate(bundle);
    if (!cert) return [];
    const san = String(cert.subjectAltName || '');
    return san.split(/,\s*/)
        .filter((part) => part.indexOf('URI:') === 0)
        .map((part) => part.slice(4));
}

function bundleHasSignature(bundle) {
    if (!bundle || typeof bundle !== 'object') return false;
    if (typeof bundle.base64Signature === 'string' && bundle.base64Signature) return true;
    const sig = bundle.messageSignature && bundle.messageSignature.signature;
    return typeof sig === 'string' && sig.length > 0;
}

function _identityMatches(uri, expected) {
    if (typeof uri !== 'string' || typeof expected !== 'string' || !expected) return false;
    if (uri === expected) return true;
    if (!uri.startsWith(expected)) return false;
    // Allow the ref suffix (@refs/tags/...), never a longer path that merely
    // shares the prefix (release.yml.evil does not match release.yml).
    const rest = uri.slice(expected.length);
    return rest.startsWith('@');
}

/**
 * Verify an artifact against a provenance statement, an SBOM, and a cosign
 * bundle. Throws only on an unreadable input; a check failure is data.
 *
 * @param {object} opts
 * @param {string} opts.artifact
 * @param {string} opts.provenance - in-toto statement or Sigstore bundle
 * @param {string} opts.sbom - CycloneDX or SPDX JSON
 * @param {string} opts.bundle - cosign bundle with a certificate
 * @param {string} [opts.identity] - expected workflow identity (prefix)
 * @returns {{schema:string, ok:boolean, artifact:string, identity:string,
 *            digest:object, checks:Array, errors:string[], offlineNote:string}}
 */
function verify(opts = {}) {
    const artifact = opts.artifact;
    if (!artifact) {
        const err = new Error('verify needs an artifact path');
        err.code = CODE;
        throw err;
    }
    const identity = opts.identity || DEFAULT_IDENTITY;
    const digest = digestFile(artifact);
    const checks = [];
    const errors = [];
    const add = (name, ok, detail) => {
        checks.push({ name, ok: Boolean(ok), detail });
        if (!ok) errors.push(detail);
    };

    // 1. Provenance subject digest.
    let provenance = null;
    try {
        provenance = _json(opts.provenance, 'provenance');
    } catch (e) {
        add('provenance', false, e.message);
    }
    if (provenance) {
        const subjects = provenanceDigests(provenance);
        if (subjects.length === 0) {
            add('provenance', false, 'the provenance statement declares no subject digest');
        } else {
            const match = subjects.find((s) =>
                (s.alg === 'sha256' || !s.alg) && s.hex === digest.sha256 ||
                (s.alg === 'sha512' || !s.alg) && s.hex === digest.sha512);
            add('provenance', Boolean(match),
                match
                    ? 'provenance subject ' + (match.name || '<unnamed>') + ' matches the artifact'
                    : 'provenance subject digest does not match the artifact (' +
                      subjects.map((s) => (s.alg || 'sha512') + ':' + s.hex.slice(0, 16) + '…').join(', ') + ')');
        }
    }

    // 2. SBOM digest agreement.
    let sbom = null;
    try {
        sbom = _json(opts.sbom, 'sbom');
    } catch (e) {
        add('sbom', false, e.message);
    }
    if (sbom) {
        const declared = sbomDigests(sbom);
        const match = declared.find((d) =>
            (d.alg === 'sha256' || !d.alg) && d.hex === digest.sha256 ||
            (d.alg === 'sha512' || !d.alg) && d.hex === digest.sha512);
        add('sbom', Boolean(match),
            match
                ? 'SBOM checksum agrees with the artifact'
                : 'SBOM declares no checksum that matches the artifact');
    }

    // 3. Cosign bundle presence + certificate identity (real X.509 parse).
    let bundle = null;
    try {
        bundle = _json(opts.bundle, 'bundle');
    } catch (e) {
        add('bundle', false, e.message);
    }
    if (bundle) {
        if (!bundleHasSignature(bundle)) {
            add('bundle', false, 'the cosign bundle carries no signature');
        } else {
            const uris = bundleIdentities(bundle);
            if (uris.length === 0) {
                add('bundle', false, 'the cosign bundle carries no certificate URI identity');
            } else {
                const match = uris.find((u) => _identityMatches(u, identity));
                add('bundle', Boolean(match),
                    match
                        ? 'certificate identity ' + match + ' matches ' + identity
                        : 'certificate identity ' + uris.join(', ') + ' does not match ' + identity);
            }
        }
    }

    return {
        schema: SCHEMA,
        ok: errors.length === 0,
        artifact: path.basename(artifact),
        identity,
        digest,
        checks,
        errors,
        offlineNote: 'digest and certificate-identity checks only; signature mathematics and the Rekor proof need cosign verify-blob with the Sigstore trust root (docs/security/verify.md)'
    };
}

module.exports = {
    SCHEMA,
    CODE,
    DEFAULT_IDENTITY,
    verify,
    digestFile,
    normalizeDigest,
    provenanceDigests,
    sbomDigests,
    bundleIdentities
};
