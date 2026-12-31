# The swallow census, re-measured 2026-12-31

Read-only measurement. Nothing here is a fix; it is the list and the receipts a
durability pass starts from.

## Counts

| | rows | which |
|---|---|---|
| before (loose token) | 6 | `forum.js:969`, `habitat.js:1395`, `habitat.js:1471`, `nature.js:234`, `nature.js:323`, `vant.js:865` |
| after (callee token) | 4 | lib/context.js:564, lib/forum.js:969, lib/nature.js:234, lib/vant.js:842 |
| swallows total | 805 | unchanged: the token picks the LIST, not the count |

The loose token matched the bare words, so `persistence.recall(` and a cache
`set(` counted as writes, a comment saying "see save()" counted as a write, and
`getBrain().write(` counted as nothing. The token is now
`\.write\(|\.state\(|\bsave\(|\bpersist\b|atomicWrite` applied to the
try body with comments stripped.

## The rows, and whether a person would see a wrong answer

| row | what the try body does | documented in place |
|---|---|---|
| `lib/vant.js:842` | **a real durable write** — `getBrain().write(` — and the call still returns `{ success: true }` | yes |
| `lib/nature.js:234` | a real durable write — `this.save()` on a spark | yes |
| `lib/forum.js:969` | a real durable write — `brain.write("forum:invite:…")` that **no reader anywhere consumes** | yes |
| `lib/context.js:564` | **a store read**, still flagged: `memory.state(key, undefined)` is the get form of the same call (known noise, next pass) | yes |

Ranking for the daylight fix, worst first: `vant.js:842` (a success claim over a
failed durable write, in a documented API), `habitat.js:1471` + `habitat.js:1395`
(a read failure becomes an empty model, and the next write persists the emptiness —
both leave the list with this token because their try bodies read the store),
`nature.js:234` (a dropped beat, self-healing), `forum.js:969` (write-only row).

## The three run-time shapes measured

1. **A retryable throw, swallowed into an absence.** `brain.load` raises
   `BRAIN_CIRCUIT_OPEN` (retryable) when the load circuit is open; `vant.remember(key)`
   catches it and returns `undefined` — the same answer as "never stored".
2. **A typed refusal rethrown, then eaten one layer up.** `_readStateEntry`
   deliberately rethrows `E_CLOCK_UNTRUSTED`; `habitat.restore()` and `habitat.save()`
   catch everything, so the refusal becomes "no saved state" and "merge skipped".
3. **A corrupt row that never enters a catch at all.** `_readStateEntry` returns
   `null` on a parse failure, so an unreadable `_habitat` row reads as absent, no
   catch fires, and the next whole-snapshot save writes the seed over it. Fixing the
   two catches does not close this shape; that is the has()/null seam in
   `lib/memory.js`.
