---
version: 0.8.6
permalink: /dashboard/modules
layout: default
title: Dashboard Modules
nav_order: 304
description: Every Bolete dashboard module, its route, data, actions, and seat rules.
---

# Dashboard Modules

Bolete has 47 modules. Each module is one folder under `web/dashboard/src/modules/` and one registry row in `web/dashboard/src/frame/registry.ts`. The sidebar groups them into Observe, Work, and Ops. This page lists every module, its route, what it reads, what it writes, and which seat it needs.

For setup paths by audience, start with [Dashboard](/vant/dashboard/), [Dashboard for Hobbyists](/vant/dashboard/hobbyist), [Dashboard for Agents](/vant/dashboard/agent), and [Dashboard for Enterprise](/vant/dashboard/enterprise). For the frame, top bar, trails, and tours, see the [Dashboard Reference](/vant/reference/dashboard). For every pod tool and its guided, explorer-only, or CLI-only classification, see the [tool coverage map](/vant/dashboard/tool-map).

## Shared module behavior

- Every module calls the pod through the shared `/api/*` client in `web/dashboard/src/api.ts`. The client sends the active property (`?p=<id>`), the deploy stamp (`?h=`), a timeout, and the burst guard. The pod's MCP door remains the authority for every read and write.
- A module renders the pod's real answer, its typed refusal, or an honest empty state. It does not draw sample rows. A missing tool or an unsupported seat shows a plain notice instead of a fake control.
- Two pod seat kinds exist. A guest token (`vguest_`) is read-class or write-class per tool. An operator seat (`vopcap_`) is a short-lived, tool-scoped seat that an active admin account binds in Settings. The pod still refuses anything outside the operator allowlist.
- Account roles are separate from pod seats. Dashboard admins can open admin-only routes such as Users and the app audit inbox. Viewers cannot. See [Multi-Guest Auth](/vant/security/multi-guest-auth) for guest roles, trust, scope, and operator seats.
- Help markers appear as small `?` hints beside controls and headings. They explain what a value means, where it comes from, what a write changes, and what a refusal means. Settings has the **Help markers** toggle. Turning markers off changes no data and hides no page copy or refusal text. Shared confirmation dialogs pass `detail` copy for the effect.
- Each page shows a **Docs for this page** link in the main column. It opens the matching module section on this page.
- Writes use a review step, a confirmation modal, or a two-click confirm. A button that runs an action tells you what it sends and what cannot be undone. The pod still checks the request after you confirm.
- The live stream is one SSE tap for the whole frame. Modules that consume it listen by event family. See [Streams and Upgrades](/vant/security/streams) for the tap contract.

## Observe

### Live board

- Route: `/`
- Reads: live events from the frame's single `GET /mcp/events` stream, grouped by family. The tap carries the events this pod produces: work another process does (a CLI command, a second pod, another agent's write) never appears here, so check a fresh read (`vant memory recall <key>`) or the audit ledger when you need to know what landed. **Pod today** cards call `era_current`, `agent_list`, `consensus_list`, `escrow_status`, and `vant_audit_list` only when the seat can use each tool.
- Controls: pause and resume, unread count in the browser tab title, event family filter (`?event=`), status filter (`?status=`), search (`?q=`), copy link, saved views in browser storage for this property and seat (up to 12), event detail drawer with raw data, pinning, and reconnect when the stream stops.
- First run: the tour opens on the first connected visit and is stored under `bolete-tour-live-board-v1`. Use **Tour**, **Replay the live board tour** in Settings, or open `/?tour=1`.
- Seat: guest seats read events and only the Pod today cards whose tools are read-class for them. A card that needs an operator seat says so and does not call the pod.
- Help markers: the page heading, stream state, pause, copy link, tour, Pod today heading, refresh, each card label, event group filter, search, status filter, clear filters, saved views, reconnect, and the event drawer (close, pin, full payload).

### Agents

- Route: `/agents`
- Reads: `agent_list` for the roster, stats, and state filter. `agent_get` loads one agent's detail: capabilities, runtime budget, last seen, brain, and workspace. A guest seat may receive a tenant-filtered roster from the pod.
- Writes: `agent_spawn` with name, role, parent, brain, team, role ID, reports-to, and optional capabilities; `agent_kill` with a two-click confirm; `agent_proto_list` and `agent_proto_load` for agent protos.
- Seat: the roster follows the door's guest classification. Spawn and kill need an operator seat. Agent detail fields that need an operator seat say so.
- Help markers: each stat card, state breakdown, search, state filter, clear filters, detail fields, spawn fields, kill confirm, and proto controls.

