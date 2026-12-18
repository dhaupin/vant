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

This updates `package.json` and creates the annotated tag `v<version>` at the current HEAD. The command does not commit the version change. Commit the new `package.json`, move it through the normal branch promotion flow to `main`, and make sure the tag points at the promoted commit before pushing it:

```bash
git tag -fa v<version> -m "Release v<version>"   # move the tag to the promoted commit
git push origin v<version>
```

### 3. Post-Release

- [ ] Verify CI passes on the promoted commit
- [ ] Update GitHub release notes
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

`vant bump ... --yes` creates the annotated tag at the current HEAD. List tags, move the release tag to the promoted commit if you bumped before committing, then push it:

```bash
git tag -l
git tag -fa v<version> -m "Release v<version>"
git push origin v<version>
```

## GitHub Releases

After pushing the tag:

1. Go to [Releases](https://github.com/dhaupin/vant/releases)
2. Click "Draft a new release"
3. Select the tag
4. Add release notes
5. Publish

## Docker Tags

Build and push the released version from the repository root. The repo `Dockerfile` supports amd64 and arm64:

```bash
VERSION=$(node -p "require('./package.json').version")
docker buildx build --platform linux/amd64,linux/arm64 \
  -t dhaupin/vant:v$VERSION --push .
```

Promote the `latest` tag after the versioned image is verified.

## Related

- [CLI Reference](/vant/reference/cli) - All commands
- [Docker](/vant/integrations/docker) - Container build
- [CI](/vant/operations/ci) - CI gates and promotion checks
