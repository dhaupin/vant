---
version: 0.8.6
permalink: /security/history-paths
layout: default
title: History Paths
nav_order: 137
description: 49 private brain paths were once fetchable from git history. The history was rewritten on 2026-12-19, no branch or tag reaches them now, and a ratchet keeps the class from returning.
---

# Private paths in git history

49 paths under `models/private/` were committed in July 2026 and earlier, then deleted from HEAD. The blobs stayed in history, where any clone could fetch them. On 2026-12-19 the history was rewritten and every remote ref was force-pushed, so **no branch or tag reaches them now**.

This page states what was measured before the rewrite, what the rewrite did, what it cannot reach, and the gate that stops the class from coming back.

## What was measurable before the rewrite

`node scripts/history-paths.js` reads `git log --all --name-only` and measures:

| Measurement | Before | After the rewrite |
|---|---|---|
| Private paths | 49 | 0 |
| Commits that touch them | 71 | 0 |
| Classes found | `brain` (49) | none |
| New since the baseline | 0 | 0 |

All 49 were `models/private/...`, added in July 2026 and earlier, removed from HEAD by a commit titled "Remove tracked private files". The content sampled in those blobs was brain prose and state: `identity.md`, `lessons.md`, `goals.md`, `.audit.json`, test fixtures such as `bulk1.md` and `stream/test`. No credentials were found in the sample: a privacy leak, not a credential leak, so no rotation was needed.

## The rewrite

Install `git-filter-repo` first (`pip install git-filter-repo` or your package manager); it is not bundled with git.

```bash
git filter-repo --path models/private --path secrets --invert-paths
```

It was run **once** over a bare mirror holding every remote ref (99 branches and 2 tags at the time), not just the long-lived branches, because a commit reachable from any ref keeps its blobs fetchable. Measured after the push:

- 0 private paths reachable from any remote ref, verified by a fresh bare fetch; the same check on 2026-12-21 (111 branches and 2 tags) reports 0 private paths
- every branch keeps its exact tree: all 99 branch trees and both tag trees compare identical before and after, so only SHAs moved
- the commit count fell by the 52 commits that touched nothing but private paths

The cost the previous version of this page described was real and was paid:

- Every existing collaborator clone still holds the old objects until it is re-cloned or reset.
- Every branch was rewritten in the same pass, so no branch re-introduces the old ancestors.
- Every commit hash changed. Recorded hashes that pointed at history had to be remapped: the published red-team log's fix commits now name the rewritten commits.
- The operation was destructive and needed an operator decision: branch protection was disabled for the push and restored after.

## What a clone can still fetch

`refs/pull/*` is not rewritten by a branch force-push. Every pull request keeps the head commit it was opened with, and those heads descend from the old history, so the old blobs stay reachable through `refs/pull/<n>/head` until GitHub garbage-collects them. Measured after the branch purge: 49 private paths still reachable from `refs/pull/788/head`.

The definitive removal is a **GitHub Support request** to purge unreachable objects and the pull-request refs for this repository. Nothing in the tree can do it.

## Stale local clones

A clone made before the rewrite can still hold old commits through stale local branches, stale remote-tracking refs, `refs/original/*`, or a stash. `git log --all` reads those local refs, so the gate reports `E_HISTORY_GROWTH` even when the remote is clean. That is a clone artifact, not a new leak. Do not add paths to `BASELINE` and do not rewrite shared refs to silence it.

Check the remote history in a fresh bare repository:

```bash
git init --bare /tmp/vant-remote.git
git -C /tmp/vant-remote.git fetch --filter=blob:none https://github.com/dhaupin/vant.git '+refs/heads/*:refs/heads/*' '+refs/tags/*:refs/tags/*'
git -C /tmp/vant-remote.git log --all --pretty=format: --name-only > /tmp/vant-remote-names.txt
node scripts/history-paths.js --from /tmp/vant-remote-names.txt
```

If the fresh check passes, the gate failure is local. Re-clone or prune the stale local refs only when you can confirm no work depends on them.

## The ratchet

`scripts/history-paths.js` now holds an **empty** `BASELINE`, which is the strongest form of the check: any private path in history is growth.

| Condition | Code | What it means |
|---|---|---|
| A private path in history is not in the baseline | `E_HISTORY_GROWTH` | A new commit leaked, or a rewrite was undone. Remove it before it is pushed. |
| A baseline path is no longer in history | `E_BASELINE_STALE` | The baseline rotted, or the scan missed refs. |

The old `E_EMPTY_BASELINE` refusal is gone. It existed so nobody could gut the list to pass while 49 paths sat in history; with the history clean an empty list is the correct state, and emptying it now makes the gate stricter rather than weaker.

```bash
node scripts/history-paths.js            # report; exit 1 on growth or rot
node scripts/history-paths.js --check    # the same check, spelled for CI
node scripts/history-paths.js --json     # machine output
node scripts/history-paths.js --repo ../other-checkout
node scripts/history-paths.js --from /tmp/name-only.txt   # grade a captured list
```

The classes gated are `models/private/`, `secrets/`, and `state/`, anchored at the repository root, plus any file named `.env` at any depth. A docs fixture such as `docs/security/history-paths.md` is not a false positive.

## How this relates to the leak scan

`scripts/scan-leaks.js` carries the `history-private` check. It reported a WARN while the paths were in history, because a fail would have stayed red on every run until the rewrite happened. That warning is now quiet: the measurement is zero.

## What is not covered

- `refs/pull/*` still reaches the old blobs until GitHub Support purges them.
- The gate is not a standalone workflow step. Its test (`tests/history-paths.test.js`) runs in the full wall (`node tests/run-all.js`), which CI runs on a full-history checkout (`fetch-depth: 0`). A shallow clone cannot see the history, and `tests/wall-checkout-depth.test.js` refuses a wall job that omits full history.
- The baseline is a path list, not a content audit.
- A future rewrite must repeat the whole-repository step: one `filter-repo` pass over a mirror of every ref, then one push of that graph. `filter-repo` is not idempotent, so a second pass moves every SHA again.