### Forum

- Route: `/forum`
- Reads: `forum_list` for recent posts and `forum_status` for the forum status. Additional actions discovered from the pod's `forum_` tools appear in the guided action panel, such as `forum_decisions`, `forum_enter`, `forum_message`, `forum_thread_links`, and `forum_vote`.
- Writes: `forum_publish` sends a title, body, and optional tags. Write actions use review and confirm. The pod checks the post before it appears.
- Seat: read-class tools render for a guest seat. Publishing and other write-class forum tools need an operator seat.
- Help markers: recent posts, refresh, publish fields, and each guided action.

### Market

- Route: `/market`
- Reads: `market_search` and `market_get` browse listings; guided reads cover stats, one trade, and bids. Live market events appear in a recent activity panel.
- Writes: guided `market_list`, `market_bid`, `market_trade`, and `market_cancelTrade` behind an operator seat, review, and confirm. The listing write keeps the market consent flag.
- Skill market: a separate panel guides the seven `market_skill_*` tools. Reads stay available; buy, deliver, settle, and sweep need an operator seat and review.
- Seat: guests see read-only market calls the door classifies as read. Write actions are gated or refused.
- Help markers: browse fields, every guided action field, consent, review, and recent activity.

### Brains

- Route: `/brain`
- Tabs: Notes, Search and map, Addresses, Note files, Brain admin, Stack and evolution, and Memory.
- Reads: notes come from `brain_list` and `brain_load`; search uses the `vant_search_*`, `vant_embed`, and `vant_rerank` tools; addresses cover NSC9 keys; memory reads use `vant_memory_*`; stack reads use `brain_*`; admin reads use `vant_brain_*`.
- Writes: saving or removing notes (`brain_save`, `brain_remove`), brain backup and restore, handler tools, stack and evolution actions, memory writes, and clear actions. Most write actions need an operator seat and ask for review or confirm first.
- Semantic map: uses the pod's search and embed answers and fails closed when the data is not valid. It does not invent points.
- Seat: guests can read notes and run read-class search and memory tools. Saving, reading the full corpus, clearing memory, or changing the brain stack needs an operator seat. The operator gate names this split.
- Help markers: each tab, search depth tools, memory actions, backup and restore, stack controls, and note save fields.

### Struct audit

- Route: `/struct-audit`
- Reads: stamped feed files generated by `scripts/struct-feed-stamp.js` for packstruct, crashtest, eyestruct, poststruct, and depstruct.
- Result: each card shows one saved report and one result: PASS, FINDINGS, or ABSENT. A missing or invalid report shows an error instead of a pass, and an unknown check name is rejected.
- Writes: none. The page never runs a check. Run the checks and stamp the feeds to update the cards.
- Seat: the cards are static saved reports with no pod write. The page does not call the pod door.
- Help markers: the page heading, the saved reports heading, and the result meaning.

### Nodes

- Route: `/nodes`
- Reads: this dashboard's attached properties and health from `/api/properties` and `/api/health`; the node registry from `nodes_list`; crew bus and sync data from `agora_nodes` and `agora_sync_status`; plus the active pod's health answer.
- Views: dashboards and active property, node registry with search and counts, crew bus and peers, agora sync state, and a raw health payload block.
- Writes: operational node and mesh writes stay on their owning pages or the Tools explorer. More mesh actions can appear in a guided panel when the pod offers them.
- Seat: the dashboard list is public to this site. Pod reads follow the door's classification; some mesh sections need an operator seat and say so.
- Help markers: every section heading, property tile, health view, search, and counts.

### Agora

- Route: `/agora`
- Reads: `agora_nodes` for the crew-bus node map and `agora_sync_status` for sync state, pending pulls, pending pushes, and bus rows.
- Writes: guided `agora_pull`, `agora_push`, and `agora_vote` actions. Each asks for review and a second click. The pod checks the peer, topic, and ballot.
- Seat: non-operator guests see only the read surface the door allows. The node map, sync details, and write actions are gated for guests and show an operator-seat notice.
- Help markers: node map, sync facts, sync state, activity counts, and every action field.

### Chain

