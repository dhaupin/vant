# Security policy

## Reporting a vulnerability

Report a suspected vulnerability privately through GitHub Security Advisories
on `dhaupin/vant` (Security → Advisories → Report a vulnerability). Do not open
a public issue for an unpatched weakness.

## Release provenance

Every release lane cut publishes provenance for the npm tarball. The identity
that signs it is this repository's release workflow:

```text
https://github.com/dhaupin/vant/.github/workflows/release.yml
```

A tag cut carries the ref suffix, for example:

```text
https://github.com/dhaupin/vant/.github/workflows/release.yml@refs/tags/v0.8.6
```

The release also carries three files beside the tarball:

- `vant-os-<version>.tgz.provenance.json` — SLSA build provenance.
- `vant-os-<version>.tgz.sbom.json` — CycloneDX SBOM.
- `vant-os-<version>.tgz.sigstore.json` — cosign blob bundle.

Verify a downloaded artifact with one command; see
[docs/security/verify.md](docs/security/verify.md). A tampered tarball, a
mismatched SBOM, or a certificate from another workflow exits non-zero.

The offline check covers digests and the certificate identity. Signature
mathematics and the Rekor inclusion proof need the Sigstore trust root:

```sh
cosign verify-blob \
  --certificate-identity-regexp 'https://github.com/dhaupin/vant/.github/workflows/release.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --bundle vant-os-0.8.6.tgz.sigstore.json \
  vant-os-0.8.6.tgz
```

## Container image provenance

The Docker image is signed and attested by digest, never by tag. The identity
that signs it is this repository's docker workflow:

```text
https://github.com/dhaupin/vant/.github/workflows/docker.yml
```

A pushed image carries a keyless cosign signature, a cosign SLSA attestation,
and a GitHub SLSA attestation. Verify the digest you pull:

```sh
DIGEST=$(docker image inspect --format '{{index .RepoDigests 0}}' dhaupin/vant:latest)
cosign verify "$DIGEST" \
  --certificate-identity-regexp 'https://github.com/dhaupin/vant/.github/workflows/docker.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
cosign verify-attestation "$DIGEST" --type slsaprovenance \
  --certificate-identity-regexp 'https://github.com/dhaupin/vant/.github/workflows/docker.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

The GitHub attestation is read with `gh attestation verify oci://"$DIGEST" --repo dhaupin/vant`.
A tag that does not resolve to a signed digest is not a release; the docker
workflow refuses the job when the signature cannot be verified.
