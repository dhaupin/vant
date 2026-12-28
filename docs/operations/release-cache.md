---
version: 0.8.6
permalink: /operations/release-cache
layout: default
title: Release cache policy
description: A CI cache is a directory one run writes and a later run restores, so the rule is that a release build restores nothing and no workflow caches a dependency tree.
nav_order: 124
---

# Release cache policy

A CI cache is a directory an earlier run wrote and a later run restores. That helps a test lane and harms a release lane. A cached dependency tree runs inside the build that produces the artifact, so the artifact inherits a clean build's provenance while executing the cached entry.

## The rule

1. No workflow caches `node_modules`. A dependency tree is `npm ci`'s job, and `npm ci` deletes `node_modules` and reinstalls it from the lockfile.
2. The audit classifies `release.yml`, `publish.yml` and `docker.yml` as release-class; this repo has `release.yml` and `docker.yml`. A release-class workflow declares no cache: no `actions/cache` step and no `setup-node` `cache:`. A release build starts from a fresh install.
3. A cache key or `restore-keys` entry is never built from PR-controlled context (`github.head_ref`, `github.event.pull_request.*`, `refs/pull`). A key a pull request chooses is a key a pull request can pre-fill.
4. A release-class `run:` block uses `npm ci`, never a bare `npm install`. A global install (`npm install -g`) is not this rule.

## What this tree does, measured

`node scripts/release-cache-audit.js` on the current tree answers:

```text
RELEASE CACHE AUDIT: PASS (7 workflows, 2 release-class, 0 actions/cache step(s),
11 setup-node cache directive(s), 0 node_modules cache(s), 0 finding(s))
```

| Workflow | Class | Cache declared | What it restores |
|---|---|---|---|
| `test.yml` | ci | 11 `setup-node` `cache: npm` directives | the npm download directory |
| `release.yml` | release | none | nothing |
| `docker.yml` | release | none | nothing |
| `docs.yml` | ci | none in this file | the reusable lane owns its own steps |
| `eyes-spot.yml` | ci | none | nothing |
| `staging-ff-sync.yml` | ci | none | nothing |
| `dependabot-automerge.yml` | ci | none | nothing |

Two `setup-node` directives name a `cache-dependency-path` (`web/dashboard/package-lock.json`, `web/relay/package-lock.json`), so each app lane keys its entry on its own lockfile.

## Why a setup-node cache is not a `node_modules` cache

`actions/setup-node` with `cache: npm` caches the package manager's download directory, not the installed tree. Its key is derived from the runner OS, the node version and a hash of the lockfile, and `npm ci` still verifies every tarball against the integrity hash in `package-lock.json`. A poisoned tarball therefore fails the install.

The rule therefore bans a dependency tree, not every cache. Banning the download directory would cost minutes of runner time per job and buy nothing; the lockfile already answers for the bytes.

## Where a cache can cross a branch boundary

GitHub scopes a cache entry to the ref that wrote it. A pull-request entry belongs to that pull request, and base-branch runs do not restore it; pull requests may restore default-branch entries. Trust flows one way, down from the protected branch.

This policy does not rest on that scoping. The release lane restores nothing at all, so no scoping rule has to be correct for a release build to be clean.

## The gate

```bash
node scripts/release-cache-audit.js            # human summary, exit 1 on a finding
node scripts/release-cache-audit.js --json     # the census as data
node scripts/release-cache-audit.js --root DIR # another tree (tests)
```

Every finding names the rule, the file and the line:

```text
FAIL node-modules-cache ci.yml:6 - actions/cache step caches a node_modules tree: a PR can write the entry a later build restores
```

The rules are `node-modules-cache`, `release-cache`, `pr-controlled-key` and `release-install`. Exit 0 is clean, 1 is a finding, 2 is a usage or IO error (a missing workflows directory is not "no findings").

## Residual

- A reusable or composite workflow called from a release lane can contain a cache, and its text is not in this tree. `docs.yml` calls `dhaupin/freestruct/.github/workflows/docs-lane.yml`; that lane's steps are audited by its own repository. A release lane in this tree declares no cache, so nothing here reaches one.
- The gate reads workflow text, not the rendered workflow. A cache created through the API instead of a workflow file is outside its reach.

## Pins

`tests/release-cache.test.js` (11 pins). C2, C3, C4, C6, C7 and C8 are behavioural: each goes green only while its rule is in the gate, verified by removing that rule. C1, C5 and C9 are the controls: a cache that is not a dependency tree, on a lane that is not release-class, stays allowed. C10 checks the release lane's installs, and C11 checks the CLI exit codes. C9 pins the numbers in the table above, so a new cache in a release lane fails here.