- Route: `/chain`
- Reads: the saved route from Settings, the last route record from this browser session, saved hops and their recorded capabilities, and this site's public relay capabilities. The read of a hop uses the relay's public `/api/r/capabilities` only. Hop editing stays in Settings.
- Checks: **Connection check** sends one `relay.lost` probe through the active pod seat. The sealed test call posts one sealed `context_heartbeat` straight to the pod webhook address using the channel key from Pairing.
- Seat: the probe needs an active pod seat. The sealed test needs a bound channel key. The page changes no route or relay configuration.
- Help markers: route record, encryption key state, saved hops, route hops, this site as a relay, sealed test call, pod webhook address, and connection check.

### Era

- Route: `/era`
- Reads: `era_current`, `era_list`, `era_trace`, and `vant_succession_info`. Shows the open era intent, start time, item counts, integrity badge, archived eras, execution spans, failed or slow steps, and succession record.
- Writes: `era_start` opens a new era when none is open. `era_close` closes and archives the open era with an optional note for the next wake. Both need an operator seat.
- Seat: the whole page needs an admin account with a bound operator seat. Other seats get an admin-access notice instead of an empty view.
- Help markers: integrity, era items, archived rows, spans, succession, start and close fields.

### Trust

- Route: `/trust`
- Reads: `trust_leaderboard`, `trust_getScore`, `trust_can`, `lineage_stats`, and `lineage_trace`. Entities can be agents, teams, or organizations.
- Writes: guided `trust_record`, `trust_setRequired`, and `lineage_record`. Each write is reviewed before it reaches the pod. `trust_setRequired` takes a minimum score from 0 to 1.
- Seat: reads follow the door's classification. Writes need an operator seat and review.
- Help markers: score fields, permission checks, lineage chips, and every write field.

### Nature

- Route: `/nature`
- Reads: `nature_status`, `leisure_status`, `tempo_status`, `tempo_receipts`, and `consciousness_status`. Shows the entropy flywheel, cosmic entropy source, leisure wants, tempo windows and receipts, identity, awareness, active intentions, and values.
- Events: live events from the leisure, tempo, consciousness, dream, and nature families appear in a recent activity list. Each row opens its raw payload.
- Writes: operator actions `nature_flick` with a chaos amount from 0.1 to 1000 and `leisure_autoPursue`. Each asks for review and a second click. `leisure_autoPursue` requests the gate's answer and never enables the gate.
- Seat: reads follow the door's classification. The two actions need an operator seat.
- Help markers: each card, fact, field, recent activity, pod host commands, refresh, and action.

### Origins

- Route: `/origins`
- Reads: `vant_boot_status`, `vant_universe_status`, `world_status`, and `vant_succession_info`. Shows boot state and started layers, universe source and default-world fingerprint, the open world session, and the succession record.
- Writes: none. Snapshots, forks, and scenario records stay on the pod host.
- Seat: read-only page. A seat that cannot read a tool sees the refusal or plain notice.
- Help markers: each card and field, raw answers, and refresh.

### Context

- Route: `/context`
- Reads: `context_inspect` for cached prompt context, token count, brain, and layers; `context_layers` for layer names; `vant_get_islands` for the island roster.
- Writes: none on this page. Context builds, refresh, heartbeat controls, and island changes stay in the Tools explorer.
- Seat: a guest token can read `context_inspect` when the door allows it. Layer and island reads need an operator seat and show a guest-seat notice otherwise.
- Help markers: context state, layers, islands, guest notice, and refresh.

## Work

### Work

- Route: `/work`
- Reads: discovers the pod's real `work_*` tools from the door and reads `agent_list` to fill the agent picker.
- Writes: the assign form sends `work_assign` with a task and either an existing agent ID or a new agent name, plus an optional budget. The form has a review step before send and wraps the assignment in a traveler when the bridge offers the carrier. Other `work_` tools open in guided panels with their real schemas and results.
- Seat: assigning work is write-class and needs an admin account with an operator seat. Guests see only read-class work tools the door offers.
- Help markers: the page heading, assign fields, review and confirm, agent picker, and other work actions.

### Chat

- Route: `/chat`
- Reads: `msg_list` returns the latest 50 messages for a channel. Channel names you open are stored as browser-only names. Tenant-scoped channels can refuse with `E_TENANT_CHANNEL`.
- Writes: `msg_send` posts as the dashboard sender. **Tail** polls `msg_list` every 5 seconds while the tab is visible. It is polling, not the SSE stream.
- Seat: reading follows the door's classification. Sending needs an operator seat on this page and shows a plain note otherwise.
- Help markers: channel list, open channel, messages, tail, refresh, input, and send.

