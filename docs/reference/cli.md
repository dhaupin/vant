---
version: 0.8.6
permalink: /reference/cli
layout: default
title: CLI Reference
description: Every routed Vant command - verbs, flags, and exits, checked against the dispatcher truth.
nav_order: 111
---

# CLI Reference

Every user-facing `vant` command. Signatures were verified against the command implementations in `bin/` for this release. Every command accepts `-h` or `--help` unless noted otherwise.

Core commands live in `bin/vant.js`. Everything else is `bin/<command>.js`, dispatched by the main entrypoint.

Alias map (kept truth-listed): `vant bot` runs the Telegram polling bot in `bin/bot.js` (needs `TELEGRAM_BOT_TOKEN`); `vant telegram` is a separate placeholder wrapper in `bin/telegram.js` whose verbs do not control a running bot. `mcp`, `api`, `all`, and `headless` share one inline serving loop: bare `vant mcp` starts the MCP face, `vant mcp <args>` delegates to `bin/mcp.js`, and `vant api <subcommand>` delegates to `bin/api.js`. `distributed` has its own inline handler. `vant headless` and `vant mcp` below are the documented serving faces.

## Exit codes

A routed command's status is the status of what it reported: `0` success (and `--help`), `1` a refusal the command named on stderr (missing file or listing, invalid input, a verdict that says the work did not land), `2` a usage error (unknown verb or argument). A command must never print a refusal and exit 0, and that includes the usage screen a dispatcher prints for a verb it does not know (`vant spawn frobnicate` and `vant branch frobnicate` exit 2 since T1027). `--help` is always a successful request (`vant bot --help` exits 0 even with no token configured, which is exactly when an operator asks). `tests/cli-refusal-census.test.js` grades every file in `bin/`, not a hand-written list: a bin that answers an unknown word with a usage screen must exit non-zero, `--help` must exit 0, an unknown **flag** is never consumed as a value (`vant compress --verbose` refuses `unknown option "--verbose"` with rc 2 rather than trying to compress a file by that name, since T1030), and the bins whose first positional is a VALUE (a query, a file, a brain name) are named with their reason so the exemption cannot rot. A command must never print a refusal and exit 0:  `vant islands load <unknown>` (`E_ISLAND_NOT_FOUND`), `vant market get <missing>`, `vant stream push` when the write is not durable, and `vant vaf validate` on an invalid or missing payload all exit 1. Command-specific contracts ride on top and are stated in the row (`vant trust can` exits 1 on DENIED, `vant health` exits 1 on a failed check).

## Start here

| Command | Description |
|---------|-------------|
| `vant setup` | Interactive config wizard; needs a terminal (without one it refuses with exit 2 and names `vant init --yes --repo you/your-brain`). Use `vant init` for the full first-run wizard |
| `vant start` | Startup: migrate + seed + health (pull with `--sync`; exits 1 when health or sync fails) |
| `vant health` | System diagnostics (`-q`/`--quiet` = minimal output, `--json` = the structured report, `--sweep` = clear write debris; exits 1 on a failed or unknown check and 0 when every check is ok or warn; `--strict` makes a warn row exit 1) |
| `vant help` | Show all commands and examples (`vant help <verb>` shows one command card when present) |
| `vant version` | Show version (`-v`, `--version`) |

```bash
vant setup              # Interactive config wizard
vant setup --help       # Show setup options without starting
vant init --yes         # First-run wizard with non-interactive defaults
vant init --repo you/your-brain   # the same defaults plus GITHUB_REPO in config.ini (the sync repo)
vant start              # Migrate check + health; prints ready (exits 1 if health fails)
vant start --sync       # Also run vant sync pull; needs sync config and a git checkout
vant start --no-migrate # Skip brain layout migration; health still runs and can exit 1
vant health
vant version            # Print the installed version
```

(`--no-sync`/`--local` are not start flags - sync is opt-in via `--sync`.) `--sync` runs `vant sync pull` after health; it needs sync configured (`GITHUB_REPO` in `config.ini`, `GITHUB_TOKEN`, and a git checkout) and exits 1 when the pull fails. `--no-migrate` only skips layout migration; health still runs and start exits 1 when health fails.

## Sync and brain

| Command | Description |
|---------|-------------|
| `vant sync` | Pull/push brain from/to GitHub (git-backed; needs a git checkout with a remote, plus `GITHUB_REPO` and `GITHUB_TOKEN`) |
| `vant hybrid` | Public/private brain split sync (routes bin/hybrid-sync.js) |
| `vant watch` | Poll GitHub for changes (unknown flags and a valueless `--interval` are usage 2, before any watcher starts) |
| `vant repos` | Mount, unmount, list, pull, and register external repositories (`--list`, `--mount <name>`, `--unmount <name>`, `--pull`, `--register <name> <url>`) |
| `vant load` | Load brain files (.md, .json, .yaml, .yml, .txt) from the active brain (`vant load` with no name loads `models/private/<brain>`; `vant load <name>` selects a top-level `models/<name>` directory such as `public` or `private`, not a multi-brain name). Maps immediate files only, non-recursive: one top-level key per file, keyed by basename without extension (`.md`/`.txt` values are strings; `.json`/`.yaml`/`.yml` values are parsed and kept whole under that key, so nested keys stay nested and are not flattened; files sharing a basename overwrite that key); subdirectories are ignored |
| `vant onboard` | Read-only browser: status, wake briefing, summary, files, read, search, system |
| `vant migrate` | Brain layout migration (multi-brain import; a preview unless `--apply`; `--rollback` restores the snapshot a migrate took; `--status` exits 1 on a corrupt layout marker, `--force` migrates over one keeping its bytes as evidence, unknown flags are usage 2) |
| `vant lock` | Brain write lock for multi-agent safety |
| `vant lineage` | Trace/audit trail for brain changes (`trace`/`children` read a PER-PROCESS store, so a fresh CLI answers absent with rc 1; `history`/`graph`/`parents`/`verify` are refused - the lib exports neither) |
| `vant prune` | Prune old or stale brain files |

```bash
vant sync               # Pull from GitHub (the default direction); needs a git checkout
vant sync --push <msg>  # Push only (with an optional commit message)
vant sync --status      # Counts (ahead/behind) plus a secret scan of what a push would publish
vant sync --reset       # DESTRUCTIVE: hard-reset current branch (alias: --force)

vant hybrid --public    # Push public brain only
vant hybrid --private   # Push private brain only

`vant sync --push` refuses to publish a secret: it scans what a push would publish
for a `.env` file and for the values of `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY`,
`VANT_AUDIT_HEAD_SECRET`, `GITHUB_TOKEN` and the provider keys, and stops naming the
file, the variable and the one command that fixes it. It also reports real counts, so a
clean tree with commits ahead pushes them instead of answering "No changes to push".

vant load               # Load brain files from the active brain (models/private/<brain>)
vant load public        # Load top-level models/public
vant load private       # Load top-level models/private

vant onboard files      # List brain files

vant migrate --status   # Layout version and pending migrations
vant migrate --dry-run  # Preview what would move, no changes (the default)
vant migrate --apply    # Snapshot, then apply pending migrations
vant migrate --rollback # Restore the last migration snapshot
vant migrate --snapshots              # List migration snapshots
vant migrate --apply --brain-name mybrain  # Name the imported brain (default: vant)
vant migrate --apply --force               # Keep a corrupt layout marker aside (.corrupt-<ts>) and migrate

vant lock acquire
vant lock release
vant lock status

vant lock install           # The install lock: who holds this models tree
vant lock install --force   # Take a live lock and record the takeover
vant lock install --release # Remove this process's own install lock

vant lineage trace doc-1    # rc 1 until this process records a trace
```

`vant lock install` reports the lock the write entry points take: an MCP write tool, `vant migrate --apply`, `vant migrate --rollback` and `vant erase --apply` hold it for the length of their write. A second process is refused with the holder's pid and the other install root; a read tool, a migration preview and an erase plan are never refused. A refusal names the holder, and `--force` is the override that records the takeover in the audit ledger.

`vant migrate` notes:

