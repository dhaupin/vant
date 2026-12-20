---
version: 0.8.6
permalink: /reference/task-ids
layout: default
title: Task IDs
description: Portable T###-LANE-<nonce> keys - allocation, validation, and the naming rule that ties a branch to its receipt.
nav_order: 118
---

# Task IDs

A task key names one unit of work across its branch, pull request, report, receipt, and ledger row. The key is allocated once, before a branch starts, and is never guessed by the agent doing the work.

## Grammar

```text
T<number>-<LANE>-<nonce>          T1000-VANT-2DD6A
```

- `T` is literal and uppercase.
- `<number>` is three or more digits. It is a monotonic ordering hint, not a global uniqueness guarantee.
- `<LANE>` is an uppercase lane token: `VANT`, `SEC`, `BRAIN`, `MESH`, `WEB`, `DOCS`, `CI`, `PERF`, `OPS`, `DATA`, `TRAVEL`, `GOV`, `REL`. The lane is part of the key, not a label.
- `<nonce>` is exactly five Crockford Base32 characters: `0123456789ABCDEFGHJKMNPQRSTVWXYZ`. It excludes `I`, `L`, `O`, and `U` to avoid visual ambiguity.

The full key is canonical. `T1000-VANT` is a readable base name, but branches, pull request titles, commit subjects, and report filenames use the full key.

**The vant namespace starts at T1000.** That keeps a vant key from ever colliding with a mycelium key (T1-T999), and it means every vant key carries both a lane and a nonce.

## Why a nonce

The number keeps keys readable and ordered. The nonce protects the namespace when two allocators race or when several agents work in the same lane. Five Crockford Base32 characters give 33,554,432 values; the cost is five characters.

The nonce does not replace allocation discipline. Two tasks that share a base key are a detectable near-collision, not a valid outcome.

## Allocation

The main thread allocates every key:

```bash
npm run task-ids -- next --lane VANT
```

`next` scans the ledger (`labs/TASKS.md`), the artifact directories (`labs/reports/`, `labs/data/`), and open pull request titles and bodies. It fails closed (exit 2) when GitHub is unreachable; `--offline` is the explicit local-only escape hatch.

Put the full key in the agent's launch prompt. The agent must not choose its own key. Start the pull request title with it.

## Validation

```bash
npm run lint:task-ids                  # local tree, runs in CI on every push
npm run task-ids -- check --github     # also grades open PR declarations
```

`check` exits non-zero when it finds:

- a duplicate full key
- a duplicate base key with different nonces
- a key from T1000 onward without a nonce
- a key from T1000 onward without a lane
- a `Task key:` line that does not parse (a typo is a finding, never silence)
- an artifact with no ledger mention

`check --github` also refuses a pull request that declares no key, declares a key already in the ledger, or reuses a base already claimed. A batch pull request may declare several keys; that is the expected shape here, because work is batched rather than opened one pull request per issue.

## Naming

Use the full key consistently:

| Surface | Example |
| --- | --- |
| Branch | `vant/t1000-2dd6a-403-deferral` |
| Report | `labs/reports/T1000_VANT_2DD6A_403_DEFERRAL.md` |
| Receipt | `labs/data/probe_t1000_2dd6a.json` |
| PR title | `fix(network): a rate-limited 403 is a wait (T1000-VANT-2DD6A)` |
| Commit | `fix(network): a rate-limited 403 is a wait (T1000-VANT-2DD6A)` |

The ledger keeps a row per key:

```markdown
| Key | What it is | Status |
| --- | --- | --- |
| T1000-VANT-2DD6A | the 403 deferral classification | landed |
```

## Migration

- Merged keys are frozen. Do not rewrite history to add nonces.
- Unmerged work may be renumbered before merge.
- New work starts at T1000 with a nonce.
- A duplicate base is resolved by renumbering one task, not by keeping two tasks with the same base.
- Update the allocator, the tests, CI, and the launch prompt together. A key format that is not enforced in CI will drift.

## Where the port differs from the reference

`scripts/task-ids.js` is a port of mycelium's `scripts/task_ids.py` with the key grammar, nonce alphabet, and check rules kept identical, so keys interoperate across the two repositories. Four things are vant-shaped:

1. **The ledger dialect.** The ledger here is prose (`## Pass <n>` headings), not a table. The parser accepts both a table row and a `Task key: T###-LANE-<nonce>` line, so a pass entry can carry its key without the ledger being restructured.
2. **The namespace offset.** Keys start at T1000 (see above).
3. **The transport.** The GitHub scan uses `lib/network.fetch` instead of shelling out to `gh`, so the house domain policy and circuit breaker apply to the allocator's own request.
4. **Batch pull requests.** A pull request may declare several keys, because this repo batches work into one pull request instead of opening one per issue.