### Organizations

- Route: `/organizations`
- Reads: `teams_listOrgs`, `teams_listDepts`, `teams_listTeams`, `teams_listRoles`, `teams_listAssignments`, and `teams_getOrg`. Missing parents stay visible so no record is hidden.
- Writes: guided `teams_*` calls create organizations, departments, teams, roles, and assignments, test permission with `teams_hasPermission`, and load an agent's assignment into the form for changes.
- Seat: the page copy states that organization reads and writes use the pod's `teams_*` tools and need an operator seat. Guests see a gate or a typed refusal.
- Help markers: summary counts, search and filters, each record heading, roles, assignments, detail lookup, and form fields.

### Consensus

- Route: `/consensus`
- Reads: `consensus_list` for topics, `consensus_get` for one ledger, and `consensus_tally` for counts, quorum, pass mark, trust weighting, status, and winner facts.
- Writes: `consensus_create` opens a topic with a name, choices, quorum, optional deadline, optional scope, visibility, and trust weighting. `consensus_vote` casts one vote for one agent ID and choice. The pod enforces visibility, deadline, quorum, identity binding, and one vote per agent.
- Seat: reads follow the door's classification. Create and vote are write-class and need an operator seat. A guest can preview a scoped topic list by entering a member agent ID when the door allows it.
- Help markers: every fact, vote field, create field, visibility, weighting, and tally value.

### Governance

- Route: `/governance`
- Reads: `governance_stats` for totals and `governance_history` for the newest decisions, checks, and notes.
- Writes: guided `governance_decide` with review and confirm. The operator supplies the topic, benefit score, proposal, action, and subject where the tool asks for them.
- Seat: reads follow the door's classification. Recording a decision needs an operator seat.
- Help markers: totals, allowed ratio, history rows, and decide fields.

### Traveler

- Route: `/traveler`
- Reads: `traveler_status` with lineage for a packet, `traveler_list` for packet IDs, and `traveler_audit` for the raw audit record. Lineage renders recorded landings and keeps gaps in place.
- Writes: the browser mints a tr/1 packet locally with WebCrypto and a content address, then sends it through the `relay.travel` bridge. **Create and send** needs an operator seat. The advance tools guide `traveler_carry` and `traveler_hop`; the pod confirms or returns a typed `E_TRAVELER_*` refusal.
- Seat: reads follow the door's classification. Sending a packet and reading the audit record need an operator seat. The page shows the packet format (`tr/1`) and local check result.
- Help markers: mint fields, send, local check, gate notes, packet ID, lineage read, list, audit read, and raw audit.

### Streams

- Route: `/streams`
- Reads: `stream_stats` for queue counts, leases, and watchers; `stream_info`, `stream_list`, and `stream_peek` for one queue name.
- Writes: operator guided actions for `stream_create`, `stream_enqueue`, `stream_poll`, `stream_lease`, `stream_complete`, `stream_fail`, `stream_release`, `stream_delete`, and `stream_watch`. `stream_watch` is one-shot and reports watchers or explains that an MCP call cannot hold a callback.
- Seat: reading and changing queues needs admin access with an operator seat. The pod still gates every read and write.
- Help markers: stats tiles, inspect fields, queue counts, peek, work items, and every action field.

### Sources

- Route: `/sources`
- Reads: `vant_citations_list` for recorded citation sources, `vant_resolution_list` for decision changes on one file, and `vant_citations_format` to check one commit hash.
- Writes: operator writes `vant_citations_add` for a commit source and `vant_resolution_track` for a file change. Each validates fields, opens a confirm step, then sends the write. The page states the write cannot be undone.
- Seat: reading citation sources and decision changes needs an admin account with an operator seat. Operators get the two guided writes.
- Help markers: citation list, verify fields, decision deltas, action fields, review, and confirm.

### Habitats

- Route: `/habitats`
- Reads: `vant_habitat_status`, `vant_habitat_listWorkspaces`, and `vant_habitat_getBoundaries`; the access check calls `vant_habitat_check` without changing policy.
- Writes: the shared habitat action panel guides `vant_habitat_createWorkspace`, `vant_habitat_setWorkspace`, `vant_habitat_addRole`, `vant_habitat_getUserRoles`, `vant_habitat_setPolicy`, `vant_habitat_mintToken`, `vant_habitat_revokeToken`, `vant_habitat_verifyToken`, and `vant_habitat_check`.
- Seat: viewing workspaces and access rules needs admin access with an operator seat. The page also lists the pod host CLI commands for the same work.
- Help markers: workspace cards, boundaries, access check fields, stats, and action fields.

