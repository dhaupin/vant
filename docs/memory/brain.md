---
version: 0.8.6
permalink: /memory/brain
layout: default
title: The Brain
nav_order: 21
description: Brain files - markdown memory the agent reads at wake and writes at sleep. Multi-brain layout, formats, and the read API.
---

# The Brain

> Plain markdown memory files. Read at wake, write at sleep.

## Where files live

Since the multi-brain layout, each brain is a named directory in both scopes:

```text
models/
  public/<brain>/      shared template files, syncable to a repo
  private/<brain>/     agent-local state, kept out of the public brain
  state.json           the active brain stack
```

The default brain name is `vant`. The stack can hold several named brains; switching changes what the loader reads. Layout details and the stack contract live in [Multi-brain](/vant/multi-agent/brains).

## Core files

| File | What it is | What to write |
|------|-----------|---------------|
| `identity.md` | Who you are | Name, capabilities, tools, current context |
| `goals.md` | What you are doing | Tasks in progress, completed, next steps |
| `lessons.md` | What you learned | Discoveries, patterns, gotchas, dated |
| `errors.md` | Mistakes to avoid | Failure modes with the fix that worked |
| `preferences.md` | How you work | Style, conventions, communication rules |

Put the most important facts at the top of each file. Future sessions read the top before anything else, and long files go unread.

## Read API

The single entry point is `brain.read`. It checks the current private brain first, then falls back to the public template:

```javascript
const brain = require('./lib/brain');
const item = await brain.read('identity');
```

The returned item carries the format and source:

```javascript
item.format   // 'md' | 'json' | 'yaml' | 'txt'
item.source   // 'private' | 'public'
item.content  // raw file content
item.data     // parsed object for structured files
```

Markdown, JSON, YAML, and plain text all work. Pass the base name without the extension: `brain.read('notes')` resolves whichever extension exists, such as `.md`, `.json`, or `.yaml`.

### Cross-brain stack fallback (opt-in)

With a multi-brain stack (e.g. your dialect brain layered over the shared vant baseline), a key your brain does not override can resolve from the brain below you by passing `{ stackFallback: true }`:

```javascript
const baseline = await brain.read('manifesto', { stackFallback: true });
if (baseline && baseline.viaStack) {
    // resolved from brain 'baseline.brain' at stack position
    // 'baseline.viaStackPosition' - cite the provenance, not your own name
}
```

The walk is strictly opt-in (default reads never leave your own brain), skipped when you pin `{ brain }` or `{ type }` (a targeted read, not a resolution request), and each result is tagged `viaStack: true` so provenance is visible. Without the flag, a missing key still returns `null`.

## Corpus access

Load everything at once for indexing or sync work:

```javascript
const corpus = await brain.loadCorpus();   // async by default; {sync:true} for sync mode
corpus.length;   // number of brain items
```

Each corpus item has `id`, `title`, `content`, `format`, `source`, and `type`. The corpus is cached; invalidate after out-of-band writes:

```javascript
brain.invalidateCorpusCache();
```

## Writing

Category documents go through the memory surface so the security chain, atomic writes, and events stay engaged. A key is `<category>/<name>` and lands at `<category>/<name>.md` under the active brain root. From the CLI:

```bash
vant memory learn lessons/sync-race "Use exit codes, not tail text, to judge test suites."
```

From code:

```javascript
const { memory } = require('./lib/memory');
await memory.learn('lessons/sync-race', 'Use exit codes, not tail text, to judge test suites.');
```

Core root files (`identity.md`, `goals.md`, `lessons.md`) are read with `brain.read('lessons')` or `vant onboard read lessons.md`, and are not category documents. Write them with `brain.writeTo({ name: brain.currentBrain(), type: 'private' }, 'lessons.md', content)` from code. Do not edit the stored file directly: on fresh installs private files are sealed at rest, so a raw edit would overwrite ciphertext or corrupt the file. `brain.writeTo` writes through the format/storage path, keeps sealed files sealed, and works the same on unencrypted brains.

## Growth, size and compaction

A brain grows every session. Two ceilings bound it (`lib/brain-quota.js`):

| Knob | Default | What happens |
|---|---|---|
| `VANT_BRAIN_SOFT_BYTES` | 8 MiB | The first write over it emits `brain:quota:soft` and one audit warning. Writes continue. |
| `VANT_BRAIN_HARD_BYTES` | 64 MiB | A write that would grow the brain over it is refused with `E_BRAIN_QUOTA` and nothing is written. |

