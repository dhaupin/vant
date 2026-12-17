---
version: 0.8.6
permalink: /security/multi-guest-auth
layout: default
title: Multi-Guest Auth
nav_order: 70
description: Per-identity multi-guest access to the MCP door - issuance, roles on the capability vocabulary, revocation, and the single-use pairing voucher
---

# Multi-Guest Auth (H1, #185)

Per-identity guest access to the MCP door. Not a fourth permission system: the model is issued ON TOP of the trio that already exists - `lib/scope.js` owner kinds (org/dept/team/agent), `lib/sandbox.js` capability vocabulary (canRead/canWrite/canNetwork/canExec/canSpawn -> sudo scopes), and `lib/trust.js` trust levels. One authenticated boot, many concurrent guests.

---

## Why guests are not habitat tokens

Habitat tokens (`vant_...`) mint per *agent* identity and resolve to that agent's registry-verified RLS subject - holding one makes you BE that agent. A guest dashboard holding an agent's token is impersonation, not multi-tenancy.

Guest tokens solve the other problem: external clients (a human operator, a second dashboard, an observer) that act WITH their own identity. Same install, many non-interfering clients.

| | Habitat token | Guest token |
|---|---|---|
| Resolves to | an existing agent's RLS subject | its own `guest:<id>` identity |
| Format | `vant_...` HMAC pair | `vguest_<id>_<secret>` random |
| Revocable | yes (delete) | yes (denylist record) |
| Carries | the agent's workspace roles | role -> capability map + scope owner + trust level |

---

## The record (lib/guests.js)

Ledger: `models/private/<brain>/.guests.json` - the `.audit.json` precedent (brain-scoped, dotted, runtime JSON); rides the gitignored private tree. Crash-safe atomic writes, path-safe brain scoping (hostile brain names cannot escape `models/private/<cleaned>/`).

```json
{
  "id": "k3f9p2",
  "name": "rook-dashboard",
  "role": "human",
  "scopeOwner": "team:backend",
  "trustLevel": "medium",
  "tokenHash": "c41d…<sha256>",
  "createdAt": 1760000000000,
  "expiresAt": 1760600000000,
  "lastSeenAt": 1760000100000,
  "revokedAt": null
}
```

- Tokens are hashed at rest (SHA-256); the raw secret exists only at issue time, on the caller's console. Verification recomputes and compares timing-safely.
- Expiry optional (`--expires 7d` style specs); `revokedAt` denies immediately and permanently; `lastSeenAt` updates on every verified call.

---

## Roles ride the capability vocabulary

| Role | Capabilities (sandbox vocabulary) | Meant for |
|---|---|---|
| `observer` | read, load, list | read-only watcher; a malicious client cannot mutate |
| `human` | read, load, list, write, spawn | the operator's dashboard UI (the #185 acceptance: the dashboard assigns and SPAWNS work) |
| `agent` | read, load, list, write, exec, spawn | a working peer agent |