### Rules

- Route: `/rules`
- Reads: `rules_list` for active rules and `rules_evaluate` for a read-only operation check.
- Writes: none. Adding or removing rules stays on the pod host.
- Seat: reads follow the door's classification. The page never changes a rule.
- Help markers: operation field, JSON context field, evaluate button, and rule rows.

### Objects

- Route: `/objects`
- Reads: `object_list` and `object_get` for object definitions, kinds, titles, display hints, and typed ports (`type:target`). Ports can point at agents, tools, files, services, connectors, relays, nodes, other objects, links, or notes.
- Writes: operator `object_define`, `object_attach`, `object_detach`, and `object_delete`. Delete has a two-click confirm and states that ports are removed and other objects stay. Detach removes only the reference.
- Seat: reads follow the door's classification. Changes need an operator seat and still go through the pod's own checks.
- Help markers: every create field, attach field, detach action, remove port, delete confirm, and raw list refresh.

### Resolution

- Route: `/resolution`
- Reads: `resolution_status` for layer status and the ledger, `vant_citations_list` for recorded sources, and `vant_citations_format` to verify one commit hash.
- Writes: the shared SourceActions panel guides `vant_citations_add` and `vant_resolution_track` behind an operator seat, review, and confirm.
- Seat: reads follow the door's classification. The page notes the ledger views are read-only except the operator actions.
- Help markers: layer rows, resolution records, citation list, commit hash field, and write fields.

### Settlements

- Route: `/settlements`
- Reads: local settlement claims and summary counts, plus `escrow_status` for budgets, holds, approvals, quotas, workspace pools, and today's spend window.
- Writes: the shared escrow action panel guides `escrow_create`, `escrow_hold`, `escrow_release`, and `escrow_status` behind an operator seat and review or confirm.
- Seat: reads follow the door's classification. Escrow changes need an operator seat.
- Help markers: summary cards, claim cards, escrow rows, refresh, and action fields.

### Workbench

- Route: `/workbench`
- Reads: work tasks from `work:assigned` and `work:refused` rows in `vant_audit_list`; the roster from `agent_list`; branch state from `vant_branch_is_dirty`, `vant_branch_changed_brains`, and `vant_list_branches`; sync state from `vant_sync_status`. Live session events come from the frame stream and match by work or task ID.
- Views: task tree, task detail, agent seat, run log, refusal log, session events, artifacts, changed brain files, branch card, PR card, delivery status, and sync providers. The PR card stays unavailable because the pod has no PR tool.
- Writes: `work_assign` sends one work order after human review. Assignment needs an operator seat.
- Seat: a guest seat sees the read cards the pod allows. Assignment, working tree, changed brain files, and other operator reads say when they need an operator seat.
- Help markers: each card, refresh, task detail fields, run log, refusal log, live session events, and assign gate.

## Ops

### Status

- Route: `/status`
- Checks: **This app**, **Site connection** from `/api/breakers`, **Pod health** from `/api/health`, and **Pod actions** from `/api/mcp/tools`. A row turns green only when its check passes; a red row names the failure or refusal. When the site serves the dashboard without its API, a red row says the site has no API instead of blaming the pod.
- Operator cards: coverage status and a safety check card fed by `security_pipeline_report`. The scan splits entry points and helpers, lists unwired modules, and counts operator exemptions from `security.pipelineAllow`.
- Writes: none. The page only reads live checks.
- Seat: the page is public and opens signed out; every seat and signed-out visitor sees the four live checks. The coverage card and safety scan need an operator seat.
- Help markers: page heading, each check row, coverage, and safety scan counts.

### Settings

- Route: `/settings`
- Pod access: shows the active seat for this property (server-bound guest seat, operator seat, or tab-only guest token), lets you paste a guest token, bind an operator seat with `vopcap_`, and clear a tab token with confirm.
- Connection: direct pod address verified against `/health` and `/mcp/tools`; relay use toggle; relay endpoint verified against `/api/r/capabilities` and `r/2` with encryption; ordered relay hop list with move and remove; site relay posture read-only.
- Display: theme (light, dark, system), help markers, help and tours (replay tour and reset the remembered category and page), dashboard display settings for admin with operator seat, and signed-out page content (HTML and Markdown) for admin.
- Profile and keys: encryption key fingerprint and remove (confirm, does not change the pod key), encrypted profile export and import, device copy seal and restore, passkey bind and unlock, forget device copy (confirm).
- Session: sign out of the account session or forget the tab token, both with confirm.
- Seat: all seats can manage their own display, address, route, and profile. Dashboard display and signed-out page content need an admin account and operator seat.
- Help markers: each Settings card, its key fields and actions, and confirm copy.