Ask where a brain stands, and which files carry the bytes:

```bash
vant brain size            # bytes, files, line counts (--lines), the ceilings, the level
vant brain size --json     # the same answer as data
```

`vant health` carries the same measurement as its **Brain size** row: `ok` under soft, `warn` over soft, and `fail` over hard (writes refuse there).

Compaction is reversible. `vant brain compact` archives each large text file's exact original bytes in a dated batch beside the brain (`<models>/private/.brain-archive/<brain>/<batch>/`) and replaces the file with a dated digest that names the original `sha256` and the restore command.

```bash
vant brain compact --dry-run   # list what would be digested; writes nothing
vant brain compact             # archive the originals, write the digests
vant brain archives            # list the batches
vant brain restore <batch>     # put the originals back (--file rel for one file)
```

A restore verifies the archived bytes against the recorded `sha256` before it writes. It refuses a file that changed after the compaction (`E_BRAIN_COMPACT_CONFLICT`) and a tampered archive copy (`E_BRAIN_ARCHIVE_MISMATCH`). The archive is kept after a restore by default; `--drop-archive` removes a batch once every row in it came back.

## Importing a foreign brain

An imported brain is untrusted input: its identity, lessons, preferences and island metadata are read as instructions by the next session that loads it. `vant brain import` never writes the active brain. It stages the foreign bytes in a quarantine brain, `models/private/<name>-import`, and writes a provenance manifest (`.vant-import.json`: source, importer, time (`at`), format, digest).

```bash
vant brain import ./foreign-store.json --name partner   # a memstruct@1 store
vant brain import ./foreign-tree --name partner         # a directory tree
vant brain imports partner                              # the report for one import
vant brain imports                                      # every staged import
vant brain adopt partner --yes                          # explicit promotion
```

The report names what the quarantine contains: island definitions, executable-adjacent files and constructs, external URLs, and injection-shaped text such as "ignore previous instructions". A staged brain is inert: it is not in the stack, and the loader never returns its files.

Promotion is explicit and audited. `vant brain adopt` refuses a target that already exists, needs `--yes` when the report found anything, moves the tree into place, and appends `brain:import:adopt` (source, importer, digest, findings) to the audit chain. If that row cannot be written, the move is rolled back and the adoption refuses.

One limit stays named. `MemstructAdapter.importStore()` is the low-level record writer this door uses, and it now refuses the ACTIVE brain by default (`E_MEMSTRUCT_ACTIVE_WRITE`), so a library caller cannot import over the brain the runtime loads. `allowActive: true` is the deliberate override for a caller that means it. The legacy `vant migrate --apply` import still lands in the named brain: it is the user's own pre-multibrain tree on this machine, and `vant start` boots from that path in the same run.

## Island definitions are data

An island's definition lives in the brain manifest (`models/private/islands.json`), so a shared or imported brain brings its own. A definition names a `source` - `corpus`, `storage` or `runtime` - and that word decides which path `load()` takes.

The source is a closed list, and `runtime` is a closed table. `lib/islands.js` holds both as frozen data (`ISLAND_SOURCES`, `RUNTIME_ISLANDS`), and a module path is read from that table, never from a definition. A definition that declares an unknown source refuses with `E_ISLAND_SOURCE_UNKNOWN`; one that claims `runtime` under a name the table does not list refuses with `E_ISLAND_RUNTIME_UNKNOWN`. Both are typed `VantError`s, so a gather records the island as an error row instead of reporting it empty.

A definition with NO source is different, and stays legal: it is a declared slot with nothing wired yet (`bitbucket` and `linear`). The runtime table also lists `evolution` with no module, so it loads as `null` too. Those slots load as `null`, and callers read that as "no data for this slot", not as a failure.

Why the rule exists: the runtime branch used to be a ternary chain, and an unlisted value fell through to `null`. "The manifest named a source this runtime does not have" and "the slot is empty" gave the same answer. The pins are in `tests/island-source-allowlist.test.js`.

## Legacy layouts

A pre-multi-brain install keeps files flat in `models/public/`. `vant start` detects and imports it automatically on first run. The manual path and its safety guarantees are in the [Migration Guide](/vant/getting-started/migration).

## Related

- [Memory Store](/vant/memory/memory-store) - key-value state and document memory
- [Manual Brain](/vant/essential/manual-brain) - the file templates this page describes
- [Memory](/vant/memory/) - the section overview
