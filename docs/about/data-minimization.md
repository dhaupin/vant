---
version: 0.8.6
permalink: /about/data-minimization
layout: default
title: Data Minimization
nav_order: 154
description: What this project collects (nothing), what it stores on your machine, and what can leave it only when you configure a destination. Each claim below is graded against the code.
---

# Data Minimization

> The shortest version: this project has no account, no telemetry client, and no server of its own that holds your data. It writes files on your machine, and it talks to a service only when you name one.

This page states what is collected, what is stored, and what is sent. The tables are not prose promises: `node scripts/data-inventory.js --check` reads this page and the code and fails when a row and the tree disagree. `tests/data-inventory.test.js` grades that check.

## What the project collects

| Category | Collected | Why this is true |
|---|---|---|
| Account, name, email | No | No registration or sign-in surface exists in the pod. There is no service to send it to. |
| Usage telemetry, crash reports | No | No analytics or crash-reporting client is imported anywhere in `lib/`, `bin/` or a web app's `src/`. The scan in `scripts/data-inventory.js` covers 14 vendor names and requires 0 matches. |
| Device or install identifier | No | No identifier is generated to be reported. The mesh key identifies a peer to another peer you paired, never to this project. |
| Your brain, prompts and messages | Only what you put there | These are files under `models/`. They leave the machine only through a row in the next table, which requires your configuration. |

## What is stored, and where

Nothing here is hidden in a database. Each row names the file or directory, what it holds, and the module that writes it. The `evidence` column is the literal text the checker must find in that module, so a rename in the code turns this page red instead of silently stale.

| Path | Holds | Written by | Evidence |
|---|---|---|---|
| `models/private/<brain>/` | Your private brain files: identity, lessons, notes, and their history | `lib/brain.js` | `models/private` |
| `models/public/<brain>/` | Brain files you chose to publish; safe to commit | `lib/brain.js` | `models/public` |
| `models/state.json` | The brain stack and the current brain pointer | `lib/brain.js` | `models/state.json` |
| `models/private/<brain>/state/` | Runtime protocol state: travelers, carriers, notices, model provenance | `lib/state-store.js` | `state` |
| `models/private/<brain>/.audit.json` | The hash-chained audit trail: one row per audited action | `lib/audit.js` | `.audit.json` |
| `models/private/<brain>/.audit-head.json` | The anchor that makes a cut tail visible | `lib/audit-anchor.js` | `.audit-head.json` |
| `models/private/<brain>/.guests.json` | Guest identities, their roles and their per-guest tool lists | `lib/guests.js` | `.guests.json` |
| `models/private/<brain>/legal/erasures/` | Erasure receipts, written before a delete and kept after it | `lib/erasure.js` | `legal/erasures` |
| `.circuit-auth.json` | Circuit-breaker state for the token and auth path | `lib/auth.js` | `.circuit-auth.json` |
| `.env` | Your tokens and generated keys (`VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY`, `VANT_AUDIT_HEAD_SECRET`). Fresh installs also write `VANT_STORAGE_ENCRYPT=required` and, when the dedicated audit-head key is distinct, `VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1`. The `vant` CLI loads a regular `.env` (not a symlink) with mode `0600` or `0400` automatically before each command except `vant init`, which writes or loads it; exported env wins | `bin/init.js` | `.env` |

Retention is your policy, not a timer in the code. Three mechanisms exist: `vant erase` deletes named files and writes a receipt first (`docs/security/erasure.md`), `vant subject delete` erases the subject's brain files, traveler packet bodies and message rows and keeps a signed receipt (`docs/legal/subject-access.md`), and `vant brain delete` removes a whole brain (below). The audit ledger is never rewritten, and the erasure policy says why.

## Deletion semantics

What a delete removes, and what it keeps. Each statement was measured against the tree on 2026-12-13.

