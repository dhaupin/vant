---
version: 0.8.6
permalink: /operations/release
layout: default
title: Release
nav_order: 64
description: Cutting a release - the npm package, GitHub release, Docker Hub image, the ordered cut with its gates, and the blockers that still need the owner.
---

# Release

> The operational page for cutting a version. The readiness analysis behind it (measured sizes, registry checks, the ancestry probe) lives in `labs/checkpoint-0.8.6.md`; this page is what an operator follows.

## The release artefacts

Three artefacts use the words "checkpoint" or "release". The npm + GitHub release and the versioned Docker image are the release-grade pair. The checkpoint tag is a mid-flight snapshot. Each has its own trigger.

| artefact | trigger | what happens | verdict |
|----------|---------|--------------|---------|
| GitHub release `vX.Y.Z` (npm package too on lane-published cuts) | `release.yml` on `push: tags: ['v*']` | `publish` proves the tag matches `package.json` and packs and attests the tarball into the `release-provenance` artifact (lane-published cuts also run `npm publish --provenance`), `release` cuts the GitHub object from the changelog notes and attaches those artifact bytes, `verify` runs the trust ladder against both the registry and the release | the real one |
| docker image `X.Y.Z` | `docker.yml` on `push: tags: ['v*']` | `build` tags `dhaupin/vant:X.Y.Z` from the tag, pushes it, signs the image digest with cosign, and writes SLSA provenance | the container half of the same cut |
| docker image `checkpoint-<label>` | `docker.yml` on `push: tags: ['checkpoint-*']` | the `verify` job does not fire for a tag push; `build` and `Push to Hub` carry a `checkpoint-*` arm that tags and pushes `dhaupin/vant:checkpoint-<label>` | a mid-flight snapshot artefact |

