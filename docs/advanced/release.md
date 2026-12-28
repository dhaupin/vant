---
version: 0.8.6
permalink: /advanced/release
layout: default
title: Release Process
description: The release process - versioning, the bump gate, tags, and the branch rules a version rides.
nav_order: 106
---

# Release Process

How to release a new version of Vant. Promotion follows the branch flow in `AGENTS.md`: work lands on `axolotl`, promotes to `staging`, and reaches `main` through the promotion lane. Do not push `main` directly from a work branch.

## Versioning

Vant uses [Semantic Versioning](https://semver.org/):

```text
MAJOR.MINOR.PATCH
0.8.6
```

| Type | Example | When |
|------|---------|------|
| PATCH | 1.2.3 -> 1.2.4 | Bug fixes |
| MINOR | 0.8.6 -> 0.9.0 | New features |
| MAJOR | 0.8.6 -> 1.0.0 | Breaking changes |

## Release Checklist

Steps for a successful release.

### 1. Pre-Release

- [ ] All tests pass (`npm run check:battery`, or the full sweep `node tests/run-all.js`)
- [ ] No lint errors
- [ ] Update `CHANGELOG.md` under the current version heading
- [ ] Bump the version in `package.json` through `vant bump` (it is the source of truth; `lib/version.js` reads it dynamically)

### 2. Release

`vant bump` needs an explicit bump type and `--yes`. Without a type it prints usage and exits 2; with a type but no `--yes` it prints what it would do and writes nothing:

```bash
vant bump patch --yes   # patch
vant bump minor --yes   # minor
vant bump major --yes   # major
```

This updates `package.json`, commits that change as `release: v<version>`, then creates the annotated tag `v<version>` on that commit. Move the commit through the normal branch promotion flow to `main`, then push the tag:

```bash
git tag -fa v<version> -m "Release v<version>"   # move the tag to the promoted commit
git push origin v<version>
```

### 3. Post-Release

- [ ] Confirm the tag run is green: GitHub release, served tarball, npm package, and Docker image
- [ ] Announce (if applicable)

## Bump Command

Use the bump command to increment versions:

```bash
# Patch release (example: 1.2.3 -> 1.2.4)
vant bump patch --yes

# Minor release (example: 0.8.6 -> 0.9.0)
vant bump minor --yes

# Major release (example: 0.8.6 -> 1.0.0)
vant bump major --yes
```

`-p`/`--patch`, `-m`/`--minor`, and `-M`/`--major` are accepted as aliases for the positional type.

## Git Tags

`vant bump ... --yes` commits the version change and creates the annotated tag on that commit. List tags and push the release tag:

```bash
git tag -l
git tag -fa v<version> -m "Release v<version>"
git push origin v<version>
```

## npm

`release.yml` publishes `vant-os@<version>` on a `vX.Y.Z` tag through npm trusted publishing (OIDC) for lane cuts. Version 0.8.6 is manual-first: hand-publish it once from the promoted tree, then push the tag. The tag lane packs the registry-served tarball, verifies the served bytes, and attaches SLSA provenance, SBOM and cosign bundles. Later cuts also carry the npm registry attestation. The package name is `vant-os`; the npm package named `vant` is an unrelated Vue UI library.

## GitHub Releases

`release.yml` cuts the GitHub release from the pushed `vX.Y.Z` tag and extracts its notes from `CHANGELOG.md`. Do not draft a second release by hand: a re-run carries an existing release object forward and re-uploads its assets with `--clobber`.

The release carries the served tarball (`vant-os-<version>.tgz`), its digest manifest, the provenance bundle, the SBOM, and the cosign bundle. The ordered cut and its gates are on [Release](/vant/operations/release).

## Docker Tags

Pushing a `v0.8.6` tag also triggers `docker.yml`, which builds and pushes `dhaupin/vant:0.8.6` (no leading `v`), signs the image digest with cosign, and fails the job if the signature does not verify. A push to `main` updates `dhaupin/vant:latest`; a push to the legacy `release/v0.8.2` branch also updates `:latest`.

To build the image by hand from the repository root (amd64 and arm64):

```bash
VERSION=$(node -p "require('./package.json').version")
docker buildx build --platform linux/amd64,linux/arm64 \
  -t "dhaupin/vant:$VERSION" --push .
```

## Related

- [CLI Reference](/vant/reference/cli) - All commands
- [Docker](/vant/integrations/docker) - Container build
- [CI](/vant/operations/ci) - CI gates and promotion checks
