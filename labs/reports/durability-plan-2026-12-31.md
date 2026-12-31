# Durability plan, 2026-12-31

Reading only. No code in this pass; this is the plan the daylight fix follows, in
the order I would land it. Evidence and the census list: `swallow-census-2026-12-31.md`.

## Finding 1 — `lib/vant.js:842` returns `success: true` over a failed write

`remember(key, content)` (line 827) writes the cache at 835, then `await getBrain().write('memory', key + '.md', content)` at 841 inside a try whose catch at 842 says "Brain write failed, but cache succeeded", and line 846 returns `{ success: true, key, content, ttl }` on both paths. The caller — there is none in the tree; the audience is the documented programmatic API (`docs/reference/api-runtime.md:89`, `docs/runtime/runtime.md:47`) — receives the same object whether the file landed or not, so it has nothing to branch on and no reason to retry. The key is read back by the recall half of the same function (line 855): cache first, then `brain.load('memory/' + key)`, which resolves to `memory/<key>.md` — the exact file the write targeted — and `brain.load` **throws** on a storage error or an open load circuit (`BRAIN_CIRCUIT_OPEN`, retryable), which the catch at 865 discards as `undefined`. So the reader sees the same answer for "never stored" and "stored, but this process could not read it", and after a restart the cache is gone: the value is simply missing. A person is told the write worked in exactly one place — the returned `{ success: true }`, which is also what the docs example prints.

**Smallest change.** Report the verdict instead of hiding it: keep the cache, and return `{ success: true, persisted: false, persistError }` when the write throws — the shape `lib/memory.js` already uses (`remember()` reports `persisted` + `persistError`, R25-7), so the tree gets one vocabulary rather than two.

**Pin that fails before it.** Stub `brain.write` to throw, call `vant.remember('k', 'v')`, assert `persisted === false` and that `persistError` names the failure. Today the object has no `persisted` key at all, so the assertion fails.

**Control.** The happy path keeps the old shape: a real write returns `{ success: true }` with `persisted` either absent or `true`, and the value still recalls from the cache. This is the half that stops the fix from turning every `remember` into a warning.

## Finding 2 — the `has()`/null seam in `lib/memory.js` collapses four facts into one

`_readStateEntry(storeKey, opts)` (line 2185) returns the parsed row, or `null` at line 2193 when the row is missing **or expired**, or `null` at line 2198 from the catch, which rethrows only `E_CLOCK_UNTRUSTED` (line 2197) and swallows everything else — a JSON parse failure, a decrypt refusal, a read-capability refusal, an fs error. So "the row was never written", "the row expired", "the row is there but corrupt" and "I was not allowed to read it" are one value. Its callers cannot tell them apart: `recall` (1927) answers `undefined`, `stateRevision` (1393) answers `null` ("no live row"), and `habitat.restore()`/`save()` — which read through `persistence.recall` — treat every case as "nothing saved", which is how a corrupt `_habitat` row becomes a seed snapshot written back over itself: no catch fires anywhere, so nothing warns.

**Smallest change.** Split the catch: keep the clock rethrow, and turn every other error into a typed `E_STATE_UNREADABLE` (with the store key and the cause) so an unreadable row refuses instead of reading as absent. The expiry branch stays `null` — that one is a legitimate absence.

**Pin that fails before it.** Write a deliberately corrupt `state/<key>.json` row into the scratch brain, call `recall(key)`, assert a typed refusal naming the row. Today it answers `undefined`, so the pin fails.

**Control.** A genuinely absent key still answers `undefined`, and an expired row still answers `undefined` — the fix must not turn a miss into an error, or every cold read in the tree starts throwing.

## Finding 3 — the two `habitat` catches, and the order they belong in

`restore()`'s catch (`lib/habitat.js:1471`) turns an unreadable store into an empty model — empty `workspaces`/`roles`/`boundaries`/`tokens`, no `_ensureDefaultWorkspace()` — and hands it to every caller through `getSharedReady()`'s `.catch(() => null)` with no line of warning; `save()`'s catch (`lib/habitat.js:1395`) then swallows the cross-process merge read and writes the whole snapshot anyway, which is how the emptiness becomes the record. Both are downstream of Finding 2: while an unreadable row still reads as absent, a refusal at either site cannot tell "there was nothing to read" from "I could not read it".

**Smallest change.** At 1395, refuse the write when the merge read threw — the module already does exactly this one guard higher up for the lock (`out.aborted` → "refusing unlocked write (fail-closed)"). At 1471, report `{ restored: false, reason }` so a caller does not act on an empty habitat.

**Pin that fails before it.** Force `persistence.recall` to throw, call `save()`, assert no write reached the store (a counting stub on `persistence.state`) and that the refusal is named. Today the write lands.

**Control.** A successful save with a healthy read still writes once and adopts a peer's newcomer, so the tombstone/merge behaviour is untouched.

## The order

1. **Finding 2 (the seam)** — first, because both habitat fixes depend on being able to tell absent from unreadable, and because it is the one path that needs no catch to do damage.
2. **Finding 1 (`vant.js:842`)** — smallest change in the set, user-facing, and it makes the API's claim match its behaviour before the next consumer is written against it.
3. **`habitat.save()`'s refusal (1395)** — the guard that stops a failed read from becoming a destructive write; it is three lines and mirrors an existing guard.
4. **`habitat.restore()`'s report (1471)** — the visibility half, so an operator learns the habitat is empty because it could not be read.
5. **`forum.js:969`** — last, and not a defect: the row has no reader anywhere, so the swallow loses nothing that anything consumes. If invites should survive a restart, the work is a reader, not a throw.

Nothing in this plan is needed for the 0.8.6 tag: every defect is latent until a read fails, and none of them is reachable from a healthy tree.
