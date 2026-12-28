---
version: 0.8.6
permalink: /security/defaults
layout: default
title: Secure Defaults
description: Every security-relevant default in one table - the value, the code path that produces it, and the exact way to change it.
nav_order: 78
---

# Secure Defaults

> A default is a decision made on the operator's behalf, and most installs live
> with it. This page lists every security-relevant one, with the code path that
> produces it.

Each row is checked against the code by `tests/security-defaults.test.js`: the test reads the source line and the row, and fails when either side changes without the other. A default that moves without a page update is a finding, not a documentation chore.

## The table

| Default | Value | Where the code sets it | How to change it |
|---------|-------|------------------------|------------------|
| `sandbox.canRead` | `true` | `lib/sandbox.js` `DEFAULT_CAPABILITIES` | `sandbox.setCapabilities({ canRead: false })` |
| `sandbox.canWrite` | `false` | `lib/sandbox.js` `canWrite: false, // write files - DENY by default` | `setCapabilities({ canWrite: true })` or an explicit boot posture |
| `sandbox.canNetwork` | `false` | `lib/sandbox.js` `canNetwork: false, // fetch() to external APIs - DENY by default` | `setCapabilities({ canNetwork: true })` |
| `sandbox.canExec` | `false` | `lib/sandbox.js` `canExec: false, // shell exec - DENY by default` | `setCapabilities({ canExec: true })`, or a sudo scope |
| `sandbox.canSpawn` | `false` | `lib/sandbox.js` `canSpawn: false, // create sub-agents - DENY by default` | `setCapabilities({ canSpawn: true })` |
| `gate.unconfigured` | `default deny` | `lib/gate.js` header, `untouched default stub -> deny with a typed verdict by default` | configure a sandbox posture at boot, or set `VANT_GATE_STRICT=0` for the legacy one-time advisory; `bin/` operator entrypoints keep the legacy advisory when unset |
| `mcp.bind` | `127.0.0.1` | `lib/config.js` `mcpBindAddress()` | `VANT_MCP_BIND` in the environment before start |
| `mcp.requireKey` | `false` | `lib/config.js` env registry, `fallback: false` | `vant config set mcp.requireKey true` or `VANT_MCP_REQUIRE_KEY=true` |
| `server.bind` | `127.0.0.1` | `lib/config.js` `serverBind()` | `VANT_SERVER_BIND` in the environment before start |
| `server.authRequired` | `false` | `lib/config.js` env registry, `fallback: false` | `VANT_SERVER_AUTH_REQUIRED=1` |
| `server.plaintext` | `loopback only` | `lib/server.js` listen refusal text, `plaintext HTTP is only allowed on a loopback bind` | provide `VANT_SERVER_CERT` and `VANT_SERVER_KEY`, or pass `--insecure` on purpose |
| `webhook.bind` | `127.0.0.1` | `lib/config.js` `webhookBind()` | `VANT_WEBHOOK_BIND` in the environment before start |
| `health.bind` | `127.0.0.1` | `lib/health.js` listen host | `VANT_HEALTH_BIND` in the environment before start |
| `sidecar.host` | `127.0.0.1` | `lib/sidecar.js` default host | `VANT_SIDECAR_HOST` in the environment before start |
| `guests.role` | `human` | `lib/guests.js` `issue()`, unknown role falls back to `human` | `vant guest issue --role observer` for a read-only guest |
| `guests.trustLevel` | `medium` | `lib/guests.js` `issue()`, unknown level falls back to `medium` | `vant guest issue` with an explicit trust level |
| `guests.writeBudget` | `60 writes per 60 s` | `lib/guests.js` `POLICY_DEFAULTS` `ratePerMin: 60` | `VANT_GUESTS_WRITE_BUDGET` (0 disables) |
| `guests.responseCap` | `262144 bytes` | `lib/guests.js` `POLICY_DEFAULTS` `maxResponseBytes: 262144` | `VANT_GUESTS_MAX_RESPONSE_BYTES` (0 disables) |
| `guests.readBudget` | `120 reads per 60 s` | `lib/guests.js` `READ_BUDGET_DEFAULT` | `VANT_GUESTS_READ_BUDGET` (0 disables) |
| `escrow.approvalRequired` | `delete, admin, write:critical, traveler *` | `lib/escrow.js` options default | pass `approvalRequired` to the Escrow constructor |
| `escrow.approvalTtl` | `300000 ms` | `lib/escrow.js` `approvalTtlMs` default 5 minutes | pass `approvalTtlMs` (0 means no expiry) |
| `network.allowlist` | `empty` | `lib/network.js` `allowedDomains` default | `vant config set network.allowedDomains` or `network.setAllowedDomains()` |
| `network.blockExternal` | `false` | `lib/network.js` `blockExternal` default | `vant config set network.blockExternal true` |
| `vaf.maxStringLength` | `100000` | `lib/vaf.js` `MAX_STRING_LENGTH` default | `vant config set MAX_STRING_LENGTH 50000` |
| `vaf.maxDepth` | `5` | `lib/vaf.js` `MAX_DEPTH` default | `vant config set MAX_DEPTH 5` |
| `vaf.pathTraversal` | `blocked` | `lib/vaf.js` `BLOCK_PATH_TRAVERSAL` default | `vant config set BLOCK_PATH_TRAVERSAL false` |
| `clock.skewBudget` | `5000 ms` | `lib/clock.js` `SKEW_BUDGET_MS` | not tunable: a budget that moves is not a budget |
| `brainLock.ttl` | `3600000 ms` | `lib/brain-lock.js` `DEFAULT_TIMEOUT_MS` | pass a `timeout` to the lease; `MAX_TTL_MS` caps it at 30 days |
| `lock.staleWindow` | `5000 ms plus 2000 ms grace` | `lib/lock.js` `DEFAULT_STALE_MS` and `DEFAULT_GRACE_MS` | pass `staleMs`/`graceMs` to the lock call |
| `installLock.window` | `300000 ms stale, 30000 ms heartbeat` | `lib/install-lock.js` `DEFAULT_STALE_MS` and `HEARTBEAT_MS` | pass `staleMs` to `withInstallLock`; bear the heartbeat |
| `msg.encrypted` | `on` | `lib/config.js` `VANT_MSG_ENCRYPTED !== 'false'` | `VANT_MSG_ENCRYPTED=false` |
| `agents.maxAgents` | `10` | `lib/config.js` env registry, `fallback: 10` | `VANT_AGENTS_MAX` or `vant config set agents.maxAgents` |
| `audit.ledgerCap` | `10000` | `lib/audit.js` `LEDGER_MAX_ENTRIES` | not tunable: the live ledger cap is a constant |
| `audit.archiveFiles` | `24` | `lib/audit.js` `ARCHIVE_MAX_FILES` | pass `maxFiles` to `pruneArchives` |
| `audit.archiveBytes` | `67108864 bytes (64 MiB)` | `lib/audit.js` `ARCHIVE_MAX_BYTES` | pass `maxBytes` to `pruneArchives` |

The VAF keys come from the config layer (`vant config set` writes the brain config, and `vant.config.js` works too), not from `config.ini` or the environment. `lib/vaf.js` reads them at load time.

## What the table does not cover

- Defaults that depend on the install. The repo default branch, branch protection and repository permissions live in GitHub, not in this tree.
- The stealth defaults of a third-party provider. A connector sends to the endpoint in its config; the endpoint is the operator's choice.
- A default that a boot posture overrides. Boot always configures an explicit posture (including `canNetwork` from the boot scopes), so the `gate.unconfigured` row describes standalone library use only.

## The review cadence

Re-read this table at each adversarial round, and after any change that touches a default. The test fails on a code value that moved; it cannot fail on a default that should have moved and did not, so that half stays a human read.
