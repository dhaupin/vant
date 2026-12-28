---
version: 0.8.6
permalink: /brain/memory-conflicts
layout: default
title: Memory Conflicts
description: The per-row revision, the typed conflict refusal, and the memory families that still write last-wins.
nav_order: 80
---

# Memory revisions and conflict refusal (vant#627)

Two writers can write the same memory row. Before this change the second write silently replaced the first, and both writers believed they had succeeded.

This page states what changed, what it does not cover, and how to resolve a conflict.

## The revision scheme

Every `memory.state()` row carries one integer, `rev`, inside its own JSON envelope:

```json
{ "value": { "body": "hold #4421 live" }, "rev": 3, "expiresAt": 1790000000000, "storedAt": 1789990000000 }
```

- `rev` starts at 1 on the first write and moves by one on every write.
- `forget()` is a write. The tombstone takes the next `rev`, so a writer that still holds the pre-delete revision is refused instead of resurrecting the row.
- The counter lives in the row, not in a sidecar file. The state family already round-trips one object through `brain.write` -> `brain.load`, so no second file and no second write exist. A sidecar would create the exact window this change closes.
- `rev` is the same counter as the #253 note `revision`. A note row carries both fields with the same value, and `lib/memory.js` writes one from the other, so the two can never drift.

A row written before this change has no `rev`. It reads as revision 0 (or as its note `revision`, for a note row), and the next write upgrades it to its next number. An old row is never refused forever, and `envelope: true` reads carry `legacyRevision: true` so a caller can tell "no counter yet" from "revision 0".

## The refusal

A write that names the revision it read is either applied or refused:

```js
const env = await memory.recall('invoice:4421', { envelope: true });  // env.rev === 3
await memory.state('invoice:4421', next, { expectRev: env.rev });
```

On a lost update the write throws a typed refusal:

```text
code:    E_MEMORY_CONFLICT
details: {
  schema: 'vant.memory-rev/1',
  key, expectedRev, actualRev,
  current:   { rev, value, storedAt, writers, durable, deleted, ... },  // the stored version
  attempted: { rev, value, storedAt },                                  // the refused version
  legacy:    false
}
```

The refusal carries both versions, so the caller can show a diff without a second read. `expectRev` must be a non-negative integer: anything else is `MEMORY_INPUT_INVALID`, not a coerced comparison.

A write with **no** `expectRev` keeps last-wins by default, exactly as before. This is deliberate: `tests/memory-rev.test.js` P11 pins that path, and the seven write doors below are unchanged. Naming the revision is how a caller opts into the refusal.

### Strict checked-write policy (T1196-VANT-FFF6H)

Set `VANT_MEMORY_REQUIRE_EXPECT_REV=1` or `true` to refuse every unchecked `memory.learn()`, `memory.state()` and `memory.forget()` write with a typed `MEMORY_INPUT_INVALID` refusal before any document, revision row or intent is touched. `0`, `false` or unset keep the default last-wins behavior; any other value is malformed and fails closed even when the caller passed `expectRev`. The policy is read on each call so a process can flip it per operation. Strict mode still allows checked writes (including internal reservation and `resolveConflict()` calls), and a stale `expectRev` still answers `E_MEMORY_CONFLICT`. `memory.distrust()` calls the state writer without `expectRev`, so under strict mode that operator write is refused too until the policy is turned off or the rule is set through a checked path; the failure is typed and writes nothing.

## What is covered, and what is not

Covered:

- `memory.state()` with `expectRev` (the state row family, `state/<key>.json.md`)
- `memory.forget()` with `expectRev`
- `recall(key, { envelope: true })` reports `rev` and `legacyRevision`
- `memory.learn()` with `expectRev` (a document; see below), and `memory.learnRev(key)` reads the revision to pass back
- `memory.resolveConflict()` and `vant memory resolve` apply a refused write's resolution and record it (see "Resolution")

The write doors that can adopt `expectRev` today, one per file. They do NOT pass it yet, so with `VANT_MEMORY_REQUIRE_EXPECT_REV` off they stay last-wins until a caller asks; under the strict policy they refuse typed instead of writing unchecked: `lib/api.js`, `lib/habitat.js`, `lib/nature.js`, `lib/mcp.js` (`vant_memory_state`), `bin/vant.js`, `bin/boot.js`, and `bin/memory.js`.

