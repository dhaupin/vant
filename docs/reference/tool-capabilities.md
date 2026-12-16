---
version: 0.8.6
permalink: /reference/tool-capabilities
layout: default
title: Tool capability contract
description: Every MCP tool with its door class, its guest verdict and the delegation capability it needs, generated from the live registry.
nav_order: 122
---

# Tool capability contract

Tool count: 378 (registry: 378). Generated: 2026-12-16.

Three questions per tool, each answered by the function the runtime asks:

| Column | Source | Meaning |
|---|---|---|
| Door class | `lib/mcp.js` `_isMcpWriteMethod()` | `write` runs under the PRIVATE pipeline (capability gate, escrow). `read` runs under PUBLIC. |
| Guest verdict | `lib/guests.js` `classifyTool()` | `admin` is refused at the door. `write` needs `canWrite`. `read` is open to an observer. |
| Delegation capability | `lib/delegation.js` `capabilityFor()` | The capability a delegated task needs before a deputy may run it. |

## Registry

| Tool | Door class | Guest verdict | Delegation capability |
|---|---|---|---|
| `agent_get` | read | admin | `canExecute` |
| `agent_kill` | write | write | `canExecute` |
| `agent_list` | read | read | `canExecute` |
| `agent_proto_list` | read | read | `canExecute` |
| `agent_proto_load` | read | read | `canExecute` |
| `agent_spawn` | write | write | `canSpawn` |
| `agora_nodes` | write | write | `canExecute` |
| `agora_pull` | write | write | `canExecute` |
| `agora_push` | write | write | `canExecute` |
| `agora_sync_status` | write | read | `canExecute` |
| `agora_vote` | write | write | `canExecute` |
| `auth_create` | write | admin | `canExecute` |
| `auth_require` | write | write | `canExecute` |
| `auth_verify` | read | read | `canExecute` |
| `brain_attend` | write | write | `canExecute` |
| `brain_connections` | write | write | `canExecute` |
| `brain_corpus` | write | write | `canExecute` |
| `brain_current` | write | write | `canExecute` |
| `brain_discover` | write | write | `canExecute` |
| `brain_evolution_end` | write | write | `canExecute` |
| `brain_evolution_history` | write | write | `canExecute` |
| `brain_evolution_insight` | write | write | `canExecute` |
| `brain_evolution_start` | write | write | `canExecute` |
| `brain_evolution_status` | read | read | `canExecute` |
| `brain_geo_brains` | write | write | `canExecute` |
| `brain_geo_list` | read | read | `canExecute` |
| `brain_geo_load` | read | read | `canExecute` |
| `brain_geo_store` | write | write | `canExecute` |
| `brain_link` | write | write | `canExecute` |
| `brain_list` | read | read | `canExecute` |
| `brain_load` | read | read | `canRead` |
| `brain_migration_status` | read | read | `canExecute` |
| `brain_push` | write | write | `canExecute` |
| `brain_read` | read | read | `canRead` |
| `brain_remove` | write | write | `canExecute` |
| `brain_save` | write | write | `canWrite` |
| `brain_share` | write | write | `canExecute` |
| `brain_stack` | write | write | `canExecute` |
| `brain_state` | read | read | `canExecute` |
| `brain_switch` | write | write | `canExecute` |
| `brain_synapses` | write | write | `canExecute` |
| `brain_write` | write | write | `canExecute` |
| `carrier_decode` | write | write | `canExecute` |
| `carrier_encode` | write | write | `canExecute` |
| `carrier_lane_list` | read | read | `canExecute` |
| `carrier_plate_define` | write | write | `canExecute` |
| `carriers_list` | read | read | `canExecute` |
| `compute_eval` | write | write | `canExecute` |
| `compute_invoke` | write | write | `canExecute` |
| `compute_list` | read | read | `canExecute` |
| `compute_status` | read | read | `canExecute` |
| `consciousness_status` | read | read | `canExecute` |
| `consensus_create` | write | write | `canExecute` |
| `consensus_get` | read | read | `canExecute` |
| `consensus_list` | read | read | `canExecute` |
| `consensus_tally` | write | write | `canExecute` |
| `consensus_vote` | write | write | `canExecute` |
| `context_build` | write | write | `canExecute` |
| `context_cache` | write | write | `canExecute` |
| `context_heartbeat` | write | write | `canExecute` |
| `context_inspect` | read | read | `canExecute` |
| `context_layers` | write | write | `canExecute` |
| `context_refresh` | write | write | `canExecute` |
| `cron_cancel` | write | write | `canExecute` |
| `cron_list` | read | read | `canExecute` |
| `cron_run` | write | write | `canExecute` |
| `cron_schedule` | write | write | `canExecute` |
| `era_close` | write | write | `canExecute` |
| `era_current` | write | write | `canExecute` |
| `era_list` | read | read | `canExecute` |
| `era_log` | write | write | `canExecute` |
| `era_start` | write | write | `canExecute` |
| `era_trace` | write | write | `canExecute` |
| `escrow_canSpend` | write | write | `canExecute` |
| `escrow_create` | write | write | `canExecute` |
| `escrow_getWorkspacePool` | write | write | `canExecute` |
| `escrow_hold` | write | write | `canExecute` |
| `escrow_listWorkspacePools` | write | write | `canExecute` |
| `escrow_release` | write | write | `canExecute` |
| `escrow_setWorkspaceBudget` | write | write | `canExecute` |
| `escrow_setWorkspaceMemberLimit` | write | write | `canExecute` |
| `escrow_status` | read | read | `canExecute` |
| `escrow_workspaceCanSpend` | write | write | `canExecute` |
| `escrow_workspaceRecordSpend` | write | write | `canExecute` |
| `event_sink_enable` | write | write | `canExecute` |
| `event_sink_stats` | write | write | `canExecute` |
| `event_tail` | write | write | `canExecute` |
| `forum_castVote` | write | write | `canExecute` |
| `forum_decisions` | write | write | `canExecute` |
| `forum_enter` | write | write | `canExecute` |
| `forum_list` | read | read | `canExecute` |
| `forum_message` | write | write | `canExecute` |
| `forum_publish` | write | write | `canExecute` |
| `forum_status` | read | read | `canExecute` |
| `forum_thread_links` | write | write | `canExecute` |
| `forum_vote` | write | write | `canExecute` |
| `governance_decide` | write | write | `canExecute` |
| `governance_history` | write | write | `canExecute` |
| `governance_isAllowed` | write | write | `canExecute` |
| `governance_stats` | write | write | `canExecute` |
| `guest_issue` | write | admin | `canExecute` |
| `guest_list` | read | admin | `canExecute` |
| `guest_revoke` | write | admin | `canExecute` |
| `islands_canAccess` | write | write | `canExecute` |
| `leisure_autoPursue` | write | admin | `canExecute` |
| `leisure_status` | read | read | `canExecute` |
| `lineage_record` | write | write | `canExecute` |
| `lineage_stats` | write | write | `canExecute` |
| `lineage_trace` | write | write | `canExecute` |
| `market_bid` | write | write | `canExecute` |
| `market_cancelTrade` | write | write | `canExecute` |
| `market_get` | read | read | `canExecute` |
| `market_getBids` | write | write | `canExecute` |
| `market_getTrade` | write | write | `canExecute` |
| `market_list` | write | read | `canExecute` |
| `market_search` | read | read | `canExecute` |
| `market_skill_buy` | write | write | `canExecute` |
| `market_skill_deliver` | write | write | `canExecute` |
| `market_skill_gate` | write | read | `canExecute` |
| `market_skill_list` | read | write | `canExecute` |
| `market_skill_settle` | write | write | `canExecute` |
| `market_skill_status` | read | read | `canExecute` |
| `market_skill_sweep` | write | write | `canExecute` |
| `market_stats` | write | write | `canExecute` |
| `market_trade` | write | write | `canExecute` |
| `msg_list` | read | read | `canExecute` |
| `msg_send` | write | write | `canExecute` |
| `msg_subscribe` | write | write | `canExecute` |
| `nature_flick` | write | admin | `canExecute` |
| `nature_status` | read | read | `canExecute` |
| `nodes_list` | read | read | `canExecute` |
| `object_attach` | write | admin | `canExecute` |
| `object_define` | write | admin | `canExecute` |
| `object_delete` | write | admin | `canExecute` |
| `object_detach` | write | admin | `canExecute` |
| `object_get` | read | read | `canExecute` |
| `object_list` | read | read | `canExecute` |
| `pairing_voucher_generate` | write | write | `canExecute` |
| `pairing_voucher_redeem` | write | write | `canExecute` |
| `qos_canProceed` | write | write | `canExecute` |
| `qos_checkQuota` | write | write | `canExecute` |
| `qos_recordFailure` | write | write | `canExecute` |
| `qos_status` | read | read | `canExecute` |
| `qos_withTimeout` | write | write | `canExecute` |
| `recursion_batch` | write | write | `canExecute` |
| `recursion_lookup` | write | write | `canExecute` |
| `recursion_register` | write | write | `canExecute` |
| `recursion_retry` | write | write | `canExecute` |
| `recursion_traverse` | write | write | `canExecute` |
| `relay_ride` | write | write | `canExecute` |
| `relay_status` | read | read | `canExecute` |
| `resolution_status` | read | read | `canExecute` |
| `rules_evaluate` | write | write | `canExecute` |
| `rules_list` | read | read | `canExecute` |
| `security_pipeline_report` | write | write | `canExecute` |
| `settlements_list` | read | read | `canExecute` |
| `skill_proto_list` | read | read | `canExecute` |
| `skill_proto_load` | read | read | `canExecute` |
| `stream_complete` | write | write | `canExecute` |
| `stream_create` | write | write | `canExecute` |
| `stream_delete` | write | write | `canExecute` |
| `stream_enqueue` | write | write | `canExecute` |
| `stream_fail` | write | write | `canExecute` |
| `stream_info` | read | read | `canExecute` |
| `stream_lease` | write | write | `canExecute` |
| `stream_list` | read | read | `canExecute` |
| `stream_peek` | read | read | `canExecute` |
| `stream_poll` | write | write | `canExecute` |
| `stream_release` | write | write | `canExecute` |
| `stream_stats` | write | write | `canExecute` |
| `stream_watch` | write | write | `canExecute` |
| `sudo_can` | write | write | `canExecute` |
| `sudo_escalate` | write | admin | `canExecute` |
| `sudo_grant` | write | admin | `canExecute` |
| `sudo_listTasks` | write | write | `canExecute` |
| `sudo_revoke` | write | admin | `canExecute` |
| `teams_assign` | write | admin | `canExecute` |
| `teams_createDept` | write | admin | `canExecute` |
| `teams_createOrg` | write | admin | `canExecute` |
| `teams_createRole` | write | admin | `canExecute` |
| `teams_createTeam` | write | admin | `canExecute` |
| `teams_getOrg` | write | write | `canExecute` |
| `teams_hasPermission` | write | write | `canExecute` |
| `teams_listAssignments` | write | admin | `canExecute` |
| `teams_listDepts` | write | write | `canExecute` |
| `teams_listOrgs` | write | write | `canExecute` |
| `teams_listRoles` | write | admin | `canExecute` |
| `teams_listTeams` | write | write | `canExecute` |
| `tempo_receipts` | write | read | `canExecute` |
| `tempo_status` | read | read | `canExecute` |
| `traveler_audit` | write | write | `canExecute` |
| `traveler_carry` | write | admin | `canExecute` |
| `traveler_fetch` | read | read | `canExecute` |
| `traveler_hop` | write | admin | `canExecute` |
| `traveler_list` | read | read | `canExecute` |
| `traveler_open` | write | write | `canExecute` |
| `traveler_replay` | read | read | `canExecute` |
| `traveler_stamp` | write | write | `canExecute` |
| `traveler_status` | read | read | `canExecute` |
| `trust_can` | write | write | `canExecute` |
| `trust_getScore` | write | write | `canExecute` |
| `trust_leaderboard` | write | write | `canExecute` |
| `trust_record` | write | admin | `canExecute` |
| `trust_setRequired` | write | admin | `canExecute` |
| `vant_agents_broadcast` | write | write | `canExecute` |
| `vant_agents_delegate_mcp` | write | write | `canExecute` |
| `vant_audit_list` | read | read | `canExecute` |
| `vant_audit_log` | write | write | `canExecute` |
| `vant_boot_init` | write | write | `canExecute` |
| `vant_boot_layers` | write | write | `canExecute` |
| `vant_boot_reset` | write | write | `canExecute` |
| `vant_boot_status` | write | read | `canExecute` |
| `vant_brain_backup` | write | write | `canExecute` |
| `vant_brain_backups` | write | write | `canExecute` |
| `vant_brain_clear` | write | write | `canExecute` |
| `vant_brain_clear_dropbox` | write | write | `canExecute` |
| `vant_brain_clear_handlers` | write | write | `canExecute` |
| `vant_brain_delete_file` | write | write | `canExecute` |
| `vant_brain_drop_file` | write | write | `canExecute` |
| `vant_brain_get_file` | write | write | `canExecute` |
| `vant_brain_handlers` | write | write | `canExecute` |
| `vant_brain_list_files` | write | write | `canExecute` |
| `vant_brain_my_drop` | write | write | `canExecute` |
| `vant_brain_my_get` | read | read | `canExecute` |
| `vant_brain_my_list` | read | read | `canExecute` |
| `vant_brain_my_stuff` | write | write | `canExecute` |
| `vant_brain_restore` | write | write | `canExecute` |
| `vant_brain_stash` | write | write | `canExecute` |
| `vant_brain_update_my_stuff` | write | write | `canExecute` |
| `vant_brain_your_stuff` | write | write | `canExecute` |
| `vant_branch_auto` | write | write | `canExecute` |
| `vant_branch_changed_brains` | write | write | `canExecute` |
| `vant_branch_is_dirty` | write | write | `canExecute` |
| `vant_bulk_create_islands` | write | write | `canExecute` |
| `vant_call` | write | write | `canExecute` |
| `vant_citations_add` | write | write | `canExecute` |
| `vant_citations_format` | write | write | `canExecute` |
| `vant_citations_list` | read | read | `canExecute` |
| `vant_commit` | write | write | `canExecute` |
| `vant_compute_eval` | write | write | `canExecute` |
| `vant_compute_invoke` | write | write | `canExecute` |
| `vant_compute_status` | read | read | `canExecute` |
| `vant_config_get` | read | read | `canExecute` |
| `vant_config_set` | write | write | `canExecute` |
| `vant_connector_connect` | write | write | `canExecute` |
| `vant_connector_list` | read | read | `canExecute` |
| `vant_create_branch` | write | write | `canExecute` |
| `vant_create_island` | write | write | `canExecute` |
| `vant_delete_island` | write | write | `canExecute` |
| `vant_disable_island` | write | write | `canExecute` |
| `vant_embed` | write | write | `canExecute` |
| `vant_embed_similarity` | write | write | `canExecute` |
| `vant_enable_island` | write | write | `canExecute` |
| `vant_export_islands` | write | write | `canExecute` |
| `vant_find_islands_by_trigger` | write | write | `canExecute` |
| `vant_framework_status` | read | read | `canExecute` |
| `vant_geometry_init` | write | write | `canExecute` |
| `vant_geometry_knows` | write | write | `canExecute` |
| `vant_geometry_recall` | write | write | `canExecute` |
| `vant_geometry_remember` | write | write | `canExecute` |
| `vant_get_island` | write | write | `canExecute` |
| `vant_get_islands` | write | write | `canExecute` |
| `vant_get_memory` | write | write | `canExecute` |
| `vant_habitat_addRole` | write | admin | `canExecute` |
| `vant_habitat_agentContext` | write | write | `canExecute` |
| `vant_habitat_can` | write | write | `canExecute` |
| `vant_habitat_check` | write | write | `canExecute` |
| `vant_habitat_createWorkspace` | write | admin | `canExecute` |
| `vant_habitat_getBoundaries` | write | write | `canExecute` |
| `vant_habitat_getUserRoles` | write | write | `canExecute` |
| `vant_habitat_listWorkspaces` | write | write | `canExecute` |
| `vant_habitat_mintToken` | write | admin | `canExecute` |
| `vant_habitat_revokeToken` | write | admin | `canExecute` |
| `vant_habitat_setPolicy` | write | admin | `canExecute` |
| `vant_habitat_setWorkspace` | write | admin | `canExecute` |
| `vant_habitat_status` | read | read | `canExecute` |
| `vant_habitat_verifyToken` | write | write | `canExecute` |
| `vant_health` | read | read | `canExecute` |
| `vant_help` | write | write | `canExecute` |
| `vant_island_status` | read | read | `canExecute` |
| `vant_list_branches` | write | write | `canExecute` |
| `vant_load_island` | write | write | `canExecute` |
| `vant_lock` | write | admin | `canExecute` |
| `vant_memory_address` | write | write | `canExecute` |
| `vant_memory_clear` | write | write | `canExecute` |
| `vant_memory_learn` | write | write | `canExecute` |
| `vant_memory_locate` | write | write | `canExecute` |
| `vant_memory_query` | write | write | `canExecute` |
| `vant_memory_recall` | write | write | `canExecute` |
| `vant_memory_state` | write | write | `canExecute` |
| `vant_memory_stats` | write | write | `canExecute` |
| `vant_network_fetch` | read | write | `canExecute` |
| `vant_network_fetchJson` | write | write | `canExecute` |
| `vant_network_online` | write | write | `canExecute` |
| `vant_remote_addProvider` | write | write | `canExecute` |
| `vant_remote_call` | write | write | `canExecute` |
| `vant_remote_listProviders` | write | write | `canExecute` |
| `vant_remote_removeProvider` | write | write | `canExecute` |
| `vant_rerank` | write | write | `canExecute` |
| `vant_resolution_list` | read | read | `canExecute` |
| `vant_resolution_track` | write | write | `canExecute` |
| `vant_sandbox_status` | read | read | `canExecute` |
| `vant_scenario_crew` | write | admin | `canExecute` |
| `vant_scenario_status` | read | read | `canExecute` |
| `vant_scenario_task` | write | write | `canExecute` |
| `vant_search` | read | read | `canRead` |
| `vant_search_hybrid` | write | write | `canRead` |
| `vant_search_hyde` | write | write | `canRead` |
| `vant_search_multiquery` | write | write | `canRead` |
| `vant_search_semantic` | write | write | `canRead` |
| `vant_set_memory` | write | write | `canExecute` |
| `vant_shell_capture` | write | write | `canExecute` |
| `vant_shell_exec` | write | write | `canExecute` |
| `vant_shell_spawn` | write | write | `canExecute` |
| `vant_stego_decode` | write | write | `canExecute` |
| `vant_stego_encode` | write | write | `canExecute` |
| `vant_storage_cp` | write | write | `canExecute` |
| `vant_storage_exists` | write | write | `canExecute` |
| `vant_storage_list` | read | read | `canExecute` |
| `vant_storage_listRecursive` | write | write | `canExecute` |
| `vant_storage_mkdir` | write | write | `canExecute` |
| `vant_storage_read` | read | read | `canExecute` |
| `vant_storage_rm` | write | write | `canExecute` |
| `vant_storage_write` | write | write | `canExecute` |
| `vant_succession_info` | read | read | `canExecute` |
| `vant_sudo_can` | write | write | `canExecute` |
| `vant_sudo_createTask` | write | admin | `canExecute` |
| `vant_sudo_escalate` | write | admin | `canExecute` |
| `vant_sudo_getLayerStatus` | write | write | `canExecute` |
| `vant_sudo_getScopes` | write | write | `canExecute` |
| `vant_sudo_getTask` | write | write | `canExecute` |
| `vant_sudo_grant` | write | admin | `canExecute` |
| `vant_sudo_listTasks` | write | write | `canExecute` |
| `vant_sudo_revoke` | write | admin | `canExecute` |
| `vant_sudo_suggest` | write | write | `canExecute` |
| `vant_switch_branch` | write | write | `canExecute` |
| `vant_sync` | write | write | `canExecute` |
| `vant_sync_pullAny` | write | write | `canExecute` |
| `vant_sync_pushAll` | write | write | `canExecute` |
| `vant_sync_rebase` | write | write | `canExecute` |
| `vant_sync_status` | write | read | `canExecute` |
| `vant_tmp_cacheClear` | write | write | `canExecute` |
| `vant_tmp_cacheGet` | write | write | `canExecute` |
| `vant_tmp_cacheSet` | write | write | `canExecute` |
| `vant_tmp_dropboxClear` | write | write | `canExecute` |
| `vant_tmp_dropboxDelete` | write | write | `canExecute` |
| `vant_tmp_dropboxGet` | write | write | `canExecute` |
| `vant_tmp_dropboxList` | write | write | `canExecute` |
| `vant_tmp_dropboxPut` | write | write | `canExecute` |
| `vant_tmp_get` | read | read | `canExecute` |
| `vant_tmp_list` | read | read | `canExecute` |
| `vant_tmp_myStuffDelete` | write | write | `canExecute` |
| `vant_tmp_myStuffGet` | write | write | `canExecute` |
| `vant_tmp_myStuffList` | write | write | `canExecute` |
| `vant_tmp_myStuffPut` | write | write | `canExecute` |
| `vant_tmp_put` | write | write | `canExecute` |
| `vant_tmp_yourStuffDelete` | write | write | `canExecute` |
| `vant_tmp_yourStuffGet` | write | write | `canExecute` |
| `vant_tmp_yourStuffList` | write | write | `canExecute` |
| `vant_tmp_yourStuffPut` | write | write | `canExecute` |
| `vant_universe_diff` | write | write | `canExecute` |
| `vant_universe_fork` | write | write | `canExecute` |
| `vant_universe_record` | write | write | `canExecute` |
| `vant_universe_resume` | write | write | `canExecute` |
| `vant_universe_snapshot` | write | write | `canExecute` |
| `vant_universe_status` | read | read | `canExecute` |
| `vant_update_island_triggers` | write | write | `canExecute` |
| `vant_vaf_status` | read | read | `canExecute` |
| `work_assign` | write | write | `canSpawn` |
| `world_act` | write | write | `canExecute` |
| `world_connect` | write | write | `canExecute` |
| `world_coord` | write | write | `canExecute` |
| `world_events` | write | write | `canExecute` |
| `world_observe` | write | write | `canExecute` |
| `world_see` | write | write | `canExecute` |
| `world_status` | read | read | `canExecute` |
| `world_turn` | write | write | `canExecute` |
| `world_wait` | write | write | `canExecute` |