- `scopeOwner` is a `lib/scope.js` owner ref (`org:`/`dept:`/`team:`/`agent:`, validated by the same parser, fail-closed on unknown kinds) - the tenancy anchor for era-scoped listing (per-tenant filtering of org-wide lists landed in pass 213, see MVP boundary below).
- `trustLevel` is a `lib/trust.js` level (`high`/`medium`/`low`/`none`) and can only RESTRICT, never grant beyond the role map: `medium`/`high` keep the role grants (the #185 acceptance - a remote browser must be able to spawn work), `low` also strips `canExec`/`canSpawn`, and `none` caps the guest to read.

---

## The door gate (lib/mcp.js)

On every `POST /mcp/exec`:

1. Bearer token starting `vguest_` -> `guests.verify(token)` -> guest context (`userId: 'guest:<id>'`) carried for the whole execution via the existing request ALS. Unknown/expired/revoked token -> 401 with an honest reason.
2. `guests.authorize(tool, guest)` runs BEFORE execute: - **guest management tools** (`guest_issue`, `guest_list`, `guest_revoke`) are admin-only - a guest can NEVER manage guests (the #185 enumeration lesson: any guest-callable list-of-clients surface is an enumeration vector). - **unknown tool class counts as write**: denied to `observer`, allowed to writer roles. The classification is explicit and small (read patterns such as `*_load`, `*_list`, `*_status`, `*_state`, `*_get`, `*_read`), not a 300-entry mirror of the catalog.
3. The `mcp.requireKey` boundary accepts a valid guest token exactly like it accepts a habitat token: token auth IS the auth.
4. Plain `x-api-key` shared-key auth is unchanged and outranks guests.

---

## Pairing interplay

`vant headless` prints a pairing code and now also persists its hash in the guest ledger (`pendingPairing: { hash, createdAt, expiresAt }`), so a dashboard can redeem it from ANY process:

```bash
vant guest pair --code vhpair-...   # single-use; creates a `human` guest
```

Redemption consumes the code (hard fail on a second use), marks the pod's pairing spent, and hands back the only copy of the raw `vguest_` token. This keeps the gistory pattern honest: the code is a bootstrapping voucher, not a standing credential.

---

## CLI and MCP surface

```bash
vant guest issue --name <name> --role human|agent|observer
                 [--scope org:acme|team:backend|...] [--trust medium]
                 [--expires 7d]
vant guest list                  # never shows raw tokens or full secrets
vant guest revoke <id>           # denylist: dead at once, in every future process
vant guest pair --code <code>    # redeem the headless pairing code
vant guest seat --name <name> [--expires 1h] [--brain <name>]
                                 # mint a short-lived scoped operator-seat token
```

MCP tools (admin-only, invisible to guest tokens): `guest_issue`, `guest_list`, `guest_revoke`.

---

## Operator seat tokens (dashboard admin seat)

`vant guest seat --name <name>` mints a short-lived, tool-scoped operator-seat token for the admin dashboard seat: `vopcap_<hex id>_<hex secret>` (default 1h, capped at 24h; only the SHA-256 hash is stored in the brain-scoped `operator-seats.json` ledger). It is NOT a guest identity and never carries a guest role. The pod door accepts a valid `vopcap_` token on `/mcp/exec` and `/mcp/events` (including with `VANT_MCP_REQUIRE_KEY=true`) and enforces a fixed allowlist on the resolved tool, including `vant_call` pivots: the guest admin tools (`guest_issue`, `guest_list`, `guest_revoke`), `pairing_voucher_generate`, `security_pipeline_report`, the read-only safe config tool (`vant_config_get`, limited to the fixed non-secret key allowlist that powers the dashboard Config panel; any other key refuses `403 E_OPERATOR_TOOL_DENIED`), the narrow relay/work tools (`context_heartbeat`, `relay_ride`, `work_assign`, `agent_list`), the brain tools (`brain_current`, `brain_write`, `brain_corpus`, `brain_read`, `brain_list`, `brain_load`, `brain_save`, `brain_remove`, `vant_search_semantic`, `vant_geometry_recall`, `vant_geometry_knows`, `vant_memory_locate`), the chat tools (`msg_send`, `msg_list`), the forum tools (`forum_status`, `forum_list`, `forum_publish`), the carrier/traveler tools (`carrier_lane_list`, `carrier_encode`, `traveler_list`, `traveler_status`, `traveler_audit`, `traveler_stamp`), the market tools (`market_list`, `market_bid`, `market_search`, `market_trade`, `market_stats`, `market_get`, `market_getTrade`, `market_getBids`, `market_cancelTrade`, `market_skill_list`, `market_skill_buy`, `market_skill_deliver`, `market_skill_settle`, `market_skill_status`, `market_skill_sweep`, `market_skill_gate`), the escrow tools (`escrow_create`, `escrow_canSpend`, `escrow_hold`, `escrow_release`, `escrow_status`, `escrow_setWorkspaceBudget`, `escrow_getWorkspacePool`, `escrow_listWorkspacePools`, `escrow_setWorkspaceMemberLimit`, `escrow_workspaceCanSpend`, `escrow_workspaceRecordSpend`), the organization tools (`teams_listOrgs`, `teams_listDepts`, `teams_listTeams`, `teams_listRoles`, `teams_listAssignments`, `teams_createOrg`, `teams_createDept`, `teams_createTeam`, `teams_createRole`, `teams_assign`, `teams_hasPermission`), the consensus tools (`consensus_list`, `consensus_get`, `consensus_tally`, `consensus_create`, `consensus_vote`), the nodes/mesh tools (`nodes_list`, `agora_nodes`, `agora_sync_status`), the pod audit tools (`vant_audit_list`, `vant_audit_log`), the governance read tools (`governance_stats`, `governance_history`), the era tools (`era_current`, `era_list`, `era_trace`, `era_start`, `era_close`, `vant_succession_info`), and the read-only dashboard expansion: trust and lineage reads (`trust_leaderboard`, `trust_getScore`, `trust_can`, `lineage_stats`, `lineage_trace`), schedule reads (`cron_list`), stream reads (`stream_stats`, `stream_list`, `stream_info`, `stream_peek`), decision-source reads (`vant_citations_list`, `vant_citations_format`, `vant_resolution_list`), security-posture reads (`vant_sandbox_status`, `vant_framework_status`, `vant_sudo_getLayerStatus`, `vant_sudo_getScopes`, `vant_sudo_listTasks`, `vant_sudo_getTask`, `vant_sudo_can`), habitat/RLS reads (`vant_habitat_status`, `vant_habitat_listWorkspaces`, `vant_habitat_getBoundaries`, `vant_habitat_can`), and origins/world reads (`vant_boot_status`, `vant_universe_status`, `world_status`), plus the Round 153 posture and container tools: VAF/QoS/rules reads and evaluation (`vant_vaf_status`, `qos_status`, `rules_list`, `rules_evaluate`), compute runtime reads (`compute_status`, `compute_list`), the objects container (`object_list`, `object_get`, `object_define`, `object_attach`, `object_detach`, `object_delete`), plus the Round 154 page reads (`resolution_status`, `settlements_list`, `vant_habitat_agentContext`). Round 173 adds the C5 workbench branch/sync reads to the allowlist: `vant_list_branches`, `vant_branch_is_dirty`, `vant_branch_changed_brains`, and `vant_sync_status`. The traveler write-half actions (`traveler_hop`, `traveler_carry`) are not guest tools: Round 155 classified both as admin in `GUEST_AUTHORITY_TOOLS` and repeated the guard in their handlers, because hop and carry append traceability landings and re-address the packet; they remain on the operator-seat allowlist. Their refusal names the real action and says `traveler moves need an operator seat` (a guest cannot hop or carry a traveler). Round 157 adds the C1 guided writes to the same allowlist: `cron_schedule`, `cron_cancel`, `cron_run`; `stream_create`, `stream_enqueue`, `stream_poll`, `stream_lease`, `stream_complete`, `stream_fail`, `stream_release`, `stream_delete`, `stream_watch`; and `agent_spawn`, `agent_kill`, `agent_proto_list`, `agent_proto_load`. Round 159 adds the Forum C1 tools: `forum_vote`, `forum_castVote`, `forum_decisions`, `forum_message`, `forum_enter`, `forum_thread_links`. Round 160 adds the Habitat/RLS tools: `vant_habitat_createWorkspace`, `vant_habitat_setWorkspace`, `vant_habitat_addRole`, `vant_habitat_getUserRoles`, `vant_habitat_setPolicy`, `vant_habitat_mintToken`, `vant_habitat_revokeToken`, `vant_habitat_verifyToken`, `vant_habitat_check`; plus the Security/Trust/Governance tools: `vant_sudo_createTask`, `vant_sudo_grant`, `vant_sudo_revoke`, `vant_sudo_escalate`, `vant_sudo_suggest`, `trust_record`, `trust_setRequired`, `lineage_record`, `governance_decide`, `governance_isAllowed`. Round 161 adds the Resolution/Sources writes and the organization detail read: `vant_citations_add`, `vant_resolution_track`, `teams_getOrg`. Round 162 adds the Nature console and agent detail tools: `agent_get`, `nature_status`, `nature_flick`, `leisure_status`, `leisure_autoPursue`, `tempo_status`, `tempo_receipts`, `consciousness_status`. `agent_get`, `nature_flick`, and `leisure_autoPursue` are admin-class in `GUEST_ADMIN_TOOLS`; the Nature reads stay read-class. Round 164-165 adds the C3 Brains, memory, and search guided tools: the prefixed `vant_brain_*` backup, restore, and handler tools (5 remain after Round 177 removed the duplicate dropbox, stash, and personal-file tools); all 21 PRD C3 brain stack, geometry, evolution, discover, link, push, share, synapses, connections, and attend tools; all 8 `vant_memory_*` tools; and `vant_search`, `vant_search_hybrid`, `vant_search_hyde`, `vant_search_multiquery`, `vant_embed`, `vant_embed_similarity`, and `vant_rerank` (with `brain_corpus`, `vant_search_semantic`, `vant_memory_locate`, `brain_current`, and `brain_write` already listed). Legacy `sudo_*` aliases stay CLI-only. Every other tool refuses `403 E_OPERATOR_TOOL_DENIED`; invalid, expired, or revoked seat tokens refuse `401`.

Round 166 reconciles dashboard guest gates with the door classification: `/tools` and `/mcp/tools` include `guestClass` (`read`, `write`, or `admin`) for every tool from `guests.classifyTool`, and the C3 `/brain` panels let non-operator guests use only tools with `guestClass: "read"`. Read-labeled write-class tools such as `vant_brain_backups`, `brain_stack`, `brain_current`, every memory tool, and the search-depth tools show the operator gate instead of a dead action; a missing `guestClass` fails closed for non-operators. Round 167 extends the same rule to the other dashboard action panels with guest gates: Skill market hides write-class `market_skill_list`; Market hides `market_stats`, `market_getTrade`, `market_getBids`, and write-class raw actions; Governance hides write-class stats and history; Forum hides `forum_publish`, `forum_decisions`, and `forum_thread_links` while keeping list and status; Traveler hides and gates `traveler_audit`; and Security gates write-class `agora_nodes` mesh peers. Operator seats keep the full action view with review/confirm. Round 168 reconciles the Agents action panel: guests can use read-class `agent_proto_list` and `agent_proto_load`, while `agent_spawn` and `agent_kill` stay behind the operator gate and write-class or missing-class proto tools fail closed. Round 169 extends the same guard to the remaining dashboard modules: Brains root filters Notes, Search, and Addresses to read-class tools; Organizations gates all `teams_*` admin/write actions; Consensus keeps read-class list/detail reads while gating create, vote, and tally; Nodes keeps `nodes_list` and `agora_sync_status` while gating `agora_nodes` and write-class mesh actions; Chat, Audit, Nature, and Config check `guestClass` for their read tools and fail closed on missing or write-class labels; Pairing gates both voucher writes; Work gates `work_assign`; Status gates the admin safety scan; and Carriers gates stamp, share, and audit writes while keeping read-class lane and packet reads. Round 170 adds failed tools-query error states with retry to Consensus and Carriers, stops Consensus list enrichment from calling gated detail or tally tools, and removes duplicate or misleading guard logic from Forum, Market, Governance, Skill market, and Traveler. Round 171 adds the `/agora` page: non-operator guests see only read-class `agora_sync_status` data, while write-class `agora_nodes` and the `agora_pull`, `agora_push`, and `agora_vote` actions stay behind the operator gate. The `/tools` explorer adds risk labels, two-step confirmation for write/admin/exec calls, `/tools#<tool-name>` deep links, favorites, recent runs, and copy controls; `labs/dashboard-coverage.json` classifies all 378 catalog tools as guided, explorer-only, or cli-only. Round 173 adds `/workbench`: task trees come from real `vant_audit_list` work rows, agent seats from read-class `agent_list`, and live events from the shared frame fanout. Non-operator guests see read-class `vant_audit_list`, `agent_list`, and `vant_sync_status`; write-class `vant_list_branches`, `vant_branch_is_dirty`, `vant_branch_changed_brains`, and `work_assign` show the operator gate, and missing `guestClass` fails closed. Work assignment stays behind the operator seat and asks for review before confirm; pull request cards state that no PR tool is registered instead of inventing one. The coverage map moves the four branch/sync reads to guided on `/workbench` (243 guided, 129 explorer-only, 6 cli-only). Round 174 pins the Workbench async tool-read states and review-to-confirm assignment flow, adds the Workbench preview seed command, command palette, coverage status card, permission explainer, and per-browser dashboard action trail, and adds guided read-only `/connections` and `/context` pages. Non-operator guests see read-class connector list, sync status, and context inspect answers while write-class provider reads, context layers, and island roster show the operator gate; the five reads were added to `OPERATOR_TOOLS` and the coverage map now reports 248 guided, 124 explorer-only, and 6 cli-only tools. Remaining beyond-C5 ideas, including a storage/tmp page that needs an owner security decision, are recorded in `labs/prd-web.md` §14. Round 175 adds the operator-only read-only `/files` page: `vant_storage_list` and `vant_storage_read` read paths relative to `models/`, while `vant_tmp_list` and `vant_tmp_get` read the `workspace` and `shared` tmp spaces (`shared` is the pod-wide handoff area). Non-operator guests see the permission gate instead of file data. Those four reads were added to `OPERATOR_TOOLS`; storage/tmp writes, deletes, clears, and cache tools stay explorer-only. The pod door confines `vant_storage_read`, `vant_storage_list`, and `vant_storage_exists` to the `models/` root instead of the process working directory, refusing outside paths with `VAF_PATH_BLOCKED` (`tests/operator-seat-capability.test.js` D3f). Round 176 makes every `vant_storage_*` and `vant_tmp_*` tool admin-class at the MCP door, so guest tokens refuse `403 E_GUEST_ADMIN` (including `vant_call` pivots; pinned by `tests/operator-seat-capability.test.js` D7), while the operator seat keeps only its four allowlisted reads. The dashboard-wide `Show private models` setting defaults off, lives in the dashboard KV (`dashboard:settings`), and saves only for an admin account with an active operator seat for the named property; when off, `/files` hides private model entries and refuses private paths in the page. Per-guest tmp isolation remains a separate pod decision. Round 177 removes `myStuff`/`yourStuff`/`dropbox` and the tmp/brain aliases, leaving `workspace` and `shared` as the only tmp spaces with unified `vant_tmp_put/get/list/delete/clear` tools; the 5 remaining `vant_brain_*` admin tools are `vant_brain_backups`, `vant_brain_handlers`, `vant_brain_backup`, `vant_brain_restore`, and `vant_brain_clear_handlers`. A live pin (`tests/operator-seat-capability.test.js` D7b) issues a guest token with an explicit allowlist that includes storage and tmp tools and confirms the door still refuses them with `403 E_GUEST_ADMIN` (and refuses a non-allowlisted control with `E_GUEST_POLICY`), so an allowlist cannot widen a guest into admin-class storage/tmp tools. The coverage map now reports 239 guided, 109 explorer-only, and 6 cli-only tools.

The dashboard binds a seat only for a live active admin account (`POST /api/session?p=<id>` with `{token, seat: "operator"}`), verifies the token against the pod with a safe `guest_list` call before storing it server-side, and records bind/refusal/release events in the app audit ledger. Seats inherit the 1h TTL, idle out after 30m, are released by `DELETE /api/session?p=<id>`, and clear when the account is disabled or loses the admin role. A live operator seat takes precedence over a stale carried guest Bearer; ordinary guest tokens and guest binds still never grant admin pod tools.

---

## Revocation truth (the auth.js seam)

`Auth.revokeToken()` previously admitted (honestly) that stateless HMAC tokens could not be revoked server-side and named H1 as the seam. That seam is now real for `vguest_` tokens: `auth.revokeToken(token)` routes to `guests.revoke()`. Habitat and shared keys keep their existing semantics. `auth.checkPermission(key, perm)` answers truthfully for guest keys via the same routing - the documented no-op note now applies only to non-guest keys.

---

## MVP boundary (stated, then closed in pass 213)

- Shipped: issuance, verification, per-role door gating, revocation, pairing redemption, brain-scoped durable ledgers, guest-scoped calling identity.
- Shipped pass 213 (H5, #185): PER-TENANT LIST FILTERING. The org-wide crew roster (`agent_list`) answers a guest with ONLY its tenant's rows: membership truth via `scope.resolveMembers` over the guest's `scopeOwner`; an unscoped guest sees an empty roster (fail-closed); another tenant's agents are withheld. A filter that THROWS withholds every row too, and says so: the answer carries `tenantFilter: { applied: true, failed: true, code: 'E_TENANT_FILTER' }` and the door emits an `mcp:auth:failed` event (`method: 'guest_tenant_filter_failed'`), so a degraded filter can never read as a tenant with no crew (round 71). A healthy answer marks the same field `{ applied: true, failed: false }`. A general matcher (`guests.tenantVisible`) applies the same rule to any record carrying an owner ref: unscoped record = public; scoped row is visible only to its own tenant or an ancestor container (org sees its depts and chained teams; dept sees its teams; an agent member sees its container).
- Shipped pass 214 (channel scope): msg channels carry a claim-once OWNER ref. `msg_list` withholds another tenant's scoped channel entirely (honest empty tail, no existence leak) and `msg_send` refuses it typed (`E_TENANT_CHANNEL`) BEFORE the write; a first guest write to an unowned channel stamps the guest's `scopeOwner` (claim-once). Unscoped channels stay public (the legacy read rule) - a scopeOwner-less guest IS the default tenant. The two bugs the story uncovered are fixed too: the handler passed STRING content into `msg.send` (garbage spread shape) and called `Msg.list()` with ignored arguments (every msg_list answered the conversation roster).
- Shipped pass 215 (enumeration throttle): guest read-class verbs carry a per-IDENTITY fixed-window read budget at the door (default 120 per 60s - a dashboard cadence, not a crawler; env `VANT_GUESTS_READ_BUDGET` to change, `0` disables; `VANT_GUESTS_READ_WINDOW_MS` is the tuning seam for tests). Exhaustion answers typed `429 E_GUEST_THROTTLED` with `retryAfterMs`; identity-keyed means two guests behind one NAT keep independent budgets and one burned budget never throttles a neighbor.
- Shipped (spawn-leg closure): the spawn leg of `work_assign` resolves through the FULL sandbox chain end-to-end - the door's guest gate classifies spawn-class verbs (`agents.spawn/delegate/kill/terminate/ work_assign`, tested in `tests/guests.test.js`), `lib/agents/core.js` spawn runs `sandbox.can('canSpawn')` (sudo-aware via CAP_TO_SCOPE, pass-118 connected, #162 persistent-grants aware), and the P2 dashboard renders the typed refusal verbatim when a guest's trust floor strips spawn. The knobs a HOST turns to answer TRUE are operator, pod-level, not guest-facing: `vant org grant` (persisted, boot hydrates widen-only), `sudo_grant`/escalation, or issuing the guest with an `agent`-grade role at `medium`/`high` trust. The pod NEVER widens canSpawn for a guest connection by default - deny-by- default stands; the refusal is the honest answer, not a missing feature.
- H6 QR pairing FYI: LANDED (pass-237-arc) - the pairing voucher is on the door (`pairing_offer`/`pairing_redeem`) and the dashboard's pairing module renders the scannable QR; `vant guest pair` remains the CLI door. What stays deliberate is the P6b e2e key-binding rung (prd-relay.md), not H6 itself.

*Transport-level security (loopback binds, TLS, requireKey) is unchanged and removes nothing: [MCP Server](/vant/runtime/mcp) covers running and tightening the door itself.*

---

## Related

- [MCP Server](/vant/runtime/mcp) - the door the guest auth rides on
- [VAF](/vant/security/vaf) - input validation at the door