### Guests

- Route: `/guests`
- Reads: `guest_list` returns every guest the pod knows, including revoked and expired entries, with public fields only and never token secrets.
- Writes: `guest_issue` creates a guest with name, role (observer, human, agent), trust level, optional scope, optional tool allowlist, and optional expiry. The raw `vguest_` token is shown once. `guest_revoke` has a two-click confirm; the denylist takes effect in every process and cannot be undone.
- Seat: guest management needs an admin account with an active operator seat. Other seats see a notice and the host CLI commands.
- Help markers: role, trust, scope, expiry, status, revocation confirm, issue fields, and list refresh.

### Users

- Route: `/users`
- Reads: `/api/users` returns the dashboard account roster with email hash, role, status, and created time. The page never shows the email address.
- Writes: `/api/users/set-status` disables or enables an account after confirm. Disabling blocks sign-in and ends sessions until an admin enables it. Self-disable is refused with `E_SELF_DISABLE`; disabling the pinned admin is refused with `E_ADMIN_PROTECTED`.
- Seat: only a dashboard admin account can see or change accounts. Viewers get a 403 notice. The first verified account bootstraps as admin unless `BOLETE_ADMIN_ACCOUNT` pins one.
- Help markers: role meaning, email hash, status, created date, disable and enable confirms, and refresh.

### Pairing

- Route: `/pairing`
- Reads: the door tool list to find `pairing_voucher_generate` and `pairing_voucher_redeem`. The page works with a voucher code deep link at `/pairing?code=vhpair-...`.
- Writes: `pairing_voucher_generate` mints a one-time voucher code shown once (admin and operator seat only). `pairing_voucher_redeem` consumes the code once and returns a guest token and, when enabled, a channel key. Using the token replaces the token in this tab. The code expires after 24 hours and the pod stores only its hash.
- Seat: generate and redeem controls show only with an active operator seat. Other seats see a notice and can use `vant guest pair --code` on the host.
- Help markers: the page intro, voucher create, copy, open redeem, hide, redeem field, redeem action, and token use.

### Budgets

- Route: `/budgets`
- Reads: `escrow_status` for budgets, holds, approvals, quotas, workspace pools, and today's spend and daily cap. A workspace pool shows spent, limit, and available amounts.
- Writes: the shared escrow action panel guides `escrow_create`, `escrow_hold`, `escrow_release`, and `escrow_status` behind an operator seat and confirm.
- Seat: reads follow the door's classification. Escrow changes need an operator seat.
- Help markers: every count tile, daily window, budget table, holds, pools, approvals, quotas, and action fields.

### Config

- Route: `/config`
- Reads: a fixed allowlist of non-secret settings through `vant_config_get`, including server ports, MCP auth posture, log level, storage backend, max agents, skills market, message encryption, daily budget, and task budget. Secret values and relay keys are never included.
- Writes: none. The page states that changes stay on the pod host with `vant config set <key> <value>`. `vant_config_set` is not on the operator allowlist.
- Seat: a guest can read only if the door classifies `vant_config_get` as read; otherwise the page shows the operator gate. An operator seat can read the same safe key set only.
- Help markers: the page heading, safe settings heading, refresh, each setting label, and the write note.

### Audit

- Route: `/audit`
- App audit inbox: admin-only `/api/audit` for this site's own sign-in and connection events over the last two weeks. Search, filter by kind, and choose 50, 100, or 200 returned events.
- Edge breakers: `/api/breakers` per property. A breaker opens after five failures in a row for 15 seconds and allows a half-open probe.
- Browser action trail: operator-only local list of up to 50 tool calls made from this browser (tool name, time, and outcome code), with Refresh and Clear trail. It never holds arguments or results and does not change the pod ledger.
- Pod audit ledger: `vant_audit_list` with search, action filter, limit, saved filters per property and seat in browser storage, and CSV or JSON export of the shown rows. Export runs in the browser and adds no data.
- More audit actions: operator-guided tools discovered from the pod's audit family.
- Seat: the app inbox needs a dashboard admin account. The browser action trail needs an operator seat. The pod ledger and extra actions follow the door's classification; operator seats get the full action view.
- Help markers: app inbox, breakers, browser action trail, pod ledger counts, search, action filter, saved filters, export, each row field, and raw entries.

