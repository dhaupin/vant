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

## The store

Since T1265 the rows live in [`labs/tasks/`](https://github.com/dhaupin/vant/tree/axolotl/labs/tasks), the [`@creadev.org/tasks`](https://www.npmjs.com/package/@creadev.org/tasks) store: one markdown table per lane (`VANT.md`, `DOCS.md`), a generated `README.md` index, dated session notes under `log/`, and `tasks.config.json`, which says which id family the store mints.

```json
{
  "id": {
    "family": "slot",
    "epoch": "2026-01-01",
    "numbers": "lane",
    "accepts": ["slot", "serial"]
  }
}
```

- **`family: "slot"`** mints `T<slot>-<LANE>-<nonce>`, where the slot is a five-character Crockford base32 minute counter since `epoch`. Two agents in two clones cannot mint the same key without talking to each other, which is the property the serial allocator below cannot offer. A slot is an allocation bucket, not a timestamp: ordering stays logical.
- **`accepts: ["slot", "serial"]`** keeps the migrated serial history readable. Every key minted before the switch is serial (`T1000-VANT-2DD6A`), and a store that did not declare the family would stop reading them on the tolerance deadline.
- **`numbers: "lane"`** states what the history already is: vant minted `T1018` twice, once in `DOCS` and once in `VANT`, so numbers are per-lane here. Under the default (`global`) the migrated store fails with `number-collision`.

`labs/TASKS.md` is now a pointer to the store. `labs/TASKS-ARCHIVE.md` keeps the pre-pass-170 history verbatim, and the migrated pass record (every `## Pass <n>` entry, in order) is `labs/tasks/log/2026-12-31.md`.

## Grammar

```text
T<slot>-<LANE>-<nonce>            T0FZVZ-VANT-51D67      (minted now)
T<number>-<LANE>-<nonce>          T1000-VANT-2DD6A       (serial, pre-T1265)
```

- `T` is literal and uppercase.
- `<slot>` is five Crockford Base32 characters carrying at least one letter (an all-digit slot would read as a serial number), counting minutes since the configured epoch. `<number>` is three or more digits: the serial family the history uses, still read and still checked. Either way the token is an ordering hint, not a global uniqueness guarantee.
- `<LANE>` is an uppercase lane token: `VANT`, `SEC`, `BRAIN`, `MESH`, `WEB`, `DOCS`, `CI`, `PERF`, `OPS`, `DATA`, `TRAVEL`, `GOV`, `REL`. The lane is part of the key, not a label.
- `<nonce>` is exactly five Crockford Base32 characters: `0123456789ABCDEFGHJKMNPQRSTVWXYZ`. It excludes `I`, `L`, `O`, and `U` to avoid visual ambiguity.

The full key is canonical. `T1000-VANT` is a readable base name, but branches, pull request titles, commit subjects, and report filenames use the full key.

**The vant namespace starts at T1000.** That keeps a vant key from ever colliding with a mycelium key (T1-T999), and it means every vant key carries both a lane and a nonce.

## Why a nonce

The number keeps keys readable and ordered. The nonce protects the namespace when two allocators race or when several agents work in the same lane. Five Crockford Base32 characters give 33,554,432 values; the cost is five characters.

The nonce does not replace allocation discipline. Two tasks that share a base key are a detectable near-collision, not a valid outcome.

## Allocation

The main thread allocates every key, from the store:

```bash
npx creadev-tasks mint --lane VANT --owner <you>
npx creadev-tasks claim <KEY> --owner <you>          # before the work starts
npx creadev-tasks add --lane VANT --key <KEY> --title "..." --status "in progress"
npm run tasks -- check labs/tasks --strict           # what CI runs
```

`mint` is atomic against the store: it reserves the key in `labs/tasks/reserved.json` and refuses to hand out one that is already reserved or present. `claim` refuses a row someone else holds; `release` puts it back when a run dies, `close` marks it done.

The legacy allocator is still here, and still reads the store:

```bash
npm run task-ids -- next --lane VANT
```

`next` scans the store's lane files plus the pointer (`labs/TASKS.md`), the artifact directories (`labs/reports/`, `labs/data/`), and open pull request titles and bodies. It fails closed (exit 2) when GitHub is unreachable; `--offline` is the explicit local-only escape hatch. It mints serial keys, so prefer `creadev-tasks mint` unless you are working on the gate itself.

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

The store keeps a row per key, in the lane file (`labs/tasks/VANT.md`). The column order is fixed and checked:

```markdown
| id | title | status | owner | updated | links |
| --- | --- | --- | --- | --- | --- |
| T1000-VANT-2DD6A | the 403 deferral classification | done | openhands | 2026-12-31 | #789 |
```

`status` is one of `todo`, `in progress`, `blocked`, `cancelled`, `done`; `updated` is `YYYY-MM-DD`; `links` is space-separated issue or pull request refs. What shipped belongs in `log/<date>.md`, not in a row.

## Migration

- Merged keys are frozen. Do not rewrite history to add nonces.
- Unmerged work may be renumbered before merge.
- New work starts at T1000 with a nonce.
- A duplicate base is resolved by renumbering one task, not by keeping two tasks with the same base.
- Update the allocator, the tests, CI, and the launch prompt together. A key format that is not enforced in CI will drift.

## Where the port differs from the reference

`scripts/task-ids.js` is a port of mycelium's `scripts/task_ids.py` with the key grammar, nonce alphabet, and check rules kept identical, so keys interoperate across the two repositories. Four things are vant-shaped:

1. **The ledger dialect.** The rows moved into the store's lane tables (T1265), and the pass record lives in `labs/tasks/log/<date>.md` as prose (`## Pass <n>` headings). The parser reads the pointer doc plus every lane file, and accepts both a table row and a `Task key: T###-LANE-<nonce>` line, so a pass entry can carry its key without the ledger being restructured.
2. **The namespace offset.** Keys start at T1000 (see above).
3. **The transport.** The GitHub scan uses `lib/network.fetch` instead of shelling out to `gh`, so the house domain policy and circuit breaker apply to the allocator's own request.
4. **Batch pull requests.** A pull request may declare several keys, because this repo batches work into one pull request instead of opening one per issue.
