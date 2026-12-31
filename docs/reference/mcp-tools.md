---
version: 0.8.6
permalink: /reference/mcp-tools
layout: default
title: MCP Tools Reference
description: Every MCP tool Vant registers - documented + implemented pairs, cross-checked against the registry.
nav_order: 113
---

# MCP Tools Reference

Reference for the registered MCP tools. The live registry can grow as core libraries are auto-wired; the tables below track the registry as of 0.8.6 (355 tools). A running server exposes the current list via `GET /mcp/tools` or the legacy `GET /tools`; the MCP stdio server supports `initialize` and `tools/list`, and its legacy one-shot form also takes a tool name directly. Since 0.8.6 the exposed list is the **exposed tier**, not the whole registry (see [Tool tiers](#tool-tiers) below).

Cross-org surfaces have their own sections below: [Agora and Mesh Tools](#agora-and-mesh-tools-13) (remote votes, ledger sync, consensus), [Market and Msg Tools](#market-and-msg-tools-8), and [Escrow Tools](#escrow-tools-5) (budgets, holds, ledger status). Escrow semantics in depth: [Escrow API](/vant/reference/escrow). Task-first usage: [Federation Playbooks](/vant/operations/federation-playbooks).

## Tool tiers

A fresh install registers every tool but exposes only the **core** tier on the HTTP door and REST `/mcp/exec` face. The rest is opt-in, so "what can this agent do" has an answer and the default surface is not the whole catalog.

| Tier | Who gets it | How |
|------|-------------|-----|
| `core` | every install, always | the 15 tools listed below |
| `extended` | opt-in per brain | `vant tools enable <name>`, or `VANT_TOOL_TIER=extended` for the whole tier |
| `admin` | explicit grant | `vant tools enable --grant <name>`; every verb `lib/guests` classifies admin is this tier too |

The core tier: `brain_read`, `brain_list`, `brain_current`, `brain_stack`, `brain_load`, `brain_migration_status`, `vant_health`, `vant_boot_status`, `vant_sandbox_status`, `vant_island_status`, `vant_framework_status`, `vant_config_get`, `vant_sync_status`, `escrow_status`, `compute_status`. Four of these (`brain_current`, `brain_stack`, `vant_boot_status`, and `vant_sync_status`) are classified `write` by the door name classifier, so core is a small default surface, not a read-only guarantee.

```bash
vant tools                    # the effective surface: name, tier, exposed
vant tools list --tier        # group every tool by tier
vant tools enable brain_write # expose one extended tool (audited)
vant tools enable --grant compute_eval
vant tools disable compute_eval
```

Enabling or disabling a non-core tool writes `tool:tier:enable` / `tool:tier:disable` to the audit chain with the actor. Enabling a core tool returns early without an audit row; disabling a core tool is refused (exit 1) and writes no audit row. The settings live in the active brain at `state/tool-tiers.json`; `VANT_TOOL_TIER=core|extended|all` overrides the tier for one process (`all` is the operator's explicit "no tiers" choice).

**No oracle.** On the HTTP door and REST face, a tool outside the exposed set answers EXACTLY as an unknown tool: `{ "error": "not found", "tool": "<name>" }`, with the same status. A client cannot use the door to learn whether a hidden tool exists.

**Boundary.** The MCP HTTP door (`/mcp/exec`, `/mcp/tools`, `/tools`), the MCP stdio lane (`bin/mcp.js --stdio`), and the REST-face `/mcp/exec` route (`lib/api.js` `startMCP`) all apply the tier gate. The stdio lane returns the `not found` result for a hidden tool and JSON-RPC `-32601` for an unknown method. In-process `mcp.execute()` stays whole for the CLI, the agent crew and the test suites.

The REST-face `/mcp/exec` route (`api.startMCP`) also enforces `mcp.requireKey` with the shared API key only (`x-api-key` or `Authorization: Bearer`); identity tokens (`vguest_...`, `vopcap_...`, `vant_...`) are refused there with `401` because that face has no guest role, seat allowlist, or RLS subject binding. The MCP door accepts valid identity tokens with their limits. On every face `vant_call` is one hop only: a nested `vant_call` is refused with `MCP_INPUT_INVALID`, and the handoff re-runs the guest gate.

**Guest labels.** `/tools` and `/mcp/tools` include each tool's door guest classification as `guestClass` (`read`, `write`, or `admin`) from `lib/guests.classifyTool`. Operator-seat tokens also add `allowed: true/false`. Non-operator dashboard panels treat only `guestClass: "read"` tools as usable reads and gate write-class reads behind the operator seat.

**Workbench reads.** The `/workbench` dashboard page builds task trees from `vant_audit_list` work rows, joins `agent_list` for per-task agent seats, and reads `vant_list_branches`, `vant_branch_is_dirty`, `vant_branch_changed_brains`, and `vant_sync_status` for branch, changed-brain-file, and sync cards (the pod reports a provider count, not provider details). Pull request cards stay explicitly unavailable because this pod exposes no PR tool; the page invents no branch, diff, or PR state.

## Classic core tools (9)

These nine older convenience tools are documented first. Only `vant_health` is in the default core tier; `vant_lock` is admin tier, and the other seven are extended tier. Expose them with `vant tools enable` (or `vant tools enable --grant vant_lock`).

### vant_get_memory

Read from brain.

**Params:**

| Param | Type | What |
|-------|------|------|
| category | string | Brain category |
| filename | string | File name |

**Example:**
```bash
vant_get_memory(category="learnings", filename="python")
```

---

### vant_set_memory

Write to brain.

**Params:**

| Param | Type | What |
|-------|------|------|
| category | string | Brain category |
| filename | string | File name |
| content | string | Content to write |

**Example:**
```bash
vant_set_memory(category="lessons", filename="new", content="# New")
```

---

### vant_list_branches

List brain branches.

**Params:** None

**Example:**
```bash
vant_list_branches
```

---

### vant_create_branch

Create branch.

**Params:**

| Param | Type | What |
|-------|------|------|
| name | string | Branch name |

**Example:**
```bash
vant_create_branch(name="agent-1")
```

---

### vant_switch_branch

Switch the active brain.

**Params:**

| Param | Type | What |
|-------|------|------|
| name | string | Brain name |

**Example:**
```bash
vant_switch_branch(name="nova")
```

---

### vant_commit

Commit changes.

**Params:**

| Param | Type | What |
|-------|------|------|
| message | string | Commit message |
| agentId | string | Optional commit actor id (default `mcp`) |

**Example:**
```bash
vant_commit(message="Updated learnings")
```

---

### vant_sync

Read the real sync status across providers (same call `vant_sync_status` makes - verified against lib/mcp.js). It takes NO params and does not itself sync.

**Params:** None

**Example:**
```bash
vant_sync()   # -> { status: 'ok', providers: [...], ... }

# The real sync verbs:
vant_sync_pushAll(); vant_sync_pullAny(); vant_sync_rebase(provider="github")
```

---

### vant_lock

Acquire, release, or inspect the brain authorization lease. Full API: [Locks API](/vant/reference/locks).

**Params:**

| Param | Type | What |
|-------|------|------|
| action | string | "acquire", "release", "status", "stack", "force", or "stats" |
| token | string | Release token from acquire |
| agentId | string | Agent identifier |

`action="stats"` (pass 117) returns lock observability counters for this process: `mutex` (acquires, held, unavailable, takeovers, releases, bodiesRun, bodyErrors, aborted, holdMsTotal, holdMsMax, heldNow) plus `lease` (granted, refreshed, denied, released, releaseDenied, forced). Read deltas between polls: there is no reset API, so a counter can never lie about the past.

**Example:**
```bash
vant_lock(action="acquire")
```

---

### vant_health

System health check.

**Params:** None

**Example:**
```bash
vant_health
```

---

## Extended Tools

### vant_get_islands

List islands.

**Params:** None

**Example:**
```bash
vant_get_islands
```

---

## Full Catalog (the rest of the registry)

Everything after this point is grouped by domain. Params listed are the **required[] first, then optional properties** - copied from each tool's `inputSchema` exactly as registered (`curl http://<host>:3457/tools` is the live source of truth for your install).

> Registry facts (recount 2026-12-16): 354 `mcp.listTools()` entries,
> including generated/wrapper tools and the `vant_call` umbrella. Earlier
> pass counts (300-ish hand-registered, 328 total) are historical. Every
> tool's handler routes through a real lib call - the canned handlers found
> by audits (configs pass 95/96) were rerouted. Two tools report honest
> not-applicable instead of pretending: `stream_watch`, `qos_withTimeout`.

### Agents (Vant-to-Vant spawns)

```bash
agent_get(id="agent_x")           # one record: capabilities, budget, lastSeen (operator seat)
agent_kill(id="x")                # terminate a spawned agent
agent_list()                       # active agents
agent_proto_list()                 # agent templates
agent_proto_load(name="x")
agent_spawn(name="A", role="Asst") # runtime spawn (agents.maxAgents quota)
```

### Nature console (Round 162)

Reads return the real module shapes; writes are typed requests and never flip config.

```bash
nature_status()                    # momentum, threshold, decay, clock, last spark, cosmic entropy
nature_flick(amount=1)             # add chaos to the real flywheel (0.1..1000, operator seat)
leisure_status()                   # open wants, pursuits, suggestion, recent history
leisure_autoPursue()               # default-OFF gate request; refuses typed, never flips leisure.autoPursue (operator seat)
tempo_status()                     # active budget, budgets, slices, remaining time
tempo_receipts(limit=20)           # latest tempo slice/end receipt lines
consciousness_status()             # identity, awareness, focus, values, active intentions
```

All seven reads/writes are on the operator-seat allowlist. `agent_get`, `nature_flick`, and `leisure_autoPursue` are admin-class for guests (`GUEST_ADMIN_TOOLS`).

### Work orders (pass 212, #185 H4)

`work_assign` is the composed verb: one call hands off work end-to-end.

```bash
work_assign(task="sweep the map", name="Scout", budget=5)
# -> { ok:true, workId, agentId, delegated:true, eraFolded:true, hold:{...} }

work_assign(task="grow the map", agentId="agent_...")  # reuse an existing agent
# explicit agentId is honored exactly - never silently replaced by a spawn
```

Refusal law: every failed leg answers a typed honest refusal and fires BEFORE side effects. `E_BUDGET_REFUSED` leaves no orphan agent (budget gates precede spawn); a refused delegation releases the escrow hold, so nothing strands reserved budget. The era fold records the work under `task:` -> threads (the era catalogue) only when an era is OPEN (the era subscriber's no-op contract); `eraFolded:false` says so.

### Brain family (28 brain_* tools - file core, stack, geometry, and graph)

Reading and writing the brain, multibrain stack hops, geometry memory, brain evolution and link/graph side: every brain_* tool is a thin call into `lib/brain.js`. The dashboard `/brain` page guides these families: `Note files` covers `brain_read`, `brain_list`, `brain_corpus`, `brain_load`, `brain_save` (operator-only markdown save), and `brain_remove` (operator-only stack removal; brain files stay on disk); `Brain admin` covers the 5 remaining prefixed `vant_brain_*` backup, restore, and handler tools; `Stack and evolution` covers the 21 brain stack, geometry, evolution, link, share, and attend tools; `Memory` covers the 8 `vant_memory_*` tools; and the `Search and map` tab includes a `Search depth` panel for search, embed, and rerank tools. Non-operator guests see only tools the door classifies `read`; write-class reads show the operator gate instead of an action.

```bash
# Read/write one note file
brain_read(name="python")                     # read a brain file by name (no full brain load)
brain_write(name="learnings/python", content="# new text", format="md")  # write a brain file
brain_save(name="python", content="# text")   # markdown save variant (one segment)
brain_load(brains="learnings/python")         # load note content by name
brain_remove(name="old")                      # remove a brain from the active stack

# The corpus and the multibrain stack
brain_corpus()                                # load all brains as one corpus
brain_list()                                  # list all available brains
brain_state()                                 # get neuron state: synapses and attention
brain_stack(wait=true)                        # get the current brain stack
brain_push(name="axolotl", type="private")    # hop the stack
brain_current()                               # get the current brain name
brain_switch(name="vant")                     # unwind is EXPLICIT: no pop tool exists in the registry

# Files
# (shared handoff files use the unified vant_tmp_put/get/list/delete/clear
#  tools with space="shared"; only brain_read / brain_write exist unprefixed)

# Geometry-coded memory (NSC9 addresses)
brain_geo_store(key="k", data=<json>)         # store data in brain geometry (NSC9)
brain_geo_load(barcode="bc")                  # load data from brain geometry by barcode
brain_geo_list()                              # list geometry storage for a brain

# Attends/links (agent graph)
brain_attend(name="aria", score=5)            # set an attention score for a brain
brain_link(from="a", to="b", type="relates")  # link two brains or concepts for smarter retrieval
brain_synapses()                              # get synapse connections
brain_connections(brain="vant", depth=2)      # walk the knowledge graph for connected concepts
brain_discover(query="rust")                  # find agents or skills with relevant expertise
brain_migration_status()   # layout version + legacy import guidance
```

### Vant-brain backup and handler family

```bash
vant_brain_backup(path="backups/x.tar.gz")   # backup the brain to an image
vant_brain_backups()                         # list brain backups
vant_brain_restore(path=...)                 # restore the brain from an image
vant_brain_handlers()                        # get registered handlers
vant_brain_clear_handlers()                  # clear registered handlers
```

Shared file handoff uses the unified tmp tools (`vant_tmp_put/get/list/delete/clear`) with `space="shared"`; the old `vant_brain_*` dropbox, stash, and personal-file tools were removed in Round 177.

### Boot (layered boot)

```bash
vant_boot_status()          # layer status
vant_boot_layers()          # available layers
vant_boot_init(taskId="t", scopes=["read"])  # initialize runtime with security layers
vant_boot_reset()                            # reset runtime state
```

### Branches

```bash
vant_list_branches(); vant_create_branch(name="feature-1")
vant_commit(message="Update learnings")
# vant_switch_branch switches the ACTIVE BRAIN, not a branch:
vant_switch_branch(name="nova")
brain_push(name="feature-1"); brain_switch(name="<previous>")   # no pop tool in the registry - unwind explicitly
vant_branch_auto(prefix="agent/")            # auto-create a branch from changes
vant_branch_is_dirty()                       # check whether the working directory is dirty
vant_branch_changed_brains()                 # get changed brain files
```

### Citations (git-backed grounding)

```bash
vant_citations_add(commit="abc1234", context="why the claim is trusted")   # add a citation source
vant_citations_list()      # {count, sources} - the ledger's real rows
vant_citations_format(commit="abc1234")    # {cited, citation} - miss reports cited:false
```

### Compute (multi-language eval)

```bash
compute_eval(code="2+2", language="python")   # evaluate code; languages: python, julia, rust (needs sudo)
compute_invoke(fn="julia.eval", args=[...])  # invoke a compute function
compute_list()                               # list available compute functions
compute_status()                             # get compute status
vant_compute_eval(code="println(2+2)", lang="julia")  # evaluate code in another language
```

### Config (real persistence, pass 95 fixed)

```bash
vant_config_get(key="mcp.requireKey")    # flags -> current-brain config -> global
vant_config_set(key="mcp.requireKey", value="false")    # persists to the CURRENT brain
```

### Connector

```bash
vant_connector_list()          # registry/factory surface names (see lib/connectors)
vant_connector_connect(service="pinecone")   # real async connect()
```

The shipped vector/storage connectors are `pinecone` and `s3`. The `qdrant` and `weaviate` factory NAMES still exist in `lib/connectors/index.js`, but their connector modules are not shipped: connecting refuses with a typed error instead of a fabricated ack. `vant_connector_connect` answers `{service, connected: false, error}` for unknown services and a real `{service, connected: true, connector}` only after an actual `connect()` (fixed in pass 306; it used to ack fake connected for any string).

### Context (prompt cache engine)

```bash
context_build(brain="vant")                   # build prompt context with caching
context_refresh()                             # force refresh the context cache
context_layers()                              # list available context layers
context_inspect()                             # inspect context state and cache status
context_cache(model="claude-3")               # get cache control settings for a model
context_heartbeat(action="start")             # start or stop the cache heartbeat
```

### Cron

```bash
cron_schedule(id="nightly", interval=3600000)              # ms interval: 1s..1d
cron_schedule(id="nightly", interval=3600000, enabled=false)  # created paused; no timer until cron enable
cron_list()                        # list scheduled tasks
cron_run(id="nightly")             # run a scheduled task now
cron_cancel(id="nightly")          # cancel a scheduled task
```

`cron_schedule` is a log-only timer: it writes one log line and does not run a command or task. Use `vant cron add` for a real job.

### Embeddings

```bash
vant_embed(text="The thing I want vectors for")   # embed text to a vector (384 dims)
vant_embed_similarity(textA="a", textB="b")    # cosine similarity
```

### Escrow - see the [dedicated section](#escrow-tools-5) below.

### Events (the shared bus)

```bash
vant_help(query="events")      # search tool help by keyword or list all
# the event_tail family: see event_tail/_sink_enable/_sink_stats in the table below
```

| Tool | Params | What it does |
|------|--------|--------------|
| event_tail | max, nameFilter, module (all optional) | Tail recent events from the shared bus session sink (266 emitted / 8 heard before pass 179 - this makes the rest observable) |
| event_sink_enable | - | Enable the shared bus event sink (per-process JSONL session recording) |
| event_sink_stats | - | Shared-bus sink status (enabled/file/events/bytes) |

### Forum and Consensus - see the [Agora section](#agora-and-mesh-tools-13).

### Geometry

```bash
vant_geometry_init()                          # initialize the brain-geometry bridge
vant_geometry_remember(category="lessons", key="rust", content="...")  # store memory in NSC9 geometry
vant_geometry_recall(brainPath="lessons/rust")  # recall memory from NSC9 geometry
vant_geometry_knows(key="rust")               # check whether geometry knows a key
```

### Habitat - see the [dedicated section](#habitat-tools-14-and-door-helpers) below.

### Lineage

```bash
lineage_record(event="code", data={...}, parent=...)  # record a lineage event
lineage_trace(id="x", depth=5)                        # get a lineage trace
lineage_stats()                                       # get lineage statistics
```

### Lock

```bash
vant_lock(action="acquire"); vant_lock(action="release", token=...)
```

Returns `{action, acquired, token}` / `{action, status, stack, held}` / `{action, forceReleased}` - the action decides.

### Market and Msg - see the [Market and Msg section](#market-and-msg-tools-8).

### Memory (state + learn docs)

```bash
vant_memory_state(key="k", value="v", ttl=3600)      # store key-value state with a TTL
vant_memory_recall(key="k")                          # recall state by key
vant_memory_learn(key="k", content="doc text")       # learn a document (stored as markdown)
vant_memory_query(key="k")                           # query a learned document by key
vant_memory_clear()                                  # clear semantic rows, state rows, learned docs and caches
vant_memory_stats()                                  # get memory statistics
vant_memory_address(data="...")                      # store at an NSC9 geometric address
vant_memory_locate(barcode="bc")                     # retrieve from an NSC9 geometric address
```

These tools answer from the door process's own cache. A value another process wrote (a CLI command, a second door) is not visible here until this door restarts, so `vant memory recall` in a fresh process is the check. See [Memory store](/vant/memory/memory-store#who-sees-a-write-and-when).

### Network (fetch/whitelist layer)

```bash
vant_network_fetch(url="https://api.github.com")   # HTTP fetch through the network layer
vant_network_fetchJson(url=...)                    # HTTP fetch and parse JSON
vant_network_online()      # {online: bool}
```

### QoS - in the table below

### Recursion

```bash
recursion_lookup(operation=..., start=...)    # follow a chain of lookups with depth safety
recursion_traverse(operation=..., root=...)  # traverse a tree or graph with depth safety
recursion_batch(operation=..., items=[...])  # batch process items recursively with depth safety
recursion_retry(operation=...)               # retry an operation with exponential backoff
```

### Remote (providers and remote call)

```bash
vant_remote_listProviders()                              # list all remote providers
vant_remote_addProvider(type="git", config=...)          # add a new remote provider
vant_remote_removeProvider(id="p")                       # remove a remote provider
vant_remote_call(host="acme", tool="brain_read", args=..., apiKey=...)  # POST /mcp/exec on the remote door
```

`vant_remote_call` posts `{ tool, args }` to `/mcp/exec` on `host:port` (default port 3457) and returns the door's `result`. A failed call returns `{ success: false, error }`. The target must pass this install's sandbox network capability, domain allowlist and SSRF wall. When the remote door sets `mcp.requireKey`, pass its key as `apiKey`; it travels in `X-API-Key`.

### Resolution - see the table section above ([Track decision](#vant_resolution_track)).

### Sandbox / Sudo / Trust / Teams / Storage / Tmp / Stream / Search / Optimization

Complete tool/param lists in [the Domains A-Z param tables](#domains-a-z-param-tables).

---

---

### vant_load_island

Load island. Islands with a habitat boundary policy (`_island:<name>`) are RLS-gated at load (see [RLS island boundaries](/vant/reference/rls)) using the current agent's habitat identity, or anonymous when none is present. Row-level filter/mask applies to island data. The MCP door does not accept a `userCtx` or brain override; use `islands_canAccess` to check a decision first.

**Params:**

| Param | Type | What |
|-------|------|------|
| name | string | Island name |

**Example:**
```bash
vant_load_island(name="github")
```

---

### islands_canAccess

RLS decision for an island: resolves the same context chain as the enforcement gates (explicit `userCtx` -> current agent's habitat identity -> anonymous) against the island's boundary policy. Policy-less islands report `gated: false` and `allowed: true`.

**Params:**

| Param | Type | What |
|-------|------|------|
| name | string | Island name |
| userCtx | object | Optional RLS context |
| mode | string | `read` (default) or `write` |

Returns `{ name, mode, allowed, gated, resolved }`.

---

### vant_resolution_track

Record a decision delta in the resolution ledger (persisted - rides `lib/resolution.logDelta`, survives restarts).

**Params:**

| Param | Type | What |
|-------|------|------|
| file | string | Brain file the decision concerns |
| change | string | The decision/change text |
| changed_by | string | Optional attribution |
| branch | string | Optional branch (default: main) |

**Example:**
```bash
vant_resolution_track(file="lessons.md", change="Use uv over pip for installs")
```

Read history back with the ledger list tool:

```bash
vant_resolution_list(file="lessons.md")   # list decision deltas from the resolution ledger
```

---

### vant_universe_snapshot

Derive a world's Genesis snapshot (Wave U1, `labs/prd-universe.md`): a PASS-derived identity from the universe constant - SeedChain seed, five generation cells (root + ring 1), and a canonical-encoder fingerprint. No state is written; the same (name, universe) always yields a byte-identical snapshot. Failures return typed `{ ok:false, code: 'E_SNAPSHOT_NAME' | 'E_SNAPSHOT_UNIVERSE' }`.

**Params:**

| Param | Type | What |
|-------|------|------|
| name | string | World name (spine `/world/` grammar, required) |
| universe | string | Universe constant override (optional; env/default per seeds.js) |

**Example:**
```bash
vant_universe_snapshot(name="my-world")
```

Fork with `vant_universe_fork(parent="my-world", child="sub")` - the child derives via SeedChain prefix folding, so `parent.child` never collapses onto a direct `child` derivation. Universe source reported by `vant_universe_status()` (`explicit` / `VANT_UNIVERSE_SEED env` / `default`). CLI equivalents: `vant universe snapshot|fork|status`.

---

### vant_universe_fork

Fork a world: the child's name is `<parent>.<child>` and its seed folds through the parent's SeedChain seed (leak-containment: identical path string, different bytes).

**Params:**

| Param | Type | What |
|-------|------|------|
| parent | string | Parent world name (required) |
| child | string | Child segment (one path segment, required) |
| universe | string | Universe constant override (optional) |

**Example:**
```bash
vant_universe_fork(parent="my-world", child="scenario-a")
```

---

### vant_universe_status

Report which universe constant source is active (`explicit` / `VANT_UNIVERSE_SEED env` / `default`) plus the default-world (`vant`) fingerprint for the resolved constant.

**Params:**

| Param | Type | What |
|-------|------|------|
| universe | string | Universe constant override (optional) |

**Example:**
```bash
vant_universe_status()
```

---

### vant_universe_record

Record a STORED, content-addressed scenario manifest (Wave U2, `labs/prd-universe.md`): freezes the world's snapshot (seed, five generation cells) plus a state root into a manifest whose id IS the hash of its payload - the same (world, universe, state root) recorded from two fresh processes yields a byte-identical manifest and id, and a re-record of identical input is a dedup no-op (`added: false`). Persisted through the brain-scoped arch-A state store (`state/universe-manifests.json`, WAL included). Forked worlds use the dotted name with `fork: true` (see `vant_universe_fork`).

**Params:**

| Param | Type | What |
|-------|------|------|
| name | string | World name; for a fork the full dotted name `parent.child` (required) |
| universe | string | Universe constant override (optional) |
| fork | boolean | Derive via SeedChain prefix folding (optional) |
| stateRoot | string | Explicit protocol-state root hash to freeze (optional; default = the derived genesis fingerprint) |

**Example:**
```bash
vant_universe_record(name="my-world", stateRoot="<current 64-hex root>")
```
Typed refusals: `E_SNAPSHOT_NAME` / `E_SNAPSHOT_UNIVERSE` / `E_SNAPSHOT_MANIFEST` (invalid registry override) / `E_STATE_WRITE` (store deny). CLI: `vant universe record`.

---

### vant_universe_diff

Diff two stored manifests (U2.2): one structural comparison per genesis cell plus the frozen state-root crosscheck. Identical manifests report `identical: true` with zero changes. Contract-refused (typed, never noisy) when the manifests come from DIFFERENT universe constants (`E_SNAPSHOT_UNIVERSE` - the same-universe contract, carried by a universe-canary identity tag at record time) or address DIFFERENT worlds (`E_SNAPSHOT_WORLD_MISMATCH` - a rename, not a delta).

**Params:**

| Param | Type | What |
|-------|------|------|
| a | string | Manifest id (or unambiguous id prefix) of manifest A (required) |
| b | string | Manifest id (or unambiguous id prefix) of manifest B (required) |
| manifestFile | string | Registry state-file override (advanced) |

**Example:**
```bash
vant_universe_diff(a="09a4…", b="3c3f…")
```
Return shape: `{ ok, identical, same, universeMatch, a, b, changed[], onlyInA[], onlyInB[], stateRootDiffers, summary }`. CLI: `vant universe diff`.

---

### vant_universe_resume

Resume a stored scenario (U2.3): re-loads the manifest, optionally crosschecks the frozen state root against a live probe (`liveRootMatch`: `true` match / `false` drifted / `null` no probe), and writes a restore marker. The marker goes through `stateStore.persistMerged`, which takes the brain-root lock with fail-closed semantics - while a peer holds the region the resume is REFUSED (`{ ok:false, code:'E_STATE_LOCKED' }`), never degraded to an unlocked write - and rides the arch-A WAL.

U2 shipped the lock-gated VERIFIED MARKER path; Wave U3 added the escrow-backed byte-restoring executor (below).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Manifest id (or unambiguous prefix) (required) |
| actor | string | Resume actor recorded in the marker (optional; default `operator`) |
| manifestFile | string | Registry state-file override (advanced) |

**Example:**
```bash
vant_universe_resume(id="09a4…", actor="steward-agent")
```
Typed refusals: `E_SNAPSHOT_ABSENT` (unknown id), `E_SNAPSHOT_AMBIGUOUS` (id prefix matches several), `E_STATE_LOCKED` (fail-closed). CLI: `vant universe resume`.

U3 addition: pass `materialize: true` to run the escrow-backed byte-restoring executor - recorded cell VALUES are restored through the arch-A store, billed 1 credit per cell against `scenario:materialize:<actor>`, and a broke actor is refused typed (`E_SNAPSHOT_BUDGET`) before any write. See the [Scenario Playbook](/vant/operations/scenario-playbook).

---

### vant_scenario_crew

Governance playbook (Wave U3, `labs/prd-universe.md`): assemble a scenario crew of N agents over ONE shared escrow budget pool. The pool is real - later tasks draw from it through the live escrow workspace gate. Ledger rides the arch-A state store (`state/universe-scenarios.json`, WAL included).

**Params:**

| Param | Type | What |
|-------|------|------|
| name | string | Crew name (alnum + `._-`, ≤64) (required) |
| agents | number | Crew size 2-10 (default 3) |
| budget | number | Shared pool credits (default 120; ≥ crew size, ≤ 100000) |
| universe | string | Universe constant override (optional) |

**Example:**
```bash
vant_scenario_crew(name="audit-world", agents=3, budget=500)
```
Typed refusals: `E_SCENARIO_NAME` / `E_SCENARIO_CREW` / `E_SCENARIO_BUDGET`, `E_SCENARIO_SPAWN` on roster failure. CLI: `vant scenario crew`.

---

### vant_scenario_task

Governance playbook (Wave U3): delegate ONE task end-to-end under the real gates - quarantine first (fail-closed, refusal recorded who/why, BEFORE any budget draw), escrow hold against the shared pool, then a CONSENSUS voted closeout (quorum ballot; no single-agent bless) logged via `resolution.logDelta`.

**Params:**

| Param | Type | What |
|-------|------|------|
| crew | string | Crew name (must be assembled first) (required) |
| task | string | Task description (≤512 chars) (required) |
| cost | number | Budget cost (default: half the pool, pool-capped) |
| universe | string | Universe constant override (optional) |

**Example:**
```bash
vant_scenario_task(crew="audit-world", task="Verify the pinned ledger", cost=250)
```
Typed refusals: `E_SCENARIO_QUARANTINED` (every member quarantined - escrow never touched), `E_SCENARIO_BUDGET` (empty pool), `E_SCENARIO_DELEGATE`, `E_SCENARIO_NO_QUORUM` (no voted pass), `E_SCENARIO_ABSENT` (crew not assembled), `E_SCENARIO_TASK` (hostile text). CLI: `vant scenario task`.

---

### vant_scenario_status

Governance playbook (Wave U3): inspect an assembled scenario crew - ledger row (phase, roster, workspace) plus the live escrow pool headroom, null-safe when escrow is absent.

**Params:**

| Param | Type | What |
|-------|------|------|
| crew | string | Crew name (required) |
| universe | string | Universe constant override (optional) |

**Example:**
```bash
vant_scenario_status(crew="audit-world")
```
Typed refusals: `E_SCENARIO_ABSENT`, `E_SCENARIO_NAME`. CLI: `vant scenario status`.

---

### vant_stego_encode

Encode a message into a PNG via the real stego engine (LSB wire).

**Params:**

| Param | Type | What |
|-------|------|------|
| image | string | Input PNG path |
| message | string | Secret message |
| output | string | Output PNG path |
| password | string | Optional encryption passphrase |

**Example:**
```bash
vant_stego_encode(image="in.png", message="secret", output="out.png")
```

Returns `{ encoded: true }` or `{ encoded: false, error }` on a blocked path or missing image - errors are surfaced, never a silent bless.

---

### vant_stego_decode

Decode a hidden message from a PNG via the real stego engine.

**Params:**

| Param | Type | What |
|-------|------|------|
| image | string | PNG path |
| password | string | Optional (if encoded with one) |

**Example:**
```bash
vant_stego_decode(image="out.png")
```

---

### vant_citations_list / _add / _format

Citation grounding over the git-backed citation ledger ([Citations](/vant/memory/citations) for the brain-CLI view).

```bash
vant_citations_add(commit="abc1234", context="why you cited it")   # add a citation source
vant_citations_list()        # every recorded source
vant_citations_format(commit="abc1234")   # {cited, citation} - miss reports cited:false
```

`_add` persists via the merge-under-lock path (a lock failure returns `{added:false}`, it never pretends). `_format` verifies the commit was cited before formatting it.

---

### vant_config_get

Get config.

Secret-looking keys (`github.token`, `mcp.apiKey`, `relay.gateKey`, `relay.channelKey`, and case variants) return `****`, including inside section reads. An operator seat can call this tool only for the dashboard's fixed safe non-secret key allowlist; every other key returns `403 E_OPERATOR_TOOL_DENIED`.

**Params:**

| Param | Type | What |
|-------|------|------|
| key | string | Config key |

**Example:**
```bash
vant_config_get(key="vant.repo")
```

---

### vant_config_set

Set config.

**Params:**

| Param | Type | What |
|-------|------|------|
| key | string | Config key |
| value | string | Config value |

**Example:**
```bash
vant_config_set(key="agent.name", value="MyAgent")
```

---

### vant_audit_log

Log audit entry.

**Params:**

| Param | Type | What |
|-------|------|------|
| event | string | Event name |
| data | string | Event data |

**Example:**
```bash
vant_audit_log(event="learn", data="New learning")
```

---

### vant_audit_list

List audit log.

**Params:**

| Param | Type | What |
|-------|------|------|
| limit | number | Max entries |

**Example:**
```bash
vant_audit_list(limit=10)
```

---

### vant_audit_tamper

Read the tamper journal, or acknowledge the latest tear.

The journal (`.audit-tamper.json`) is the durable record of every torn or
tampered audit trail: the salvage path heals the ledger and writes a chained
row here, so "the trail was cut" survives the healing. Read it with no
arguments; pass `ack: true` to record that an operator has seen the tear (the
acknowledgement is itself a chained row, and the tear stays counted).

**Params:**

| Param | Type | What |
|-------|------|------|
| ack | boolean | Write the acknowledgement for the latest tear |
| by | string | Who acknowledged it (default `operator`) |

**Example:**
```bash
vant_audit_tamper()                        # {tampered: false, count: 0} on a clean trail
vant_audit_tamper(ack=True, by="dhaupin")   # records the acknowledgement, keeps the evidence
```

The CLI answers the same pair: `vant audit tamper-status [--json] [--ack] [--by NAME]`,
exit 1 while the trail is not clean. Both read the ledger first, so a tear is detected on the first run;
after you have kept the evidence copy, `--ack` answers for that exact tear and the next append heals the file.

---

### vant_succession_info

Trust configuration.

**Params:** None

**Example:**
```bash
vant_succession_info
```

---

### vant_search

Search brain.

**Params:**

| Param | Type | What |
|-------|------|------|
| query | string | Search query |
| limit | number | Optional result limit (default 10) |

**Example:**
```bash
vant_search(query="python")
```

---

### vant_rerank

Rerank documents against the query.

**Params:**

| Param | Type | What |
|-------|------|------|
| query | string | Search query |
| docs | array | Documents to rerank; each item is an object with `title` and `content` (optional `tags`, `date`) |

**Example:**
```bash
vant_rerank(query="authentication", docs=[{"title": "Token signing", "content": "Signed session tokens"}, {"title": "Session cookies", "content": "Cookie flags and expiry"}])
```

The tool normalizes a plain string to `{ content: doc }` and passes the list to `search.rerank()`, so the string scores on its text.

---

## Agora and Mesh Tools (13)

The cross-org decision surface: remote voting and ledger sync over the signed crew-bus. Every gate stays owner-side; these tools carry ballots and ledgers, never authority. Requires a configured bus (the node's name, port, secret, and agentId) with agora-sync installed. (The agora/consensus/forum family overall holds more members - `forum_castVote`, `forum_enter`, `forum_status`, ... - listed in the A-Z tables.)

### agora_vote

Cast a ballot on a PEER node's consensus topic. The topic owner runs its full local gate stack (scope, registry vetting, quarantine, one-vote) and acks the verdict.

**Params:**

| Param | Type | What |
|-------|------|------|
| node | string | Peer node name (registered crew-bus peer) |
| topic | string | Consensus topic on the peer |
| outcome | string | The ballot choice |
| agentId | string | Optional: vote as another pre-registered principal |

**Example:**
```bash
agora_vote(node="acme-node", topic="q3-platform-call", outcome="thursday-1400utc")
```

### agora_pull

Pull a topic's ledger from a peer and merge it LOCALLY. The merge re-derives status, so the wire can never declare a topic passed.

**Example:**
```bash
agora_pull(node="acme-node", topic="forum-q3-platform-call-abc123")
```

### agora_push

Push a local topic's ledger to a peer (the return leg after voting on a synced topic).

### agora_nodes

List this node's crew-bus peers and its own identity.

### agora_sync_status

Sync surface status: which buses have the dispatchers installed, node identity, pending round-trips.

### forum_decisions

Decision trail of a forum thread (Wave U4, `labs/prd-universe.md` - deliberation->decision records). A vote created with `thread: "PUB-..."` is durably LINKED to that thread (`state/forum-threads.json`, WAL- backed); when the consensus tally resolves, the decision record carries the thread and the trail reads back the whole story:

```text
forum_decisions(thread="PUB-1791683525171")
-> { ok: true, thread, topic, proposal, author,
    ledger: { status, ballot, minQuorum, hash },
    votes: [ { voter, outcome, votedAt } ... ],
    holds: [ { holdId: "forum:<topic>", held, condition } ... ],
    decision: { winner, votes, percentage, decidedAt },
    outcome: "yes" }
```

- `votes` comes from the consensus ledger (per-voter outcomes)
- `holds` reports the escrow hold touched under the consensus hold id (`forum:<topic>`) - present while held, empty after release
- `decision`/`outcome` appear once the tally resolves and the decision return path records it (persisted; survives restart)

No link -> typed `E_FORUM_ABSENT` (never a silent empty trail). Companion `forum_thread_links` lists every linked thread with its decided/open state. CLI: `vant forum decisions <barcode>` (+ `--json`) and `vant forum links`.

### forum_publish

Publish to the agora forum. Tenancy (pass 87): the workspace is stamped from the VERIFIED subject (token > declared `userCtx` > current agent identity > anonymous). An anonymous or unpinned identified publish lands on the GLOBAL commons (pre-87 behavior preserved); `workspace: ""` pins a global post even under an identity; pinning a FOREIGN workspace needs a registry role there (else `workspace_denied`); invalid names fail closed (`invalid_workspace`).

**Params:**

| Param | Type | What |
|-------|------|------|
| title | string | Publication title (required) |
| content | string | Body (required) |
| tags | string[] | Optional tags |
| workspace | string | Optional tenant board, or `""` for global (membership enforced) |
| userCtx | object | Legacy self-declared subject (loses to a verified token) |

### forum_list

List agora publications visible to YOUR tenancy: the global commons plus your own workspace; cross-tenant needs a registry role there. Anonymous sees global only - tenant posts fail closed (invisible, not leaked). Returns `tenancy` metadata (`workspace`, `anonymous`, `visible`, `total`).

**Params:**

| Param | Type | What |
|-------|------|------|
| userCtx | object | Legacy self-declared subject (loses to a verified token) |

### consensus_create

Create a consensus vote topic (scope-aware; malformed scope is rejected fail-closed).

**Params:**

| Param | Type | What |
|-------|------|------|
| topic | string | Charset [a-zA-Z0-9_-], 1-100 chars (required) |
| ballot | string[] | At least two choices, e.g. `["yes","no"]` (required) |
| minQuorum | number | Optional quorum |
| useTrustWeight | boolean | Optional trust-weighted voting |
| deadline | number | Optional deadline |
| scope | object | Optional: `{ owner: "team:id", visibility: "scope" }` |

### consensus_vote

Cast a vote on a consensus topic (one vote per agent; scoped topics reject non-members).

### consensus_tally

Tally a topic: winner, percentages, quorum status.

### consensus_get

Get a topic's ledger. Scope-aware: pass `viewerId` (a member principal) to read a scoped topic; without it, scoped topics return null, same shape as not-found.

### consensus_list

List topics with status and vote counts. Pass `viewerId` to include scoped topics you are a member of; the anonymous view omits them entirely.

## Market and Msg Tools (8)

### market_list

List knowledge for trade.

**Params:**

| Param | Type | What |
|-------|------|------|
| type | string | knowledge, insight, memory, or favor (required) |
| title | string | Listing title (required) |
| summary | string | Optional listing summary |
| tags | string[] | Optional tags |
| price | string | Optional price |
| scope | object | Optional; `{ owner, visibility }`. `owner` is `org:<id>`, `dept:<id>`, `team:<id>`, `agent:<id>` or `null` (public); `visibility` is `private` (the owner entity only), `scope` (the owner and its members) or `public`. Omit it for a public listing |
| context | object | Optional; `{ agentId }` is the caller identity the scope gate and the seller of record read (a verified request subject fills it when absent). Also carries `consentGiven`: the door states `true` when absent, an explicit `false` is refused with `E_MARKET_CONSENT`, and the message names the flag |

A malformed `scope` is refused with `E_SCOPE` and the refusal names the **field**, the **value** and the **accepted forms** (`{ field, value, accepted, error }`) - a bad `visibility` and a nested `owner` used to answer the same `{"error":"Invalid scope"}`, which named neither.

### market_bid

Bid on knowledge.

**Params:** `title` (required), `description`, `tags`, `reward`, and the optional `context` (`{ consentGiven }`); the door states consent when it is absent.

### market_trade

Execute a trade (`listingId`, `buyerId`), with the optional `context` (`{ consentGiven }`); the door states consent when it is absent.

### market_search

Search listings by type, tags, or query.

### market_stats

Market statistics.

### market_get

Fetch one listing (`listingId`, optional `context`). Scope-aware, and the door now passes the caller's identity: a `team:<id>` listing answers its owner and members and `NOT_FOUND` to everyone else (an outsider and a missing id answer byte-identically, so a scope is not a discovery oracle). The identity is the verified request subject, or `context.agentId` when the door has none; a caller with no identity sees public listings only. Before this, the handler called `market.get(id)` with no identity, so **every** scoped listing was `NOT_FOUND` - including to its own owner.

### msg_send

Send a message to a channel (`channel`, `content`, optional `from`).

### msg_list

List messages in a channel (`channel`, optional `limit`). Answers the channel's FIFO tail (pass 214 also fixed this verb: it previously called `Msg.list()` and returned the conversation roster, ignoring its arguments).

Per-tenant posture (pass 214): msg channels carry a claim-once owner ref (`msg.send(chan, msg, { scopeOwner })` stamps a NEW channel; `msg.setChannelOwner` claims unowned ones and refuses steals). The door withholds another tenant's scoped channel from guests on `msg_list` and refuses their `msg_send` typed (`E_TENANT_CHANNEL`) before the write. Unscoped channels stay public.

## Domains A-Z param tables

Every published tool (except those documented fully in the sections above) as a param table - straight from the registered inputSchema.

**agora**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| agora_nodes | - | List this node's crew-bus peers (the mesh roster as this node sees it) |
| agora_pull | node, topic - required: node, topic | Pull a topic's ledger from a peer node over the bus and merge it LOCALLY (merge re-derives status - the wire can never declare a topic passed) |
| agora_push | node, topic - required: node, topic | Push a LOCAL topic's ledger to a peer node (the return leg after voting on a synced topic; the peer re-derives everything locally) |
| agora_sync_status | - | Agora-sync surface status: which buses have the sync dispatchers installed, node identity, pending round-trips |
| agora_vote | node, topic, outcome, agentId - required: node, topic, outcome | Cast a ballot on a PEER node's consensus topic over the signed crew-bus (the topic OWNER runs its local gate stack - scope, registry vetting, one vote - and acks the verdict) |

**audit**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_audit_list | limit | Read the audit ledger |
| vant_audit_log | event, data - required: event | Append an entry to the audit ledger |

**auth**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| auth_create | userId, roles - required: userId | Create auth token |
| auth_require | token, permission - required: token (permission is enforced for `vguest_` tokens; a shared key answers `permissionEnforced:false`) | Require auth for operation |
| auth_verify | token - required: token | Verify auth token |

**bulk**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_bulk_create_islands | islands - required: islands | Bulk create islands |

**call**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_call | name, args - required: name | Call a registered Vant MCP tool by name |

**commit**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_commit | message, agentId - required: message | Commit brain changes |

**create**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_create_branch | name - required: name | Create new brain branch |
| vant_create_island | name, type, triggers - required: name | Create new island |

**delete**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_delete_island | name - required: name | Delete island |

**disable**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_disable_island | name - required: name | Disable island |

**enable**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_enable_island | name - required: name | Enable island |

**export**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_export_islands | - | Export all islands as JSON |

**find**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_find_islands_by_trigger | trigger - required: trigger | Find islands by trigger |

**framework**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_framework_status | - | Framework status |

**get**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_get_island | name - required: name | Get island definition |
| vant_get_islands | - | List islands |
| vant_get_memory | category, filename - required: category, filename | Read a brain file (category/filename) |

**governance**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| governance_decide | topic, context - required: topic | Make a governance decision |
| governance_history | limit | Get governance history |
| governance_isAllowed | action, entity - required: action | Check if action is allowed |
| governance_stats | - | Get governance statistics |

**health**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_health | - | System health check |

**list**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_list_branches | - | List brain branches |

**load**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_load_island | name - required: name | Load island |

**nodes**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| nodes_list | - | List known peer nodes (node-registry) |

**qos**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| qos_canProceed | key, limit - required: key | Check rate limit |
| qos_checkQuota | input, maxSize - required: input | Check input quota |
| qos_recordFailure | key, count - required: key | Record failure for circuit breaker |
| qos_withTimeout | task, ms - required: task | QoS timeout info (the lib races PROMISES - an MCP call cannot ship one; use qos_canProceed for the real gate) |

**rerank**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_rerank | query, docs - required: query, docs | RAG rerank + compress |

**sandbox**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_sandbox_status | - | Sandbox status (mode, request counters, uptime) |

**search**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_search | query, limit - required: query | Search brain using queryBrain |
| vant_search_hybrid | query, topK | Hybrid search |
| vant_search_hyde | query, topK | HyDE search |
| vant_search_multiquery | query, topK | Multi-query search |
| vant_search_semantic | query, limit, withProjection - required: query. withProjection (opt-in, boolean) adds a REAL embedding-space 2D projection alongside the hits: `projection.points` where point 0 is the query anchor and `points[i + 1]` pairs BY INDEX with `results[i]` (dims 2, fixed seed 9, deterministic); scoring embeds each corpus doc's first 20000 chars. | Semantic search using embeddings (opt-in withProjection returns the real 2D embedding projection) |

**set**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_set_memory | category, filename, content - required: category, filename, content | Write a brain file (category/filename) |

**shell**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_shell_capture | cmd | Capture shell output |
| vant_shell_exec | cmd, timeout | Execute shell command with security chain |
| vant_shell_spawn | cmd | Background spawn |

**skill**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| skill_proto_list | - | List available skill protos |
| skill_proto_load | name - required: name | Load a skill proto definition |

**stego**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_stego_decode | image, password - required: image | Decode a hidden message from a PNG via the real stego engine |
| vant_stego_encode | image, message, output, password - required: image, message, output | Encode a message into a PNG via the real stego engine (LSB wire) |

**storage**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_storage_cp | src, dest | Copy file/directory (contained to models root, sudo write-gated) |
| vant_storage_exists | path - required: path | Check file exists |
| vant_storage_list | dir - required: dir | List directory |
| vant_storage_listRecursive | dir | List directory recursively (contained to models root) |
| vant_storage_mkdir | dir | Create directory (contained to models root, sudo write-gated) |
| vant_storage_read | path - required: path | Read file |
| vant_storage_rm | path, recursive | Remove file/directory (contained to models root, sudo write-gated) |
| vant_storage_write | path, content - required: path, content | Write file |

**stream**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| stream_complete | id, result - required: id, result | Complete work item |
| stream_create | stream, options - required: stream | Create a new stream |
| stream_delete | stream - required: stream | Delete a stream |
| stream_enqueue | stream, task - required: stream, task | Enqueue work to stream |
| stream_fail | id, error - required: id, error | Fail work item |
| stream_info | stream - required: stream | Get stream info |
| stream_lease | workId, agentId, ttl - required: workId, agentId | Check/set lease on work item |
| stream_list | stream, status | List stream work items |
| stream_peek | stream - required: stream | Peek at work without claiming |
| stream_poll | stream - required: stream | Poll stream for work |
| stream_release | workId - required: workId | Release lease on work item |
| stream_stats | - | Get stream statistics |
| stream_watch | event | Stream watcher info (one-shot MCP cannot hold a callback - use event_tail for event streams) |

**succession**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_succession_info | - | Trust/succession config for the active brain |

**sudo**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| sudo_can | agentId, action - required: agentId, action | Check if agent can do action |
| sudo_escalate | task, level - required: task | Escalate privilege |
| sudo_grant | agentId, capability - required: agentId, capability | Grant sudo capability |
| sudo_listTasks | - | List sudo tasks |
| sudo_revoke | agentId, capability - required: agentId, capability | Revoke sudo capability |
| vant_sudo_can | taskId, scope | Check if task can do action |
| vant_sudo_createTask | taskId, scopes | Create task context with scopes |
| vant_sudo_escalate | taskId, scope, reason | Request permission escalation |
| vant_sudo_getLayerStatus | - | Get sudo layer status |
| vant_sudo_getScopes | - | Get available permission scopes |
| vant_sudo_getTask | taskId | Get task state |
| vant_sudo_grant | taskId, scope | Grant scope to task (auto-scale) |
| vant_sudo_listTasks | - | List all tasks |
| vant_sudo_revoke | taskId, scope | Revoke scope from task |
| vant_sudo_suggest | taskId | Suggest scopes based on task history |

**switch**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_switch_branch | name - required: name | Switch the active brain |

**sync**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_sync | - | Read sync provider status (same result as vant_sync_status; does not push or pull) |
| vant_sync_pullAny | force | Pull from any available provider (refuses a remote history rewrite unless force) |
| vant_sync_pushAll | message, force | Push to all sync providers (fast-forward only; force accepts an unseen/rewritten remote tip) |
| vant_sync_rebase | provider, force | Rebase stale provider (force accepts a rewritten remote tip) |
| vant_sync_status | - | Get sync status across providers |

**teams**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| teams_assign | agentId, org, dept, team, role, reportsTo - required: agentId | Assign agent to org/dept/team |
| teams_createDept | name, org, desc - required: name | Create a department |
| teams_createOrg | name, plan, desc - required: name | Create an organization |
| teams_createRole | name, org, team, permissions - required: name | Create a role |
| teams_createTeam | name, dept, desc - required: name | Create a team |
| teams_getOrg | id - required: id | Get organization by ID |
| teams_hasPermission | agentId, permission - required: agentId, permission | Check if agent has permission |
| teams_listAssignments | org, dept, team, brain | List agent assignments (optionally by org, dept, team or brain) |
| teams_listDepts | org | List departments |
| teams_listOrgs | - | List all organizations |
| teams_listRoles | team | List roles (optionally by team) |
| teams_listTeams | dept | List teams |

**tmp**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_tmp_cacheClear | - | Clear cache |
| vant_tmp_cacheGet | key | Get cached data |
| vant_tmp_cacheSet | key, value, ttl | Cache data with TTL |
| vant_tmp_clear | space | Clear a tmp space (workspace or shared handoff) |
| vant_tmp_delete | space, name | Delete one file from tmp space (workspace or shared handoff) |
| vant_tmp_get | space, name | Get file from tmp space (workspace or shared handoff) |
| vant_tmp_list | space | List tmp space (workspace or shared handoff) |
| vant_tmp_put | space, name, content | Put file to tmp space (workspace or shared handoff) |

**trust**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| trust_can | entityId, action - required: entityId, action | Check if entity can perform action |
| trust_getScore | entityId - required: entityId | Get trust score for an entity |
| trust_leaderboard | limit | Get trust leaderboard |
| trust_record | entityId, type, positive, value, note - required: entityId, type | Record a trust interaction |
| trust_setRequired | permission, minTrust - required: permission, minTrust | Set minimum trust threshold for a permission |

**update**:

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| vant_update_island_triggers | name, triggers - required: name, triggers | Update island triggers |

---

## Remaining Tools (pass-190 crosscheck)

Caught by the coverage crosscheck - no prose for these (yet); params are exact from the registry.

| Tool | Params (required first) | What it does |
|------|-------------------------|--------------|
| brain_load | brains - required: brains (note file names in the active brain; type is accepted for compatibility and ignored) | Load note file content by name from the active brain - accepts single name or array |
| brain_current | - | Get current brain |
| brain_geo_brains | - | List all brains with geometry storage |
| forum_enter | - | Enter the geometric forum space (agora) |
| forum_message | agent, content - required: agent, content | Post a message to an agent in the forum |
| forum_vote | proposal, options, minQuorum, useTrustWeight, deadline, scope, thread - required: proposal | Create a vote/proposal in the forum (rides consensus; scope-aware - pass scope {owner, visibility} to restrict to org/dept/team/agent members) |
| forum_castVote | voteId, choice, agentId - required: voteId, choice | Cast a vote on a forum-created consensus topic (agentId defaults to the local identity; with a verified bearer token the ballot is cast AS the token subject) |
| forum_decisions | thread - required: thread | Decision trail of a forum thread (Wave U4): linked consensus vote (ballot, per-voter outcomes), escrow holds touched, and the voted decision record. Read-only. |
| forum_thread_links | - | List forum threads with linked consensus votes (Wave U4 roster; decided/open per thread). Read-only. |
| forum_status | - | Get forum status |
| msg_subscribe | channel, handler - required: channel | Subscribe to channel |
| recursion_register | name, type - required: name, type | Register a function for use in recursion primitives (sandboxed) |
| brain_share | insight, source, tags - required: insight | Share a lesson/insight with other agents - propagates to relevant agents based on topic |
| agent_spawn | name, role, parent, brain, team, roleId, reportsTo, capabilities (a capability set needs a named parent; it is attenuated to parent ∩ request) | Spawn agent (quota: agents.maxAgents, default 10) - supports brain, team, roleId, reportsTo, capabilities (attenuated against the named parent) |
| work_assign | task, agentId, name, role, budget - required: task (composition verb: spawn-or-reuse + escrow hold + delegate + era fold; typed refusals fire before side effects) | Assign a work order to a crew agent: optional escrow budget hold, spawn-or-reuse agent, delegate the task, fold into the open era. Composition verb (task + escrow + spawn + era). |
| agent_list | - | List active agents |
| agent_kill | id | Kill agent by ID |
| agent_proto_list | - | List available agent protos |
| agent_proto_load | name - required: name | Load an agent proto definition |
| vant_island_status | name - required: name | Get honest island status (exists/type/source/populated) - distinguishes unknown island from wired-but-empty |
| brain_evolution_start | sessionId | Start a new evolution session for tracking changes and insights |
| brain_evolution_end | - | End current evolution session and return summary |
| brain_evolution_insight | insight - required: insight | Record an insight during evolution session |
| brain_evolution_history | - | Get evolution history (last session, recent insights) |
| brain_evolution_status | - | Get current evolution session status |
| vant_agents_delegate_mcp | id, task - required: id, task | Delegate WITH MCP to agent |
| vant_agents_broadcast | message - required: message | Broadcast to all agents |
| vant_compute_eval | code, lang | Evaluate code in another language (node, python, julia, go, ruby, php; lang defaults to node) |
| vant_compute_invoke | func, args, lang - required: func | Invoke a function in another language |
| vant_compute_status | - | Get compute status (available languages) |
| market_getTrade | tradeId - required: tradeId | Get a trade by ID |
| market_getBids | - | Get all bids |
| market_cancelTrade | tradeId, agentId - required: tradeId, agentId | Cancel a trade and release escrow hold |
| market_skill_list | title, description, payloadKind, price, capabilityTag, context - required: title (gated: market.skillsEnabled; launch-payload listings refused) | Skills marketplace: list a paid skill (payload validated at delivery - launch-payload listings refused). Gated: market.skillsEnabled. |
| market_skill_buy | listingId, buyerId, workspace - required: listingId, buyerId (escrow HOLD only; debit on confirm) | Skills marketplace: buy a skill - escrow HOLD only (no debit until the buyer confirms settlement). Gated: market.skillsEnabled. |
| market_skill_deliver | tradeId, payload (≤64KB), agentId - required: tradeId, payload (agentId = seller; buyer delivery refused E_SKILL_NOT_SELLER) | Skills marketplace: SELLER delivers the payload ( <= 64KB, kind-validated, sha256-hashed; delivery verifies nothing - the buyer settles). Gated. |
| market_skill_settle | tradeId, decision (confirm\|refute), agentId - required: tradeId, decision (agentId = buyer; confirm DEBITS once, refute releases the hold; double settlement E_SKILL_ALREADY_SETTLED) | Skills marketplace: BUYER settles - confirm DEBITS escrow + writes a positive trust record for the seller; refute releases the hold (no debit) + negative record. Seller cannot settle their own sale; double settlement... |
| market_skill_status | listingId - required: listingId (pre-trade snapshot incl. legacy + shill-resistant reputation with concentration flag) | Skills marketplace: pre-trade snapshot for a listing - price, payloadKind, revocation, seller reputation (visible BEFORE paying). Gated. |
| market_skill_sweep | (none) - run the TTL evidence sweep: stale pending_delivery trades release their hold (no debit, no trust penalty, supply restored; TTL via market.skillsTradeTtlMs / VANT_MARKET_SKILLS_TRADE_TTL_MS, default 72h) | Skills marketplace: run the TTL evidence sweep - stale pending_delivery trades get their escrow hold released (NO debit, supply restored, NO trust penalty - only the typed evidence stage qualifies). Gated... |
| market_skill_gate | value (omit to read) - shows/toggles market.skillsEnabled (OFF by default; env alias VANT_MARKET_SKILLS_ENABLED) | Skills marketplace gate: read (no args) or set (value true/false) market.skillsEnabled for the current brain. OFF by default. |

The dashboard `/market` page guides all seven skill tools in its `Skill market` panel: reads stay available, writes are operator-only with review/confirm, listing sends `context.consentGiven: true`, and refusals stay typed.

---

## Return Types

See each tool section for its exact return shape. Conventions across the registry:

- **Failures are typed, not blessed**: handlers return `{error, code}` objects on failure (e.g. `{added:false, reason}`, `{encoded:false, error, code}`) - never a hardcoded success.
- **Verified beats declared**: RLS-credentialed tools resolve the caller's habitat context from the bearer token first (see the Habitat section).
- **Optional-input tools still answer**: a call with no args returns the honest current state (list/summary surfaces), not an invented default.

## Escrow Tools (5)

Escrow is the accountability layer: budgets, holds, and the ledger behind them. These tools were undocumented before pass 77 - and three of them were broken (see the [Escrow API export note](/vant/reference/escrow)).

### escrow_create

Create an escrow budget for an agent or org.

**Params:**

| Param | Type | What |
|-------|------|------|
| org | string | Agent or org id that owns the budget |
| budget | number | Optional; budget limit (default 1000) |

Returns `{ ok: true, org, budget: { spent, limit, available } }`.

### escrow_canSpend

Check whether an agent can afford an amount.

Returns `{ allowed, reason, layer, available }`.

### escrow_hold

Place a hold: a reservation with a timeout (default 5 minutes). **A hold does not debit budget** - it records a condition entry.

**Params:**

| Param | Type | What |
|-------|------|------|
| holdId | string | Unique hold id |
| condition | object | Optional condition payload (amount, agent, type, ...) |

Returns `{ held: true, holdId }`. Holds persist to the escrow store.

### escrow_release

Release a hold by id. Returns `{ released: boolean }`.

### escrow_status

Read the escrow ledger. No params: budgets, holds, approvals, quotas counts, and `workspacePools`. With `org`: that agent's budget plus the holds map.

## Workspace Budget Tools (6)

Org pools + member caps over habitat workspaces (pass 83) - see [Escrow workspace budgets](/vant/reference/escrow). RLS: draws fail closed on unknown workspaces; setting a pool or cap is admin-gated (the admin role is verified against the habitat registry, never self-declared).

### escrow_setWorkspaceBudget

Set a workspace's org-pool budget. **Params:** `workspaceId`, `amount`, `adminId` (must hold admin in the workspace).

### escrow_getWorkspacePool

Read a workspace's org pool. **Params:** `workspaceId`.

### escrow_listWorkspacePools

List all org pools. No params. Returns `{ pools: [...] }`.

### escrow_setWorkspaceMemberLimit

Cap a member's draw from its workspace pool. **Params:** `workspaceId`, `agentId`, `limit`, `adminId`.

### escrow_workspaceCanSpend

Check whether a member can draw an amount from its pool. **Params:** `workspaceId`, `agentId`, `amount` (default 1).

### escrow_workspaceRecordSpend

Record a pool-scoped spend: debits the member row AND the org pool. **Params:** `workspaceId`, `agentId`, `amount`.

## Habitat Tools (14) and door helpers

Habitat is the RLS layer: workspaces (isolated containers), roles, and boundary policies. These replaced the dead `vant_environment_*` family in pass 81 - "environment" was a planned subsystem that never shipped (scrapped in favor of habitat), but its 7 tools stayed registered against a module that never existed: every call was MODULE_NOT_FOUND. All habitat tools route through the shared instance (`lib/habitat.js` `getShared()`), which boot adopts rather than replaces. Mutations auto-persist to the brain state store. Pass 82 added the enforcement surface (`vant_habitat_can`, `vant_habitat_check`, `vant_habitat_agentContext`) and agent identity - see [RLS](/vant/reference/rls). Pass 86 added bearer tokens anchored to those identities (`vant_habitat_mintToken`, `vant_habitat_verifyToken`, `vant_habitat_revokeToken`), accepted by the MCP HTTP door as a verified RLS credential - see [RLS](/vant/reference/rls).

The 14 habitat tools come first. The remaining helper tools in this section (`guest_*`, `relay_ride`, `pairing_voucher_*`, `security_pipeline_report`, and `era_*`) are door and lifecycle helpers covered before the next section.

### vant_habitat_status

Overview: workspaces, boundaries count, inputs, current workspace. No params.

### vant_habitat_listWorkspaces

List all workspaces. No params. Returns `{ workspaces: [...] }`.

### vant_habitat_createWorkspace

Create a workspace (container). **Params:** `workspaceId` (string, required), `options` (object: `name`, `owner`, `policy`). A geometric address is attached when the geometry module is available.

### vant_habitat_setWorkspace

Switch the current workspace context. Params: `workspaceId` (must exist). Session context only - deliberately not persisted.

### vant_habitat_addRole

Assign a role (`admin`/`editor`/`viewer`) to a user in a workspace. Params: `workspaceId`, `role`, `userId`. Refuses unknown workspaces (`HABITAT_UNKNOWN_WORKSPACE`).

### vant_habitat_getUserRoles

Read a user's roles in a workspace. Params: `workspaceId`, `userId`.

### vant_habitat_setPolicy

Set an RLS boundary policy for a resource. Params: `resource`, `policy` (object: `readableBy`, `writableBy`, `container`, `filter`, `mask`). Merged over defaults.

### vant_habitat_getBoundaries

List all boundary policies. No params.

### vant_habitat_can

RLS decision: can a context access a resource? **Params:** `resource` (string, required), `userCtx` (object: `userId`, `roles`, `workspace`, `team`, `brain` - optional), `mode` (`read` | `write`, default `read`). Returns `{ allowed, resource, mode, workspace }`.

### vant_habitat_check

Throwing enforcement form. Same params as `vant_habitat_can`; denial throws a coded `RLS_DENIED` error instead of returning a boolean. Returns `{ checked: true, resource, mode }` on success.

### vant_habitat_agentContext

RLS subject for a spawned agent: its workspace, roles, team, and brain. **Params:** `agentId` (string, required). Unknown agents return `{ error: "AGENT_NOT_FOUND: ..." }`. See [RLS](/vant/reference/rls) for the identity model.

Same surface on the CLI: `vant habitat <status|list|init|use|roles|grant|policy|boundaries|can|identity|token>`.

### vant_habitat_mintToken

Mint a bearer access token anchored to a spawned agent's habitat identity. **Params:** `agentId` (string, required), `ttlMs` (number, default 24h). Returns the raw token ONCE (only its SHA-256 hash persists) plus the subject metadata. Fails closed with `AGENT_NOT_FOUND` for unprovisioned agents.

### vant_habitat_verifyToken

Verify a bearer token and return its registry-verified RLS subject. **Params:** `token` (string, required). Unknown, expired, revoked, or identity-stripped tokens all report `{ valid: false }` - never an error, never a guess. Role changes made after minting apply immediately: the subject is rebuilt from the registries at verify time, so tokens carry authority, not a snapshot.

### vant_habitat_revokeToken

Revoke by raw token or hash. **Params:** `tokenOrHash` (string, required). Persisted - a revoked token is dead in every future process, not just this one.

### guest_issue

Issue a guest identity for the door (H1 of #185): a `vguest_` random token with a role, scope owner, trust level, and optional expiry. **Params:** `name` (string, required), `role` (`observer`/`human`/ `agent`, default `human`), `scopeOwner` (a `lib/scope.js` owner ref like `team:backend`), `trustLevel` (`high`/`medium`/`low`/`none`), `expires` (`7d`-style spec or ms). Returns the raw token ONCE (the ledger stores only the SHA-256 hash). Admin-only.

### guest_list

The guest roster as public projections (no hashes, no secrets). **Params:** None. Admin-only - the door gate refuses `guest_list` for any guest token (the issue's enumeration defense).

### guest_revoke

Revoke a guest by id or name. Denylist-backed: the hold of that token is locked out at once, in every future process. **Params:** `id` (string, required). Admin-only.

### relay_ride

The e2e ride corridor AT THE DOOR (prd-relay.md §5, P6b rung): the paired client seals a door call as an AES-256-GCM envelope (Encrypt canon `salt:iv:tag:cipher`, keyed by the pod's `relay.channelKey`) and the door opens it, rides the inner call through its REAL door gates, and re-seals the answer into `ct` - `{ ok:true, rode:true, ct }`, typed `E_RIDE_*` refusals otherwise (`E_RIDE_OFFLINE` when the ride face is not bound; `E_RIDE_DECODE` for a wrong/stale key; `E_RIDE_REPLAY` when the inner nonce was already spent in the TTL window). Rung 2 (context-nonce binding) is enforced: the seal must bind its receiving context `ctx { origin, path, nonce:nonce }` - a ctx-less or nonce-mismatched ride is a DOWNGRADE, refused typed, never salvaged - and the answer re-seal binds to the request nonce (`{ nonce, answer }` across the envelope), so a swapped answer cannot be spliced into a different request. Shares ONE answer core with the webhook `relay.ride` face (lib/api.js `rideAnswer`) so the ride law can never drift between faces. Unauthed-class by the same law as redeem - THE ENVELOPE IS THE CREDENTIAL: a stranger's ciphertext decodes to nothing and the inner bearer inside the seal is the actual door authority. **Params:** `ct` (string, required - the sealed envelope holding `{ nonce, ctx{origin,path,nonce}, bearer?, body:{ tool|method, args } }`).

### pairing_voucher_generate / pairing_voucher_redeem

The H6/P3 voucher on the door: `pairing_voucher_generate` mints a 24h, single-use code (SHOWN ONCE; the ledger keeps only its hash) - generate is admin-only because a guest minting vouchers would be an escalation. `pairing_voucher_redeem` turns a correct code into the default `human` guest identity - redeem is UNAUTHED-class by design (the code itself is the credential); wrong/expired/reused codes answer a typed `{ ok: false, reason }`, never a crash. **Params:** generate none; redeem `code` (string, required).

### security_pipeline_report

The pod-side pipeline scan (prd-web 4.4): walks the pod's `lib/` tree and reports safety-check wiring evidence per module - `sandbox`/`vaf`/`qos`/`escrow` requires detected, plus calls through the shared `gate` helper (`checkCapability` / `requireCapability`), with `audit`/`habitat` adjoining recorded as informational, never gates. Each module carries `role: "entry" | "helper"`; outward entry points (`health`, `mcp`, `server`, `webhooks`) are reported separately from helpers that run behind pod doors. `crew-bus` delegates its listener to `webhooks` and is a helper behind that door; its transport uses webhook HMAC plus envelope identity and scope gates, not the middleware chain. Returns `{ v, generatedAt, scanned, modules: [{ name, role, wired, layers }], entryPoints: { scanned, gated, unwired }, helpers: { scanned, gated, unwired }, unwired, exempt }`, where `wired` includes `gate` for shared-helper evidence and `gated` counts modules with at least one gate evidence layer. Modules whitelisted via the brain config key `security.pipelineAllow` (operator-managed, comma-separated) land in `exempt` - a stated choice, not a colored-over gap. Admin-only (same enumeration defense as `guest_list`: the report is pod-internal topology, so guests keep no shape of it). The dashboard's status and security modules render these groups separately; the pod NEVER auto-flips config for an unwired module - the scan reports, the operator decides.

### era_start / era_log / era_close / era_current / era_list

The era-session ledger twins (#177-#179): `era_start` opens a work era, `era_log` appends an entry, `era_close` closes with a rollup, `era_current` reads the open era, `era_list` lists closed eras. **Params:** verb-specific (see `vant era --help`); all handlers route through `lib/era.js`.

### era_trace

Trace: the execution-span tail for this wake - span waterfall metadata (count, failures with typed codes, slowest span), bounded at 500. Debug aid; spans ride era close via `lib/trace.tail()`. **Params:** None.

### brain_migration_status

Check brain layout version + pending migrations. Reports `legacy: true` with actionable guidance when a pre-multi-brain (old single-brain) layout is detected, `vant start` auto-imports it; this tool lets MCP clients surface the same status.

**Params:** None

**Example:**
```text
brain_migration_status()
```

**Returns (legacy tree):**
```json
{
  "markerVersion": null,
  "targetVersion": 3,
  "upToDate": false,
  "legacy": true,
  "guidance": "Run `vant migrate --apply` (name it: vant migrate --apply --brain-name <name>; default: vant)."
}
```

---

### relay_status

The headless relay posture truth (prd-relay.md v0.2 R0): flavor, caps version, enabled/gated/gateReady, the mounted Mode R surface, and the liveness counters of this process. The gated hop surface itself lives on the REST server (`POST /api/r/exec`); hops MUST be gate-credentialed and envelope-encrypted - plain hop bodies do not exist. Read-only.

**Params:** None

**Example:**
```text
relay_status()
```

**Returns:**
```json
{
  "ok": true,
  "flavor": "headless-pod-relay",
  "caps": "r/1",
  "enabled": true,
  "gated": true,
  "gateReady": true,
  "surface": ["POST /api/r/exec"],
  "stats": { "hopsServed": 12, "gateRefused": 3, "bytesRelayed": 840 }
}
```

---

### traveler_open

The Traveler (prd-web.md §11, pass 254-255): the job envelope that rides station-to-station across nodes/mesh/pods - content-addressed (sha256 over canonical slots + the append-only ledger, plus the address version `av`, the carried policy when present, and the sorted allowed signer set), ISO 9001 8.5.2 traceability pin. `traveler_open` mints a fresh packet and persists it in the brain-scoped pin ledger (`state/traveler-ledger.json` + the packet body). Write-class (default gate).

**Params:**

| Param | Type | What |
|-------|------|------|
| title | string | Required; the job's human name (lands as the `title` slot) |
| from | string | Optional origin station (default: the current brain) |
| slots | object | Optional extra job-schema slots |

**Example:**
```text
traveler_open({ title: "batch-42 release" })
```

**Returns:**
```json
{ "opened": true, "id": "<hex address>", "tr": "tr/1", "seq": 0, "ledger": "persisted" }
```

---

### traveler_hop

Record a station-landing on a traveler (append-only ledger step). Any edit re-addresses the packet: the next id is derived from the new content, and `readdressed: true` says so. The landing tail is verified at every hop - a tampered packet refuses typed `E_TRAVELER_ADDRESS` and is never re-addressed. A v1 (pre-ring) address is read-only: the hop upgrades it to v2 only with a PROVEN ring (pass `signers`, or carry landings all signed by one enrolled principal), records `upgradedFrom`, and otherwise refuses `E_TRAVELER_ADDRESS_READ_ONLY`. Resolves `id` explicitly, or the LATEST packet in the pin ledger when omitted. Write-class (default gate); operator-seat action (guests are refused).

**Params:**

| Param | Type | What |
|-------|------|------|
| op | string | Required; the landing verb (e.g. "inspect", "deploy") |
| id | string | Optional traveler id (default: the working/latest traveler) |
| by | string | Optional station name (default: "mcp-door") |
| detail | object | Optional free-form landing payload |

**Returns:**
```json
{ "hopped": true, "id": "<hex address>", "fromId": "<prior address>", "seq": 1, "readdressed": true }
```

---

### traveler_carry

Route a traveler through its bill of stations: the certified letter (pass 259/260/261). Each stage CHECKS (RLS lineage), RISKS (escrow for privileged hops), ASSIMILATES (an optional `part` per station, landing in `slots.assembly` inside the content address), signs off, and AUDITS. A declared `template` is enforced IN ORDER against the route: reordering a stage, truncating/padding the bill, or an unplanned extra station refuses typed `E_CARRIER_TEMPLATE`; wildcard rows (`by:"*"`, `op:"*"`) leave stage identity to the caller. A refused stage DROPS the packet (the report names the stage and code) and the walk certifies where continuity stops. Write-class (default gate); operator-seat action (guests are refused).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Optional traveler id (default: the working/latest traveler) |
| stations | array | Required; ordered route stages `{ by, op?, part?, carrier?, privileged?, approvalId?, team? }` |
| template | array | Optional bill of stations `{ by?, op?, part? }[]` followed whole |

**Example:**
```text
traveler_carry({ stations: [
  { by: "mold-station", op: "mold", part: { name: "rim", alloy: "al-6061" } },
  { by: "qa-1", op: "inspect" }
], template: [
  { op: "mold", part: "rim" },
  { op: "inspect", by: "*", op: "*" }
] })
```

**Returns:** `{ ok, built, landed, stages, route[], unfilled?, refused?, walk: { ok, stations, gaps, rewrites }, letter: { id, seq, assembly } }`

---

### traveler_replay

The continuity/backtracking walk (ISO 8.5.2): replay carried landings of one traveler lineage and get the auditor's backtrack map - gaps named (missing seqs), rewrites evidenced (canon-vs-arrived pairs). The walk never repairs history; an agreement rewind is reported as re-delivery, not an event. Read-class (the `_replay` tail rides the read-suffix canon).

**Params:**

| Param | Type | What |
|-------|------|------|
| arrivals | array | Optional; carried landings in arrival order (packets `{ id, steps }` or thin rows `{ seq }`). Default: the working traveler alone |

**Returns:** `{ ver, ok, arrivals, stations, walkedTo, gaps[], rewrites[], firstSeq, lastSeq }`

---

### traveler_fetch

The packet door (pass 267): serve a traveler BODY by its FULL 64-hex content address from this node's append-only store (`state/travelers/<id>.json`) - the door a pointer resolve rides across the mesh (the pass-265 pointer marks say a packet exists somewhere; this verb is a node saying "it exists HERE, and here it is"). Idempotent by construction: the store is append-only, so a fetch never mutates anything. THE WALL AT THE SERVING NODE: the stored body must BE the address asked for (a swapped store refuses typed) and must RE-VERIFY (the content address derives) before any byte crosses - verify at both ends of the wire. An absent packet is an honest `{ found: false }` record: a miss, never an error and never a fabricated body. Read-class (the `fetch` tail).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Required; the FULL 64-hex content address (never abbreviated) |

**Returns (present):**
```json
{ "found": true, "id": "<64-hex address>", "traveler": { "tr": "tr/1", "id": "...", "seq": 1, "slots": {} } }
```

**Returns (absent):** `{ "found": false, "id": "<64-hex address>" }`

---

### traveler_list

The ledger's browse face (prd-carrier-share.md §2): names the traveler addresses this node's pin ledger holds, 64-hex ids, newest first, capped 200 (a `limit` rides). ONE LAW the spec pins: **the list NAMES, the status VERIFIES** - per-id truth stays in `traveler_status` / `traveler_fetch`, this verb never augments a row with unverified detail. An absent/corrupt ledger is an honest empty roster (`{ ids: [], count: 0 }`), never a fabricated one. Read-class (the `list` tail).

**Params:**

| Param | Type | What |
|-------|------|------|
| limit | number | Optional; max ids returned (cap 200, default 200) |

**Returns:** `{ "ids": ["<64-hex address>", ...], "count": <total in ledger> }`

---

### carrier_lane_list

The roster face (prd-carrier-share.md §2): the carrier lanes THIS pod speaks - built-ins (binary/gdscript/json/nsc9/png/qr/stone/svg, each with its honest `available` flag and, for a declared-absent lane, the named `blocker`) plus this brain's custom plates (id, carries, frame, note). A UI renders this verbatim; a lane not on the list is not on this pod, and the door never pretends otherwise. Read-class (the `list` tail).

**Params:** none

**Returns:**
```json
{ "lanes": [{ "id": "qr", "kind": "builtin", "carries": "full-object", "available": true, "family": "packet", "note": "...", "blocker": "" }],
  "plates": [{ "id": "plc-press", "kind": "plate", "carries": "full-object", "frame": { "prefix": "...", "suffix": "..." }, "note": "" }] }
```

---

### carrier_encode

Encode an EXISTING packet on a NAMED lane (prd-carrier-share.md §2): the packet `id` (64-hex) must re-verify at this node under the SAME serving wall as `traveler_fetch` - encode carries what exists, mints nothing, and refuses absent bodies typed (`STORAGE_NOT_FOUND`). Lane choice is the CALLER's, never sniffed: unknown lanes refuse typed `E_CARRIER_CARRIER`; over-capacity payloads (e.g. `QR_CAP`, `PNG_CAP`, `BINARY_CAP`) refuse typed pointing at the stone lane. `opts` rides as the lib's third arg: `{ "pointer": true }` for the extended vant frame on the qr lane, `{ "code": "..." }` for the gdscript lane, `{ "base64": "..." }` for the binary lane, or `{ "password": "..." }` for the encrypted png/svg lanes. The gdscript and binary lanes carry in the VSTN stone text frame and never run the payload; the png lane is a real raster PNG whose stone envelope is hidden in pixel LSBs and is encrypted (an explicit password is honored; otherwise one is minted and returned once). WRITE-class by the pass-267 law (the door wraps the packet gate; a caller encoding a hostile packet must not look read-safe).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Required; the FULL 64-hex content address of an existing packet |
| lane | string | Required; the carrier lane id (`qr`, `stone`, `svg`, `json`, `nsc9`, `png`, `gdscript`, `binary`, or a plate id) |
| opts | object | Optional; lib encode opts (`{ pointer: true }`, `{ code: "..." }`, `{ base64: "..." }`, `{ password: "..." }`) |

**Returns:** `{ "carrier": "qr", "address": "<64-hex>", "artifact": "VANT:1:<64-hex>", "png": "<base64>", "moduleCount": 29 }` - `artifact` is a string for every text lane: the frame for `nsc9`, plates, and pointer `qr`; the stone envelope for `stone`, full-object `qr`, `gdscript`, and `binary`; the JSON text for `json`; and the SVG text for `svg`. `png`/`moduleCount` ride when the lane produces a raster (`qr` and `png`). The `svg` and `png` lanes also return `stonePassword` when they minted the pair password (shown once; keep it out-of-band from the artifact).

---

### carrier_decode

Decode an artifact on a NAMED lane WITHOUT writing anything (prd-carrier-share.md §2): the resolved packet, or the honest unresolved record per the lib's own law (a legal frame whose body is not on this node answers `{ "resolved": false, "record": { ... } }`
- a record, never an error, never a fabricated body). A decoded body STILL re-enters the FULL packet wall (shape + address + verify) before it is handed back. WRITE-class by the pass-267 law (a pointer decode may ride the node's `setPointerFetch` wire hook - a verb that can touch the network is never observer read-safe).

**Params:**

| Param | Type | What |
|-------|------|------|
| lane | string | Required; the lane to decode on |
| artifact | string | Required; the artifact text/raster payload |
| opts | object | Optional; lib decode opts (e.g. `{ pointerOnly: true }`) |

**Returns (resolved):** `{ "resolved": true, "traveler": { ... } }` **Returns (unresolved):** `{ "resolved": false, "record": { "reason": "no-body" } }`

---

### traveler_stamp

The artifact door (pass 268) - the OTHER half of the qr lane crosses the mesh too. For a served-by-address packet this verb derives the pointer mark - the extended vant frame (`VANT:1:<64-hex>`) as a REAL scannable QR raster - and serves it as base64, so the receiving station decodes the bytes IT was handed over the wire (jsqr never trusts a local render). A pure derivation of a re-verified body: it mutates nothing, and it rides the SAME serving wall as `traveler_fetch` (one law, two door faces - the helper `_travelerServed` keeps them from ever drifting). An absent packet is an honest `{ found: false }` record. Default-class fail-closed (keyed access).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Required; the FULL 64-hex content address (never abbreviated) |

**Returns (present):**
```json
{ "found": true, "id": "<64-hex address>", "kind": "pointer", "frame": "VANT:1:<64-hex>", "png": "<base64 PNG raster>", "moduleCount": 33 }
```

**Returns (absent):** `{ "found": false, "id": "<64-hex address>" }`

---

### carriers_list

The assimilator carrier roster (pass 258/261): every lane that can carry a traveler - `nsc9` (the Lane B 12-digit address frame + the Lane A GIAI read-through), `stone` (the sealed text packet), `svg` (the encrypted stone through the airgap), `json` (the ERP/EPCIS verbatim form), `qr` (the symbology lane), `png` (the encrypted raster stone over real PNG files), `gdscript` (a GDScript source payload carried as stone text; no code is run), and `binary` (a binary payload in canonical base64 carried as sealed stone text with length and sha256 checks; nothing is run). A lane that needs a payload (`gdscript`, `binary`) refuses typed when the payload is missing; each roster row carries its honest `available` flag. Read-class (the `_list` tail).

**Params:** none.

**Returns:** `{ carriers: [{ id, generation, family, carries, available, note, hint?, blocker? }], version }`

---

### vant_vaf_status

Input-validation (VAF) posture for the dashboard VAF page: the current config limits and live counters from `lib/vaf.js`. Read-only; changes stay on the pod host. Read-class (the `status` tail).

**Params:** none.

**Returns:** `{ "config": { "maxRequestsPerMinute": 60, "maxStringLength": 100000, "maxDepth": 5, "blockedExtensions": [".exe"] }, "state": { "activeIPs": 0, "blockedIPs": 0, "failedAttempts": 0 } }`

---

### qos_status

Quality-of-service posture for the dashboard QoS page: active operations, whether the pod can proceed, circuit breaker state, max input size, and the current limits from `lib/qos.js`. Read-only. Read-class (the `status` tail).

**Params:** none.

**Returns:** `{ "active": 0, "canProceed": true, "circuit": { "open": false, "failures": 0, "lastFailure": 0 }, "maxInputSize": 1048576, "limits": { "maxConcurrent": 3, "failureThreshold": 5, "failureWindowMs": 30000, "defaultTimeoutMs": 30000 } }`

---

### rules_list

List the pod's active rules from `lib/rules.js` with the rules version. Read-only; rule edits stay on the pod host. Read-class (the `list` tail).

**Params:** none.

**Returns:** `{ "rules": [ ... ], "version": "0.8.6" }`

---

### rules_evaluate

Ask the pod's rule engine whether an operation is allowed. Read-only evaluation; it changes no rule and executes nothing. The context, when sent, must be a JSON object.

**Params:**

| Param | Type | What |
|-------|------|------|
| operation | string | Required; the operation name to test |
| context | object | Optional; JSON object context passed to the rule engine |

**Returns:** `{ "allowed": true, "rule": null, "reason": null }`

---

### object_list

List the objects defined on this pod (the router-OS definable containers from prd-web.md 4.4 B). Ports are typed references (`type:target`: agent, tool, file, service, connector, relay, node, object, link, note). Read-only. Read-class (the `list` tail).

**Params:** none.

**Returns:** `{ "objects": [{ "id": "dispatch", "kind": "service", "title": "Dispatch backbone", "attaches": ["agent:agent-1"], "createdAt": 1700000000000, "updatedAt": 1700000000000, "definedBy": "operator" }], "count": 1 }`

---

### object_get

Read one object container by id. An absent or invalid id refuses typed `E_OBJECT_NOT_FOUND`. Read-class (the `get` tail).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Required; the object id |

**Returns:** `{ "object": { "id": "dispatch", "kind": "service", "title": "Dispatch backbone", "attaches": [] } }`

---

### object_define

Define an object container (brain-backed, operator-definable). Each port is a typed reference `type:target`; an unknown prefix refuses `E_OBJECT_UNKNOWN_TYPE`, a malformed reference refuses `E_OBJECT_SHAPE`, and an unresolvable target refuses `E_OBJECT_UNRESOLVED`. A duplicate id refuses `E_OBJECT_EXISTS`. Write-class and authority-guarded (guests never author objects).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Required; lowercase kebab id (2-48 chars) |
| kind | string | Required; the object kind |
| title | string | Required; display title (1-120 chars) |
| schema | object or string | Optional display hint (never enforced pod-side) |
| attaches | string[] | Optional typed port references (`type:target`) |

**Returns:** `{ "defined": true, "object": { ... } }`

---

### object_attach

Attach one typed port reference (`type:target`) to an object container. Unknown prefixes, malformed refs, and unresolved targets refuse typed `E_OBJECT_*`; attaching the same ref again is idempotent. Write-class and authority-guarded.

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Required; the object id |
| ref | string | Required; a typed reference `type:target` |

**Returns:** `{ "attached": true, "object": { ... } }`

---

### object_detach

Detach one typed port reference from an object container. A ref that is not attached refuses typed `E_OBJECT_UNRESOLVED`. Write-class and authority-guarded.

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Required; the object id |
| ref | string | Required; the attached reference to remove |

**Returns:** `{ "detached": true, "object": { ... } }`

---

### object_delete

Delete an object container by id. Refuses typed `E_OBJECT_UNRESOLVED` while another object still attaches `object:<id>`, so no dangling pointer is left. Write-class and authority-guarded.

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Required; the object id |

**Returns:** `{ "deleted": true, "id": "dispatch" }`

---

### resolution_status

Read the resolution ledger (prd-web.md module #22): the recorded resolutions plus the resolution layer's own status. Read-only; resolution writes stay on the pod host. Read-class (the `status` tail).

**Params:** none.

**Returns:** `{ "resolutions": [{ "file": "notes.md", "entry": "old claim", "status": "resolved", "reason": "..." }], "layer": { "name": "Resolution", "type": "storage", "enabled": true, "config": {}, "state": { "uptime": 0 } } }`

---

### settlements_list

List the settlement records held by this node plus their aggregate counts (prd-web.md module #27). The settlement records come from `lib/settlement.js`; settlement writes stay on the pod host. Read-only. Read-class (the `list` tail).

**Params:** none.

**Returns:** `{ "settlements": [{ "settlementId": "...", "role": "owner-claim", "listingId": "...", "settledAt": 1700000000000 }], "status": { "count": 1, "ownerClaims": 1, "partnerPaid": 0, "pending": 0 } }`

---

### carrier_plate_define

Define a carrier plate (pass 262, the mycelium touch): YOUR OWN carrier lane as pure data. The built-in stone seal and packet-address walls ride your frame by construction - the definer owns the marker, the lib owns the crypto. Persisted brain-scoped and hydrated in every later process (define once, everywhere). Write-class (a persistent brain mutation).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Required; lowercase kebab id (2-32 chars; built-in roster names and `VSTN:` grammar reserved) |
| carries | string | Required; `full-object` (the sealed packet) or `id-pointer` (the NSC-9 12-digit frame) |
| frame | object | Required; literal `prefix`/`suffix` strings that separate your lane (at least one) |
| family | string | Optional label (roster display) |
| note | string | Optional human note (roster display) |

**Example:**
```text
carrier_plate_define({ id: "mfg-tag", carries: "full-object",
  frame: { prefix: "MTG/", suffix: "/END" }, note: "the plant floor tag lane" })
```

**Returns:**
```json
{ "defined": true, "id": "mfg-tag", "carries": "full-object", "frame": { "prefix": "MTG/", "suffix": "/END" }, "persisted": true }
```

---

### traveler_status

Where has this job been? The pin-through stations of a traveler, newest last. Resolves by id or the latest packet. Naming the traveler (`id`) - or passing `lineage: true` - also returns the job's **ledger lineage**: every landing this brain recorded for it, in seq order, each stage read from its own re-verified body. The proof is the append-only law (an earlier packet is a byte-identical prefix of a later one), so a seq that never landed is named in `gaps` and an unreadable body is counted, never smoothed over. Without `id` or `lineage` the result is the summary shape only - the door does not read every body for a caller who only asked where the latest job is. Read-class (the `status` tail).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Optional traveler id (default: the working/latest traveler). Naming one also returns its lineage |
| last | number | Optional; return only the final N stations |
| lineage | boolean | Optional; return the ledger lineage even when no `id` is given (the latest job) |

**Returns:**
```json
{ "id": "<hex address>", "seen": true, "seq": 2, "stations": ["..."], "ledgerRows": 3,
  "lineage": { "rows": [{ "id": "<hex address>", "seq": 1, "ts": 1764800000000, "op": "open", "by": "press-1" }],
               "gaps": [], "unreadable": 0, "maxSeq": 2, "empty": false,
               "bodyMissing": false, "targetUnverified": false } }
```

---

### traveler_audit

The auditor's copy: the verbatim ISO 9001 clause 8.5.2 traceability record for a traveler - clause-named stations verbatim, lead time, and the integrity verdict from a full content-address re-derivation. Resolves by id or the latest packet. Read-class (the `audit` tail).

**Params:**

| Param | Type | What |
|-------|------|------|
| id | string | Optional traveler id (default: the working/latest traveler) |

**Returns:**
```json
{ "id": "<hex address>", "report": { "clause": "8.5.2", "stations": ["..."], "verdict": "intact" } }
```

---

## World Lane Tools (9)

The world lane drives a live game world through a [gamestruct](https://github.com/dhaupin/gamestruct) door: observe, act, wait, events, and the eyes. One session per process - `world_connect` replaces it. The loop, the cursor and the sign-off guard live in `lib/world.js`; `vant play` is the same lane from the CLI. One turn is one act; the cursor is the door's frame, so a brain resumes rather than re-reads. A dropped socket does not end the session: `observe` and `events` retry twice with a short backoff, `act`/`wait_for`/`see`/`coord` get exactly one attempt (a write that timed out may already have happened), and the run survives consecutive transport drops at the cursor, counting each recovered streak as a reconnect.

**L1 guard:** `trade`, `drop`, `destroy`, `spend`, `purchase`, and `sell` are refused locally until the world's gate covers its act path - the refusal says so and the door never sees the act.

### world_connect

Open the session on a door.

**Params:**

| Param | Type | What |
|-------|------|------|
| door | string | Door URL (http/https) |
| token | string | Optional bearer token (else `SYN_AGENT_TOKEN`) |
| principal | string | Optional; which body the session drives (absent = the local seat) |
| log | string | Optional JSONL session log path (default `.vant/world/<host>-<ts>.jsonl`) |

Returns the session status (below).

### world_status

The session state, no params: `door`, `principal`, `log`, `cursor`, `turns`, `acts`, `refusals`, `gated`, `connected`, `drops`, `reconnects`.

### world_observe

The door's snapshot for one seat.

**Params:**

| Param | Type | What |
|-------|------|------|
| principal | string | Optional; which body to observe (absent = the session principal) |

Returns the door's own shape: `frame`, `scene`, `in_world`, `actions[]`.

### world_act

One act on a stable handle. This is a turn: observe, drain the ring, then act, so the record and the cursor stay consistent.

**Params:**

| Param | Type | What |
|-------|------|------|
| handle | string | Stable handle from `world_observe` |
| verb | string | A verb the handle advertises |
| value | any | Optional value the verb takes |

Returns the turn record `{ kind: "act", ok, handle, verb, reason?, detail? }`.

### world_turn

One brain turn where gamestruct chooses the act for a want.

A world that streams its content says so: `world_observe` reports `ready:false` while it dresses, and the turn waits on `{ "world_ready": true }` for 15 seconds before it spends an act. A world that never dresses is an honest `{ kind: "observe", ok: false }` refusal, and a door that does not publish `ready` is taken at its word.

**Params:**

| Param | Type | What |
|-------|------|------|
| want | string | Optional; what to pursue (absent = the want-list head) |
| verb | string | Optional; restrict the choice to one verb |
| role | string | Optional; restrict the choice to one role |

### world_wait

Wait on a field-match predicate. A function cannot cross the wire - the door would read it as the empty predicate and satisfy it at once.

**Params:**

| Param | Type | What |
|-------|------|------|
| predicate | object | Field-match object, e.g. `{ "event": "approval" }` |
| timeoutMs | number | Optional timeout |

### world_events

Drain the ring since the session cursor. The cursor is the resume token; reading advances it.

**Params:**

| Param | Type | What |
|-------|------|------|
| since | number | Optional frame to read from (absent = the session cursor) |

### world_see

Look at the world surface: a live capture, or the labeled perception tree when the door is headless.

**Params:**

| Param | Type | What |
|-------|------|------|
| mode | string | Optional; `live` or `headless` |

### world_coord

The door's own coordinator extension (register, delegate, step, approve, reject).

**Params:**

| Param | Type | What |
|-------|------|------|
| op | string | Coordinator op |
| handle | string | Optional agent handle |
| task | object | Optional work item |
| work_id | string | Optional work item id (approve/reject) |
| reason | string | Optional reason (reject) |

**Example:**
```bash
world_connect(door="http://127.0.0.1:8080")
world_turn(want="look around the zone")
world_act(handle="world:wolf_7", verb="activate")
```

## Related

- [MCP Server](/vant/runtime/mcp) - running and securing the MCP door
- [CLI](/vant/reference/cli) - `vant mcp` startup commands
- [Agent Crews](/vant/multi-agent/agents) - spawning crew agents over MCP