### Carriers

- Route: `/carriers`
- Reads: `carrier_lane_list` for lanes, `traveler_list` for packets, `traveler_stamp` for a pointer raster, `traveler_status` for packet history, and `traveler_audit` for an audit record when the seat allows it.
- Share preview: pick a carrier lane or custom plate, enter a 64-character packet address, and provide GDScript source or base64 bytes for lanes that need them. **Build share preview** calls `carrier_encode` and shows the refusals with their typed codes. The lane carries the content and does not run it.
- Writes: the browser writes nothing to the pod. Custom plate writes stay on the pod host with `carrier_plate_define`.
- Seat: read surfaces follow the door's classification. `traveler_audit` needs an operator seat, and unavailable lanes are disabled.
- Help markers: every section, lane row, stamp action, packet history actions, lane picker, packet address, payload fields, and share preview button.

### Connect (Onboarding)

- Route: `/onboarding`
- Works signed out. Three steps: **Connect to your pod**, **Add a guest token**, and **Open your board**.
- Connection step: check this site's bridge with `/health` and `/mcp/tools`, or save a direct pod address such as `http://localhost:3457` after the same two checks pass. Direct address is stored as a browser preference. The page shows `vant mcp` and `vant guest issue --name dashboard` commands with copy buttons.
- Token step: paste a `vguest_` token. A signed-in account saves it on the server; a signed-out visitor keeps it in this tab's session storage. Links point to Pairing and operator-seat help.
- Seat: no seat is needed to open the page. Write-like actions here are only local preferences and session binding.
- Help markers: the page heading, step titles, copy command, connection tabs and fields, token field and save action, setup progress, and the board step.

### Security

- Route: `/security`
- Reads: safety checks from `security_pipeline_report`, guest access from `guest_list`, recent security events from `vant_audit_list`, nodes from `nodes_list`, mesh peers from `agora_nodes`, and access posture from `vant_sandbox_status`, `vant_framework_status`, `vant_sudo_listTasks`, `vant_sudo_getScopes`, `vant_sudo_getLayerStatus`, and `vant_habitat_status`.
- Writes: guided sudo actions. Read-only checks are `vant_sudo_can`, `vant_sudo_getTask`, and `vant_sudo_suggest`. Reviewed writes are `vant_sudo_createTask`, `vant_sudo_grant`, `vant_sudo_revoke`, and `vant_sudo_escalate`.
- Seat: most cards are admin-only reads and show a refusal to a guest. Sudo actions and access posture need an operator seat.
- Help markers: each card, count, unwired list, exemption count, sandbox field, sudo field, and every action field.

### Schedules

- Route: `/schedules`
- Reads: `cron_list` for timers held by the running pod process, with status, interval, brain binding, run counts, next run, lease holder, and capabilities.
- Writes: `cron_schedule` creates a log-only timer with a name up to 100 characters, an interval from 1000 to 86400000 ms, and an enabled flag. `cron_run` runs one now. `cron_cancel` has a confirm and warns that the pod keeps no history for a cancelled timer.
- Seat: reading schedules is an admin action and needs an operator seat, as do run, create, and cancel. For durable jobs or real commands, use the pod host CLI or a real crontab entry.
- Help markers: timer list, every field, confirm, and housekeeping note.

### VAF

- Route: `/vaf`
- Reads: `vant_vaf_status` for current input-validation limits, blocked files, and live check counters.
- Writes: none. Changes stay on the pod host.
- Seat: read-only page; a seat without the read sees an explicit notice.
- Help markers: limits, blocked files, counters, and refresh.

### QoS

- Route: `/qos`
- Reads: QoS status for active operations, whether the pod can proceed, circuit breaker state, max input size, and current limits.
- Writes: none. Changes stay on the pod host.
- Seat: read-only page; a seat without the read sees a no-status notice.
- Help markers: each limit, breaker state, and refresh.

### Runtime

- Route: `/runtime`
- Reads: `compute_status` for runtime status, cartridges, connectors, and available runtimes; `compute_list` for offered functions.
- Writes: none. Running code needs sudo authority and stays on the pod host.
- Seat: read-only page; a seat without the read sees the refusal or host CLI notice.
- Help markers: status, connectors, functions, and refresh.

### RLS

