---
version: 0.8.6
permalink: /operations/release-checklist
layout: default
title: Release Checklist
nav_order: 72
description: The steps every cut performs, the command that proves each one, and the steps that still depend on a person.
---

# Release Checklist

> The checklist, not the story. The ordered cut is on [Release](/vant/operations/release); credential custody is on [Release Signing](/vant/operations/release-signing). This page answers one question: which step is proven by which command, and which steps still depend on a person remembering.

A release is cut once. A step that is skipped leaves no trace afterwards, and the person who finds out is a consumer verifying the artefact. So every step below names the command that proves it, and the gate that runs the command when nobody is watching.

The npm tarball and the GitHub release asset are the same bytes. The tarball carries the pod (`index.js`, `bin/`, `lib/`), `CHANGELOG.md`, `NOTICE.md`, `README.md`, the dashboard, relay and shared kit sources (`web/dashboard/`, `web/relay/`, `web/kit/`, with the frontend lockfiles needed for `npm ci`), `packs/public/`, the public brain template (`models/public/`), the example configs and `docs/security/known-gaps.md`; it excludes `models/private/`, `packs/control/`, `web/home/`, `labs/`, `scripts/` and `tests/`.

## The checklist

| # | Step | Proof | Where it runs |
|---|------|-------|---------------|
| 1 | The tag equals the packaged version | `node -p "require('./package.json').version"` must print the version without the leading `v` (tag `v0.8.6` prints `0.8.6`) | `release.yml` publish gate (refuses a tag that lies) |
| 2 | The changelog's top release heading matches this version | `node scripts/check-changelog-parity.js` (also checks generated site data and format statements; `CHANGELOG.md` ships in the npm tarball) | the `ci` job (`npm run lint:changelog`) |
| 3 | The release notes extract is not empty | `node scripts/release-notes.js 0.8.6` | `release.yml` release job (an empty extraction refuses the cut) |
| 4 | The battery is green | `npm run check:battery` | `prepublishOnly`; a red battery cannot mint a tarball |
| 5 | The SBOM matches the lockfile | `node scripts/sbom.js --check` | the `ci` job |
| 6 | The registry serves these bytes under the version's dist-tag | `node scripts/verify-release.cjs --npm --version 0.8.6 --allow-missing-npm-attestation` | `release.yml` verify (dist-tag `latest`, or `next` for prereleases; the flag is 0.8.6 only; later cuts omit it) |
| 7 | The release carries the publish job's tarball and provenance files | `node scripts/verify-release.cjs --gh --tag v0.8.6 --asset vant-os-0.8.6.tgz` | `release.yml` verify (also refuses drafts and prerelease flag drift) |
| 8 | The npm package installs and runs | `npm install -g vant-os@0.8.6` then `vant --version` prints `0.8.6` | **manual** - global install smoke; `release.yml` verify covers the served tarball in row 6 |
| 9 | The Docker Hub image pulls and runs | `docker pull dhaupin/vant:0.8.6` and `docker run --rm dhaupin/vant:0.8.6 node bin/vant.js --version` prints `0.8.6`; `cosign verify dhaupin/vant@<digest>` against the `docker.yml` identity | `docker.yml` verifies the signature; the pull smoke is **manual** |
| 10 | The docs build | `npm run lint:docs && npm run build:home` | the `ci` job runs the docs gates and home build; `docs.yml` builds the Jekyll/freestruct/Pagefind docs site |
| 11 | The release directory is complete | `node scripts/release-dir-verify.js release/v0.8.6` | **manual** - no job assembles the directory yet |
| 12 | Release provenance, SBOM, and signature bundle are attached and checked | `vant verify vant-os-0.8.6.tgz --provenance <file> --sbom <file> --bundle <file>` | `release.yml` verify for every current cut (vant#539 and later); older cuts may lack the files. The release attaches the SLSA provenance, SBOM, and cosign bundle from the digest-checked provenance artifact over the registry-served tarball. The 0.8.6 hand publish has no npm registry attestation and uses the explicit verifier exception; later cuts carry the npm registry attestation. `verify-only` warns on older cuts that lack the files. Run `cosign verify-blob --bundle ... <tarball>` for the raw signature check |
| 13 | Advisories are reconciled | read `docs/security/advisories.md` and the response targets in `.github/SECURITY.md` | **manual** - recorded in the release record |

Rows 1-7, 10, and the provenance gate in row 12 fail the cut itself. The npm and Docker smoke commands in rows 8 and 9, the release-directory check in row 11, and the advisory review in row 13 are checks a person runs, which is why they are written down here.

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
gh release download "v$V" --pattern '*.provenance.json'
cp "vant-os-$V.tgz.provenance.json" provenance.json
sha256sum *.tgz *.cdx.json notes.md > SHA256SUMS
node ../../scripts/release-dir-verify.js .
```

Two honest limits. No job assembles this directory or attaches it to the release, so row 11 runs only when a person runs it. Every current cut (vant#539 and later) carries its provenance, SBOM, and cosign bundle; older cuts may lack them. Use the release's in-toto statement for `provenance.json`; its subject must name the tarball and its sha256.

## What the verifier does not claim

- **It does not verify a signature.** When a `.sig`, `.sigstore` or `.bundle` file is present, it must be listed in `SHA256SUMS`, because an unlisted signature can be swapped. Its absence is printed and never counted as a pass.
- **It does not look inside the tarball.** `scripts/verify-release.cjs` owns that ladder: forbidden paths, and the served file set equal to `npm pack` of the tree.
- **It does not judge the advisories.** Row 13 is a reading of two documents, and the release record is where the answer goes.

## When a row fails

Name the row, not the release: a failed cut is re-run, and every step in `release.yml` is idempotent by design (an already-served version skips, an existing release object is carried forward, an existing draft is published, and the asset re-uploads with `--clobber`). Do not delete and re-push a tag to retry; the release object and the asset are keyed to it, and the ladder judges the tag's commit.
