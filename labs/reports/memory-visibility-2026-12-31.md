# Memory visibility - code mismatches for the owning lanes (2026-12-31)

Branch: `agent/docs-memory-visibility` (from `axolotl`).
Scope: issue #902, comment `8252802959`, section (a) "Docs to reword" - the pages that claimed a
write is seen by a running reader.

The docs side is fixed in the same branch (`docs/memory/memory-store.md` and the pages listed in
the CHANGELOG). Everything below is a place where the CODE decides the behaviour and the doc had
to follow it. Each item carries the command and both answers so the owning lane can decide without
re-measuring. None of these were changed here: this pass is doc-only.

## 1. `query()` has no `fresh` escape while `recall()` does (memory lane)

A state row can be re-read in-process; a learned document cannot.

```bash
# state row: fresh re-reads
node -e "process.env.VANT_GATE_STRICT='0';const m=require('./lib/memory');
require('child_process').execFileSync(process.execPath,['bin/vant.js','memory','state','k','v1'],{env:process.env});
(async()=>{console.log(await m.recall('k'));
require('child_process').execFileSync(process.execPath,['bin/vant.js','memory','state','k','v2'],{env:process.env});
console.log(await m.recall('k'), await m.recall('k',{fresh:true}));})()"
```

Measured: `v1` then `v1 v2` - the plain read is stale, `{ fresh: true }` re-reads.

```bash
# learned document: fresh is accepted and ignored
node -e "process.env.VANT_GATE_STRICT='0';const m=require('./lib/memory');
const r=require('child_process');
r.execFileSync(process.execPath,['bin/vant.js','memory','learn','probe/q1','v1'],{env:process.env});
(async()=>{console.log(await m.query('probe/q1'));
r.execFileSync(process.execPath,['bin/vant.js','memory','learn','probe/q1','v2'],{env:process.env});
console.log(await m.query('probe/q1'), await m.query('probe/q1',{fresh:true}));})()"
```

Measured: `v1` then `v1 v1`, while `lib/memory.js` writes `v2` to
`models/private/<brain>/probe/q1.md` on the second learn (verified by reading the file).

Cause: `query()` (lib/memory.js:1543) reads `this._cache` and re-loads only on a miss; it
destructures `{ brain }` from its options and has no `fresh` branch. `_readStateEntry()`
(lib/memory.js:1797-1831) is the one that documents and honours `fresh`.

Why it is a decision, not a one-line fix: the state path re-reads a single row, while the learned
path also feeds the semantic rows and the experiences snapshot, so "honour `fresh` in `query`" has
to say whether it refreshes those too. A long-lived door (the dashboard's `vant_memory_query`) is
the caller that feels it.

Docs now state the asymmetry instead of implying a bypass exists.

## 2. The event bus is per process, so a write cannot reach a live board (dashboard / event lane)

```bash
node -e "process.env.VANT_GATE_STRICT='0';const b=require('./lib/event');const seen=[];
for(const t of ['memory:state','memory:learn','memory:persist','state:persist']) b.on(t,()=>seen.push(t));
require('child_process').execFileSync(process.execPath,['bin/vant.js','memory','state','k','v1'],{env:process.env});
setTimeout(()=>console.log('events:',JSON.stringify(seen)),300)"
```

Measured: `events: []` - the child wrote the row and this process heard nothing. `lib/event` has no
cross-process delivery, so `GET /mcp/events` can only ever stream what the pod process itself did.

This is a design fact, not a defect, and it is why the docs now scope the live board. It becomes a
gap only if the board is meant to reflect writes made elsewhere (a CLI command, a second pod, an
agent in another process); that would need a file-watch or ledger-tail source, which is a product
decision for the dashboard lane.

## 3. Not a mismatch, recorded so it is not re-filed

- `vant memory learn <bare-key> <content>` writes `<key>/default.md` and `query <bare-key>` reads it
  back (measured). The doc said `category/name` only; the doc now names both shapes.
- `brain.read`'s 60 s cache is invalidated by that process's own write, and `brain.load`/`read`
  accept `{ fresh: true }`. `docs/memory/brain.md` already says the corpus is cached and that an
  out-of-band write needs `invalidateCorpusCache()`; nothing there was wrong.
- `README.md`'s "the memory is files" is true of a fresh process and is left alone, per the issue.
