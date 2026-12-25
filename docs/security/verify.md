---
version: 0.8.6
permalink: /security/verify
layout: default
title: Verify a Release
nav_order: 142
description: Check a downloaded vant tarball against its SLSA provenance, SBOM and cosign certificate identity in one command.
---

{% raw %}

# Verify a release

The verify command reads four inputs: the tarball and three claims about it. Download them from the GitHub release for the version you run. The release also carries digest files; `vant verify` does not need them.

```sh
V=0.8.6
gh release download "v$V" --pattern 'vant-os-*'
```

Then run one command:

```sh
vant verify "vant-os-$V.tgz" \
  --provenance "vant-os-$V.tgz.provenance.json" \
  --sbom "vant-os-$V.tgz.sbom.json" \
  --bundle "vant-os-$V.tgz.sigstore.json"
```

`VERIFIED` and exit 0 mean every offline check passed. `REFUSED` and exit 1 name the check that failed. Exit 2 means a file was unreadable or the flags were wrong.

## What the command checks

| Check | What it proves |
| --- | --- |
| provenance | A subject digest in the SLSA statement equals the tarball's sha512 (or sha256). |
| sbom | A checksum in the CycloneDX SBOM equals the tarball. |
| bundle | The cosign bundle carries a signature field and a certificate whose URI SAN is this repository's release workflow. |

The certificate identity defaults to:

```text
https://github.com/dhaupin/vant/.github/workflows/release.yml
```

A tag cut appends the ref, for example `@refs/tags/v0.8.6`. Pin an exact cut with `--identity`:

```sh
vant verify "vant-os-$V.tgz" ... \
  --identity "https://github.com/dhaupin/vant/.github/workflows/release.yml@refs/tags/v$V"
```

## What the command does not check

`vant verify` reads digests and parses the certificate. It does not verify the signature mathematics or the Rekor inclusion proof: those need the Sigstore trust root and network. Run cosign for that gate:

```sh
cosign verify-blob \
  --certificate-identity-regexp 'https://github.com/dhaupin/vant/.github/workflows/release.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --bundle "vant-os-$V.tgz.sigstore.json" \
  "vant-os-$V.tgz"
```

Both commands must pass. The first catches a swapped tarball, a mismatched SBOM, or a bundle from another workflow without network. The second proves the signature and the transparency log.

## Test it with a tampered copy

```sh
cp "vant-os-$V.tgz" tampered.tgz
printf 'x' >> tampered.tgz
vant verify tampered.tgz \
  --provenance "vant-os-$V.tgz.provenance.json" \
  --sbom "vant-os-$V.tgz.sbom.json" \
  --bundle "vant-os-$V.tgz.sigstore.json"
```

The command prints `REFUSED (E_RELEASE_VERIFY)` and exits 1. `tests/release-provenance.test.js` pins that result with real files and a real X.509 certificate.

## Verify the container image

An image cannot be hashed offline like a tarball, so the image lane signs the
**digest** and you verify that digest. The identity is this repository's docker
workflow:

```text
https://github.com/dhaupin/vant/.github/workflows/docker.yml
```

Pull the tag, resolve its digest, and check the signature, the cosign SLSA
attestation and the GitHub attestation:

```sh
docker pull dhaupin/vant:0.8.6
DIGEST=$(docker image inspect --format '{{index .RepoDigests 0}}' dhaupin/vant:0.8.6)

cosign verify "$DIGEST" \
  --certificate-identity-regexp 'https://github.com/dhaupin/vant/.github/workflows/docker.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

cosign verify-attestation "$DIGEST" --type slsaprovenance \
  --certificate-identity-regexp 'https://github.com/dhaupin/vant/.github/workflows/docker.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

gh attestation verify "oci://$DIGEST" --repo dhaupin/vant
```

All three must pass. `cosign verify` returns the signing certificate and the
Rekor entry; `verify-attestation` returns the SLSA predicate that names this
workflow and commit; `gh attestation verify` checks GitHub's own copy.

The docker workflow signs after the push and then **verifies its own
signature** before the job can end. A push whose signature does not resolve is
a red job, not a silent unsigned release.

## Pinning a digest in your own deployment

A tag moves; a digest does not. After the checks above, deploy the digest, not
the tag:

```sh
docker pull "$DIGEST"
```

If the digest and the verified digest differ, stop.

{% endraw %}