## Summary

| Group | Value | Tools |
|---|---|---|
| Door class | read | 76 |
| Door class | write | 302 |
| Guest verdict | read | 78 |
| Guest verdict | write | 263 |
| Guest verdict | admin | 37 |
| Delegation capability | `canExecute` | 368 |
| Delegation capability | `canRead` | 7 |
| Delegation capability | `canSpawn` | 2 |
| Delegation capability | `canWrite` | 1 |

## The read-only probe

A row is derived from names. The probe is the measurement:

```bash
node scripts/tool-contract.js --probe           # report, exit 0 or 1
node scripts/tool-contract.js --probe --json    # one line, prefixed PROBE-JSON
node scripts/tool-contract.js --probe --sample agent_list,compute_list
```

The rule: a tool is READ-ONLY when BOTH name-based classifiers answer `read`,
the door class and the guest verdict. On this tree that is 72 of 378 tools.

The probe runs the sample through the real dispatch path, each call in its own
child process with `VANT_BRAIN` pointed at a fresh temp directory, and
snapshots that tree before and after the call. A changed byte is a FAIL, and the
report names the tool and the path.

| Result | Meaning |
|---|---|
| `clean` | It ran, it returned, and it wrote nothing |
| `wrote` | It wrote at least one file: FAIL, even when the call also threw |
| `skipped` | It answered an error without writing: counted, never a pass |
| `unknown` | The registry holds no such tool: FAIL |
| `unclassified` | The rule does not call it read-only: FAIL |