- `vant start` runs migration automatically before health (it invokes `vant migrate --apply`); `--no-migrate` skips it.
- A migration writes nothing without `--apply`. Before the first write it takes a verified snapshot under `models/.snapshots/migrations/<id>/`; a snapshot that cannot be written or verified blocks the migration, and `--rollback` restores it byte for byte. The audit ledger and the lock/WAL families are evidence and runtime state, so a rollback never rewrites them.
- Detection is content-based, so it is safe to run at any time.
- Every step is idempotent; a second run is a no-op.
- A failed import is retryable: the marker is withheld and the next run retries.
- A layout marker that exists but cannot be read (empty, invalid JSON, no numeric version, or an IO failure) is a `corrupt`/`unreadable` state, never "no marker": `vant migrate --status` prints the state and evidence and exits 1, and a migrate refuses over it with code `E_LAYOUT_MARKER_CORRUPT`. `--force` keeps the marker's bytes as `.corrupt-<ts>` beside it first, then migrates.
- Exit codes: 0 applied/nothing to do, 1 runtime failure (including a corrupt marker and a failed verify), 2 usage (unknown flag, or `--brain-name` with no value).
- Existing brain files are never clobbered; existing files are skipped.
- `vant health` warns on legacy (pre-multi-brain) trees until migrated.
- The import contract, naming rules, and troubleshooting are in the [Migration Guide](/vant/getting-started/migration).

`vant watch` polls GitHub on an interval:

```bash
vant watch                # Poll GitHub for changes
vant watch --interval 30  # Poll every 30 seconds
vant watch --daemon       # Write .vant-watch.pid while running
```

`vant watch` polls every 60 seconds by default. `--daemon` writes `.vant-watch.pid` while the poller runs. Opt-in polling is intended for self-hosted GitLab/Gitea. On GitHub.com, use `vant sync` manually; automated polling is not allowed there.

`vant prune` previews unless `--force` is set or `prune.autoClean` is true. `--dry-run` always wins.

```bash
vant prune                     # Preview (unless prune.autoClean is true)
vant prune --dry-run           # Preview only
vant prune --force             # Run for real
vant prune --list              # List prunable files
vant prune --stats             # Show prune statistics
vant prune --stale-days=30     # Override the age threshold
vant prune --daemon --interval=21600000
```

`--all-brains` scans every private brain; the default scope is the active brain only, and `models/public` is never in scope. `--no-fluff` skips the fluff check for `--list`, and `--verbose` logs every daemon tick. `VANT_PRUNE_STALE_DAYS` sets the age threshold and `VANT_PRUNE_AUTO_CLEAN=true` lets a plain run write without `--force`.

## Memory and search

The unified memory surface: key-value state, documents, geometric addressing. See [Memory](/vant/memory/brain) and [Brain Search](/vant/memory/search).

| Command | Description |
|---------|-------------|
| `vant memory` | Full memory CLI (state, recall, learn, query, address, locate, resolve, recover, provenance, distrust, list, clear); `clear` removes semantic rows, persisted state rows, learned documents and caches, `recover [--all] [--json]` clears interrupted checked writes, `resolve <key> --keep current|attempted|merged` applies a refused write's resolution, `provenance <id|key>` shows a row's source and trust, and `distrust <pattern>` quarantines rows by source |
| `vant learn` | Inline shortcut: store a durable document (`<key> [content] [--ttl <ms>]`) |
| `vant remember` | Inline shortcut: store a TTL state value, or recall it when content is omitted (`<key> [content] [--ttl <ms>]`) |
| `vant address` | Inline shortcut: store data at a geometric address and print its barcode |
| `vant locate` | Inline shortcut: retrieve data stored at a geometric barcode |
| `vant search` | Search the brain corpus (basic, rag, hybrid, hyde) |
| `vant rerank` | Rerank and compress brain memories for LLM context |
| `vant embed` | Embedding provider management |
| `vant citations` | Record, verify, search, and export commit citation records |
| `vant geometry` | NSC9 quasicrystal storage (barcode addressing): `store`, `retrieve`, `barcode`, `generate <name> <type>`, `stats`, `address`, `locate` |

```bash
vant memory state <key> <value>    # Store state (TTL cache)
vant memory recall <key>           # Get state (state first, then LEARN-LAYOUT fallback)
vant memory learn <key> <content>  # Learn document (persists)
vant memory query <key>            # Query document (learn-store reader)
vant memory address <data>         # Store at geometric address
vant memory locate <barcode>       # Locate by barcode
vant memory resolve <key> --keep current --by operator     # Resolve a refused write
vant memory recover --all --json                           # Recover interrupted checked writes
vant memory provenance <id|key>                            # Show a row's source and trust
vant memory distrust 'web:*.example' --by operator        # Quarantine rows by source
vant memory list                   # Show stats
vant memory clear                  # Clear semantic rows, state rows, learned documents and caches

vant memory learn goals "Ship the T2 sweep."  # Store a document (persists)
vant memory recall goals                      # Recall it (learn-layout fallback reads what learn wrote)
vant memory query goals                       # Read the learned doc directly (same layout, query path)

vant search <query>                # Default: keyword (BM25); fuses the resolved vector lane with reciprocal rank when vector.mode is git or vector
vant search <query> --mode basic   # Text search
vant search <query> --mode rag     # LTC text match + rehydrate (no embeddings)
vant search --hyde <query>         # HyDE transform
vant search <query> -r             # Rerank results
vant search --stats                # Index stats

vant rerank <query>                # Rerank brain memories against a query
vant rerank refine <query>         # Rerank + compress memories
vant rerank compress -t 2000       # Compress loaded brain memories to a token budget (no file argument)

vant embed list                    # List AVAILABLE providers (always: hash;
                                    # openai only with OPENAI_API_KEY set,
                                    # local only with @xenova/transformers)
vant embed set openai              # Set provider for THIS process (does not
                                    # persist; if unavailable nothing switches)
vant embed info                    # Show provider info
vant embed generate "text"         # Generate an embedding
vant embed batch "one" "two"       # Batch embeddings

vant citations list               # List recorded sources
vant citations add <ref>          # Record a source (ref = commit hash)
vant citations verify <ref>       # Check whether a ref has been cited
vant citations search <query>     # Search commit hash or context; no match exits 1
vant citations export             # Print citations as JSON

vant geometry store <key> <val>    # Store in quasicrystal
vant geometry retrieve <key>       # Retrieve by key
vant geometry barcode "hello"      # Generate a quasicrystal barcode
vant geometry generate demo spiral # Generate a pattern (spiral|barcode|tiling)
vant geometry stats                # Show geometry modules
vant geometry address <data>       # Store at random barcode
vant geometry locate <barcode>     # Retrieve by barcode

vant learn deploy-gotcha "Freeze deploys during migrations."  # Durable document shortcut
vant remember build-count 42          # TTL state value shortcut
vant remember build-count             # Recall it (omit content)
vant address "keys without collisions"  # Store at a geometric address; prints a barcode
vant locate <barcode>                 # Read the stored value back
```

State entries are TTL-cached. Set `ttl` or `expiresAt` through the memory lib API (`memory.state(key, value, { ttl })`), or pass `--ttl <ms>` to `vant learn` or `vant remember`. The `vant memory` command itself has no `--ttl` flag.

## Agents and runtime

