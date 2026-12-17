---
version: 0.8.6
permalink: /operations/
layout: default
title: Operations
nav_order: 51
description: Running Vant day to day - storage, sync, cron, CI, events, networking, and cleanup.
---

# Operations

> Day-to-day running: keep storage healthy, keep the brain synced, automate the rest.

## Core and day-to-day

| Page | Job |
|------|-----|
| [Health](/vant/operations/health) | `vant health`: checks, the `--json` contract, `--strict`, capability posture, REST deep check |
| [Storage](/vant/operations/storage) | Storage API, CLI status and snapshots, WAL, and mirrors |
| [Locks](/vant/operations/locks) | The lease and mutex locks, roots, failure postures |
| [Sync](/vant/operations/sync) | Multi-provider sync, rewrite protection, and failover |
| [Automation](/vant/operations/automation) | Scheduled and triggered workflows |
| [Webhooks](/vant/operations/webhooks) | Inbound webhook routes and outbound sends |
| [Cron](/vant/operations/cron) | Interval jobs inside Vant, leases, authority, and deadlines |
| [Events](/vant/operations/events) | Event bus, pub/sub, queue, and the MCP event stream |
| [QoS](/vant/operations/qos) | Rate limits, circuit breakers, throttling, and bulkheads |
| [Bulkheads](/vant/operations/bulkheads) | Capped per-surface concurrency and the `E_SHED` refusal |
| [Network](/vant/operations/network) | Fetch, retries, caching, circuit state, and SSRF controls |
| [Cache](/vant/operations/cache) | Cache API and TTL behavior |
| [Cache bounds](/vant/operations/bounds) | Entry and byte ceilings, eviction, and the bounds report |
| [Size caps](/vant/operations/limits) | Request and payload caps, units, and uncapped surfaces |

## Delivery and releases

| Page | Job |
|------|-----|
| [CI](/vant/operations/ci) | Workflows, jobs, local equivalents, branch protection, and the security fast lane |
| [Testing](/vant/operations/testing) | Test commands, debug steps, and the crashtest harness control |
| [Release](/vant/operations/release) | Release artifacts, ordered cut, reproducibility, and blockers |
| [Release Checklist](/vant/operations/release-checklist) | Every release step and the command that proves it |
| [Release Signing](/vant/operations/release-signing) | OIDC publishing, provenance, cosign custody, rotation, and recovery |
| [Release Cache Policy](/vant/operations/release-cache) | Why release workflows restore no cache |
| [Timeout Budgets](/vant/operations/timeout-budget) | Inner timeout versus envelope rules and the live gap |
| [SBOM](/vant/operations/sbom) | CycloneDX inventory generation and verification |
| [Web Frontend Headers](/vant/operations/web-headers) | Required headers for each Pages frontend and the checker |

## Testing and conformance

| Page | Job |
|------|-----|
| [Coverage floor](/vant/testing/coverage-floor) | Function-coverage floors for security-critical modules |
| [Mutation gate](/vant/testing/mutation) | Declared mutations that prove security suites kill wrong answers |
| [Test quarantine](/vant/testing/quarantine) | Register and clock for skipped tests, plus the flake lane |
| [Conformance evidence bundle](/vant/conformance/evidence-bundle) | Build, verify and sign ISO 9001 and ISO 27001 evidence bundles |

## Safety, recovery, and audit

| Page | Job |
|------|-----|
| [Brain Integrity](/vant/operations/brain-integrity) | Per-file checksum manifests and verify outcomes |
| [Backups](/vant/operations/backups) | Snapshots, point-in-time restore, and retention |
| [Restore Verification](/vant/operations/restore-verification) | Grading a backup by restoring it |
| [Audit Anchor](/vant/operations/audit-anchor) | Offsite audit head publication and tamper alarm |
| [Chain Witness](/vant/operations/chain-witness) | Per-process proof that the MCP security chain ran |
| [Clock](/vant/operations/clock) | Wall versus monotonic time and the skew guard |
| [Posture Metrics](/vant/operations/posture-metrics) | Refusal counts from the audit ledger |
| [Doctor Security](/vant/operations/doctor-security) | Eleven-check hardening self-check |
| [Docker Hardening](/vant/operations/docker-hardening) | Read-only container, dropped capabilities, and writable paths |
| [Crashtest Coverage](/vant/operations/crashtest-coverage) | Module coverage from attack packs and the ratchet |
| [Layout Downgrade](/vant/operations/downgrade) | Read-only refusal on a newer brain layout |
| [Log Bounds](/vant/operations/logs) | Audit archive ceilings and the prune receipt |
| [Log Redaction and Retention](/vant/operations/log-retention) | Credential redaction and the optional rotating log file |
| [Replay Watermark](/vant/operations/replay-watermark) | Durable per-route freshness marks for webhooks |
| [Incident Response](/vant/operations/incident-response) | Severity ladder, roles, five phases, and review record |
| [Runbook: Corrupted Brain](/vant/operations/runbook-brain-corruption) | Name the damage, grade a backup, and rebaseline last |
| [Runbook: Lost Key](/vant/operations/runbook-key-loss) | Name the key, rotate what can rotate, protect the rest |
| [Runbook: Mesh Split](/vant/operations/runbook-mesh-split) | Decide the owner per topic and reconcile one topic at a time |

## Relay, federation, and market

| Page | Job |
|------|-----|
| [Relay](/vant/operations/relay) | The r/2 webhook-native relay: wire, origin policy, and composition |
| [Relay Playbook](/vant/operations/relay-playbook) | Serve, piggyback, host, and use relays step by step |
| [Federation Playbooks](/vant/operations/federation-playbooks) | Join, vote, sync, settle, catch up, and observe a mesh |
| [Steward Runbook](/vant/operations/steward-runbook) | Standing up and operating a group steward install |
| [Agora](/vant/operations/agora) | Cross-node votes, ledger pulls, and pushes |
| [Notices](/vant/operations/notices) | The federation noticeboard, TTL, cap, and decision bridge |
| [Settlement](/vant/operations/settlement) | Cross-node claims-not-cash settlement |
| [Skills Marketplace](/vant/operations/skills-marketplace) | Operating the credentialed skill marketplace |
| [Scenario Playbook](/vant/operations/scenario-playbook) | Quarantine, escrow, and consensus-gated scenario crews |

## Where to start

If something feels slow or broken, start with [Storage](/vant/operations/storage), then [Cache](/vant/operations/cache) and [Health](/vant/operations/health). If brain changes do not reach the remote, use [Sync](/vant/operations/sync). If you are wiring Vant into scheduled work, read [Cron](/vant/operations/cron) and [Automation](/vant/operations/automation).

For a disaster, go straight to the matching runbook: [Corrupted Brain](/vant/operations/runbook-brain-corruption), [Lost Key](/vant/operations/runbook-key-loss), or [Mesh Split](/vant/operations/runbook-mesh-split). Each starts read-only, names the decisions, and includes a `Do not` section.

When you do not yet know what happened, start with [Incident Response](/vant/operations/incident-response). It names the severity, keeps the evidence intact, and ends in a dated record.

## One command to remember

```bash
vant health   # Start here when anything looks off
```