The release-grade cut is a promotion, then a `vX.Y.Z` tag on `main`. The tag creates the GitHub release (with the publish job's tarball) and the Docker Hub image `dhaupin/vant:X.Y.Z` (no leading `v`). The npm package `vant-os@X.Y.Z` is published by hand when the `package.json` version equals `release.yml`'s `MANUAL_FIRST_VERSION` (the manual-first version, `0.8.6` today, published before its tag), and by the lane for later cuts. The npm tarball and the GitHub release asset are the same bytes. The tarball carries the pod (`index.js`, `bin/`, `lib/`), `CHANGELOG.md`, `NOTICE.md`, `README.md`, the dashboard, relay and shared kit sources (`web/dashboard/`, `web/relay/`, `web/kit/`, with the frontend lockfiles needed for `npm ci`), `packs/public/`, and the public brain template (`models/public/`). It also carries the example configs (`config.example.ini`, `settings.example.ini`, `mood.example.ini`, `.env.example`) and `docs/security/known-gaps.md`. The frontends' build preflight travels with the kit (`web/kit/scripts/require-app-deps.js`), so an installed app builds without reaching outside the artifact. It excludes `models/private/`, `packs/control/`, `web/home/`, `labs/`, `scripts/` and `tests/`. The Docker checkpoint tag is a cheaper mid-flight snapshot: it publishes `dhaupin/vant:checkpoint-<label>` and nothing else. No chain falls through silently: a ref that matches no arm fails the job with an `::error` annotation and never exits green.

Prerelease versions (a `-` in the version, such as `0.9.0-rc.1`) publish under the `next` npm dist-tag and mark the GitHub release prerelease. Stable versions stay on `latest`. The release lane serializes runs per ref and never cancels an in-flight cut.

## Preconditions (owner, once)

A release runs under the owner's credentials at four points, and no agent can substitute for them:

- An npm account with 2FA that can claim the name `vant-os`. Gate: `npm whoami` prints the account.
- The first publish of a brand-new package name, done by hand from the promoted tree. npm's OIDC trusted publishing cannot bootstrap a name the registry has never seen, so there is no automated first cut.
- The promotion PR, the `main` fast-forward push, and the tag push.
- Docker Hub credentials for the push job (`DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` repository secrets) and the `docker-release` environment with required reviewers (Settings, Environments). A push to Docker Hub waits behind that approval.

`package.json` holds the version the owner rules on, and `release.yml`'s `MANUAL_FIRST_VERSION` names the same string. While they match, the lane never pushes to npm. 0.8.6 is a hand publish: the tag goes up afterwards, and `already-served` carries the lane straight into `verify`.

## The ordered cut

### 1. Promote `axolotl` into `staging`, then fast-forward `main`

`axolotl` is where batch passes land. Nothing ships from it. Read the queue before merging anything (`npm run queue`), because two open PRs can touch the same files.

```bash
git checkout -b promote/axolotl-to-staging origin/axolotl
git merge origin/staging        # resolve manifests first: higher version wins
git merge origin/main           # main moves independently - check it first
git push -u origin promote/axolotl-to-staging
gh pr create --base staging --head promote/axolotl-to-staging --label promotion   # merge commit
```

The `promotion` label satisfies the cadence gate. The gate accepts a PR into `staging` only when its head is `main` or the PR carries that label. After the promotion PR is green and merged, fast-forward `main` to the merged `staging` commit:

```bash
git fetch origin
git push origin origin/staging:main
```

Do not open a PR into `main`: the cadence gate refuses `main` as a PR base because a PR there skips the integration lane. After the `staging` to `main` fast-forward, `.github/workflows/staging-ff-sync.yml` keeps `staging` at `main`. The manual fallback is `git push origin origin/main:staging`.

Gate: the `VANT CI` workflow (`test.yml`) is green on `axolotl`, on the promotion PR, and on `main` after the fast-forward.

### 2. Verify the promoted tree locally

CI covers the frontends in its own jobs. Repeat the same checks locally against the promoted tree before a cut:

```bash
npm ci
npm ci --prefix web/home
npm ci --prefix web/dashboard
npm ci --prefix web/relay
npm run check                 # syntax across lib/bin/tests
npm test                      # build-test battery
npm run lint && npm run lint:web
npm run lint:coverage && npm run lint:claims && npm run lint:docs
npm run lint:deps && npm run lint:pins && npm run lint:prestruct
npm run struct:check
npm run lint:home && npm run build:home
npm --prefix web/dashboard run build && npm --prefix web/dashboard run test
npm --prefix web/relay run build && npm --prefix web/relay run test:run
node scripts/sbom.js --check
node tests/package-posture.test.js
node tests/package-integrity.test.js
node tests/npm-tarball.test.js
node tests/install-graph.test.js
node tests/release-verify.test.js
```

Gate: every line exits 0. CI builds `web/home` in `ci` and runs the `web-dashboard` and `web-relay` jobs; this list repeats those checks locally.

### 3. The first npm publish, by hand

From the promoted tree, with `npm login` done on that machine:

```bash
npm publish --access public
npm view vant-os@0.8.6 version    # must print the version
```

Gate: `prepublishOnly` runs the battery (`test`, `test:crashtest`, `lint:claims`, `lint:docs`, `lint:pins`, `lint:prestruct`). A red battery cannot mint a tarball, so a successful publish is also a battery receipt.

### 4. Register the trusted publisher

On npmjs.com, open the package's Settings under Trusted Publishing and add a GitHub Actions publisher: repository `dhaupin/vant`, workflow file `release.yml`, environment `npm-release`. Nothing in the repo runs for this step; the setting is the gate and lets later cuts mint through OIDC with no `NPM_TOKEN` secret. The environment must match the one the `publish` job declares, or the OIDC mint is refused by name.

Then create the `npm-release` environment with **required reviewers** (Settings, Environments). The `publish` job declares it, so a cut waits for that approval before it can reach the registry. There is no token to rotate: the credential is a per-run OIDC token, valid for minutes and scoped to this repository, workflow file and job.

### 5. The release notes

Notes are extracted from the changelog, not written for the occasion:

```bash
node scripts/release-notes.js 0.8.6             # the bounded body the workflow posts
node scripts/release-notes.js 0.8.6 --full      # the complete extraction
```

The extractor collects the top-of-file run of undated `## [<package version>]` headings - the pass sections for this era. A DATED heading is a shipped release and ends the cut (this file carries four older `0.8.6` blocks), so an old release cannot ride into a new body. Prerelease versions such as `0.9.0-rc.1` are accepted as a version positional. The body is bounded to fit GitHub's 125,000-character cap while keeping every section heading; `--full` (or `--full-out=<file>`) preserves the whole thing. The workflow's `node scripts/release-notes.js "$BLOCK_VERSION" > "$RUNNER_TEMP/notes.md"` therefore yields a postable body. `CHANGELOG.md` also ships inside the npm tarball, and `lint:changelog` requires the top `## [<version>]` heading to match `package.json`.

`lint:release-coverage` closes the other half: `node scripts/release-coverage.js` reads `v<last tag>..HEAD`, keeps the non-merge commits that touch a packaged tree, and fails when one carries a task key or a squash-merge PR number but no CHANGELOG entry. It runs in the `ci` job with the tags fetched. Changes that shipped earlier in the era without naming their PR or key in an entry are frozen by SHA in `scripts/release-coverage-baseline.json`; the list fails in both directions, so a new uncovered commit and an exemption that is no longer needed are both refusals. `--write` re-freezes it after review, `--json` reports, and an unresolvable range (a shallow clone) refuses with the fetch that fixes it rather than passing.

### 6. Tag the promoted `main` commit

```bash
git tag -a v0.8.6 -m "vant-os 0.8.6" <promoted-main-sha>
git push origin v0.8.6
```

Gate: `release.yml` refuses a pushed tag that is not `v` plus the packaged version. Tag the promoted commit, never `axolotl`: a release ships from the promoted `main` line. Fetch tags first, then check `git merge-base --is-ancestor v0.8.4 <sha>`: the new release's history must include the last one. If the check fails, merge `origin/release/v0.8.4` into the promotion branch and promote again before cutting.

### 7. Watch the three jobs

`publish` proves the tag and, for the manual-first version, loudly skips the npm push. For a later lane-published cut, it also refuses when the package name is absent from the registry. The refusal carries a two-step remedy in its message: npm's OIDC lane cannot create a brand-new name (`npm/cli#8544`), and a trusted publisher cannot be registered for one. The failure is named here instead of surfacing as an opaque 404 from `npm publish`. All three jobs carry a `timeout-minutes` ceiling.

`release` extracts the notes, downloads the required `release-provenance` artifact, and verifies its digest and files. It creates the GitHub release from the tag, marks prereleases with `--prerelease`, publishes an existing draft, and refuses a newly created draft. It attaches the tarball and provenance files directly. There is no registry poll.

`verify` runs the post-publish ladder. The bare `scripts/verify-release.cjs --pack <tgz>` form fails on this repo's tarball: the script's family defaults forbid `web/`, `models/`, `packs/` and `docs/`, which this package ships on purpose, so the ladder flags (`--allowed docs/security/known-gaps.md,web/dashboard/,web/relay/,web/kit/,packs/public/,models/public/,.env.example` and `--forbidden models/,tmp/,labs/,tests/,packs/,web/`) are required on every invocation and are never optional decoration.  The version's dist-tag (`latest`, or `next` for prereleases) must equal the tree version. The served tarball's sha512 must equal the registry integrity. The release's SLSA provenance, SBOM and cosign bundle must pass `vant verify`. The npm registry attestation must exist for lane-published cuts; the 0.8.6 manual-first hand publish is the one explicit exception. The package's `getVersion()` must equal the release version (`--probe`), and the served file set must match `npm pack` of this tree with `--allowed docs/security/known-gaps.md,web/dashboard/,web/relay/,web/kit/,packs/public/,models/public/,.env.example` and `--forbidden models/,tmp/,labs/,tests/,packs/,web/`. The GitHub release object must not be a draft, and its prerelease flag must match the version. The GitHub source tarball's file list must match `git archive` of the release commit: same entries, zero missing or extra.

Gate: all three jobs are green and the release job attaches the same bytes the registry serves. The publish job packs and attests the hand-published 0.8.6 tarball; the `verify` job checks those files with `vant verify` and its npm ladder passes `--allow-missing-npm-attestation` to `scripts/verify-release.cjs` only for 0.8.6. Later cuts require the npm registry attestation.

### 8. Confirm the Docker Hub image

The same `v0.8.6` tag triggers `docker.yml`. Its `build` job waits behind the `docker-release` environment, pushes `dhaupin/vant:0.8.6` (the workflow strips the leading `v` from `refs/tags/v*`), signs the image digest with cosign, and fails the job if the signature does not verify. Until that tag is cut, Docker Hub serves `latest`, `v0.8.4`, and `v0.8.2` only; a push to `main` updates `dhaupin/vant:latest`, and a push to the legacy `release/v0.8.2` branch also updates it.

```bash
docker pull dhaupin/vant:0.8.6
docker run --rm dhaupin/vant:0.8.6 node bin/vant.js --version   # prints 0.8.6
cosign verify dhaupin/vant@<digest> \
  --certificate-identity-regexp '^https://github.com/dhaupin/vant/.github/workflows/docker.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Gate: the `docker.yml` run is green on `v0.8.6`, the pull smoke prints `0.8.6`, and the image answers its health check. The release verify job also runs `node scripts/verify-release.cjs --docker --tag "v$V"`: it reads `docker.yml`'s `v*` trigger and image name, checks that the tag with the leading `v` stripped matches what `README.md` and this page name, and probes Docker Hub for the tag (a named SKIP when Docker Hub cannot be reached or the tag is not published yet).

## Reproducible builds

Provenance proves who built a tarball; reproducibility proves what was built. Both are checked, and neither is a promise.

```bash
node scripts/repro-build.js          # two clean packs of HEAD, digests compared
node scripts/repro-build.js --json   # one machine row (digest pair, node, npm)
```

The script exports the commit into two fresh directories and runs `npm pack` in each, exactly as a release does. The two SHA-256 values must agree; a mismatch exits 1 and prints both.

The CI `repro` job runs it on every PR. The release job runs it again on the release commit, appends the digest to the release notes, and uploads `vant-os-<version>.tgz.repro.sha256` beside the tarball. A consumer can then run the script on the tag and compare, even after the CI logs are gone.

The **Docker image is not covered**. Its base digest and layer ordering are a separate recipe and the next step for this lane. The script's header names this gap.

## Custody and rotation

There is no long-lived signing key. Lane-published cuts trust a per-run OIDC identity and the registry's provenance attestation; the 0.8.6 hand publish trusts the provenance, SBOM and cosign bundle attached to its release. [Release Signing and Key Custody](/vant/operations/release-signing) records who holds each credential, how to rotate it, recovery from a lost or compromised one, and consumer action when it changes.

## Dispatch modes

Tag pushes are the normal cut path. Two dispatches exist for recovery:

- `mode=verify-only` re-runs the trust ladder against what is already published and releases nothing. It skips `publish` and `release` and runs `verify`.
- `mode=publish` is a repair path only. It is refused unless the ref is exactly `refs/tags/v<version>`, so it can only re-run an existing tag. Never dispatch it from a branch.

The release object is created with `--target "$BLOCK_TARGET"`, set from `github.sha`, so a dispatch cannot mint the tag at the default branch's HEAD.

## Recovery, without fighting a claim

Every step is idempotent by design, so a re-run is the normal recovery and never a reason to move a tag:

- `already-served` short-circuits the npm push when the registry already serves the version.
- An existing GitHub release is carried forward instead of re-minted; an existing draft is published, and a newly created draft is refused so an unshipped release cannot remain.
- The release downloads the required `release-provenance` artifact, verifies its digest, and re-uploads the tarball and provenance files with `--clobber`, so a partial release repairs itself.
- `verify-only` re-judges a cut that already landed.

Do not delete and re-push a tag to retry: the release object and the asset are keyed to it, and the ladder judges the tag's commit.

## Known blockers

| blocker | what it looks like | status |
|---------|--------------------|--------|
| the registry has never served the package | `npm view vant-os version` answers `E404` | owner: first manual publish, then trusted publisher. A tag for any later version refuses by name with that remedy |
| Docker Hub secrets or environment are not set | the `docker.yml` login step fails or the push waits on approval | owner: add `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`, and create the `docker-release` environment with required reviewers |

## The digest manifest on the release asset

The publish job packs the tarball into the `release-provenance` artifact; the release job copies it out, writes the digest manifest, and uploads both to the GitHub release; the verify job reads them back. A release asset is mutable (`gh release upload --clobber`), so the asset's name is not a claim about the bytes. `scripts/artifact-digest.js` closes that seam. The release job writes `vant-os-<version>.tgz.sha256` (a plain sha256sum file) from those bytes, uploads it beside the tarball, and prints it in the run summary. The verify job downloads both, re-derives the digest, and refuses on a changed, missing or added file before the trust ladder touches the asset.

The verify job requires the manifest on a cut by this lane. A `verify-only` re-run of a release cut before vant#676 warns instead, because that release never carried the file; the ladder's registry sha512 comparison still pins its bytes. To repair such a tag, upload both files once with `gh release upload <tag> vant-os-<version>.tgz vant-os-<version>.tgz.sha256 --clobber`.

This file is a digest manifest, not an attestation. The lane also emits SLSA build provenance with `actions/attest-build-provenance` and keyless cosign bundles, and attaches them as `.provenance.json`, `.sbom.json`, and `.sigstore.json`. For lane-published cuts, the npm side comes from `npm publish --provenance`. The digest manifest pins the served tarball bytes independently. It is attached to the release and printed in the run summary, and a consumer can check it by hand:

```bash
sha256sum -c vant-os-0.8.6.tgz.sha256    # the format is sha256sum's
node scripts/artifact-digest.js verify <dir> <manifest> --strict
```

## The provenance artifact handoff

The tarball and the three provenance files (SLSA bundle, SBOM, cosign bundle) move from the `publish` job to the `release` job through the `release-provenance` artifact. That store is mutable inside a run, so a manifest stored beside those files would pin nothing: a writer who replaces a file can replace the manifest too. The `publish` job therefore digests the provenance directory and passes the manifest's own sha256 to the next job as a **job output** (`needs.publish.outputs.provenanceDigest`). That output does not travel through the artifact store. The `release` job downloads the artifact, requires that digest output, re-hashes `provenance.sha256`, and refuses on any missing output or difference. It verifies every file against that manifest with `--strict`, then cuts the release and attaches the tarball and provenance files. A cut with no digest output refuses before attaching anything. `verify-only` inspects older releases without re-running the release job, and warns when a pre-vant#539 cut has no provenance files. Manual-first and already-served cuts run the same digest check as lane cuts.