The sample. These run with no arguments: `agent_list`, `brain_list`,
`brain_geo_list`, `cron_list`, `era_list`, `stream_list`, `traveler_list`,
`compute_list`, `market_search`, `skill_proto_list`, `brain_state`.
`brain_read` and `auth_verify` need arguments, so the probe sends none and
reports them as skipped by name. A skip is not a pass: the summary line always
prints how many ran and how many were skipped.

The probe sees the brain tree only. A write to a log outside it, to another
directory, or over the network is invisible to the snapshot. It also grades one
call per tool, so a write that fires on the second call, or only under a flag,
is out of reach. The read-only class is 62 tools; the sample is 13.

## What this proves

Every registered tool answers all three questions, and the answers come from the
same functions the door calls. A tool that appears here has a named write class, a
named guest verdict and a named delegation capability. A tool missing from the
registry is a tool the door cannot call.

The drift is checked, not trusted: `tests/tool-contract.test.js` regenerates this
table from the live registry and fails when the page and the registry differ, so a
new tool that lands without a row is a red gate.

## What this does not prove

- **A table is not enforcement.** The rows record what the gates answer. Only the
  gate refuses a call.
- **An unclassified tool is fail-closed write.** The door class and the guest
  verdict both default to `write` for a tool name they do not recognise, so a
  missing row is not a hole; it is the stricter class.
- **A read row is measured, not assumed.** The probe above grades a sample of
  the read-only class against a temp brain and refuses a write. It is evidence
  for those tools, not a proof for all 62. A domain verb that reads like a read
  verb needs an explicit override (`vant_memory_state` and `market_list` carry
  one), and a tool that mutates under a read name is a defect in the classifier
  that the probe reports as a write.
- **The delegation capability is a default, not a declaration.** It maps the tool
  name to a capability; a task may state its own `capability` and that value wins.
- **Spawn-class tools map to `canExecute`.** `lib/delegation.js`
  `TOOL_CAPABILITIES` lists no `agent_*` verb, so `agent_spawn` and
  `work_assign` ask for `canExecute` rather than `canSpawn`. The sandbox gate
  still demands `canSpawn` when the crew is minted, but this column alone does
  not, and the table shows what the function answers today.
- **This page says nothing about arguments.** It does not grade an input schema,
  an origin, an egress rule or a taint record. Those are separate gates.

## Regenerate

```bash
node scripts/tool-contract.js --write    # regenerate this page
node scripts/tool-contract.js --check    # exit 1 when this page is stale
node scripts/tool-contract.js --probe    # grade the read-only sample
```