| Command | Description |
|---------|-------------|
| `vant run` | Banner + quickstart pointing to `vant start`/`vant node` (a stub by design; takes no task or server flags) |
| `vant node` | Persistent node (continuous run with brain loaded) |
| `vant agents` | Multi-agent management (list, spawn, kill, info, status, prune - real, persisted) |
| `vant keys` | Vote-signing identity (list, show, rotate - rotation is signed by the key it replaces, so peers follow the chain) |
| `vant islands` | Island component boot |
| `vant mcp` | HTTP JSON tool door on 3457, not MCP JSON-RPC: `GET /mcp/tools` (alias `GET /tools`), `POST /mcp/exec` (`{tool, args}` or `{method, params}`; method is the tool name, not JSON-RPC `tools/call`), `GET /mcp/events` (SSE stream; alias `GET /events`), `GET /health`; `GET /mcp` and `POST /mcp` return 404. `--stdio` runs the MCP JSON-RPC 2.0 stdio transport. A busy `--port` is a REFUSAL (`[PORT_IN_USE 409]`, exit 1): nothing is killed and no port is moved, and the line names `VANT_MCP_PORT` and `vant network port <n>` (the command that shows what holds it) |
| `vant play` | Drive a world through the gamestruct lane (`--door`, `--steps`, `--want`): observe -> act -> wait -> events, one act per turn, a JSONL session log; a gated verb (trade/drop/destroy/spend/purchase/sell) is refused locally until the world's gate covers its act path; a recovered transport drop reconnects at the cursor and still exits 0, while a door never reached exits 1 |
| `vant headless` | Serving pod front door (#187): HTTP MCP door as THE API (default port 3457), a REST sidecar (default port 3456) that keeps `/health`, `POST /call` (any registered tool), `/bridges` and the registered routes while `/tools` and `/brain` answer 410, node registration, pairing code, one honest auth posture. A busy `--port` or `--api-port` is a REFUSAL, not a shrug: nothing is killed and no port is moved, the run exits 1 with one typed line (`[PORT_IN_USE 409]`) naming the port, the knob (`VANT_MCP_PORT` / `VANT_SERVER_PORT`) and `vant network port <n>` (the command that shows what holds it); exit 0 for `--help` or a SIGINT/SIGTERM stop, 1 for a port conflict or another start failure, 2 for usage errors |
| `vant api` | Bare `vant api` starts the bare server face via `startFull({ mode: 'api' })`; `vant api status|routes|tools|call|docs` runs the utility CLI in `bin/api.js` |
| `vant all` | Legacy combined server name: MCP door plus the bare server face (built-ins only); prefer `vant headless` |
| `vant distributed` | Start as a distributed agent node (registry and consensus layers; inline handler) |
| `vant org` | Operator grant utility (default `status`; `grant` persists unless `--session-only`; boot widens fresh processes) |
| `vant trust` | Reputation and trust scores (`score`, `record`, `leaderboard`, `can` - which exits 1 on DENIED - and `required <permission> <minTrust>`) |
| `vant resolution` | Thought resolution ledger: `status`, `list`, `deltas`, `resolve`, `deprecate`, `reject`, `is-active`, `evict` |
| `vant succession` | Trust level management |
| `vant snapshot` | Verifiable stego-SVG brain snapshot |
| `vant brain-unlock` | Restore a brain from an SVG horcrux |
| `vant error` | Error code lookup and stats (`list`, `code <code>`, `explain <code>`, `stats`, `recent`) |
| `vant compute` | Multi-language compute runner |

```bash
vant run                    # Stub: prints quickstart guidance and exits
                            # (use vant start or vant node for the real runtime)

vant node --mcp             # Node plus MCP server
vant node --mcp-port 4000   # Custom MCP port

vant play --door http://127.0.0.1:8080 --steps 5
vant play --door https://world.example --token "$SYN_AGENT_TOKEN" --want "look around"

vant agents list
vant agents spawn <name> [--role r] [--brain b]   # Real spawn; self-grants caps in-process; agent persists
vant agents kill <id>                              # Real terminate; persists
vant agents info <id>

vant keys list                    # Local principals + enrolled peers + chain lengths
vant keys show <principal>        # Public key, pinned key, rotation chain
vant keys rotate <principal>      # Re-key locally; peers follow the signed chain

vant islands                # Show islands
vant islands-boot           # Boot islands (auto; --prompt <p>, --island <n>, --list)
vant islands load <name> [--as <agentId>]   # Load an island; unknown name exits 1, a known-but-empty one exits 0
vant islands boundaries     # List RLS-gated islands + rules

vant mcp --stdio            # STDIO mode (legacy one-shot request or MCP stdio session)
vant mcp --server --port 3457

vant org grant                                  # Grant operator scopes+caps (persists by default; pass 123: bare `vant org` is status-only)
vant org grant --scopes read,write,spawn --capabilities canWrite,canSpawn
vant org grant --session-only                   # Throwaway session: don't persist
vant org status
vant org config --set-operator-scopes read,write,spawn   # Persist grant scopes
vant org config --set-operator-caps canRead,canWrite,canSpawn    # Persist grant caps
vant org config --set-operator-caps canRead,canWrite=false       # DECLARE a deny (enforced)
vant org demo                                   # Run the demo org flow

# (pass 88) Boot hydrates persisted orgchart.operatorCapabilities in every
# fresh process - `vant org grant` once, then CLI spawn/kill just work.
# A `name=false` entry is a DECLARED DENY: the capability gate enforces it in
# every process (a gated CLI write exits 1 naming the grant and this command),
# while a capability the list omits is NOT denied and keeps the standalone
# allow-with-advisory posture. Re-grant the name to lift it.

vant trust score <entity>
vant trust record <entity> <type> <delta>   # signed delta -> positive + |value|
vant trust leaderboard [limit]
vant trust can <entity> <permission>        # rc 1 when DENIED
vant trust required <permission> <minTrust> # set a threshold (0..1)

vant resolution status
vant resolution resolve          # Mark resolved
vant resolution reject           # Mark rejected

vant succession                  # Show current trust level (status)
vant succession trust <level>    # high | medium | low | none
vant succession log <to> [label] # Record a succession (writes the ledger)
                                 # (there is no `get` or `set` verb - bare is the reader)

vant snapshot                    # Default output: <brain>/boot/<agent>-p_<pw>.svg
                                 # Payload scope: ONLY that brain (a stone filed
                                 # under B contains B). --brains all captures
                                 # every mind + shared state (the explicit escape)
vant snapshot --agent nova       # Snapshot under a specific agent name
vant snapshot --brain nova       # Snapshot into a specific brain's boot dir
vant snapshot --password <pw>    # Explicit password
vant snapshot --brains <a,b>     # Scope the STONE payload to those brains
                                 # (issue #219; --brain moves the output file,
                                 #  --brains filters what gets gathered. No
                                 #  filter = full-install capture, and a
                                 #  multi-brain stone says so at create time)
vant snapshot --output <path>    # Custom output path (inside the project)
vant snapshot --force            # Accept a GUESSED brain on purpose
                                 # (vant#765: with no models/state.json and
                                 #  more than one brain, the default sink
                                 #  would name a brain nobody chose, so the
                                 #  verb refuses instead - name it with
                                 #  --brain, give --output, or force it)
vant snapshot --no-verify        # Skip the round-trip verification
                                 # (REFUSED when overwriting an existing
                                 #  horcrux - see below)

# Backup safety: if the target already exists (i.e. it IS some brain's live
# boot horcrux), snapshot writes to a sibling tmp file, round-trip validates
# it, and only then replaces the original - same contract as
# `vant horcrux refresh`. A failed or corrupt encode never destroys the only
# backup. Brand-new targets write directly. The default output follows the
# current brain (models/public/<brain>/boot/<agent>-p_<pw>.svg), not a
# hardcoded brain name.

# Note: snapshot checks canWrite. An untouched default sandbox allows with
# one advisory; a host that has explicitly locked the sandbox down must
# grant canWrite first (CAPABILITY_NOT_ALLOWED). A verified snapshot writes
# <output>.sha256 beside the .svg; --no-verify writes <output>.manifest.json
# instead. Under models/public/vant/boot/, both sidecars are gitignored. All
# paths resolve against the caller project (cwd).

vant error list
vant error code <code>
vant error explain <code>
vant error stats
vant error recent

vant headless --port 3457 --api-port 3456  # Start the serving pod (MCP door + REST sidecar:
                                          #   /health, POST /call, /tools and /brain 410)
vant distributed                  # Start as a distributed agent node
vant compute list                 # List available compute connectors
vant compute run node "console.log(1 + 1)"  # Run code in a language (node, python, ...)
```

`vant node` does not poll GitHub by default. Background sync is opt-in with `--enable-polling` plus `VANT_AGREE_AUTO_SYNC=true` or typing `AGREE` when prompted. It is intended for self-hosted GitLab/Gitea; on GitHub.com use `vant sync`. `vant node --mcp` takes its port from `--mcp-port` (default 3457) and its bind address from `VANT_MCP_BIND`; `VANT_MCP_PORT` is read by the MCP door, not by `vant node`.

MCP auth is optional and configured through `vant config` or the environment:

```bash
vant config set mcp.requireKey true
vant config set mcp.apiKey "your-secret-key"   # or: export VANT_AUTH_KEY=...
```

`VANT_AUTH_KEY` is the canonical environment variable. `VANT_API_KEY` and `VANT_MCP_API_KEY` are deprecated aliases. Clients authenticate with `X-API-Key: <key>` or `Authorization: Bearer <key>`.

## Storage

| Command | Description |
|---------|-------------|
| `vant storage` | Storage status and snapshots (`status`/`stats`, `list` backends, `snapshot <label>`, `snapshots`, `restore <id>`, `unsnapshot <id>`; key-value verbs are not exposed by the CLI) |
| `vant cache` | Read, write, clear, compress, and inspect the in-process cache |
| `vant tmp` | Temp file management |
| `vant stream` | Stream operations (`list`, `create`, `push`, `delete` call the lib; `pull` PEEKS - an empty stream is reported empty, never as a completed pull; `push` exits 1 with the reason and code on stderr when the persist verdict is `persisted: false`, and `delete` exits 1 when the stream could not be removed) |
| `vant wal` | Write-ahead journal status and recovery |
| `vant mirror` | Replicate storage to mirror paths and verify drift |
| `vant s3` | S3-compatible remote storage (S3, R2, MinIO, B2) |
| `vant backup` | Brain backup and restore (`create`, `restore`, `list`, `validate`, `info`, `schedule`) |
| `vant horcrux` | Backup/restore brain to images; `verify`/`drift`/`drill` check stones and rehearse restores, and `anchor` records a brain anchor |
| `vant resume` | The resume contract: what to read first, what to re-derive |
| `vant transform` | Data gather and horcrux packaging |
| `vant compress` | Entropy encoder for brain files (.vpatch) |
| `vant stego` | Image steganography CLI: brain `snapshot`/`recover`, `capacity`, `upload` (`bin/stego.js`) |
| `vant brain` | Brain mode and active-brain management (`mode`, `modes`, `pipeline`, `current`, `list`, `stack`, `push`/`pop`/`switch`/`load`, `merge`, `geo`, `set`/`get`, `size`/`compact`/`restore`/`archives`, `import`/`imports`/`adopt`/`delete`); `vant brain current` prints the active brain, its path, and WHY it is active (`--brain`, `VANT_BRAIN`, or the state.json stack) |
| `vant format` | Format detection and conversion |
| `vant schema` | Brain-storage schema validation (`validate`/`lint`, rc 1 when invalid); a schema-vs-data check and schema generation are refused - lib/schema.js has neither |
| `vant universe` | Genesis snapshots + stored scenario manifests: derive/fork a world's deterministic identity; record/diff/resume content-addressed manifests; resume `--materialize` restores recorded cell values escrow-gated (Wave U3) (`bin/universe.js`) |
| `vant scenario` | Governance playbook (Wave U3): scenario crew over one shared escrow pool, delegated task under quarantine+escrow+consensus gates, roster/pool status (`bin/scenario.js`) |
| `vant export` | Provenance/compliance bundle (Wave U5): `bundle --out <dir> [--label <text>] [--no-horcrux] [--password <pw>] [--json]` assembles a self-verifying bundle (`manifest.json`, `citations.json`, `audit-excerpt.json`, `provenance.json`, `horcrux.svg` unless `--no-horcrux`, `content-manifest.json`, `bundle.json`). `--out` must be a relative path inside the current working tree; absolute paths, traversal and symlink escapes refuse with `E_BUNDLE_OUT`. Files write mode 0600 inside a 0700 directory. `verify <dir> [--json]` recomputes the chain and FAILS CLOSED on tamper (`E_BUNDLE_TAMPERED`) (`bin/export.js`) |
| `vant model` | Model provenance (vant#631): `pin <provider> <model> [--version <v>] [--template <id>] [--by <who>]` records the pin and one audit row (a changed version appends `model:drift` naming both); `list` shows the pins in `<brain>/state/model-pins.json`; `verify` compares the declared model with its pin and exits 1 on drift or a malformed declaration; `verify --response-file <path> --attestation-file <path> [--json]` verifies an offline signed response row against pinned provider/gateway keys or the gateway secret, requires `responseSha256` to match the exact response bytes, and exits 0 verified / 1 refused / 2 usage or unreadable input. A caller or declared pin is a record, not proof: it says who claimed which model and when, never what the provider served. A `source: "gateway"` audit row is different: its HMAC-SHA256 or Ed25519 attestation is verified against pinned gateway keys before it lands, so it is as strong as trust in that gateway key (`bin/model.js`) |

```bash
vant model verify --response-file response.txt --attestation-file attestation.json --json
vant model sign --response-file response.txt --provider openai --model gpt-4o --key-file key.pem --json
vant storage                # Show storage status
vant storage list           # Backends lib/storage actually exports
vant storage snapshots      # List snapshots
vant cache clear            # Clear cache
vant universe snapshot my-world   # Derive (seed, cells, fingerprint) from (universe, name)
vant universe fork my-world child # Prefix-folded child world (fork = filename)
vant universe status        # Universe constant source + default-world fingerprint
vant universe record my-world --state-root <hash>  # Store a content-addressed manifest
vant universe record child.my-world --fork        # Record a folded fork manifest
vant universe diff <idA> <idB>      # Cell-hash delta (same-universe contract)
vant universe resume <id> --actor me  # Lock-gated, WAL-backed resume marker
vant scenario crew audit-world --agents 3 --budget 500   # Crew over one shared escrow pool
vant scenario task audit-world "Verify the pinned ledger" --cost 250  # Quarantine->escrow->consensus gates
vant scenario status audit-world  # Roster + live pool headroom
vant scenario task audit-world "Verify the pinned ledger" --json  # JSON body + the run's own exit code
vant export bundle --out compliance-2026 --label "2026 audit" --password <pw>  # Self-verifying bundle (Wave U5)
vant export bundle --out compliance-2026 --no-horcrux --json  # Chain without a brain snapshot
vant export verify compliance-2026        # Recompute the hash chain (fail-closed on tamper)
vant tmp list               # List temp files (workspace space)
vant tmp create "text"      # Create a temp file
vant tmp clean              # Clear the workspace temp space; prints the removed count and exits 1 if any delete was refused
vant tmp stats              # File count + task context

vant wal --status <basePath>  # Journal state (records, pending intents)
vant wal --drill <basePath>   # Reopen, replay, verify, report
vant wal --reset <basePath> --yes   # Drop the journal after confirmation (refuses without --yes)

vant mirror --status        # Replication config and stats
vant mirror --status --base <path> --mirror <path>...

vant s3 --status            # Config summary (no secrets printed)
vant s3 --test              # Connectivity probe
vant s3 --ls [prefix]       # List remote keys
vant s3 --push [--dry-run]  # Push local brain to remote
vant s3 --pull [--dry-run]  # Pull remote brain to local

vant stream list            # List streams
vant format detect '{"key":"value"}'  # Detect a value's format (json, yaml, markdown, text)
vant schema validate brain.json       # Validate brain.json (or _core.json) in the active brain

vant backup create [type]    # horcrux|json|incremental; horcrux when
                             # VANT_BRAIN_PASSWORD is set, else json
vant backup restore <file>   # validates the file first - wrong password /
                             # corrupt file fails before anything is restored
vant backup restore --at <ts>          # nearest snapshot at or before <ts>
vant backup list
vant backup validate <file>            # decode + verify one artifact
vant backup info <file>                # metadata + verdict
vant backup schedule [start|stop|status]  # in-process backup scheduler

vant horcrux inspect [path] [password]
vant horcrux restore [path] [password]
vant horcrux create [path] [password] [--brains <a,b>|all] [--allow-secrets] [--force|--overwrite] [--art <pack>] [--add-to-ignore]
                                         # payload scope is REQUIRED in a tree
                                         # with more than one brain (#792):
                                         # <a,b> seals those, all seals the
                                         # install, and silence refuses
                                         # a live credential refuses the seal;
                                         # --allow-secrets is the private-stone
                                         # override
vant horcrux refresh [password] [--brains <a,b>|all] [--allow-secrets] [--art <pack>]
                                         # regenerate boot horcrux in place;
                                         # same scope law and same scan as create
vant horcrux verify <stone>              # carrier digest + plaintext brain
                                         # digest + brain count, against the
                                         # claim recorded at create (#792)
                                         # exit 0 verified, 1 mismatch, 2 unclaimed
vant horcrux verify                     # with no stone: verify the CURRENT
                                         # brain against the last anchor
                                         # exit 0 verified, 1 divergence, 2 no anchor
vant horcrux anchor [cause]             # record a new anchor after an intentional change
vant horcrux drift <stone> [--max-behind N] [--json]
                                         # the state the stone records (repo,
                                         # commit, branch, version) vs this tree
                                         # exit 0 current, 1 drifted, 2 foreign/
                                         # unclaimed/unreadable

vant horcrux drill [stone] [--brain <name>] [--allow-secrets] [--keep] [--json]
                                         # rehearse a restore: mint (or take) a
                                         # stone, verify both digests, compare
                                         # the payload, restore into a throwaway
                                         # brain and compare what landed
                                         # exit 0 pass, 1 any step broke

vant resume [--check] [--json] [--brain <name>]
                                         # the ordered reads for a resuming
                                         # agent, plus what to re-derive rather
                                         # than trust; --check exits 1 unless
                                         # every read exists and the stone verifies
                                         # a read that exists but cannot be read is
                                         # reported [unreadable: CODE], never as
                                         # missing; a stone that is present but
                                         # unparseable is listed as not graded
                                         # --brain takes a plain brain name (letters,
                                         # digits, . _ -) and refuses slashes or ..

vant transform gather [--brains <a,b>]   # issue #219 payload scope: captures ONLY those brains
vant transform full [--brains <a,b>]     # everything, same filter
vant transform horcrux <svg> <pass> [--brains <a,b>|all]  # mints a stone: same required scope as create
vant transform backup [--brains <a,b>]   # JSON backup, same filter
                                         # without --brains, ALL brains in the install ride the
                                         # artifact (file bodies included), not just state.json's
vant transform extract <file> [pass]     # Decode horcrux, print data
vant transform restore <file> [pass]     # Decode + full restore
vant transform status

vant compress <file_or_folder>         # Create .vpatch
vant compress <file> --output <dir>
vant compress <file> --window 16 --threshold 0.9
vant compress <file> --stats           # Entropy stats only
vant compress models/latent/x.vpatch --decompress

vant stego snapshot --input=avatar.png --output=brain.png
vant stego snapshot --input=avatar.png --output=brain.png --encrypt=secret123
vant stego recover --input=brain.png --output=brain.json
vant stego capacity --image=avatar.png
```

Use the `--flag=value` form shown for `vant stego`. `snapshot` gathers the brain payload, refuses a carrier that is too small, and encrypts when `--encrypt` is set. `recover` decrypts when `--decrypt` is set and writes JSON when `--output` is set. `capacity` accepts `-i`, `--image`, or `--input`.

```bash
vant brain mode dual            # dual | public | private | remote
vant brain current              # name, path, source, mode (--json for scripts)
```

### Picking a brain (`--brain` vs `VANT_BRAIN`)

`--brain <name>` is the channel for humans; `VANT_BRAIN` is the channel for tests and child processes. Both pin the same thing, and the pin is never silent: a pinned process writes one `[brain] <name> (<path>) via <source>` line to stderr, and `vant health` names the pin in its output.

```bash
vant --brain research health   # one command, no ambient state left behind
vant brain current --json      # { name, path, source, exists, scratch, mode }
```

Guard rails, all fail-closed:

| Env | Effect |
|-----|--------|
| `VANT_BRAIN_STRICT=1` | A pinned brain that does not exist is a refusal (`E_BRAIN_MISSING`), never an implicitly created empty brain |
| `VANT_ALLOW_SCRATCH_BRAIN=1` | Allow `vant mcp` / `vant node` / `vant headless` on a test brain (scratch brains carry a `.vant-scratch` marker and are refused otherwise) |
| `VANT_ALLOW_KEY_REINIT=1` | Allow `agent-keys` to mint over an unreadable `state/agent-keys.json` (default: refuse, `E_KEYS_STATE_UNREADABLE`) |
| `VANT_BRAIN_QUIET=1` | Suppress the one-line pin banner |

## Network and messaging

| Command | Description |
|---------|-------------|
| `vant server` | HTTP/HTTPS server with security chain |
| `vant relay` | Relay posture and key generation (`status`, `gate`, `channel`; the route mounts from `relay.enabled`) |
| `vant carrier` | The carrier lanes (roster/plates/encode/decode - the ops surface for the certified letter's transport lanes; passes 262-270) |
| `vant network` | Network diagnostics (`status`, `probe`, `latency`, `ping <url>`, `domains`, `port <n>` - the last one answers who holds a port: exit 0 when it is bindable now, 1 when something holds it, naming the holder from `ss` when the platform has it) |
| `vant nodes` | Peer discovery view of the node registry (list/discover, ping, info, register, revoke, status, metrics) |
| `vant remote` | Git provider posture (`list`/`status`). Host add/remove and remote exec/ssh/copy are REFUSED: lib/remote.js is the git-provider module (GitProvider/GitHub/GitLab/Bitbucket/Gitea/SelfHosted), with no host registry and no remote-exec transport |
| `vant msg` | Messaging: `send`, `list`, `read <id>`, `channels`, `join <channel>`, `unread`; `leave` is refused (no leave operation exists) |
| `vant event` | Event bus (emit, listen, list, history, clear) |
| `vant telegram` | Telegram CLI placeholder wrapper (bin/telegram.js: `status`, `send`, `list`, and `hook` print placeholders; does not control a running bot) |
| `vant bot` | Telegram polling bot runner (bin/bot.js; needs TELEGRAM_BOT_TOKEN) |

See also the [Federation](#federation) section below for cross-org verbs (`genesis`, `agora`, `mesh`, `notices`).

```bash
vant server --port 8080                  # Custom port
vant server --host 0.0.0.0               # Bind host
vant server --cert <path> --key <path>   # HTTPS
vant server --auth                       # Require API key in x-api-key
VANT_SERVER_AUTH_REQUIRED=1 VANT_AUTH_KEY=your-secret-key vant server

vant msg send <user> <msg>
vant msg read <id>                  # read one message (aliases show, view)
vant msg channels                   # list channels
vant msg unread                     # unread count; `vant msg leave` is refused

vant event emit <name> <data>   # positional verbs (flags would be an unknown command)
vant event listen <name>

TELEGRAM_BOT_TOKEN=xxx vant bot   # polling bot

vant carrier list                 # List the carrier lanes
vant network status               # Show connectivity posture (instant)
vant network probe                # Live outbound HTTP probe (5s)
vant network port 3457            # Who holds a port (the busy-port refusal names this)
vant remote list                  # Show configured git providers
vant telegram status              # Placeholder Telegram status (use vant bot for the bot)
```

`vant server --auth` or `VANT_SERVER_AUTH_REQUIRED=1` requires the API key in the `x-api-key` header. `VANT_AUTH_KEY` is the canonical key. `VANT_API_KEY` and `VANT_MCP_API_KEY` are deprecated aliases, and a persisted `mcp.apiKey` is consulted last. Loopback binds allow HTTP by default; `--insecure` (or `VANT_SERVER_INSECURE=1`) allows plaintext HTTP off loopback explicitly.

## Security

| Command | Description |
|---------|-------------|
| `vant sandbox` | Sandbox status and counters (`status`/`list` are real; `create`/`destroy`/`info` are placeholder output) |
| `vant vaf` | Input validation checks (`validate`, `check`, `audit`, `rules`, `blocked` to list live brute-force blocks with their wait and reason, and `unblock <ip>` to lift one) |
| `vant sudo` | Privilege elevation and metrics |
| `vant secret` | List, get, info, and clear per-process secret types and their env vars (`set` refuses because the store is per-process memory only; `clear` drops this process's cache) |
| `vant encrypt` | Generate IDs, hash data, and encrypt or decrypt argument text |
| `vant rls` | Row-level security context |
| `vant security` | Security utilities: `audit` runs the lib self-test suite (rc 1 if any test fails), `report` prints layer/capability status, `signals` lists anomaly rows, and `metrics` summarizes audit counts; extra arguments are usage 2; `scan` is REFUSED - lib/security.js has no filesystem scanner |
| `vant legal` | Legal module status, gate checks (`use`, `distribute`, `commercial`, `compliant`), license reference, compliance audit, status report, and LEGAL.md text; enforcement is dormant by default |
| `vant escrow` | Escrow service for operations: budgets and holds (status, hold, release, list, pool, cap, pools, daily, reconcile) ([reference](/vant/reference/escrow)) |
| `vant audit` | Generate an audit report; `tamper-status [--json] [--ack] [--by NAME]` reads the tamper journal (the durable record of every torn or tampered trail) and acknowledges the latest tear (`bin/audit.js`). Exit codes: 0 clean, 1 the trail is not clean (a tear, or a journal that cannot be read), 2 usage. The command reads the ledger first, so a torn trail is detected on the first run rather than by whichever command happens to read it. On exit 1: keep the `.corrupt-<stamp>` evidence copy, run `--ack` once you have seen it, and let the next `vant audit` append rewrite a valid file (`recoverLedger()` refuses a salvageable tear by design; `force: true` is the override). The MCP door answers the same pair as `vant_audit_tamper` (`ack: true` writes the acknowledgement) |
| `vant audit-ledger` | Inspect rotated audit-ledger archives in models/audit-rotate/ (pass 118) |
| `vant conform` | Build a dated, hashed conformance evidence bundle from what this brain recorded (`--profile iso9001|iso27001 --since <date> --out <file.zip>`), or re-check one (`--verify <file.zip>`); every clause with no record in the window is reported `unevidenced` and exits 1, and a control with no mechanism is listed as a gap ([reference](/vant/conformance/evidence-bundle)) |
| `vant erase` | Erase a subject's brain files and keep the proof: a dry run unless `--apply`, one `legal:erase` tombstone, a receipt in `<brain>/legal/erasures/` ([reference](/vant/security/erasure)) |
| `vant subject` | Data subject access: `export --id <subject> --out <file>` writes every category (brain, audit, travelers, messages); `delete --id <subject> --apply` erases through `vant erase` and signs a receipt; `verify --receipt <file>` checks it offline ([reference](/vant/legal/subject-access)) |
| `vant traveler` | The Traveler pin + certified letter (passes 255-261): open/hop/attach/carry/replay/status/audit/verify/finger the content-addressed job packet (prd-web §11, ISO 8.5.2) |
| `vant guest` | Per-identity multi-guest auth (`issue`/`list`/`revoke`, pairing redemption, and short-lived operator `seat` tokens; H1 of #185 - [reference](/vant/security/multi-guest-auth)) |

```bash
vant guest issue --name <name> [--role human|agent|observer] [--scope team:backend] [--expires 7d] [--tools msg_post,brain_save]
vant guest list
vant guest revoke <id>
vant guest pair --code <code-from-vant-headless>
vant guest seat --name <name> [--expires 1h]
vant guest repair [--yes]   # keep a corrupt roster as evidence, then start empty
```

Guest tokens are `vguest_<id>_<secret>` randoms, hashed at rest; roles ride the sandbox capability vocabulary (observer read-only, human +write+spawn, agent +exec), never a fourth permission system.

```bash
vant sandbox status         # real capability status
vant sandbox list           # real counters + capability count
vant sandbox info <id>      # placeholder info line
vant sandbox create         # placeholder (no durable sandbox is created)
vant sandbox destroy <id>   # placeholder (no sandbox is destroyed)

vant secret list              # List secret types
vant secret get <type>        # Get a secret (brain, github, ...)
vant secret set <type> <val>  # refuses (rc 1): the store is per-process, so a set here
                              #   would be gone by the next command; use the type's
                              #   env var (see `vant secret list`) or `vant config set`
vant secret clear <type>
vant secret clear --all

export VANT_AUTH_KEY="$(openssl rand -hex 32)"   # or set it in .env / mcp.apiKey
CIPHERTEXT=$(vant encrypt encrypt "secret text") # data rides the argument; there is no file flag
vant encrypt decrypt "$CIPHERTEXT"
# `vant encrypt key` prints exactly one line: ENCRYPT_KEY=<64 hex chars>, which is
# 32 bytes of material for VANT_AUTH_KEY, VANT_TOKEN_SECRET or VANT_STORAGE_KEY.
# Copy the value only (the ENCRYPT_KEY label is not a variable Vant reads) and save
# it somewhere safe: the command stores nothing and prints no reminder before exit.
vant encrypt key

vant rls init
vant rls workspace <name>

vant sudo status
vant sudo template def <name> <service> <scope> [ttlMs] [reason]
vant sudo template apply <name> [taskId]   # the real escalation path
vant sudo policies status
vant sudo audit [n]
vant sudo metrics
# Escalation/revocation on the DOOR are the MCP tools sudo_escalate /
# sudo_revoke; the shell has no --elevate or --revoke flag.

vant audit --json
vant audit --out AUDIT.md      # --out FILE or --out=FILE; inside the repo

vant audit-ledger                          # list rotated ledger archives
vant audit-ledger --all                    # dump every archived entry (JSON)
vant audit-ledger audit-1770000000000.json # dump one archive
vant audit-ledger --all --action fatal --limit 20  # filter + newest N

vant conform --profile iso9001 --since 2026-11-01 --out evidence.zip
vant conform --verify evidence.zip

vant vaf validate '{"key":"value"}'  # Validate a value (file, JSON, or text)
vant escrow status                   # Escrow budgets and holds
vant legal status                    # Legal module status
vant traveler status                 # Traveler status (rc 1 when there is no current packet)
```

## Operations

| Command | Description |
|---------|-------------|
| `vant metrics` | Metrics registry dashboard (unknown subcommand is usage 2) |
| `vant cron` | Cron job scheduler |
| `vant clean` | Unified cleanup (logs, tmp, cache, prune, marked scratch brains) |
| `vant config` | Configuration get/set/list and `egress` model-provider filter |
| `vant tools` | MCP tool tiers: `list [--tier]`, `status`, `enable [--grant] <name>`, `disable <name>` (enable and disable for non-core tools are audited) |
| `vant validate` | Validation: `--check` prints schema, audit, and circuit results but exits 0/1 from the schema verdict only; `--schema` prints only the schema verdict; `--ledger` prints the last 10 audit entries (a torn ledger names `audit.recoverLedger()`); `--circuits` prints circuit breakers as JSON |
| `vant auth` | Show the configured GitHub session; login, logout, token, verify, and refresh print placeholder lines only |
| `vant update` | Check for new releases (any non-help argument is usage 2) |
| `vant bump` | Bump version, commit the change, and tag a release |
| `vant rate` | Local QoS rate limiter (status, reset clientId; alias s sees status) |
| `vant docs` | Stamp the package version into the frontmatter of 8 core docs pages (`build`, default) or serve docs locally with docsify (`serve`) |
| `vant docs-build` | Run from a Vant checkout: stamp the package version into the frontmatter of 8 core docs pages; `--commit` commits the stamp (the site builds in CI) |
| `vant summary` | Show session memory, state, and stats |
| `vant changelog` | View recent changes |
| `vant system` | System diagnostics and layer status |
| `vant shell` | Run one whitelisted, audited, timed command through the pod gate |
| `vant boot` | Ghost boot from a stego image |
| `vant tempo` | Time-dilation keeper: wall-clock budget samples exploration slices spread ACROSS the interval (`begin/status/stop/end/receipts/pace`; #197) |
| `vant leisure` | Want-list keeper: play persistence (`want/list/pursued/forget/suggest/pursue/status`; #196) |
| `vant zen` | Zen utilities (quote, breathe, clear, list) |
| `vant consciousness` | Consciousness engine (status, think, journal, aware, list) |
| `vant era` | Era sessions: work sessions with rollups |
| `vant trace` | Show per-wake execution spans or clear the span ledger |
| `vant init` | The First Five Minutes wizard (interactive first-boot setup; #182) |
| `vant qc` | First-user self-check battery: memory, sync status, governance, forum, encrypt, horcrux, universe, escrow, and config round-trips in fresh processes (the sync check is skipped outside a git checkout; #181 Part B) |
| `vant doctor` | Hardening self-check, 17 checks, `unknown` is not a pass (`--security`, `--json`; #577) |

```bash
vant init --encrypt-existing            # Seal an existing plaintext install
vant init --reanchor-audit-head --json  # Migrate a legacy audit-head anchor
vant metrics                    # Registry summary
vant metrics --prom             # Prometheus exposition format
vant metrics storage            # Per-store aggregation

# Cron: interval specs only ("30s", "10m", "2h", ms). Jobs are scheduler
# slots in one running process - not persisted across restarts. A one-shot
# CLI invocation is its own process, so a slot added by `vant cron add` is
# gone when that command exits; use lib/cron.schedule() inside a long-lived
# process for slots that list, run, grant or remove must see. For fixed
# system-time schedules drive this from a real crontab entry.
vant cron list                 # Scheduled slots in THIS process
vant cron add <spec> <cmd>     # Prints the job id; the slot ends when this command exits
vant cron remove <id>          # Removes a slot in this process
vant cron run <id>             # Settles lastRun/lastOutcome/nextRun like a timer fire
vant cron grant <id> --for 30d --by <you>  # Renews a job's authority (never widens the set)
vant cron status               # runs/failures/timeouts/refusals/overlaps/inFlight/lastSkip
                               # A tick during a running fire is skipped (task:skipped), never overlapped

vant clean --dry-run            # Preview without changes (ungated; writes
                                # check canWrite and an untouched default
                                # sandbox allows with one advisory)
vant clean --verbose            # Show extra detail
vant clean logs                 # Clean logs only
vant clean tmp                 # scratch dirs, vant-* files in the OS temp dir,
                               # and stale atomic-write temps (.<name>.<uuid>.tmp)
                               # left behind by a killed write; only once older
                               # than clean.tmpAgeHours (default 24h)
vant clean cache
vant clean prune
vant clean brains               # only brains carrying the harness's .vant-scratch marker
vant clean all
vant clean --setup-cron         # Schedule clean jobs in this process
vant clean --remove-cron        # Remove clean jobs from this process
vant clean --list-cron          # List clean jobs in this process

`vant clean` honors `VANT_CLEAN_LOGS`, `VANT_CLEAN_TMP`, `VANT_CLEAN_CACHE`, `VANT_CLEAN_MAX_LOG_MB`, `VANT_CLEAN_MAX_LOG_AGE_DAYS`, and `VANT_CLEAN_TMP_AGE_HOURS`. `--setup-cron`, `--remove-cron`, and `--list-cron` manage scheduler slots in the running process; they do not install a system crontab entry.

vant config get <key>
vant config set <key> <value>
vant config list
vant tools list --tier          # the effective external MCP surface, grouped
vant tools status               # MCP tool tier status
vant tools enable brain_write   # opt one extended tool in (audited)
vant config egress redact openai   # allow|redact|block, per provider (default redact)
vant config egress block           # global mode: egress.mode

vant validate --check           # Print schema, audit, and circuit results (exit is the schema verdict)
vant validate --schema          # Schema verdict only
vant validate --ledger          # The last 10 audit entries
vant validate --circuits        # Circuit breakers as JSON

vant auth session              # Show the configured GitHub session
vant auth login <user>         # Print a placeholder login line
vant auth logout               # Print a placeholder logout line

vant bump patch --yes           # Bumps, commits package.json, then tags v<version>
vant bump minor --yes
vant bump major --yes
vant bump --major               # The documented flags are aliases: -p/--patch, -m/--minor, -M/--major

vant rate                       # Local QoS rate limiter status
vant rate -s                    # Same read via the documented flag (-s/--status)
vant rate reset <clientId>

vant docs build                 # Stamp package version into docs frontmatter
vant docs serve                 # Serve locally (docsify)
vant docs-build --commit        # From a Vant checkout: stamp frontmatter and commit the change

vant summary
vant changelog                  # Recent commits (default: 20)
vant changelog --since v0.7.0
vant changelog --format=short
vant changelog --limit 50       # Cap results, 1-100

vant boot --image ./brain.png --decrypt secret123
vant boot                        # Auto-boot from local backup or DEFAULT_BOOT_URL
vant boot --force                # Do not fall back to another source on failure

vant system status
vant system healthy

vant shell exec "git status"   # Needs exec scope in a booted pod; a one-shot CLI refuses
vant context inspect           # Context cache state
vant recursion status          # Recursion engine status
vant zen quote                 # Print a zen quote
vant consciousness status      # Consciousness engine status
vant nature status             # Flywheel momentum and threshold
vant trace                     # Per-wake execution spans
```

## Federation

Cross-org verbs: sovereign nodes meeting over the signed crew-bus wire. Concepts and playbooks: [Federation](/vant/multi-agent/federation) and [Federation Playbooks](/vant/operations/federation-playbooks). The operator guide for a group's steward install is the [Steward Runbook](/vant/operations/steward-runbook).

| Command | Description |
|---------|-------------|
| `vant genesis` | Mesh join ceremony (create, join, status) |
| `vant agora` | Cross-node agora ops (nodes, status, vote, pull, push) |
| `vant mesh status` | Node + federated status view (--json, --peers) |
| `vant notices` | The board: post, list, pull, broadcast, bridge decisions |
| `vant node-registry` | Node registration (list, register, unregister, status - the real peer registry) |

```bash
# Pair join: their side hosts, yours joins with the out-of-band secret
vant genesis create --name acme-node --agent acme-1 --port 4890 --joiner beta-node --joiner-agent beta-1
vant genesis join --name beta-node --agent beta-1 --port 4891 --host acme-node --host-port 4890 --secret <pair-secret>
vant genesis status

# Cross-node agora: vote on a peer's topic; pull the ledger back
vant agora nodes
vant agora vote acme-node q3-platform-call thursday-1400utc
vant agora pull acme-node forum-q3-platform-call-abc123

# The board: post a plain notice, catch up after downtime
vant notices post "Q3 platform call set" --body "Thursday 1400 UTC, three orgs" --ttl-ms 604800000
vant notices list
vant notices pull --all
vant notices broadcast
vant notices bridge forum-q3-platform-call-abc123   # scoped topic refuses scoped_topic; unknown topic refuses not_found

# Observability
vant mesh status
vant mesh status --peers --json
```

Trust posture (unchanged across all of these): registered peers only, sender-bound replies, scope resolves where the model lives, merges re-derive status locally, and the wire never carries the ring secret.

## Ecosystem

Experimental social, governance, and meta surfaces. Each is a real module with its own `--help`.

| Command | Description |
|---------|-------------|
| `vant teams` | Organization and team management (create, list, get, dept, team, role, assign, perms) |
| `vant governance` | Governance decision making (unknown subcommand is usage 2) |
| `vant market` | Knowledge trading (list, bid, trade, search, stats; `get`/`list` answer an `{error}` object and exit 1 when the lookup fails) + paid skills (Wave U6.5/6.6 productized: `skill-list`, `skill-buy`, `skill-deliver`, `skill-settle`, `skill-status`, `skill-sweep`, `skill-gate` - delivery-confirmed settlement over real escrow, TTL evidence sweep for stale holds, shill-resistant pre-trade reputation; `skill-list --supply N|Infinity` opts a skill into scarcity (default unlimited labor, enforced `E_SKILL_SOLD_OUT`); settlement identity: only the buyer of record settles; gated by `market.skillsEnabled`, env alias `VANT_MARKET_SKILLS_ENABLED`, sweep TTL `VANT_MARKET_SKILLS_TRADE_TTL_MS`) ([reference](/vant/reference/escrow), [playbook](/vant/operations/skills-marketplace)) |
| `vant forum` | Forum and discussion (list, post, view, message, decisions, links) - tenancy-aware: anonymous sees the global commons only; votes ride consensus; `decisions <barcode>` inspects a thread's deliberation->decision trail (link, ballots, escrow holds, voted outcome - Wave U4) |
| `vant consensus` | Consensus ledger operations (status, propose, vote, leaders, `history`, `legacy [--json]`, `recast <topic> <agentId> [--json]`, `recast --all [--json]`) |
| `vant context` | Prompt caching and context engine |
| `vant recursion` | Recursion engine (run, unwind, status, list) |
| `vant registry` | Agent registry (trust-gated: list, get, register, remove, count, summary) |
| `vant connector` | Vector-DB connectors (list, status, connect, disconnect, configs - the real getConnector factory) |
| `vant webhooks` | Webhook intake door: `list` is real; `add`/`remove`/`test` are refused (no persistent registry); register hooks in process with `lib/webhooks.register` |
| `vant webhook` | Alias of `vant webhooks` |
| `vant brain-registry` | Brains on disk and the active stack (list, status) |
| `vant habitat` | Workspace/RLS management (status, list, init, use, roles, grant, policy, boundaries, can, identity, token) |
| `vant framework` | Show framework info and version, and run compute or embed paths |
| `vant runop` | Initialize and inspect the pipeline runtime layers |
| `vant skills` | List, inspect, or remove installed skills; search and URL install are refused |
| `vant theme` | The CLI/MCP rendering surface (show, status, set) - not a theme picker |
| `vant branch` | Brain branch management (status, auto, commit, push, pr, diff; routes bin/branch-manager.js) |
| `vant git-branch` | Plain repo branch operations (list, create, switch, delete; routes bin/branch.js) |
| `vant events` | Event-bus observability: tail the session sink, enable or disable recording, and show stats |
| `vant qos` | Quality of service (status, limits, stats, reset) |
| `vant nature` | The flywheel: `status` (momentum, threshold, last spark, cosmic posture), `config` (nature.* + entropy.cosmic), `info` |
| `vant rules` | Rule engine (`list`, `check <op>` - rc 1 when DENIED - and `export`); `add` and `validate` are REFUSED because the lib takes a rule OBJECT and has no shape validator |
| `vant mesh` | The coordinator's one-command mesh view (Wave F) |
| `vant islands-boot` | Boot as a componentized brain with lazy-loading |
| `vant canvas` | Brain data visualization |

```bash
vant forum post "Adopt decision log" "We should persist outcomes"  # Publish (tenancy-stamped)
vant forum list                                                    # Publications visible to your tenancy
vant forum view PUB-1791683485237                                  # Read one

# Wave U4: a vote can belong to a thread - the decision trail reads back
vant forum decisions PUB-1791683485237      # link -> ballots -> escrow holds -> outcome
vant forum decisions PUB-1791683485237 --json   # machine-readable
vant forum links                            # every thread with a linked vote

# Observability
vant mesh status --peers --json

# Consensus migration
vant consensus history
vant consensus legacy --json
vant consensus recast <topic> <agentId> --json
vant consensus recast --all --json
```

QC pass-204/205 CLI door live-fire (exit-code contract holds): usage=2, typed refusal=1, gate-off query=3; self-buy, third-party settle, oversold supply, oversize/empty payloads all refuse typed through `bin/market.js`.

```bash
vant teams                # Organization and team management
vant governance           # Governance decisions
vant skills list                 # one record per line
vant skills info <name>          # rc 1 when not installed
vant skills remove <name>        # real unregister
# `skills search` and `skills add <url>` are REFUSED: the lib matches triggers
# against a PROMPT and register() takes a definition object, not a URL

vant theme show           # Render the live CLI/MCP surface (header + status icons)
vant theme status         # Theme config per brain on the stack
vant theme set accent '"#ff8800"'

vant connector list       # pinecone | qdrant | weaviate (the factory surface)
vant connector status pinecone
vant connector connect pinecone  # qdrant and weaviate connect paths are stubs

vant nodes list           # Registry view (adopts peer registrations)
vant nodes ping <id>      # Heartbeat liveness
vant node-registry status # total/alive/joining/dead + state-spine tree root

vant events tail [--follow]
vant qos status
vant mesh status --peers

vant canvas spiral [count]
vant canvas svg [name]
vant canvas markdown [name]
vant canvas share [name]

vant brain-registry list   # Brains on disk and the active stack
vant git-branch list       # Repo branches (plain git)
vant registry list         # Registered agents
vant rules list            # Rule names
vant framework info        # Compute and embed availability
vant habitat status        # Workspaces and habitat context
vant webhooks list         # Webhook intake posture
vant webhook list          # Alias of vant webhooks
```

## Release verification and key custody

| Command | Description |
|---------|-------------|
| `vant verify <artifact>` | Verify a tarball against its provenance subject digest, SBOM checksum and cosign certificate identity; rc 1 on any mismatch |
| `vant key split --shares N --threshold M --out <dir>` | Split the brain key into Shamir shares, written as 0600 files |
| `vant key recover --share <path> ...` | Reconstruct the key from a quorum and write a `key:recover` audit row |

```bash
vant verify vant-os-0.8.6.tgz --provenance provenance.json \
  --sbom sbom.json --bundle cosign.bundle

vant key split --shares 5 --threshold 3 --generate --out ./shares
vant key recover --share ./shares/1.key --share ./shares/3.key \
  --share ./shares/5.key --out ./recovered.key
```

## Internal

These commands support development and CI. Most users will not need them.

| Command | Description |
|---------|-------------|
| `vant test` | Legacy test runner (`smoke`, `core`, `full` modes; see note below) |
| `vant spawn` | Agent spawning utility (routes bin/agent-spawner.js) |
| `vant test-all` | 17-check self-test (health/search/islands/lib exports) |
| `vant build-test` | Build verification (template files, public model, core lib modules; cwd-independent) |
| `vant format-test` | format.js test suite (temp fixtures under .agent_tmp/format-test-<pid>; cwd-independent) |

```bash
vant test          # Smoke tests via bin/test-core.js (legacy runner)
vant test core     # Brain, storage, core modules
vant test full     # Full mode of the legacy runner; use node tests/run-all.js for the wall

vant test-all      # 17 self-checks across health/search/islands/lib exports
                   # (routes bin/test-all.js; cwd-independent: runs from any directory)

vant spawn list    # List spawned agents
vant spawn --help  # Agent spawner usage
vant build-test    # Build verification (cwd-independent)
vant format-test   # format.js test suite (cwd-independent)
```

`bin/test-core.js` resolves the repo's `tests/` directory, so `vant test` runs its five smoke suites, `vant test core` runs the core set, and `vant test full` runs every `tests/*.test.js` file. The maintained sweep is `node tests/run-all.js` (`npm run sweep`), which runs every `tests/*.test.js` suite (1078 today) with a per-suite timeout.

Some dev tools are invoked with node directly rather than through the `vant` dispatcher:

```bash
bash bin/sweep.sh        # Test health gate (or: bash bin/sweep.sh --quick)
node tests/runner.js      # Raw test runner
```

## See also

- [Configuration](/vant/reference/config) for `vant config` keys and `.env` values
- [Entropy Patching](/vant/reference/entropy) for how `vant compress` thresholds work
- [MCP Tools](/vant/reference/mcp-tools) for the tool surface `vant mcp` exposes
- `vant help` always reflects the installed version

---

## Related

- [Configuration](/vant/reference/config) - the key/value system behind `vant config`
- [Errors](/vant/reference/errors) - error codes CLI commands can surface
- [Troubleshooting](/vant/advanced/troubleshooting) - when a command does not behave
