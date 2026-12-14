---
version: 0.8.6
permalink: /brain/memory-conflicts
layout: default
title: Memory Conflicts
description: The per-row revision, the typed conflict refusal, and the memory families that still write last-wins.
nav_order: 80
---

# Memory revisions and conflict refusal (vant#627)

Two writers can write the same memory row. Before this change the second write
silently replaced the first, and both writers believed they had succeeded.

This page states what changed, what it does not cover, and how to resolve a
conflict.

## The revision scheme

Every `memory.state()` row carries one integer, `rev`, inside its own JSON
envelope:

```json
{ "value": { "body": "hold #4421 live" }, "rev": 3, "expiresAt": 1790000000000, "storedAt": 1789990000000 }
```

- `rev` starts at 1 on the first write and moves by one on every write.
- `forget()` is a write. The tombstone takes the next `rev`, so a writer that
  still holds the pre-delete revision is refused instead of resurrecting the
  row.
- The counter lives in the row, not in a sidecar file. The state family already
  round-trips one object through `brain.write` -> `brain.load`, so no second
  file and no second write exist. A sidecar would create the exact window this
  change closes.
- `rev` is the same counter as the #253 note `revision`. A note row carries
  both fields with the same value, and `lib/memory.js` writes one from the
  other, so the two can never drift.

A row written before this change has no `rev`. It reads as revision 0 (or as
its note `revision`, for a note row), and the next write upgrades it to its next
number. An old row is never refused forever, and `envelope: true` reads carry
`legacyRevision: true` so a caller can tell "no counter yet" from "revision 0".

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

The refusal carries both versions, so the caller can show a diff without a
second read. `expectRev` must be a non-negative integer: anything else is
`MEMORY_INPUT_INVALID`, not a coerced comparison.

A write with **no** `expectRev` keeps last-wins, exactly as before. This is
deliberate: `tests/memory-rev.test.js` P11 pins that path, and the seven write
doors below are unchanged. Naming the revision is how a caller opts into the
refusal.

## What is covered, and what is not

Covered:

- `memory.state()` with `expectRev` (the state row family, `state/<key>.json`)
- `memory.forget()` with `expectRev`
- `recall(key, { envelope: true })` reports `rev` and `legacyRevision`
- `memory.learn()` with `expectRev` (a document; see below), and `memory.learnRev(key)` reads the revision to pass back
- `memory.resolveConflict()` and `vant memory resolve` apply a refused write's resolution and record it (see "Resolution")

Write doors that can adopt `expectRev` today, one line each. They do NOT pass it yet, so they stay last-wins until a caller asks:
`lib/api.js:429`, `lib/habitat.js:1333`, `lib/nature.js:296`,
`lib/mcp.js:6055` (`vant_memory_state`), `bin/vant.js:536`,
`bin/boot.js:383`, `bin/memory.js:233`. That is 7 doors, and a census of
`.state(` call sites outside `lib/memory.js` finds 12 matches in total (the rest
are reads or comments).

`learn()` documents (`<category>/<key>.md`) are covered by an **opt-in** CAS, because `query()` answers the author's content verbatim and a revision marker inside the document would become part of what the reader sees. The revision rides a reserved state row instead, keyed `learn-rev.<sha256(path)[0..32]>`:

```js
await memory.learn('notes/plan', 'v1', { expectRev: 0 });   // rev 1
const { rev } = await memory.learnRev('notes/plan');        // 1
await memory.learn('notes/plan', 'v2', { expectRev: rev }); // rev 2, or E_MEMORY_CONFLICT
```

The revision is **reserved before the document bytes move**, so two checked writers cannot both pass the check and then overwrite each other. Two honest limits: a crash between the reservation and the document write leaves the revision one ahead of the file, and a write with **no** `expectRev` is still last-wins - the 8 existing `learn()` call sites are unchanged, exactly like the state doors.

The **semantic store** (`memory/experiences`, one JSON array rewritten whole) now **merges** instead of overwriting. An append re-reads the on-disk list and unions it with this process's rows by row `id` (older rows fall back to type + timestamp + payload), then applies the size cap to the OLDEST end. So a writer that loaded before a peer appended no longer erases the peer's row. `clear()` and `clearType()` pass no merge: a wipe must not resurrect what it erased.

Still NOT covered, and why:

1. **A simultaneous save.** Merge-on-append narrows the window; it does not close it. Two processes that save at the same instant can still interleave, and each reads the disk once. The honest claim is that a stale writer no longer drops a peer's row, not that the store is atomic.
2. **Cross-host concurrency.** The CAS is read-then-write. Two processes on one host that write at the same instant can both pass the check. What the change removes is the SILENT loss: a caller that names its revision always hears about the loss. True atomicity would need an O_EXCL lock or a compare-and-swap in the storage layer, which `lib/storage/file.js` does not offer yet.

File families on disk in this tree today: 35 private brains and 5 public brains
carry a `state/` directory, so the upgrade path is not theoretical: the next
write to each of those rows moves it to revision 1.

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
- A tombstoned row is refused (`MEMORY_INPUT_INVALID`): there is nothing to resolve, and resurrecting takes an explicit `expectRev` write. The same code answers a bad `keep`, a missing `value` and an absent row.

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

Also still open: `MEMORY_CONFLICT: 'E_MEMORY_CONFLICT'` is not in `lib/error.js` `CODES` (the code is a literal in `lib/memory-rev.js`), so the typed-code list is one entry short.

## The law

Do not write over a row you have not read. Pass the revision you read. A write
that loses must say so; a system that cannot tell a lost write from a completed
one cannot tell data loss from success.
