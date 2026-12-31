---
version: 0.8.6
permalink: /operations/release-checklist
layout: default
title: Release Checklist
nav_order: 72
description: The steps every cut performs, the command that proves each one, and the steps that still depend on a person.
---

# Release Checklist

> The checklist, not the story. The ordered cut is on [Release](/vant/operations/release); credential custody is on [Release Signing](/vant/operations/release-signing). This page answers one question: which command proves each step, and which steps still depend on a person.

A release is cut once, and a skipped step leaves no trace until a consumer verifies the artefact. Each step below names the command that proves it and the gate that runs the command when nobody is watching.

Shared packaging facts (what the npm tarball and GitHub release asset contain and exclude) are listed once in [Release](/vant/operations/release#the-release-artefacts).

## The checklist

| # | Step | Proof | Where it runs |
|---|------|-------|---------------|
| 1 | The tag equals the packaged version | `node -p "require('./package.json').version"` must print the version without the leading `v` (tag `v0.8.6` prints `0.8.6`) | `release.yml` publish gate (refuses a tag that lies) |
| 2 | The changelog's top release heading matches this version | `node scripts/check-changelog-parity.js` (also checks generated site data and format statements; `CHANGELOG.md` ships in the npm tarball) | the `ci` job (`npm run lint:changelog`) |
| 3 | The release notes extract is not empty | `node scripts/release-notes.js 0.8.6` | `release.yml` release job (an empty extraction refuses the cut) |
| 4 | The battery is green | `npm run check:battery` | `prepublishOnly`; a red battery cannot mint a tarball |
| 5 | The SBOM matches the lockfile | `node scripts/sbom.js --check` | the `ci` job |
| 6 | The registry serves these bytes under the version's dist-tag | `node scripts/verify-release.cjs --npm ...` (full command under [Verifier commands](#verifier-commands)) | `release.yml` verify (dist-tag `latest`, or `next` for prereleases; the flag is 0.8.6 only; later cuts omit it) |
| 7 | The release carries the publish job's tarball and provenance files | `node scripts/verify-release.cjs --gh ...` (full command under [Verifier commands](#verifier-commands)) | `release.yml` verify (also refuses drafts and prerelease flag drift) |
| 8 | The npm package installs and runs | `npm install -g vant-os@0.8.6` then `vant --version` prints `0.8.6` | **manual** - global install smoke; `release.yml` verify covers the served tarball in row 6 |
| 9 | The Docker Hub image pulls and runs | `docker pull dhaupin/vant:0.8.6`; `docker run --rm dhaupin/vant:0.8.6 node bin/vant.js --version` prints `0.8.6`; `cosign verify dhaupin/vant@<digest>` against the `docker.yml` identity | `docker.yml` verifies the signature; the pull smoke is **manual** |
| 10 | The docs build | `npm run lint:docs && npm run build:home` | the `ci` job runs the docs gates and home build; `docs.yml` builds the Jekyll/freestruct/Pagefind docs site |
| 11 | The release directory is complete | `node scripts/release-dir-verify.js release/v0.8.6` | **manual** - no job assembles the directory yet |
| 12 | Release provenance, SBOM, and signature bundle are attached and checked | `vant verify vant-os-0.8.6.tgz --provenance <file> --sbom <file> --bundle <file>` | `release.yml` verify for every current cut (vant#539 and later); older cuts may lack the files. The release attaches the SLSA provenance, SBOM, and cosign bundle from the digest-checked provenance artifact over the registry-served tarball. The 0.8.6 hand publish has no npm registry attestation and uses the explicit verifier exception. Later cuts carry the npm registry attestation. `verify-only` warns on older cuts that lack the files. Run `cosign verify-blob` with the bundle and the `release.yml` identity (see [Release Signing](/vant/operations/release-signing)) for the raw signature check |
| 13 | Advisories are reconciled | read `docs/security/advisories.md` and the response targets in `.github/SECURITY.md` | **manual** - recorded in the release record |

Rows 1-7, 10, and the provenance gate in row 12 fail the cut itself. A person runs the npm and Docker smoke commands in rows 8 and 9, the release-directory check in row 11, and the advisory review in row 13. They are written down here for that reason.

## Verifier commands

Rows 6 and 7 run in the `verify` job of `release.yml`. To repeat them locally for 0.8.6:

```bash
V=0.8.6
node scripts/verify-release.cjs --npm --version "$V" \
  --probe "const p=require('vant-os');if(p.getVersion()!=='$V')process.exit(1)" \
  --forbidden 'models/,tmp/,labs/,tests/,packs/,web/' \
  --allowed 'docs/security/known-gaps.md,web/dashboard/,web/relay/,web/kit/,packs/public/,models/public/,.env.example' \
  --allow-missing-npm-attestation
GITHUB_REPOSITORY=dhaupin/vant node scripts/verify-release.cjs --gh --tag "v$V" --asset "vant-os-$V.tgz"
```

`--probe`, `--forbidden`, and `--allowed` are the values the `verify` job passes. Omit `--allow-missing-npm-attestation` for cuts after 0.8.6. The `--gh` leg uses `gh`; set `GH_TOKEN` or log in first.

## The release directory

`scripts/release-dir-verify.js` grades the files a release hands over, with no network and no token:

```bash
node scripts/release-dir-verify.js release/v0.8.6
node scripts/release-dir-verify.js release/v0.8.6 --json
node scripts/release-dir-verify.js release/v0.8.6 --version 0.8.6
node scripts/release-dir-verify.js --help
```

It requires the tarball, a CycloneDX SBOM (`*.cdx.json` or `*.sbom.json`), `SHA256SUMS`, an in-toto provenance statement (`provenance.json`, `attestation.json`, `*.provenance.json` or `*.intoto.jsonl`) and the release notes (`notes.md`, `RELEASE_NOTES.md` or `release-notes.md`). It recomputes every sums row and checks that the tarball and the SBOM are listed. It checks that the tarball filename, the SBOM component version and `--version` (default: the version in the tarball name) agree. It checks that the provenance subject names the tarball **and** carries its sha256; an attestation about different bytes fails. The notes must not be empty and must name the version.

The directory must be a flat set of regular files. The checker refuses a symlink entry (`F_SYMLINK`) unread. In `SHA256SUMS`, a row that escapes the directory (`F_SUMS_PATH_ESCAPE`), a row through a symlinked parent or entry (`F_SUMS_SYMLINK`) and a duplicate row (`F_SUMS_DUPLICATE`) fail by name. A signature file is optional: the checker does not verify signatures, but any `.sig`, `.sigstore`, `.sigstore.json` or `.bundle` file present must be listed in `SHA256SUMS` (`F_SIGNATURE_UNLISTED`). Exit 0 means verified with 0 findings; exit 1 names the findings; exit 2 means it cannot measure the directory or the arguments are bad, and that is never a pass.

A directory for a cut looks like this:

```bash
V=0.8.6
mkdir -p "release/v$V" && cd "release/v$V"
gh release download "v$V" --pattern '*.tgz'          # the served tarball
gh release download "v$V" --pattern '*.sbom.json'
gh release download "v$V" --pattern '*.sigstore.json'
node ../../scripts/release-notes.js "$V" > notes.md
gh release download "v$V" --pattern '*.provenance.json'
sha256sum *.tgz *.sbom.json notes.md *.provenance.json *.sigstore.json > SHA256SUMS
node ../../scripts/release-dir-verify.js .
```

Older cuts may lack the SBOM, provenance or signature files. No job assembles this directory or attaches it to the release, so row 11 runs only when a person runs it. Use the release's in-toto statement for `provenance.json`; its subject must name the tarball and its sha256.

## What the verifier does not claim

- **It does not verify a signature.** When a `.sig`, `.sigstore` or `.bundle` file is present, it must be listed in `SHA256SUMS`, because an unlisted signature can be swapped. Its absence is printed and never counted as a pass.
- **It does not look inside the tarball.** `scripts/verify-release.cjs` owns that ladder: forbidden paths, and the served file set equal to `npm pack` of the tree.
- **It does not judge the advisories.** Row 13 is a reading of two documents, and the release record is where the answer goes.

## When a row fails

Name the row, not the release. A failed cut is re-run. Every step in `release.yml` is idempotent by design: an already-served version skips, an existing release object is carried forward, an existing draft is published, and the asset re-uploads with `--clobber`. Do not delete and re-push a tag to retry; the release object and the asset are keyed to it, and the ladder judges the tag's commit.
