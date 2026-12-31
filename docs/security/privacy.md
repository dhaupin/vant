---
version: 0.8.6
permalink: /security/privacy
layout: default
title: Privacy Policy
description: What Vant stores locally, what can leave your machine, how long records stay, and how to export or erase personal data.
nav_order: 73
---

# Privacy Policy

> Vant is self-hosted software. The project does not run a central service that receives your brain. This page states what stays local, what can leave when you enable a feature, and how to remove personal data.

This policy matches version 0.8.6. It is a plain description of the software, not legal advice.

## Short version

- Your brain, configuration, and audit ledger live on your machine or in the repository you choose.
- Vant has no analytics, no telemetry, and no phone-home call.
- Outbound traffic happens only through features you configure, such as git sync, webhooks, relay, mesh peers, model embeddings, connectors, Telegram, update checks, and health probes.
- Known credential shapes are masked in logs and audit rows. Other personal data can still appear in an audit row, and the audit chain is not rewritten.
- You can export data about a person with `vant subject export` or delete it with `vant subject delete --apply` or `vant erase --apply`.

## What Vant stores locally

| Data | Where | Notes |
|------|-------|-------|
| Brain files | `models/public/<brain>/`, `models/private/<brain>/` | Markdown, JSON, YAML, text, or INI files you write |
| Brain config | `models/private/<brain>/config.json` | Written mode 0600; secret values are masked on read |
| Guest and seat ledgers | `models/private/<brain>/.guests.json`, `operator-seats.json` | Token hashes only, never raw tokens; guests ledger written mode 0600 and sealed when encryption at rest is on |
| Audit ledger | `models/private/<brain>/.audit.json` and `.audit-head.json` | Hash-chained local record of actions and refusals |
| Erasure and subject receipts | `models/private/<brain>/legal/` | Signed or hashed records of deletion requests |
| Environment secrets | `.env` or your process environment | `.env` is gitignored; Vant does not sync it |

The private tree is gitignored by default. Files in `models/public/` are templates or content you choose to share. If you commit or push a brain, your git provider stores it under your account and its policy applies.

## What can leave your machine

Vant makes no outbound request unless a feature needs one. The full call-site map, with the data class and opt-out for each row, is [Data Flow](/vant/security/data-flow).

| Feature | Destination | What can be sent |
|---------|-------------|------------------|
| Git sync | GitHub, GitLab, Bitbucket, Gitea, or a self-hosted Git host you configure | Brain files and commit metadata; the provider token rides a header |
| Webhooks and relay | URLs you register or configure | Event payloads or encrypted envelopes |
| Mesh crew bus | Peer nodes you register | Signed envelopes |
| Model embeddings | `api.openai.com` when `OPENAI_API_KEY` is set | Prompt text after the egress filter runs; redaction is the default |
| Connectors | S3, Pinecone, Mycelium, or other configured endpoints | The data the connector is asked to store or query |
| Telegram bot | `api.telegram.org` when `TELEGRAM_BOT_TOKEN` is set | Chat text and metadata |
| Update and health checks | `api.github.com` | A GET request with no brain content |
| Cosmic entropy | NASA and NOAA endpoints when `entropy.cosmic` is enabled | A GET request with no brain content; off by default |
| Web frontends | Your pod, and the Pages host if you deploy a frontend | Requests and credentials you enter in the browser |

The model-provider filter in `lib/egress-filter.js` scans outbound embed bodies for credentials and can allow, redact, or block them. It does not remove every personal detail. Do not send personal data to a provider unless your own policy allows it.

## Logs and audit rows

The audit ledger records actions, refusals, spends, and security events. Before a row is hashed, `lib/audit.js` masks known credential shapes, secret-named keys, and home paths. It does not classify names, email addresses, or ordinary prose as personal data. Those values can remain in a row.

The ledger is append-only and hash-chained. Vant does not rewrite or delete old rows to satisfy an erasure request. A deletion appends a `legal:erase` tombstone and writes a receipt instead. See [Erasure](/vant/security/erasure) for the full policy and its limits.

## Third parties

Vant itself does not sell, share, profile, or advertise with your data. Third parties you enable have their own policies:

- Your git provider stores synced brain files.
- Your model, storage, or messaging provider receives the requests you send to it.
- Cloudflare Pages hosts a frontend if you deploy one.
- npm dependencies run locally; they do not receive brain data unless a feature sends it to them.

## Your controls

| Goal | Command or action |
|------|-------------------|
| Export data about one person | `vant subject export --id <subject> --out <file>` |
| Delete data about one person | `vant subject delete --id <subject> --apply --receipt <file>` |
| Erase named brain files with a receipt | `vant erase <subject> --file <path> --apply` |
| Delete a whole brain | `vant brain delete <name> --yes` |
| Stop sync | Do not run `vant sync`; remove provider tokens |
| Stop outbound model calls | Unset `OPENAI_API_KEY`; disable connectors |
| Stop update and health probes | Do not run them, or replace the probe target |
| Rotate a leaked token | Revoke it at the provider, then update `.env` or the environment |

`vant subject delete` removes matching brain files, traveler bodies, and messages, and writes a signed receipt. It keeps the audit rows and traveler index rows that prove what happened. `vant subject verify --receipt <file>` checks the receipt offline with the install's key. See [Data subject access](/vant/legal/subject-access).

## Children

Vant is not intended for children under 13. Do not use it to store personal data about a child.

## Reporting a privacy or security problem

Report a vulnerability or a privacy leak privately through [GitHub private vulnerability reporting](https://github.com/dhaupin/vant/security/advisories/new). Do not open a public issue for anything exploitable. Include the surface, the data involved, and reproduction steps, and redact live secrets.

## Changes

This policy ships with the repository. Changes are visible in the git history and in the release changelog. A new outbound call site must be added to [Data Flow](/vant/security/data-flow), and the data-flow census fails when a call site is missing.

## Related

- [Data Flow](/vant/security/data-flow) - every outbound call site and its opt-out
- [Erasure](/vant/security/erasure) - deletion and the audit chain
- [Data subject access](/vant/legal/subject-access) - export, delete, and verify receipts
- [Data minimization](/vant/about/data-minimization) - what Vant stores by design
- [Ethics](/vant/security/ethics) - how Vant influences and what it refuses to do
- [Security](/vant/security/) - the security overview
