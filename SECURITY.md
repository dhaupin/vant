# Security policy

## Reporting a vulnerability

Report a suspected vulnerability privately through GitHub Security Advisories
on `dhaupin/vant` (Security → Advisories → Report a vulnerability). Do not open
a public issue for an unpatched weakness. The full policy, scope and the
severity ladder live in [.github/SECURITY.md](.github/SECURITY.md); this page is
the short entry point.

## Tracking intake

Every report gets one row and one id the day it arrives:

| Field | Value | Written when |
|---|---|---|
| Tracking id | `VANT-SEC-<year>-<nnn>` | The report arrives |
| Advisory id | `GHSA-...` | An advisory is published for it |
| Severity | `critical`, `high`, `medium` or `low` | Triage |
| Reported | ISO date | The report arrives |
| Acknowledged | ISO date, or empty while open | A maintainer replies |

The rows live in `labs/security-intake.json`. The tracking id is the handle a
reporter can quote in a follow-up, and it keeps a private report and its public
advisory tied to one record. A report that never gets a row is invisible to the
clock below, so writing the row is part of the acknowledgement, not paperwork
after it.

## Response targets

These are the acknowledgement targets in [.github/SECURITY.md](.github/SECURITY.md),
which is the authority and the table the clocks parse:

| Severity | Acknowledgement | Fix target |
|---|---|---|
| Critical | 3 business days | 30 days |
| High | 3 business days | 60 days |
| Medium | 5 business days | 90 days |
| Low | 10 business days | Next minor release |

If the two tables ever disagree, the policy in `.github/SECURITY.md` wins and
the acknowledgement clock fails, because it reads that table and this page is
pinned to the same numbers.

## The acknowledgement clock

`scripts/ack-clock.js` grades every intake row against the acknowledgement
target for its severity, in business days:

```sh
node scripts/ack-clock.js          # the committed ledger
node scripts/ack-clock.js --week   # the weekly report, with counts
node scripts/ack-clock.js --json   # one machine row
```

| Exit | Meaning |
|---|---|
| 0 | Every recorded report is inside its acknowledgement target |
| 1 | A reply was late, or an open report is past its target, or a row cannot be graded |
| 2 | Nothing was measured - a missing ledger or policy is never a pass |

The weekly report is the `--week` run: it prints the week it covers, one line
per row and the counts (acked, pending, late, ungradable). The ledger is empty
today because no report has been recorded; an empty ledger prints "nothing to
clock" and is not a claim about responsiveness.

What this clock cannot see, stated rather than hidden: a report that never got
a row, and a reply that happened outside the repository. GitHub's own clock
(`scripts/security-intake-clock.js`) measures the fix half from advisories,
and `scripts/cve-clock.js` grades the published ledger. Three clocks cover
different parts of the same policy.

## GitHub settings an owner must enable

These are repository settings, not code, so an agent cannot set them and a
reader should not assume them from this file:

- **Private vulnerability reporting**: Settings → Code security → Private
  vulnerability reporting → Enable. This is the intake the policy names.
- **Security advisories**: enabled with the same setting; advisories are where
  a report becomes a published record.
- **Issue template**: `Security advisory publication` is the record a
  maintainer fills when a report becomes an advisory.

The policy says these are on. If they are off, the private link in this file
fails for a reporter, and that is a policy failure, not a documentation bug.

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