`learn()` documents (`<category>/<key>.md`) are covered by an **opt-in** CAS, because `query()` answers the author's content verbatim and a revision marker inside the document would become part of what the reader sees. The revision rides a reserved state row instead, keyed `learn-rev.<sha256(path)[0..32]>`:

```js
await memory.learn('notes/plan', 'v1', { expectRev: 0 });   // rev 1
const { rev } = await memory.learnRev('notes/plan');        // 1
await memory.learn('notes/plan', 'v2', { expectRev: rev }); // rev 2, or E_MEMORY_CONFLICT
```

The revision is **reserved before the document bytes move**, under the document's per-key cross-process lock, so a peer cannot read the reserved revision until the checked writer finishes. If the document write throws or is refused, the prior revision row is restored before the lock is released, so a failed write does not advance the revision. A write with **no** `expectRev` is still last-wins unless `VANT_MEMORY_REQUIRE_EXPECT_REV` is enabled - the existing `learn()` call sites are unchanged, exactly like the state doors.

### Cross-process checked-write lock

Checked writes (`expectRev`) serialize their whole re-read -> compare -> write body under the canonical house mutex from `lib/lock.js` (an O_EXCL/hard-link lock file under `models/private/<brain>/.locks/`, named through `lock.pathFor('memory-cas', <digest>, { brain })`). The lock is per storage key (hashed to a bounded id) and per brain, so unrelated keys do not block each other. It covers `state()`, `forget()`, `learn()` (revision row plus document bytes), and `resolveConflict()`. Two processes on one host that race the same revision therefore produce exactly one winner and one `E_MEMORY_CONFLICT`; the loser never reaches the document or state row. The wait is bounded (10 s) with a stale-lock takeover after 10 s + 2 s grace; if the lock is unavailable or the wait expires, the write fails closed with `LOCK_TIMEOUT` or `LOCK_FAILED` instead of running unlocked. Release happens in `finally`/the promise settle path, with the lock module's exit hook as a backstop.

The **semantic store** (`memory/experiences`, one JSON array rewritten whole) now **merges** instead of overwriting. An append re-reads the on-disk list and unions it with this process's rows by row `id` (older rows fall back to type + timestamp + payload), then applies the size cap to the OLDEST end. So a writer that loaded before a peer appended no longer erases the peer's row. `clear()` and `clearType()` pass no merge: a wipe must not resurrect what it erased.

### Crash recovery for checked learn writes (T1192-VANT-0Q2WS)

A checked `learn()` write now persists a **write-ahead intent** row (`state/learn-intent.<digest>.json`, reserved beside the `learn-rev.<digest>` revision row) before it reserves the new revision. The intent records the document path, workspace, revision row key, prior revision bytes, `priorDocHash`, `newDocHash`, `newRev`, byte count, timestamp and owning process. On a caught failure the prior revision row is restored and the intent is tombstoned as before.

If the process dies inside the checked-write body, the next recovery pass resolves the intent from the document bytes:

- the document matches `newDocHash`: the write is completed forward (the revision row is kept or restored at `newRev`) and the intent is cleared;
- the document does not match (the document write never landed): the prior revision row is restored and the intent is cleared.

Recovery runs automatically at the start of the next checked `learn()` for the same document (inside its checked-write lock), and explicitly through `memory.recover()` or `vant memory recover [--json]`. Each pending intent is resolved under its document's checked-write lock; an intent whose lock is held by a live writer is skipped (`skipped` in the report), never entered. A corrupt intent is reported in `errors` and does not stop recovery of other rows; the CLI exits 1 when any error is reported and 0 otherwise. The intent is tombstoned only after the recovery action succeeds, and both directions are idempotent, so a failed clear is retried safely.

`memory.recover({ allBrains: true })` and `vant memory recover --all [--json]` scan every brain returned by the brain registry (`brain.listBrains()`, resolved deterministically and sorted by name) in one pass. The report adds a `brains` array with one `{ name, scanned, completed, rolledBack, skipped, errors }` row per brain, labels each aggregate entry with its `brain`, and refuses with an error when the brain list exceeds 1000 entries instead of silently skipping any. The default `memory.recover()` remains single-brain and keeps its original report shape (no `brains` field).

Still NOT covered, and why:

