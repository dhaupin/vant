---
version: 0.8.6
permalink: /operations/release-checklist
layout: default
title: Release Checklist
nav_order: 72
description: The steps every cut performs, the command that proves each one, and the three that still depend on a person.
---

# Release Checklist

> The checklist, not the story. The ordered cut is on [Release](/vant/operations/release); credential custody is on [Release Signing](/vant/operations/release-signing). This page answers one question: which step is proven by which command, and which steps still depend on a person remembering.

A release is cut once. A step that is skipped leaves no trace afterwards, and the person who finds out is a consumer verifying the artefact. So every step below names the command that proves it, and the gate that runs the command when nobody is watching.

## The checklist

| # | Step | Proof | Where it runs |
|---|------|-------|---------------|
| 1 | The tag equals the packaged version | `node -p "require('./package.json').version"` must print the version without the leading `v` (tag `v0.8.6` prints `0.8.6`) | `release.yml` publish gate (refuses a tag that lies) |
| 2 | The changelog has a section for this version | `node scripts/check-changelog-parity.js` | the `ci` job (`npm run lint:changelog`) |
| 3 | The release notes extract is not empty | `node scripts/release-notes.js 0.8.6` | `release.yml` release job (an empty extraction refuses the cut) |
| 4 | The battery is green | `npm run check:battery` | `prepublishOnly`; a red battery cannot mint a tarball |
| 5 | The SBOM matches the lockfile | `node scripts/sbom.js --check` | the `ci` job |
| 6 | The registry serves these bytes | `node scripts/verify-release.cjs --npm --version 0.8.6` | `release.yml` verify |
| 7 | The release carries the served tarball | `node scripts/verify-release.cjs --gh --tag v0.8.6 --asset vant-os-0.8.6.tgz` | `release.yml` verify |
| 8 | The docs build | `npm run lint:docs && npm run build:home` | the `ci` job and `docs.yml` |
| 9 | The release directory is complete | `node scripts/release-dir-verify.js release/v0.8.6` | **manual** - no job assembles the directory yet |
| 10 | Release provenance, SBOM, and signature bundle are attached and checked | `vant verify vant-os-0.8.6.tgz --provenance <file> --sbom <file> --bundle <file>` | `release.yml` verify for lane cuts. `verify-only` warns on older cuts that lack the files. Run `cosign verify-blob --bundle ... <tarball>` for the raw signature check |
| 11 | Advisories are reconciled | read `docs/security/advisories.md` and the response targets in `.github/SECURITY.md` | **manual** - recorded in the release record |

Rows 1-8 and the provenance gate in row 10 fail the cut itself on lane cuts. Row 9 and the advisory review in row 11 remain manual checks, which is why they are written down here.

## The release directory

`scripts/release-dir-verify.js` grades the files a release hands over, with no network and no token:

```bash
node scripts/release-dir-verify.js release/v0.8.6
node scripts/release-dir-verify.js release/v0.8.6 --json
```

It requires the tarball, a CycloneDX SBOM, `SHA256SUMS`, an in-toto provenance statement and the notes. It recomputes every sums row, checks that the tarball and the SBOM are listed, checks that the filename and the SBOM agree on the version, and checks that the provenance subject names the tarball **and** carries its sha256 - an attestation about different bytes fails. Exit 2 means it cannot measure the directory, and that is never a pass.

A directory for a cut looks like this:

```bash
V=0.8.6
mkdir -p "release/v$V" && cd "release/v$V"
gh release download "v$V" --pattern '*.tgz'          # the served tarball
cp ../../.github/sbom/vant-os.cdx.json "vant-os.cdx.json"
node ../../scripts/release-notes.js "$V" > notes.md
cp <the in-toto statement npm attached to the publish> provenance.json
sha256sum *.tgz *.cdx.json notes.md > SHA256SUMS
node ../../scripts/release-dir-verify.js .
```

Two honest limits. No job assembles this directory or attaches it to the release, so row 9 runs only when a person runs it. And this package has not been published yet, so there is no registry attestation to copy for `provenance.json`; the first cut that fills that line is the receipt.

## What the verifier does not claim

- **It does not verify a signature.** When a `.sig`, `.sigstore` or `.bundle` file is present, it must be listed in `SHA256SUMS`, because an unlisted signature can be swapped. Its absence is printed and never counted as a pass.
- **It does not look inside the tarball.** `scripts/verify-release.cjs` owns that ladder: forbidden paths, and the served file set equal to `npm pack` of the tree.
- **It does not judge the advisories.** Row 11 is a reading of two documents, and the release record is where the answer goes.

## When a row fails

Name the row, not the release: a failed cut is re-run, and every step in `release.yml` is idempotent by design (an already-served version skips, an existing release object is carried forward, the asset re-uploads with `--clobber`). Do not delete and re-push a tag to retry; the release object and the asset are keyed to it, and the ladder judges the tag's commit.