- Route: `/rls`
- Reads: `vant_habitat_status`, `vant_habitat_listWorkspaces`, `vant_habitat_getBoundaries`, `vant_habitat_agentContext`, and `vant_habitat_can`. Shows the workspace registry, boundary rows, agent provisioning lookup, and an explicit access check that changes nothing.
- Writes: the shared habitat action panel guides workspace, role, policy, token, and check tools when the seat offers them.
- Seat: row-level security tools follow the door's classification. The page names the fail-closed posture and shows the host CLI for seats that cannot use the tools.
- Help markers: every workspace field, boundaries, agent lookup, access check field, and action field.

### Tools

- Route: `/tools`
- Reads: the pod's full tool catalog from `/api/mcp/tools`, grouped by family. Shows risk labels, family counts, favorites, recent runs, expand and collapse, and family jump links. A hash link such as `/tools#vant_remote_addProvider` opens and highlights one tool.
- Writes: each tool opens in the shared ToolCall panel with its real argument fields and result or typed refusal. Write tools ask for review and confirm. Recent runs and favorites stay in browser storage.
- Seat: only an operator seat sees the list or controls. The door still decides whether the operator seat may run a given tool.
- Help markers: the page intro, search filter, counts, seat allowlist note, seat counts, family jump, favorites, recent runs, and the shared tool panel (risk label, arguments, review, confirm, and result).

### Connections

- Route: `/connections`
- Reads: `vant_remote_listProviders`, `vant_connector_list`, and `vant_sync_status`. Shows remote providers, connectors, and sync status with provider count.
- Compliance evidence: `GET /api/compliance` lists the installed declarative packs from `compliance-packs/` and the `vant-adapters/1` adapter capabilities. `GET /api/compliance/export?pack=<id>` runs the pack's allow-listed read-only evidence queries with the active pod seat and returns a digest-stamped export. A pack never enforces policy, and an export is self-attested, not a compliance certificate.
- Writes: none on this page. Connection and sync writes stay in the Tools explorer with review and confirm. Evidence export is read-only and never changes policy.
- Seat: read-only page for an operator seat; non-operator seats see a gate or notice. Evidence export needs an admin account with an operator seat. Writes named here need an operator seat on Tools.
- Help markers: the page heading, each section heading, each read card, guest seat note, empty state, refresh, the compliance card, the export button, the export result, and the writes note.

### Files

- Route: `/files`
- Reads: `vant_storage_list` and `vant_storage_read` under `models/`; `vant_tmp_list` and `vant_tmp_get` for the shared tmp handoff.
- Writes: `vant_tmp_put`, `vant_tmp_delete`, and `vant_tmp_clear` use review and confirmation. Delete and clear warn that the action cannot be undone. Storage writes and cache tools stay on `/tools`.
- Seat: the page is operator-only. A non-operator guest cannot list, read, put, delete, or clear. The `showPrivateModels` dashboard display setting controls whether private model paths are visible here; the pod still gates storage and tmp access.
- Help markers: storage dir, storage file, private path note, tmp spaces, file fields, write forms, review, and confirm.

## Adding a module or help copy

Use this checklist when you add a module or change a control that needs help copy:

1. Add the module folder under `web/dashboard/src/modules/` and one row in `web/dashboard/src/frame/registry.ts` with a lazy `load` import and a unique route.
2. Add a section for the module on this page with the heading anchor that `web/dashboard/src/frame/module-docs.ts` uses. Most anchors match the module id; `work` and `onboarding` use overrides. `web/dashboard/test/module-docs.test.ts` pins one docs link per module.
3. Use the shared `Help` component from `../../frame/Tooltip` on page headings, fields, filters, cards, actions, and review steps where the meaning is not obvious. Keep the text plain and short. Explain what the control does, what it sends, and what the answer or refusal means. Use no en or em dashes.
4. Pass a `detail` string to every shared `Modal` confirmation. The detail explains the effect and what cannot be undone.
5. Classify every door tool the module calls in `labs/dashboard-coverage.json`, then run `node scripts/gen-dashboard-tool-map.js` to refresh the [tool coverage map](/vant/dashboard/tool-map). Add the module route and behavior to this page.
6. Run `npm --prefix web/dashboard run typecheck`, `npm --prefix web/dashboard run test`, `npm run lint:coverage`, and `npm run lint:dashboard-issues`. The help pin is `web/dashboard/test/help-coverage.test.ts`; the docs link pin is `web/dashboard/test/module-docs.test.ts`.
