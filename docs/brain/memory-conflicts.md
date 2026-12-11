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

Covered (the state row family, `state/<key>.json`):

- `memory.state()` with `expectRev`
- `memory.forget()` with `expectRev`
- `recall(key, { envelope: true })` reports `rev` and `legacyRevision`

Write doors that can adopt `expectRev` today, one line each. They do NOT pass
it yet, so they stay last-wins until a caller asks:
`lib/api.js:426`, `lib/habitat.js:1270`, `lib/nature.js:296`,
`lib/mcp.js:5808` (`vant_memory_state`), `bin/vant.js:514`,
`bin/boot.js:383`, `bin/memory.js:82`. That is 7 doors, and a census of
`.state(` call sites outside `lib/memory.js` finds 12 matches in total (the rest
are reads or comments).

NOT covered, and why:

1. **`learn()` documents** (`<category>/<key>.md`). `query()` answers the
   author's content verbatim, so a revision marker inside the file would become
   part of the document a reader sees. 8 call sites. Last-wins.
2. **The semantic store** (`memory/experiences`, one JSON array rewritten
   whole by `remember()` / `_save()`). 2 call sites. A CAS here would refuse a
   memory write because a peer appended one, which is a different negotiation
   than this issue asked for. Last-wins.
3. **Cross-host concurrency.** The CAS is read-then-write. Two processes on one
   host that write at the same instant can both pass the check. What the change
   removes is the SILENT loss: a caller that names its revision always hears
   about the loss. True atomicity would need an O_EXCL lock or a
   compare-and-swap in the storage layer, which `lib/storage/file.js` does not
   offer yet.

File families on disk in this tree today: 35 private brains and 5 public brains
carry a `state/` directory, so the upgrade path is not theoretical: the next
write to each of those rows moves it to revision 1.

## Resolution story

No resolver is wired yet. The pieces a resolver needs already exist:

- the refusal carries both versions (`details.current`, `details.attempted`);
- `recall(key, { envelope: true })` reads a tombstone loudly, so a resurrect
  attempt is visible as `deleted: true` plus the receipt;
- `state()` records the union of note `writers` across revisions, so a resolved
  row keeps every author.

Wiring lines for `vant memory resolve <key>` (not landed):

1. `lib/error.js`: add `MEMORY_CONFLICT: 'E_MEMORY_CONFLICT'` to `CODES`. The
   code is a literal string in `lib/memory-rev.js` today, so the tree's typed
   code list is one entry short.
2. `bin/vant.js`: a `resolve` verb under the memory command that prints
   `details.current` and `details.attempted`, takes `--keep current|attempted`,
   re-reads the row, and retries the write with the fresh `rev`.
3. Audit: record the resolution as a `memory_conflict_resolved` row.

## The law

Do not write over a row you have not read. Pass the revision you read. A write
that loses must say so; a system that cannot tell a lost write from a completed
one cannot tell data loss from success.
