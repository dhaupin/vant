---
version: 0.8.6
permalink: /operations/
layout: default
title: Operations
nav_order: 51
description: Running Vant day to day - storage, sync, cron, CI, events, networking, and cleanup.
---

# Operations

> Day-to-day running: keep storage healthy, keep the brain synced, automate
> the rest.

| Page | Job |
|------|-----|
| [Health](/vant/operations/health) | `vant health`: the checks, the `--json` contract, capability posture, the REST deep door |
| [Storage](/vant/operations/storage) | The storage layer: statuses, stats, WAL, mirrors |
| [Locks](/vant/operations/locks) | The two lock types: lease and mutex, roots, failure postures |
| [Sync](/vant/operations/sync) | Git sync flows and troubleshooting |
| [Automation](/vant/operations/automation) | Scheduled and triggered workflows |
| [Webhooks](/vant/operations/webhooks) | Outbound and inbound webhooks |
| [Cron](/vant/operations/cron) | Scheduled jobs inside Vant |
| [Events](/vant/operations/events) | The event system and handlers |
| [QoS](/vant/operations/qos) | Rate limiting and request budgets |
| [Network](/vant/operations/network) | Peer networking and the headless server |
| [Relay](/vant/operations/relay) | The headless relay: gated Mode R, encrypted pipes, liveness |
| [Relay Playbook](/vant/operations/relay-playbook) | Serve / piggyback / use / verify: step-by-step relay recipes |
| [CI](/vant/operations/ci) | The GitHub Actions pipeline and local equivalents |
| [Testing](/vant/operations/testing) | Test suites and how to run them |
| [Release](/vant/operations/release) | Cutting a version: the two checkpoint artefacts, the ordered cut, the gates, the blockers |
| [Release Signing](/vant/operations/release-signing) | Custody of the release identity: who holds what, rotation, recovery, and the gaps |
| [Release Checklist](/vant/operations/release-checklist) | Every step a cut performs, the command that proves it, and the three that still need a person |
| [Limits](/vant/operations/limits) | One cap per surface: body, response, stream shard, travel - and what is not capped |
| [Docker Hardening](/vant/operations/docker-hardening) | Run the image read-only, capabilities dropped, one tmpfs: the flags and the paths they need |
| [Steward Runbook](/vant/operations/steward-runbook) | Running a group's router install: orgs sharing one decision chain |
| [Runbook: Corrupted Brain](/vant/operations/runbook-brain-corruption) | Disaster runbook: name the damage, grade a backup before applying it, rebaseline the manifest last |
| [Runbook: Lost Key](/vant/operations/runbook-key-loss) | Disaster runbook: name which key is lost, rotate the two that can be rotated, protect the one that cannot |
| [Runbook: Mesh Split](/vant/operations/runbook-mesh-split) | Disaster runbook: decide the owner per topic, reconcile one topic at a time, never copy state |
| [Incident Response](/vant/operations/incident-response) | The general runbook: the severity ladder, who decides, copy the evidence before you repair, end with a dated nonconformity record |
| [Federation Playbooks](/vant/operations/federation-playbooks) | Join, vote, sync, settle, catch up: mesh participant recipes |
| [Agora](/vant/operations/agora) | Cross-node votes and ledger sync: the `vant agora` verbs |
| [Notices](/vant/operations/notices) | The board: post, catch up, bridge decisions |
| [Settlement](/vant/operations/settlement) | Cross-node payment: claims-not-cash |
| [Cache](/vant/operations/cache) | Cache behavior and clearing |

## Where to start

Something feels slow or broken: [Storage](/vant/operations/storage) first, then [Cache](/vant/operations/cache). Brain changes not landing on the remote: [Sync](/vant/operations/sync). Wiring Vant into scheduled work: [Cron](/vant/operations/cron) and [Automation](/vant/operations/automation).

When it is a disaster rather than a slowdown, go straight to the runbook that matches: [Corrupted Brain](/vant/operations/runbook-brain-corruption), [Lost Key](/vant/operations/runbook-key-loss) or [Mesh Split](/vant/operations/runbook-mesh-split). Each one starts read-only, names the decisions, and has a `Do not` section for the moves that make the damage worse.

When you do not yet know what happened, start with [Incident Response](/vant/operations/incident-response): it names the severity, keeps the evidence intact, and ends in a record rather than a paragraph.

## One command to remember

```bash
vant health   # Start here when anything looks off
```