1. **Simultaneous unchecked saves.** Merge-on-append narrows the window; it does not close it. Two processes that save the semantic store at the same instant can still interleave, and each reads the disk once. The honest claim is that a stale writer no longer drops a peer's row, not that the store is atomic. With `VANT_MEMORY_REQUIRE_EXPECT_REV` off, writes with **no** `expectRev` also skip the checked-write lock and stay last-wins, so a concurrent unchecked write can still overwrite a checked write; enabling the strict policy refuses those unchecked writes instead of running them.
2. **Cross-host concurrency and filesystem scope.** The lock coordinates processes that share the same filesystem path. It relies on local O_EXCL/hard-link semantics and a shared wall clock for stale takeover; network filesystems (NFS and similar) with weaker lock or mtime semantics are not guaranteed, and there is no distributed lock across hosts.
3. **A crash inside the checked-write body.** Process death between the revision reservation and the document write is now recovered from the write-ahead intent, but recovery needs a later pass (the next checked `learn()` for that key or `memory.recover()`), and it restores the prior revision row rather than prior document bytes: a torn document write that does not match `newDocHash` is rolled back at the revision layer, not repaired from a backup. Checked state/forget/resolveConflict writes are single row writes and carry no intent; the lock is still reclaimed by stale takeover after its window.

Brains that already have a `state/` directory on disk (including the shipped `models/public/vant/state/`) upgrade on the next write to each row, so the upgrade path is not theoretical.

## Resolution

A refused write carries both versions in `err.details.current` and `err.details.attempted`. `memory.resolveConflict()` applies the caller's choice as a normal revisioned write against the row's CURRENT revision, so a third writer still cannot be overwritten silently:

```js
try {
  await memory.state('invoice:4421', next, { expectRev: rev });
} catch (err) {
  if (err.code !== 'E_MEMORY_CONFLICT') throw err;
  await memory.resolveConflict('invoice:4421', {
    keep: 'current',                 // or 'attempted' / 'merged'
    value: mergedValue,              // required unless keep is 'current'
    resolvedBy: 'operator:dhaupin',
    reason: 'the stored version is the reviewed one'
  });
}
```

- `keep: 'current'` keeps the stored value, `keep: 'attempted'` writes the refused one, and `keep: 'merged'` writes the value the caller supplies.
- The resolution takes the next revision and writes a `memory_conflict_resolved` row to the audit chain: `{ key, kept, fromRev, toRev, resolvedBy, reason, currentWriters }`.
- A tombstoned row is refused (`MEMORY_INPUT_INVALID`): there is nothing to resolve, and resurrecting takes a separate explicit write (use `expectRev` when you want the revision check). The same code answers a bad `keep`, a missing `value` and an absent row.

## The operator verb

A refused write exists only in the caller that hit it, so the CLI asks the operator to name both halves of the conflict it is showing:

```bash
vant memory resolve invoice:4421 --expect-rev 2 --attempted '{"body":"draft"}'
```

It prints the stored side (`Stored: rev 3, value ...`) and the refused side (`Refused: rev 2, value ...`) in one read of the row, so the two revisions cannot disagree. The exit code says what happened:

| code | meaning |
|---|---|
| 0 | resolved, or `--expect-rev` still matches (no conflict) |
| 1 | refused: absent row, tombstone, or another typed refusal |
| 2 | usage: missing key, bad `--keep`, missing value |
| 3 | `E_MEMORY_CONFLICT`: `--expect-rev` is no longer the stored revision |

To resolve, name the winner. The reason is recorded with the decision:

```bash
vant memory resolve invoice:4421 --keep current --by operator:dhaupin --reason "the stored version is reviewed"
vant memory resolve invoice:4421 --keep attempted --attempted '{"body":"draft"}' --by operator:dhaupin
vant memory resolve invoice:4421 --keep merged --value '{"body":"hold #4421 live"}'
```

- `--keep current` keeps the stored value; `--keep attempted` writes the refused value (`--attempted` is also the value to write); `--keep merged` needs `--value`.
- The write goes through `resolveConflict()`, so it takes the row's CURRENT revision and a third writer still cannot be overwritten silently. The `memory_conflict_resolved` audit row is the same one the library writes - there is no second ledger.
- A stale `--expect-rev` still resolves when `--keep` is present: the CLI says the row moved and resolves against the current revision. Without `--keep`, the same state answers exit 3 and writes nothing.

## The law

Do not write over a row you have not read. Pass the revision you read. A write that loses must say so; a system that cannot tell a lost write from a completed one cannot tell data loss from success.
