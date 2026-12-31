---
version: 0.8.6
permalink: /advanced/release
layout: default
title: Release Process
description: The release process - versioning, the bump gate, tags, and the branch rules a version rides.
nav_order: 106
---

# Release Process

> The ordered cut, its gates and its rollback steps live on [Release](/vant/operations/release) and [Release Checklist](/vant/operations/release-checklist). This page covers versioning, the bump command and the release triggers.

## Versioning

Vant uses [Semantic Versioning](https://semver.org/):

| Type | Example | When |
|------|---------|------|
| PATCH | 1.2.3 -> 1.2.4 | Bug fixes |
| MINOR | 0.8.6 -> 0.9.0 | New features |
| MAJOR | 0.8.6 -> 1.0.0 | Breaking changes |

`package.json` is the version source; `lib/version.js` reads it. `CHANGELOG.md` must carry the matching top heading (`npm run lint:changelog` checks parity with the generated site data). The owner rules on the version. Agents do not bump it, and the 0.8.6 cut stays at `0.8.6` (`MANUAL_FIRST_VERSION` in `.github/workflows/release.yml`).

## Bump command

`vant bump` needs an explicit bump type and `--yes`. Without a type it prints usage and exits 2. With a type but no `--yes` it prints what it would do and writes nothing. With `--yes` it updates `package.json`, commits the change as `release: v<version>`, and creates the annotated tag `v<version>` on that commit. It does not push.

```bash
vant bump patch --yes   # patch
vant bump minor --yes   # minor
vant bump major --yes   # major
```

`-p`/`--patch`, `-m`/`--minor` and `-M`/`--major` are accepted as aliases for the positional type. Do not run `vant bump` for the 0.8.6 cut.

## Branches and tags

Work lands on `axolotl`, promotes to `staging`, and fast-forwards `main`. See [Release](/vant/operations/release) for the promotion gates. Tag the promoted `main` commit, never a work branch:

```bash
git tag -a v<version> -m "vant-os <version>" <promoted-main-sha>
git push origin v<version>
```

Do not move, delete or force-push a tag once a release object or asset exists. A pushed `vX.Y.Z` tag starts two workflows: `release.yml` cuts the npm package (lane-published cuts after 0.8.6), the GitHub release and its provenance files, and `docker.yml` builds and pushes `dhaupin/vant:<version>`.

## npm and Docker

The npm package is `vant-os`; the npm package named `vant` is an unrelated Vue UI library. Version 0.8.6 is manual-first: the owner hand-publishes `vant-os@0.8.6`, then pushes the tag and registers the trusted publisher. Later cuts publish from `release.yml` with OIDC trusted publishing. The tag lane attaches the registry-served tarball, its digest manifest, SLSA provenance, SBOM and cosign bundle to the GitHub release.

`docker.yml` pushes `dhaupin/vant:<version>` for a `vX.Y.Z` tag, `dhaupin/vant:latest` for `main` and the legacy `release/v0.8.2` branch, `dhaupin/vant:v0.8.4` for `release/v0.8.4`, and `dhaupin/vant:checkpoint-<label>` for a `checkpoint-*` tag. To build the image by hand from the repository root:

```bash
VERSION=$(node -p "require('./package.json').version")
docker buildx build --platform linux/amd64,linux/arm64 \
  -t "dhaupin/vant:$VERSION" --push .
```

## Related

- [Release](/vant/operations/release) - the ordered cut and its gates
- [Release Checklist](/vant/operations/release-checklist) - the proof for each step
- [Release Signing and Key Custody](/vant/operations/release-signing) - credentials and recovery
- [Docker](/vant/integrations/docker) - container build and tags
- [CI](/vant/operations/ci) - CI gates and promotion checks
