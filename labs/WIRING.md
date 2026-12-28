# Spine Wiring Ledger

> **What this is:** the "list of shit to wire back up" — every state/seed/
> errors/events/audit/WAL surface, whether it's actually consumed by live
> code, and what remains. Maintained per pass; update the Status column
> when you wire something. Created pass 171 (2026-10-08).
>
> **Dated ledger notice (2026-12-16):** this ledger records passes 169–195.
> Later wiring is recorded in git history and TASKS.md. Rows superseded by
> later sections are marked inline; read the newest section for current state.

---

## Status legend

- **WIRED** — production consumers exist and a pin holds the contract
- **OPT-IN** — wired at the choke point, but no consumer has switched on yet
- **ORPHAN** — shipped, tested, zero consumers outside the spine itself
- **GAP** — the subsystem exists but the wiring point doesn't

---

## 1. Quadrants (pass 169 backbone)

| System | Status | Consumed by | Pins |
|---|---|---|---|
| **ERRORS** — coded VantError everywhere | WIRED | all of lib/ (108 raw throws → 0) | backbone-wiring regression gate (caught a live regression pass 171 — the gate has teeth) |
| **EVENTS** — shared bus lifecycle | WIRED | state-store (`state:saved/hydrated/cleared`, now carrying tree rootHash), wal (`wal:intent/done/replayed/denied`), sidecar, lock, genesis, migrations, metrics, horcrux-safe, habitat | backbone-wiring Q2 |
| **AUDIT** — ledger via the state-store choke point | WIRED | every protocol-state consumer (teams, agents, consensus, market, settlement, org-sync, notices…) inherits it; entries now carry tree rootHash (pass 171) | backbone-wiring Q3 |
| **WAL** — write-ahead journal | WIRED | state-store FileStorage opts in by default (`wal: true`); DENIED ≠ EMPTY pinned (#163) | backbone-wiring Q4, wal suite |

## 2. Locks & paths

| System | Status | Notes |
|---|---|---|
| `lib/lock.pathFor` single lock-path authority | WIRED | `scripts/audit-locks.js` structural gate green; brain-verify's anchor ledger was the last hand-built `.locks` path (fixed pass 170) |
| `lib/anchor.js` (repo-root anchoring) | WIRED | dispatcher env → hosts |

## 3. State spine (`lib/state/*`)

| Module | Issue | Status | Consumers | Debt |
|---|---|---|---|---|
| `canonical.js` | #146 | WIRED | tree, mesh, spine, checkpoint, delta | — |
| `tree.js` (StateTree) | #145/#147/#148 | **WIRED** (pass 172) | state-store tree tier; **four live consumers**: trust (172), node-registry (173), consensus + market (174) — all via persistMerged/persist/hydrate with rootHash on events + audit | next: mesh deltas → checkpoint/WAL; geometry → spine/cellstore |
| `seeds.js` (SeedChain) | #158 | WIRED | spine → mesh (pass 171). Env `VANT_UNIVERSE_SEED` → per-brain config `universeSeed` → fixed default | **RESOLVED (2026-10-08, owner):** fixed default stands — cross-install determinism is the point (mesh is the whole point). `VANT_UNIVERSE_SEED` is the sharding lever; per-brain `universeSeed` stays the durable override. Pass 184 added the first writer: genesis topology persists `universeSeed` without clobbering an explicit pin |
| `mesh.js` (MeshTree) | #164 | **WIRED-PERSISTENT** (pass 175) | mesh-status report (pass 171, now `{ silent: true }`); pass 175: opt-in `{ dir }` persistence — deltas ride the #151 SnapshottedLog, recovery is snapshot + bounded replay, rejected writes + #161 provenance survive restarts; pass 176: every mutation emits on the shared bus (`mesh:register/heartbeat/aoi/write/write:rejected/recovered`), `{ silent: true }` keeps probes side-effect-free | in-memory by default (unchanged contract) |
| `spine.js` (AddressingSpine) | #165 | **WIRED** (pass 175) | mesh (pass 171); **raid fragmenter cells (pass 175)** | geometry `quasicrystal.js` storage still bypasses it |
| `cellstore.js` (#150 rebate) | #150 | **WIRED** (pass 175) | **raid.fragment({ cellStore })** — shard cells claimed under the spine's /raid/<doc> space; rebate measured by savings_ratio | geometry quasicrystal + world consumers still absent |
| `checkpoint.js` (SnapshottedLog) | #151 | **WIRED** (pass 175) | **MeshTree `{ dir }`** — mesh deltas are the designed log; snapshot + replay recovery pinned in state-wiring | generic WAL/snapshot story for other consumers unproven |
| `anchor.js` (StateAnchor) | #152 | **WIRED** (pass 176) | brain-verify (#166 tier) — `vant health` (brain-integrity section, auto-baselines fresh brains) + `vant horcrux verify` / `vant horcrux anchor` (exit-code contract 0/1/2). Ledger is PER-BRAIN (`<brainDir>/.brain-anchor.jsonl`); brain root EXCLUDES `state/`/`orgchart/` (protocol state has its own integrity story). **Pass 177: state-store tree tier anchors too** — every persist/persistMerged with a tree appends the root hash to a per-brain per-file ledger (`<brainDir>/.state-anchor.jsonl`, carrier = state file); unchanged roots dedupe (in-process + ledger check); `verifyStateRoot(file)` detects on-disk tampering against the last anchor; hydrate NEVER anchors (a restart must not re-bless disk) | — |
| `hotset.js` | #153 | **WIRED** (pass 184) | `state-store.js` `treeFor` bounded HotSet (cap 64, correctness fingerprint; tamper-aware miss) | — |
| `fold.js` (4-ary capacity law) | #149 | ORPHAN | `geometry/fold.js` (itself an orphan) | structural constraint for a future nested tree; nothing nests yet |
| `delta.js` (DeltaLedger) | #161 | **WIRED** (pass 175) | **MeshTree provenance** — every register/heartbeat/aoi/write/rejected delta is actor-stamped; deterministic ledgerHash (clock injectable) | other consumers (presence-only feeds) absent |

## 4. Geometry (`lib/geometry/*`)

| Module | Issue | Status | Debt |
|---|---|---|---|
| `raid.js` | #156 | **WIRED** (pass 175) | `fragment({ cellStore })` claims shard cells under `/raid/<doc>` via the spine's ONE PRF; identical shards across docs rebate (#150) |
| `lattice-keys.js` | #155 | **WIRED** (pass 175) | **fragmenter.deriveLatticeKeys delegates to deriveShardKeys** — the last live Math.imul chain in the repo is retired; the legacy shim survives only as the tested lattice-keys export |
| `precision.js` | #157 | **WIRED** (pass 185) | quasicrystal metadata quantization; engine-parity pins |
| `fold.js` | #154 | ORPHAN | 1:4 + 24-bit budget; no caller (consumes `state/fold.js`) |
| `engine.js` / `fragmenter.js` / `quasicrystal.js` | pre-spine | **WIRED** (pass 176) | fragmenter on the #155 PRF (pass 175); **quasicrystal content barcodes on the #146 canonical encoder** (pass 176 — the last un-spined hash chain retired; same logical content → same barcode across key orders/processes). #165 thesis complete: no second hash chain in the repo | engine.js math is compute (julia/node), not state hashing — out of scope by design |

## 5. Targeted repairs (pass 170)

| System | Issue | Status |
|---|---|---|
| `lib/persistent-grants.js` → sandbox `can()` | #162 | WIRED (fail-closed, grantor mandatory, revocation honored) |
| `lib/wal.js` DENIED ≠ EMPTY | #163 | WIRED (pinned) |
| `lib/state/brain-verify.js` verify/anchor/horcrux | #166 | **WIRED (pass 176)** — `vant health` verifies the brain against its anchor (auto-baselines fresh installs); `vant horcrux verify|anchor` expose the CI-safe exit-code contract (0 verified / 1 diverged / 2 no anchor). Per-brain ledger; `state/` excluded from the root |

## 6. Known open husks

- **#122–#144 husk series** — GitHub issues #122–#144 are closed; the shipped spine/state/geometry primitives are wired or tested (see §4–§5), with `lib/geometry/fold.js` and `lib/state/fold.js` the remaining documented ORPHANs per `labs/SKETCH-facet-layout.md`. The historical TASKS markers are preserved as written.
- **#158 universe decision** — **RESOLVED (2026-10-08, owner):** keep the fixed default (cross-install determinism IS the #158 point — mesh is the whole point); `VANT_UNIVERSE_SEED` is the opt-in sharding lever; per-brain `universeSeed` config stays the durable override once something writes it. Nothing depreciates: all content-addressed layers (factHash, tree roots, delta ledgerHash, authority hashes) are universe-independent by construction; only PRF-derived addressing (region seedScope, cell addresses) moves with the constant, and the default never moves.

---

## 8. Event observability (pass 179 — Waves A+B, "event bus forgot" finding) — SEE ALSO §9

| Work | Status | Detail |
|---|---|---|
| Bus sink (JSONL) | DONE | `lib/event.js`: `enableSink/Tail/Stats` — off by default, ring-bounded, best-effort writes; pinned in tests/event-observability.test.js (+ env sink gating from config) |
| Consumers | DONE | security denials (vaf/rls/trust/market blocked, storage:error, stego + secret lifecycle) → hash-chained audit ledger; sync:push/pull:failed → health `sync` check |
| CLI | DONE | `vant events` (tail/enable/disable/stats) reading the most recent session sink cross-process |
| MCP | DONE | `event_tail` / `event_sink_enable` / `event_sink_stats` tools |
| Env registry (Wave B) | DONE | 24-entry `ENV_REGISTRY` in lib/config.js + `vant config list env`; webhooks/health/agents stragglers moved onto config getters; unknown-env scan surfaced via health check |
| Pre-existing fix | DONE | lib/health.js `runChecks` ReferenceError (`_checkRead` removed in an earlier refactor) restored |

## 8b. Wave A stage 2 + registry decision (pass 193)

| Work | Status | Detail |
|---|---|---|
| Private emitters RETIRED | DONE | ALL of them — backup (scheduler lifecycle → `backup:*`), cron (`_scheduler` + JobWorker base → `task:*`/`job:*` via bus; `cron.on/emit/once/off` now attach to the bus), context (`_emitter` → `context:*`/`heartbeat:*` via bus), trust + market (dead `extends EventEmitter` bases dropped; everything was already on the bus), habitat (`feed()` → `habitat:chaos` on the bus), nature (`spark/start/stop` → `nature:spark/start/stop`; `wireSharedBus()` + `Nature.sharedBusWired()` canonical construction). Grep gate: `extends EventEmitter\|new EventEmitter(` in lib/ returns ZERO (outside lib/event.js's own PubSub) |
| Consumers migrated | DONE | vant.js spark→dream + backup.js spark→entropy-backup listeners moved to `nature:spark` on the bus; nature→habitat chaos chain now flows habitat.feed() → bus `habitat:chaos` → nature.wireSharedBus() → accumulate |
| Agent-registry persistence | DONE (pass 193) | lib/registry.js hydrates from `models/private/<brain>/state/agent-registry.json` via the shared state spine (WAL + tree tier); registration survives restarts; brain-scoped by construction |
| Registry → trust feed | DONE | register() writes one positive cooperation record into trust's persisted ledger; quarantine gate = deny path (pinned) |
| `registerBrainAgent` dead store retired | DONE | `_brainRegistries` (pushed to, never read, zero callers) removed; getBrainRegistry/registerBrainAgent delegate to the real persistent singleton; gatherState/restoreState carry the real book (transform.js consumer intact) |
| Pins | DONE | tests/agent-registry.test.js (11) + e2e grand-tour 18 (stale 299-tool pin updated to documented 300 — `vant_resolution_list`, pass 190) |
| Verified | DONE | trust 20, cron 14+legacy, backup 8/3/4, habitat 6+23+15+13+crossprocess 5, nature 7, event 15+legacy, event-observability 40, missing-modules 41, e2e 18/18, CI **453/0**, syntax+coverage gates PASS |

NEXT WIRING CANDIDATES (pass 194+):

## 9. One hashing module (pass 180 — prd-canonicalization Wave C)

| Work | Status | Detail |
|---|---|---|
| `lib/hash.js` canonical surface | DONE | `sha256` / `sha256H` (incremental Hasher, legacy update() shape preserved) / `crc32` (core zlib) / `canonicalBytes` (#146 encoder) / `hash` / `hmac` |
| Consumers migrated | DONE | audit, wal, vaf, encrypt (sha256 + hybridRandom), connectors/s3 (SigV4), habitat (token), storage (_hashToVector), state/tree (roots+scopes+snapshots), state/canonical, state/checkpoint, state/seeds, state/spine, state/brain-verify (fileHash + currentRoot), geometry/raid (shardHash), geometry/lattice-keys — every direct `crypto.createHash('sha256')` in lib/ retired |
| Digest stability | DONE (pinned) | `tests/hash-canon.test.js` 29 pins: byte-identity vs direct crypto, `hash()===canonical.hash()`, goldens, `crc32===zlib.crc32`, fail-closed non-Buffer, grep gate |
| Grep gate | LIVE | no lib module calls `crypto.createHash('sha256')` outside lib/hash.js — enforced by test, fails CI on regression |
| Migrated suites | DONE | audit, wal, state-wiring, engine-parity-spine, backbone, encrypt, vaf, geometry-engine, habitat-token, mesh-status, stego ×2, state-persistence — all green |

## 10. Storage split (pass 181 — prd-canonicalization Wave D)

| Work | Status | Detail |
|---|---|---|
| Ownership matrix | DONE | prd-canonicalization.md §5a — every data kind → store → backup/WAL/mirror/API; 6 classes documented as narrow/orphan |
| storage.js split | DONE | lib/storage/ per-class files (file/brain/vector/state/config/schema/island/remote), plumbing single-sourced in lib/storage/shared.js; lib/storage.js = 275-line factory FACADE — zero consumer churn |
| Verified | DONE | facade surface pinned by suite run (storage 40, strict 14, remote 13, metrics 8, mirror 10, wal 14, state-persistence 8, atomic-writes 13, grand-tour 18, missing-modules 41, test-storage 14, canvas) |
| Structural gate | UPDATED | atomic-writes structural pin whitelists the relocated one temp-writer in lib/storage/shared.js (the same single write, new canonical home) |

## 11. Messaging trio charter + shared envelope (pass 182 — prd-canonicalization Wave E)

| Work | Status | Detail |
|---|---|---|
| Charter | DONE | prd-canonicalization §6: msg=conversations+channels, stream=work queue, crew-bus=peer transport; overlaps BANNED (no dual-ownership channels, msg OR stream as truth, only crew-bus crosses the wire) |
| Shared envelope | DONE | lib/messaging.js — crew-bus's v1.0 wire shape + version gate + sign/verify; crew-bus delegates validator/staging to it |
| Pins | DONE | tests/messaging-envelope.test.js 32 pins incl. integration legs (msg snapshot + stream row ride the envelope, zero semantic loss) |
| Parity | DONE | staging seam moves the one object both layers read; unstamped v1.0 tolerance preserved |
| Consumer suites | DONE | crew-bus 20, stream, agents, forum, webhooks, msg, msg-sync 9, forum-msg-escrow, node-crew 9, grand-tour 18 |

## 12. RemoteTransport seam (pass 183 — prd-canonicalization Wave F)

| Work | Status | Detail |
|---|---|---|
| Interface | DONE | `lib/remote-transport.js` — the shared "send state elsewhere" seam built from the git-connector argv-array hardening: `auth()` (the ONE credential door; tokens in closures, never instance fields), `push()`/`pull()`/`verify()`, shared `_run()` ceremony (auth-once, classify, exponential backoff from GitProvider semantics), shared fail-closed validators (`refLike`/`secretLike`/`payloadLike`) and `classifyError` (VantError retryable flag trusted; beyond-ladder attempts = caller bug, non-retryable, never an invented delay) |
| Base honesty | DONE (pinned) | unimplemented `push/pull/auth` THROW loudly; base `verify()` returns FALSE ("not verified") — never a silent bless; `describe()` leaks no secrets |
| First adopter | DONE | `lib/connectors/s3.js` `S3Transport` — SigV4 credentials via the `auth()` door (closure-captured), pushes/pulls under the shared ceremony; `createClient` surface unchanged |
| Pins | DONE | `tests/remote-transport.test.js` 23 pins — validators (traversal/absolute/space/dash/empty/non-string/too-long), ceremony (transient retries, auth-once, no backoff burn on hard fails, attempts-override, exhausted-throw), verify honesty, s3 adopter shape + secret-not-on-instance |
| Verified | DONE | remote-transport 23, git-injection, s3/connector sync 18, sync-pull 15, org-sync 9, agora-sync 7, remote 10, state-wiring 51, messaging-envelope 32, hash-canon 29 — all green |

## 16. RemoteTransport adoption wave 3: the GitProvider stack (pass 195 — prd-canonicalization §7 wave G)

| Work | Status | Detail |
|---|---|---|
| GitProvider extends RemoteTransport | DONE | `lib/remote.js` — the base class of every Git provider (github/gitlab/gitea/bitbucket/selfhosted) now extends `lib/remote-transport.js`'s `RemoteTransport`. Constructor calls super() (name/retryPolicy/counters); the connector keeps its domain surface |
| auth() door enforced | DONE | The ONE credential door: tokens resolve per-use via `auth()` (config override → provider env → config.githubToken()). `this.token` instance fields are GONE from all five connectors — redaction by construction (error paths / JSON dumps / describe() cannot leak). `isConfigured()` consults auth() |
| Timeout getters via config | DONE | `_gitTimeoutMs`/`_requestJson` fallback read `config.gitTimeoutMs()`/`config.httpTimeoutMs()` (env-fallback preserved); sync's `SYNC_OP_TIMEOUT_MS` registered too |
| Env registry growth | DONE | 43 → 52 entries: transport family (VANT_SYNC_OP_TIMEOUT_MS, VANT_GIT_TIMEOUT_MS, VANT_HTTP_TIMEOUT_MS, GITLAB_TOKEN/URL, GITEA_TOKEN/URL, BITBUCKET_TOKEN, GIT_TOKEN) registered incl. secret flags |
| Pins | DONE | remote-transport suite re-run (23/23 — adopters inherit the adversarial contract by construction), git-injection 7/7, probe: instanceof RemoteTransport, no `token` field, describe() leaks nothing, base verify() honest false, config-registry registry grew |
| Pre-existing failure NOTED | — | tests/sync-pull.test.js 12/15 (3 fails) is env-dependent (needs a live GITHUB_TOKEN to reach api.github.com — HTTP 403 in CI sandbox); verified identical BEFORE and AFTER the change via git stash diff |

## 13. Wiring candidates landed (pass 184 — the pass-183 queue)

| Work | Status | Detail |
|---|---|---|
| `hotset` (#153) backed state-store tree reads | **WIRED** (pass 184) | `lib/state-store.js` treeFor is backed by a bounded HotSet (cap 64) keyed by a CORRECTNESS fingerprint (`stateFile:mtime:size` + raw) — repeated reads of an unchanged file reuse the parsed payload (metrics via `stateStore.treeHot.metrics()`); any disk change including external tamper changes the fingerprint → miss → fresh honest read (no stale blessing, pinned). Hydrate/persist paths unchanged |
| universeSeed first writer (#158) | **WIRED** (pass 184) | genesis's `_writeTopology` (all four ceremony legs: create/join/admit/accept) calls `_persistUniverseSeed()` — derives from the SAME `resolveUniverse()` resolution the spine's SeedChain uses and persists the per-brain config `universeSeed` override; NEVER clobbers an existing pin and NEVER overrides an explicit `VANT_UNIVERSE_SEED` env. The seeds.js read path was live; the writer fills the durability gap |
| Transport verify (Wave F §7 adoption wave 2) | **WIRED** (pass 184) | `lib/sync.js` gains `verifyProvider(name)` / `verifyAllProviders()` — honest verify at the GitProvider stack: repo reachable + branch probe + corpus snapshot; unreachable/not-found report `verified:false`, never blessed. `lib/agora-sync.js` state-reply now carries the OWNER's locally re-derived `tallyHash`; the asker verifies its OWN post-merge re-tally against it — a mismatch (forged/corrupt stamp) is reported `verify.verified:false`, votes stay adopted on their own merge gates. Backward compatible (no `tallyHash` → `verify:null`) |
| Pins | DONE | `tests/wiring-184.test.js` 10 pins — hot cache hit/miss + identical-root, tamper-detection (no stale blessing), hydrate unaffected, typed absence; writer precedence + never-clobber + read-path round-trip; provider verify honest matrix via the test-DI seam; agora stamp agree/forged-disagree legs |
| Verified | DONE | wiring-184 10 + 14 consumer suites re-run green: state-wiring 51, state-persistence 8, state-store-crossprocess 5, tombstones 2, sync 18, sync-pull 15, agora-sync 7, mcp-agora-sync 8, msg-sync 9, org-sync 9, engine-parity-spine 70, mesh-status 7, consensus 8, remote-transport 23 |

1. ~~`hotset` (#153) backs state-store tree reads~~ ✅ DONE pass 184 — see §13.
2. ~~universeSeed first writer~~ ✅ DONE pass 184 — see §13.
3. ~~Wave D (storage ownership matrix → storage.js split)~~ ✅ DONE pass 181 — see §10.
4. ~~Wave E (messaging charters)~~ ✅ DONE pass 182 — see §11.
5. ~~Wave F (RemoteTransport interface)~~ ✅ DONE pass 183 — see §12.
6. ~~Transport adoption wave 2 (explicit verify on sync + agora state keeper)~~ ✅ DONE pass 184 — see §13.
7. ~~precision.js geometry (#157)~~ ✅ WIRED pass 185 — see §14; fold.js (#154) remains a tested primitive — facet-layout SKETCH in labs/SKETCH-facet-layout.md (impl waits for a consumer).
8. ~~Config rogue cleanup + registry completion~~ ✅ DONE pass 186 — see §15.
9. Remaining ORPHANs per §3 (fold geometry #154, mesh generic WAL consumers) — pick up when a consumer exists.

## 14. Geometry precision wiring + shim retirement (pass 185)

| Work | Status | Detail |
|---|---|---|
| Legacy imul shim retired | DONE | `lib/geometry/lattice-keys.js` — the raw `Math.imul` chain + `LATTICE_MULTIPLIER` export GONE (grep-proved zero live consumers: fragmenter's `deriveLatticeKeys` delegates to the #155 PRF; the GitHub adapter rides fragmenter). `fragmenter.deriveLatticeKeys` remains the single surviving name — one derivation chain in the repo |
| #157 precision WIRED | DONE | `lib/geometry/quasicrystal.js` store quantizes the address-bearing metadata (position triple, theta/phi/depth) through the #157 deterministic quantizer (grid 1e-9) — cross-engine last-ulp drift can never become two different cells; stored integer-grid form is byte-stable across re-derivation |
| Engine-parity over REAL math | DONE (pinned) | `qc.engineParity()` — the SAME golden-angle rotation through two algebraically distinct evaluation orders (direct libm coefficients vs an angle-sum double-rotation) must agree after quantization; returns mismatches, never asserts in-process. julia-optional policy unchanged |
| Pins | DONE | `tests/geometry-parity.test.js` 8 pins — retirement (source grep code-not-docs, delegation, require-shape), quantized-record shape, round-trip honesty, golden + 200-vector stress parity, and a sensitivity leg (a genuinely different rotation IS caught) |
| Verified | DONE | geometry-parity 8 + geometry-engine 1, connector 8, engine-parity-spine 70, hash-canon 29, sidecar 8, julia-sidecar-live (skip policy OK) — all green |
| fold (#154) | SKETCH ONLY | `labs/SKETCH-facet-layout.md` — facet layout stays a document; implementation waits for the /world space consumer or capacity pressure |

## 15. Config rogue cleanup + registry completion (pass 186)

| Work | Status | Detail |
|---|---|---|
| Duplicate `msg:` key retired | DONE | `config.load()` defined `msg:` twice (encryption defaults + publish-depth cap); last-key-wins silently killed `msg.encrypted`/`msg.autoEncrypt`. One merged object carries all three |
| `steveframe` typo fixed | DONE | `_config.steveframe` → `_config.stegoframe`; `getStegoframe()` read the correct spelling and always got null — the template URL is reachable again. (Docs pass 187: the last live mention — ROADMAP.md's horcrux-sharing todo — also fixed) |
| State-spine docs | DONE | [docs/memory/state-spine.md](../docs/memory/state-spine.md) — new architecture page for the `lib/state/` system (canonical #146, tree #145/147/148, seeds #158, spine #165, cellstore #150, anchor #152, checkpoint #151, hotset #153 + brain-verify #166): tiers, usage, design laws. Crossed into the memory index, storage reference (split + spine disambiguation), architecture map, and operations storage doc |
| Placeholder CLI verbs wired | DONE | citations search/export + node-registry list/register/unregister/status wired to their real libs (citations.js, node-registry.js consensus anchor); theme re-scoped to the real renderer surface (show/status/set). Config-precedence (4 layers) documented atop docs/reference/config.md. `getStorage('repos')` ReferenceError from the Wave-D rename fixed (CI smoke-caught, 453/453 green) |
| CLI walk (all 122 bins) | DONE | Six more CLIs had canned/wrong-shape verbs, all rewired: nodes (discover/ping/info/register to the real registry), registry (agent-registry shapes), network (real measureLatency ping, instant status + explicit 5s probe verb, fantasy peer verbs retired), connector (real getConnector status/connect/disconnect, fake catalog removed), cache (post-T13b class-only export fixed + gzip b64 round-trip), backup schedule (drives the REAL BackupScheduler), brain geo search (real filter). Julia live-fire confirmed honest-skip; CI "1 skipped" is smoke:clean's deny-by-default, not julia |
| MCP fiction audit (all 299 tools) | DONE | Six canned tools routed to their real libs: stego encode/decode (lib/stego.js, typed failures), resolution_track (logDelta reshaped + new resolution_list) — MCP audit caught the LIB bug that logDelta never persisted (every restart dropped delta history; now saves like the other ledger writers, fresh-process persist proven), citations list/add/format (listSources didn't exist; addSource merge-under-lock), stream_watch + qos_withTimeout made honest (one-shot/reality constraints stated, pointers to the real gates). Remaining 134 flagged handlers triaged: param-wrappers over real calls. mcp 6/6, schema 13/13, resolution 12/12, CI 453/0 |
| MCP + CLI docs to full coverage | DONE | mcp-tools.md: ~60 → 300/300 tool coverage (programmatically crosschecked vs mcp.methods; A-Z param tables from registered inputSchema; Remaining-Tools table keeps it honest). runtime/mcp.md de-fictioned: stale tool tables (wrong params) + invented error-code table replaced with the real error contract + dedupe link to the reference catalog. cli.md: the 15 never-mentioned bins added (events/qos/rate/nature/rules/mesh-status/islands-boot/connector/nodes...), theme verbs corrected to show/status/set, consensus triple-dupe collapsed. Doc examples spot-fired through mcp.execute — all OK; gates PASS |
| Docs-coverage gates (durable) | DONE | scripts/check-mcp-coverage.js (every registered tool in mcp-tools.md or dispositioned — 300/300, word-boundary match) + scripts/check-cli-coverage.js (every bin/*.js in cli.md or dispositioned — 117 documented + 5 dispositioned = 122; first run caught agent-spawner/bot/branch-manager/hybrid-sync/test-all documented only under routed names, rows now carry both). Wired as npm run lint:coverage |
| Stale getters wired | DONE | `getGithub()`/`getStegoframe()` read `_config` directly — null on any fresh caller (bin/auth.js session check). Both route through `load()` |
| `cfR2Bucket()` zombie removed | DONE | grep-proved zero consumers; the feature was deleted in 0.8.6 but the getter survived |
| ENV_REGISTRY Wave-B completion | DONE | 24 → 43 entries: the 19 vars `load()`/getters already consumed but the registry omitted (VANT_MSG_*, VANT_PRUNE_*, VANT_CLEAN_*, storage path/sync interval/brain password timeout/escrow budget/agent id/qos limits/wal) are registered; per-domain families (spine seeds, genesis mesh, sudo, s3 REMOTE) stay out with an explicit note — their domain modules are the reader of record |
| Pins | DONE | `tests/config-registry.test.js` 31 pins (8 new: merged msg shape, stegoframe reachability, fresh-load getGithub, cfR2 removal, msg/prune-clean/escrow-qos family coverage, registry ≥ 40) |
| Verified | DONE | config-registry 31, config 20, config-persistence 13, agents 17, agents-split 23 — all green |

## Where the spine got large (the honest answer)

**Snapshot note:** this paragraph was written at the pass-172/176 snapshot, when six state modules and four geometry modules were ORPHAN. `hotset` and `precision` were wired later (passes 184–185); see the tables above and §13–§14 for current status. Remaining ORPHANs are primitives waiting for a consumer, not rot — the engine-parity series landed before its consumers. The wiring order that pays the most per commit:

1. **One real state-store consumer onto the tree tier** (trust or node-registry) — proves the tier, gives anchor/diff a reason to exist. ✅ DONE pass 172 (trust) + pass 173 (node-registry, incl. persistMerged tree support) + pass 174 (consensus + market — the protocol layer is now fully on the tier).
2. **Mesh deltas → checkpoint + WAL** — turns MeshTree from in-memory into crash-safe with the primitives that already exist. ✅ DONE pass 175 (`MeshTree { dir }` → SnapshottedLog; snapshot+replay pinned; rejected writes + #161 provenance durable).
3. **Geometry engine → spine/cellstore** — retires the last bespoke key derivation and the second hash chain (the #165 thesis, completed). ✅ DONE pass 175 + 176 (fragmenter + GitHub adapter on the #155 PRF; raid shards claim CellStore cells under /raid/<doc>; quasicrystal content barcodes on the #146 canonical encoder — no second hash chain remains).
4. **BrainVerifier onto a schedule** (`vant health` + horcrux CLI). ✅ DONE pass 176 (health brain-integrity section + horcrux verify/anchor; per-brain anchor ledger; state/ excluded from the root so the tripwire only fires on content tampering).
5. **State-store anchors root hashes per persist** (the §3 debt line). ✅ DONE pass 177 — tree-tier persist/persistMerged appends the root hash to the brain's `.state-anchor.jsonl` (per state file, cause = persist path); `verifyStateRoot()` + `lastAnchorFor()` exposed; a choke-point bypass (direct file tampering) is now detectable. Also pass 177: BrainVerifier.verify() contract fixed to return the anchor ENTRY (was a bare hex string while horcrux.js read `.timestamp` off it — "Invalid time value" on every successful verify).
