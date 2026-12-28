---
version: 0.8.6
permalink: /adr/0006-one-version-truth
layout: default
title: "ADR 0006: One version number, and claims derive from it"
description: package.json is the only hand-written version, every living claim is checked against it, and a stale copy fails the wall.
nav_order: 147
---

# ADR 0006: One version number, and claims derive from it

## Status

Accepted. `tests/version.test.js` runs on every push inside the `ci` lane.

## Context

A version number appears in many places: the Docker build argument, the compose environment, the release workflow constant, the shipped template metadata, the OpenAPI document, the terms page and the root status line. Each copy was typed by hand, and each one drifts on its own schedule.

One copy is not decoration. The release workflow compares the tag against its `MANUAL_FIRST_VERSION` constant to decide whether the publish step may skip the npm push. A stale copy silently exempts the wrong cut.

## Decision

- `package.json` is the single truth. `lib/version.js` reads it, it does not repeat it.
- Every living claim is checked against it: the `Dockerfile` argument, the compose environment, the release workflow constant, the terms line, the shipped `meta.json`, the OpenAPI version and any root status or badge pin.
- Historical rows are exempt. A dated changelog entry, a wave ledger and a range pin such as `^1.4.0` state what was true then, so the checker does not read them.
- The checker carries its own negative controls: a throwaway tree with drifted claims must fail, and a clean one must pass.

## Consequences

A bump is one edit plus a regeneration, and the wall names the file that still carries the old number. The cost of the exempt rows is that a reader must know which surfaces are dated and which are living; the record is the answer.

## Alternatives rejected

- Generate every copy at build time. The terms page and the root status line are prose a person writes, so a generator would own language it should not.
- Check only `package.json` against `lib/version.js`. It misses the five copies that actually drifted.
- Allow a copy when it is "close enough". A version is exact or it is wrong.

## Evidence

- `package.json` line 3: the one hand-written version.
- `lib/version.js` line 60: the module reads `package.json` rather than repeating the number.
- `tests/version.test.js` line 95: `checkVersionTruth` and its list of living claims, plus the negative controls below it.
- `Dockerfile` line 30: the build argument that must match.
- `.github/workflows/release.yml` line 107: the `MANUAL_FIRST_VERSION` publish gate constant that a stale copy would exempt (used at line 172).
- `models/public/vant/meta.json` line 3: the shipped template metadata version.