- **A whole brain.** `vant brain delete <name>` is a plan by default: it names both directories (`models/private/<brain>/`, `models/public/<brain>/`), the file count and the byte count, and deletes nothing. `vant brain delete <name> --yes` removes both directory trees when present, pops the name from `models/state.json`, and prints `residue: none` only after checking that neither directory survives. It refuses a name that is not one safe segment, the active brain (`E_BRAIN_ACTIVE`: switch first, because the pointer must not name a directory that is gone), and a brain with no directory (`BRAIN_NOT_FOUND`). No receipt is written: the audit ledger lives inside the brain, so it goes with it, and the record of the delete is your git history. `tests/brain-delete.test.js` pins the plan, the delete, the stack repair, the three refusals and the residue probe.
- **Named files.** `vant erase <subject> --file <rel> --apply` deletes the named files and writes an erasure receipt first; no receipt, no delete. See [Erasure](/vant/security/erasure).
- **One subject.** `vant subject delete` removes the brain files, traveler packet bodies and message rows that name the subject; the traveler index rows and audit rows stay. It keeps a signed receipt that verifies offline. See [Subject access](/vant/legal/subject-access).

**What the tombstone keeps.** For a named-file or subject delete, the audit ledger is never rewritten. Such a delete leaves the ledger rows that name the action, the audit anchor, and the erasure receipts under `legal/erasures/` and `legal/subject-receipts/`. That is deliberate evidence that the delete happened; it is not a second copy of the deleted content. The subject receipt carries a one-way reference, never the plaintext id.

## Credentials the pod reads

A credential is data you provide. Each one below is read from the environment (or from your config), and each one goes to one place: a service you configured, or nowhere.

| Env var | What it is for | Destination |
|---|---|---|
| `GITHUB_TOKEN` | Read and write your repository | `api.github.com` |
| `OPENAI_API_KEY` | Compute embeddings | `api.openai.com` |
| `TELEGRAM_BOT_TOKEN` | Send and read chat messages | `api.telegram.org` |
| `PINECONE_API_KEY` | Read and write a vector index | The index host you configure |
| `GITLAB_TOKEN` | Read and write your repository | The GitLab host you configure |
| `GITEA_TOKEN` | Read and write your repository | The Gitea host you configure |
| `BITBUCKET_TOKEN` | Read and write your repository | `api.bitbucket.org` |
| `VANT_TOKEN_SECRET` | Sign and verify tokens and the audit anchor | Stays on this machine |
| `VANT_BRAIN_PASSWORD` | Encrypt a brain archive | Stays on this machine |

## What can leave the machine

Every outbound call site is enumerated in [Data Flow](/vant/security/data-flow) by a census test. This table lists the destinations, not the call sites: what can travel, and the default when you configure nothing.

| Destination | What can travel | Default | How to turn it off |
|---|---|---|---|
| `api.github.com` | Brain files on a provider sync push, an update check, a connectivity probe | Off | No provider token or remote, and do not invoke the update check or live probe. Both send a GET with no body. |
| `api.openai.com` | Prompt and brain text, for embeddings | Off | No `OPENAI_API_KEY`. The body passes `lib/egress-filter.js` first; redact is the default. |
| `api.telegram.org` | Chat text, when the bot bridge is on | Off | No `TELEGRAM_BOT_TOKEN`. |
| `services.swpc.noaa.gov` | Nothing. A GET for cosmic entropy | Off | `entropy.cosmic` is off by default. |
| `api.nasa.gov` | Nothing. A GET for solar data, with a demo key | Off | Same setting as the row above. |

A destination you name yourself - a relay, a peer node, a webhook URL, an S3 bucket, an embedding host - is reached only after you name it in the configuration. `docs/security/data-flow.md` lists those call sites with their data class and the walls they pass.

## What this page cannot prove

- It reads this checkout. A modified tree, or a vendor SDK inside `node_modules`, is outside the check.
- The scan grades imports and call sites, not network traffic. A proxy, a DNS resolver, or a git remote belongs to your deployment.
- "Off by default" is graded as a row in the table above and as the call site's gate in the code. It is not graded by running without network.

To check the page against the tree:

```bash
node scripts/data-inventory.js --check
```
