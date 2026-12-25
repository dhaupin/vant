---
version: 0.8.6
permalink: /integrations/git-vector-mode
layout: default
title: Git Vector Mode
description: Keep the vector index in git - one committed MYCS3 base plus an append-only MYCD3 delta, merged with a four-line driver.
nav_order: 88
---

# Git Vector Mode

> The index lives in the repo. No daemon, no Python, no export step.

Vant's brain and docs are already git files. Git vector mode puts the index in the same repo, so a `git clone` gives a working vector store.

The store is two files:

| File | Role |
|------|------|
| `store.mycs3` | Committed base snapshot. It holds the keys, payloads and packed codes, plus a SHA-256 trailer. |
| `store.mycs3.delta` | Append-only journal of puts and deletes (`MYCD3`). Each record carries a CRC32. |

The base never changes when you add a document. New rows go to the delta. A reader replays the delta over the base and the last write for a key wins.

## What it costs

Measured on the real corpus: 1907 Vant chunks at 384D.

| Step | Size |
|------|-----:|
| Committed base | 1,393,325 B |
| Branch a delta, 3 chunks | 4,803 B |
| Branch b delta, 3 chunks | 4,809 B |
| Merged delta | 9,606 B |
| Merged store | 1,913 rows, 6 delta records |

The repository is 1.1 MB after `git gc`. The merged delta is 0.7% of the base. A fresh `git clone` of that repo answers the same top-5 as the original on all six test queries. The Python reader and the Node reader agree on the same top-5 keys, in the same order.

## The merge driver

Plain git cannot merge the journal. Both of these fail with `Cannot merge binary files`:

- `git merge` with no attributes.
- `git merge` with `*.delta merge=union` (union is text-only).

A four-line driver does the merge. It appends the other branch's records and drops the second copy of the six-byte magic.

```sh
#!/bin/sh
# Example only: this repository does not ship the script. Save it at
# scripts/merge-myc-delta.sh if you use this merge driver.
# %O %A %B -> base, current, other
{ cat "$2"; tail -c +7 "$3"; } > "$2.tmp" && mv "$2.tmp" "$2"
```

Register it in the repo:

```text
# .gitattributes
*.mycs3 binary
*.delta merge=mycmerge
```

```sh
git config merge.mycmerge.name "mycelium delta concat"
git config merge.mycmerge.driver "./scripts/merge-myc-delta.sh %O %A %B"
```

The driver is not shipped upstream yet. See [mycelium #49](https://github.com/dhaupin/mycelium/issues/49).

## Two rules

1. **Append, do not rebuild.** A rebuild with a fresh codec fit re-encodes the whole corpus. Measured on 200 docs at 64D: a rebuild after one new doc kept 0 of 200 old codes, and only the first 6 bytes of the 20,614-byte file stayed the same. The append path kept 210 of 210 codes and added 101 B.
2. **Compaction is a deliberate step.** Compaction keeps the existing fit and appends the new codes. Run it on release, commit the new base, and delete the delta in the same commit.

## The pinned reader and wire

Vant does not track mycelium `main`. The Node reader is copied in at one commit: `lib/vendor/mycelium/` holds `mycelium-snapshot.js` and `codec-core.js`, and `VENDOR.json` records the commit (`2584986`), the upstream and local sha256 of every declared file, the container versions the reader was vendored for (`MYCS3` / `MYCD3`), and each `[vant-vendor]` patch.

`tests/mycelium-pin.test.js` fails when a declared file no longer matches its recorded hash, and the failure names the remedy: re-vendor from the recorded commit and re-run the format tests.

A newer container is refused by name, never parsed best-effort:

| Input | Result |
| --- | --- |
| `MYCS1`/`MYCS2`/`MYCS3`, `MYCD1`/`MYCD2`/`MYCD3` | read |
| `MYCS4` or `MYCD4` | `E_MYCELIUM_FORMAT_UNSUPPORTED` (re-vendor deliberately) |
| a different sidecar `contract` | `E_MYCELIUM_CONTRACT_UNSUPPORTED` |

`vant doctor` prints the pinned commit, the container versions and the wire contract on one line. It does not contact the sidecar (the doctor opens no sockets), so a live health answer comes from a vector search, not from doctor.

## Limits you should know

- **Same-key writes on two branches are silent.** Last write wins. There is no marker and no counter. See [mycelium #49](https://github.com/dhaupin/mycelium/issues/49).
- **A zero-byte `.delta` is refused** by upstream mycelium. The vendored Node reader treats it as "no records" (`[vant-vendor] patch 2`) so a git checkout or a `touch` cannot make a good snapshot unreadable, but do not rely on another reader doing the same. See [mycelium #50](https://github.com/dhaupin/mycelium/issues/50).
- **A base conflict needs canonical order.** Two branches that both compact hold the same codes in a different order, so the files differ. Sorted keys make them identical, but the flag is not shipped. See [mycelium #52](https://github.com/dhaupin/mycelium/issues/52).
- **The writer must choose append.** A rebuild from source files refits. The lane's connector appends (`addAsync`, `addBulk`) and the adapter re-indexes a file by re-appending its stable chunk ids. See [Vant #713](https://github.com/dhaupin/vant/issues/713).

## When not to use it

- The store changes on every request. Every write is a commit, and a commit per document is noise.
- A sidecar or a remote index already runs. Two write paths on one store will fight.

## Where to look next

- [Vector Modes](/vant/reference/vector-modes) - the mode key and what each mode resolves to.
- [Search](/vant/memory/search) - the retrieval lanes that read this store.
- [Storage](/vant/reference/storage) - the vector storage surface.
