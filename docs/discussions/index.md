---
version: 0.8.6
permalink: /discussions
layout: default
title: Release Posts
description: The family docs/discussions release-post convention for vant - one file per released version, drafted against shipped versions only.
nav_order: 140
---

# Release posts (docs/discussions)

The release trail lives in the same tree as the changelog it summarizes. One file per release announcement, dropped into a GitHub Discussions post when the release goes live.

## Conventions (family-level, from crashtest's index)

Source of truth (link-not-copy): https://github.com/dhaupin/crashtest/blob/main/docs/discussions/index.md

- **One file per release**: `docs/discussions/announcing-vX.Y.Z.md`.
- **The file IS the post**: below the frontmatter, the body is the announcement itself - no wrapper prose, no nested code fences. View the file, strip the frontmatter, paste. Posting mechanics stay HERE, in this index, never inside a post.
- **Draft against a RELEASED version only.** Vant is not published to npm; "released" means the version matches `package.json`, has a `CHANGELOG.md` section, and has a git tag. Do not name a version that has not shipped.
- Frontmatter shape follows crashtest's first post: https://github.com/dhaupin/crashtest/blob/main/docs/discussions/announcing-v1.0.0.md

## Index

No posts yet. Add a row here when a post is filed, using the shipped version from `package.json`.

| Post | Version | Status |
|------|---------|--------|
| - | - | No posts filed yet |
