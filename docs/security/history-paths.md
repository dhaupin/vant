---
version: 0.8.6
permalink: /security/history-paths
layout: default
title: History Paths
nav_order: 137
description: 49 private brain paths are still in git history. This page states what a clone can fetch, why the history was not rewritten, and the ratchet that stops the class from growing.
---

# Private paths in git history

A clone of this repository can fetch 49 paths under `models/private/`. They are not in the working tree. They are in the objects that older commits reference, and `git log` still walks them.

This page states the position plainly: the paths are still there, the history was not rewritten, and the forward-looking gate is what keeps the list from growing. A reader who wants the removal done should know it is a separate decision with a real cost, not a forgotten task.

## What is measurable

`node scripts/history-paths.js` reads `git log --all --name-only` and measures:

| Measurement | Value |
|---|---|
| Paths scanned | every path in `git log --all` (the total grows with the repo) |
| Private paths | 49 |
| Commits that touch them | 71 |
| Classes found | `brain` (49) |
| New since the baseline | 0 |

All 49 are `models/private/…`. They were added in July 2026 and earlier, and removed from HEAD by a commit titled "Remove tracked private files". The blobs stayed.

The content sampled in those blobs is brain prose and state: `identity.md`, `lessons.md`, `goals.md`, `.audit.json`, test fixtures such as `bulk1.md` and `stream/test`. No credentials were found in the sample. So this is a privacy leak, not a credential leak, and the response differs: a credential would force rotation, this does not.

## What a clone can fetch

`git clone` gives every object reachable from any ref, which includes every commit that ever held these paths, on every branch still present on the remote. A path that was deleted in commit N is still in commit N-1.

A path is reachable today when it appears in `git log --all`. That is exactly the set the ratchet grades. It is not "removed" because HEAD does not list it.

## Why the history was not rewritten

Removal means `git filter-repo --path models/private --path secrets --invert-paths` and a force-push. That has a cost the code cannot pay on its own:

- Every collaborator clone keeps the old objects until it is re-cloned. A rewrite does not reach a clone that already exists.
- Every open branch and pull request must be rebased onto the rewritten history, or it re-introduces the objects.
- Every commit hash changes, so any recorded hash in a changelog, a receipt, or a review comment stops resolving.
- The operation is destructive and cannot be undone from the remote. It needs an operator decision and a coordination window.

None of that is a reason to keep the paths. It is a reason to make the decision explicit instead of letting an agent force-push a shared branch.

## The ratchet

`scripts/history-paths.js` freezes the 49 paths in a `BASELINE` list and fails on two conditions, both of which are real defects:

| Condition | Code | What it means |
|---|---|---|
| A private path in history is not in the baseline | `E_HISTORY_GROWTH` | A new commit leaked. Remove it before it is pushed. |
| A baseline path is no longer in history | `E_BASELINE_STALE` | History was rewritten (shrink the list) or the scan missed refs (fix the scan). |

An empty allow-list is refused too (`E_EMPTY_BASELINE`): a gate that grades nothing must not report green.

```bash
node scripts/history-paths.js            # report, exit 0
node scripts/history-paths.js --check    # exit 1 on growth or rot
node scripts/history-paths.js --json     # machine output
node scripts/history-paths.js --repo ../other-checkout
node scripts/history-paths.js --from /tmp/name-only.txt   # grade a captured list
```

The classes gated are `models/private/`, `secrets/`, `state/` and `.env`, anchored at the repository root, so a docs fixture such as `docs/security/history-paths.md` is not a false positive. Only `brain` appears in history today; the other three are gated before they do.

## How this relates to the leak scan

`scripts/scan-leaks.js` already has a `history-private` check. It reports a WARN, not a FAIL, and that is deliberate: a fail would stay red on every run until the rewrite happens, and a gate that is always red gets switched off. This page's script is the other half. It does not ask "is the old history clean" (it is not, and that is recorded here). It asks "did the class grow since the last measurement", which is answerable yes or no on every run.

## What is not covered

- The old 49 paths are still fetchable. This page and the ratchet do not change that.
- The script is not wired into a workflow yet. It runs by hand and in its test suite (`tests/history-paths.test.js`, 33 checks). A CI step is the natural next move.
- The baseline is a path list, not a content audit. It proves which files are in history, not what a stranger can learn from them.
- A rewrite would need a follow-up measurement: after `filter-repo`, the honest move is to shrink `BASELINE` to what remains, which is what `E_BASELINE_STALE` will demand.
